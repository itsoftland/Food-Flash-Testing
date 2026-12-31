// handleToken() Step 1 service-worker wait (scripts.js), browser simulated.
// Run: node handleTokenReadiness.harness.mjs
//
// Runs the real handleToken() and the permission-deferred callback that calls it, extracted
// from scripts.js. Dine Flash table booking and Dine Flash Buffet wait at most 10 s for
// `navigator.serviceWorker.ready`, then continue to subscribe() (which retries the registration
// itself); the callback's `finally` then clears the redirect flags. Hospital / Food Flash keep
// the original unbounded wait.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.resolve(HERE, "../../../scripts.js");

const source = readFileSync(SCRIPTS, "utf-8");
const start = source.indexOf("        const handleToken = async () => {");
const end = source.indexOf('\n    } else {\n        // console.log("💬 No QR detected');
assert.ok(start > 0 && end > start, "handleToken / deferred callback block found in scripts.js");
const block = source.slice(start, end);

const factory = new Function(
    "env",
    `
    let { tokenFromQR, bookingIdfromQR, vendorId, storedName, check_status, chatInput,
          buffetUserTokenShown, dineFlashUserBookingShown, hospitalUserTokenShown,
          buffetStatusFetchPromise, dineFlashStatusFetchPromise, hospitalStatusFetchPromise,
          registrationBatchIdFromQR } = env;
    const { window, navigator, setTimeout, clearTimeout, console, Notification,
            isDineFlashBuffetSurface, isDineFlashTableBookingSurface, isHospitalFlashSurface,
            appendMessage, saveChat, fetchOrderStatusOnce, getPassengerName, maskSequenceCode,
            getStoredBatchId, getStoredBookingId, ChatRestoreService, PushSubscriptionService,
            PermissionService, AppUtils, BookingMappingService } = env;
    ${block}
    `,
);

const FLAVOURS = {
    dine: { BASE: "/dine_flash/", dine: true, buffet: false, hospital: false, flag: "dineFlashBookingFromRedirect" },
    buffet: { BASE: "/dine_flash_buffet/", dine: false, buffet: true, hospital: false, flag: "buffetQrTokenFromRedirect" },
    hospital: { BASE: "/hospital_flash/", dine: false, buffet: false, hospital: true, flag: null },
    food: { BASE: "/food_flash/", dine: false, buffet: false, hospital: false, flag: null },
};

const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };

function setup(flavourKey, { controlled = false } = {}) {
    const f = FLAVOURS[flavourKey];
    const timers = [];
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const window = { BASE: f.BASE, location: { href: `https://x${f.BASE}home/` } };
    if (f.flag) window[f.flag] = f.buffet ? "638" : true;
    const subscribes = [];
    const warnings = [];
    const messages = [];
    let callback = null;
    const env = {
        tokenFromQR: f.dine ? "VIP-1" : "638",
        bookingIdfromQR: f.dine || f.hospital ? "913" : null,
        vendorId: 841164,
        storedName: null,
        check_status: null,
        chatInput: { value: "" },
        buffetUserTokenShown: true,
        dineFlashUserBookingShown: true,
        hospitalUserTokenShown: true,
        buffetStatusFetchPromise: null,
        dineFlashStatusFetchPromise: null,
        hospitalStatusFetchPromise: null,
        registrationBatchIdFromQR: null,
        window,
        navigator: {
            serviceWorker: {
                controller: controlled ? {} : null,
                ready,
                addEventListener() {},
            },
        },
        setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
        clearTimeout: (t) => { if (t) t.cleared = true; },
        console: { log() {}, info() {}, error() {}, warn: (m) => warnings.push(String(m)) },
        Notification: { permission: "granted" },
        isDineFlashBuffetSurface: f.buffet,
        isDineFlashTableBookingSurface: f.dine,
        isHospitalFlashSurface: f.hospital,
        appendMessage: (m) => messages.push(String(m)),
        saveChat: async () => {},
        fetchOrderStatusOnce: async () => ({ status: "waiting" }),
        getPassengerName: async () => null,
        maskSequenceCode: (v) => v,
        getStoredBatchId: () => null,
        getStoredBookingId: () => null,
        ChatRestoreService: { ensureBuffetQrTokenVisible() {} },
        PushSubscriptionService: { subscribe: async (token, vendor) => { subscribes.push([String(token), vendor]); } },
        PermissionService: { showModal() {}, setDeferredCallback: (cb) => { callback = cb; } },
        AppUtils: { getNotificationHelpPath() {}, handoffDiag() {} },
        BookingMappingService: {},
    };
    factory(env);
    assert.equal(typeof callback, "function", "deferred callback registered");
    const readyTimers = () => timers.filter((t) => t.ms === 10000);
    return { f, window, timers, readyTimers, resolveReady, subscribes, warnings, messages, run: () => callback() };
}

const expectedToken = (s) => (s.f.dine || s.f.hospital ? "913" : "638");
const results = [];
async function scenario(name, fn) {
    await fn();
    results.push(name);
    console.log(`[${name}] ok`);
}

for (const key of ["dine", "buffet"]) {
    await scenario(`${key}_normal_ready`, async () => {
        const s = setup(key);
        const done = s.run();
        await flush();
        assert.equal(s.subscribes.length, 0, "waits for ready first");
        assert.equal(s.readyTimers().length, 1, "10 s bound created");
        s.resolveReady({});
        await done;
        assert.deepEqual(s.subscribes, [[expectedToken(s), 841164]], "subscribe once, unchanged arguments");
        assert.equal(s.readyTimers()[0].cleared, true, "timer cleared when ready wins");
        assert.equal(s.warnings.length, 0);
        assert.equal(s.f.flag in s.window, false, "finally clears the redirect flag");
    });

    await scenario(`${key}_controlled_page`, async () => {
        const s = setup(key, { controlled: true });
        await s.run();
        assert.equal(s.readyTimers().length, 0, "controlled page: no wait (unchanged)");
        assert.deepEqual(s.subscribes, [[expectedToken(s), 841164]]);
        assert.equal(s.f.flag in s.window, false);
    });

    for (const variant of ["readiness_timeout", "failed_registration"]) {
        // A failed registration leaves `ready` pending forever: from handleToken's side it is
        // the same as a readiness timeout; subscribe() then retries the registration itself.
        await scenario(`${key}_${variant}`, async () => {
            const s = setup(key);
            let settled = false;
            const done = s.run().then(() => { settled = true; });
            await flush();
            assert.equal(s.subscribes.length, 0);
            assert.equal(settled, false, "still waiting before the bound");
            assert.equal(s.f.flag in s.window, true, "flag still set while waiting");
            s.readyTimers()[0].fn(); // 10 s elapse
            await done;
            assert.equal(settled, true, "callback completes after the bound");
            assert.deepEqual(s.subscribes, [[expectedToken(s), 841164]], "continues to subscribe()");
            assert.ok(s.warnings.some((w) => w.includes("not ready after 10 s")));
            assert.equal(s.messages.length, 0, "no new chat message from Step 1");
            assert.equal(s.f.flag in s.window, false, "finally clears the redirect flag after timeout");
        });
    }
}

for (const key of ["hospital", "food"]) {
    await scenario(`${key}_unchanged_unbounded_wait`, async () => {
        const s = setup(key);
        const done = s.run();
        await flush();
        assert.equal(s.readyTimers().length, 0, "no 10 s bound outside Dine Flash / Buffet");
        assert.equal(s.subscribes.length, 0, "still waits for ready (unchanged)");
        s.resolveReady({});
        await done;
        assert.deepEqual(s.subscribes, [[expectedToken(s), 841164]]);
    });
}

assert.equal(results.length, 10);
console.log("handleTokenReadiness.harness: all assertions passed");
