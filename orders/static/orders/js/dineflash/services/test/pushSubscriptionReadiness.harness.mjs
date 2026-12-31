// Push subscription service-worker readiness (services/pushSubscriptionService.js), browser simulated.
// Run: node pushSubscriptionReadiness.harness.mjs
// (re-spawns itself once per scenario because the service reads window.BASE at import time)
//
// Dine Flash and Dine Flash Buffet only: ensureServiceWorkerReady registers the service worker
// when none exists (same URL / scope as scripts.js) and waits for `ready` alone (no controller
// wait), all inside the existing 5 s timeout. Hospital / Food Flash keep the controller wait and
// never register.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICE = path.resolve(HERE, "../../../services/pushSubscriptionService.js");
const SCENARIOS = [
    "dine_no_registration",
    "dine_existing_registration",
    "dine_ready_timeout",
    "dine_slow_registration",
    "dine_slow_lookup",
    "dine_registration_error",
    "buffet_no_registration",
    "buffet_existing_registration",
    "buffet_ready_timeout",
    "buffet_slow_registration",
    "buffet_slow_lookup",
    "buffet_registration_error",
    "hospital_unchanged",
    "food_unchanged",
];

if (!process.argv[2]) {
    for (const scenario of SCENARIOS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), scenario], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${scenario}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("pushSubscriptionReadiness.harness: all assertions passed");
    process.exit(0);
}

const scenario = process.argv[2];
const BASES = {
    dine: "/dine_flash/",
    buffet: "/dine_flash_buffet/",
    hospital: "/hospital_flash/",
    food: "/food_flash/",
};
const flavour = scenario.split("_")[0];
const base = BASES[flavour];
const kind = scenario.slice(flavour.length + 1);
const readyOnly = flavour === "dine" || flavour === "buffet";
const subscribeToken = flavour === "dine" ? "913" : "638"; // Dine: booking id; others: token_no

// ---------- module stubs: chatService (appendMessage) and apiEndpoints ----------
const stubSource = (src) => `data:text/javascript,${encodeURIComponent(src)}`;
const hooks = `
const CHAT = ${JSON.stringify(stubSource("export function appendMessage(...args) { (globalThis.__appended ||= []).push(args); }"))};
const API = ${JSON.stringify(stubSource("export const API_ENDPOINTS = { SAVE_SUBSCRIPTION: 'vendors/api/save-subscription/' };"))};
export async function resolve(specifier, context, next) {
    if (specifier.includes("chatService.js")) return { url: CHAT, shortCircuit: true };
    if (specifier.includes("apiEndpoints.js")) return { url: API, shortCircuit: true };
    return next(specifier, context);
}`;
register(stubSource(hooks));

// ---------- browser mocks ----------
const report = console.log.bind(console);
for (const level of ["log", "info", "warn", "error"]) console[level] = () => {};
globalThis.window = { BASE: base, location: { href: `https://x${base}home/` } };
globalThis.Notification = { permission: "granted" };
globalThis.AppUtils = {
    getStartUrl: () => window.BASE,
    urlBase64ToUint8Array: () => new Uint8Array(65),
    storageGet: () => null,
    storageSet: () => {},
    getBrowserId: () => "browser-1",
    getCSRFToken: () => "csrf",
};

// Timers: the readiness timeout fires only when a scenario asks for it.
const timerDelays = [];
const pendingTimeouts = [];
globalThis.setTimeout = (fn, ms) => {
    timerDelays.push(ms);
    pendingTimeouts.push({ fn, ms });
    return pendingTimeouts.length;
};
const fireTimeout = (ms) => {
    const t = pendingTimeouts.find((p) => p.ms === ms);
    assert.ok(t, `a ${ms} ms timer is pending`);
    t.fn();
};

const subscriptionJson = { endpoint: "https://push.example/e1", keys: { p256dh: "p", auth: "a" } };
const registration = {
    pushManager: {
        getSubscription: async () => null,
        subscribe: async () => ({ toJSON: () => subscriptionJson }),
    },
};

let resolveReady;
const ready = new Promise((resolve) => { resolveReady = resolve; });
const calls = { getRegistration: [], register: [], controllerListeners: [] };
let existingRegistration = null;
const never = () => new Promise(() => {});
const behaviour = { lookup: "ok", register: "ok" }; // "ok" | "hang" | "reject"
const serviceWorker = {
    controller: null,
    ready,
    getRegistration: (scope) => {
        calls.getRegistration.push(scope);
        return behaviour.lookup === "hang" ? never() : Promise.resolve(existingRegistration);
    },
    register: (url, options) => {
        calls.register.push({ url, options });
        if (behaviour.register === "hang") return never();
        if (behaviour.register === "reject") return Promise.reject(new TypeError("Failed to register a ServiceWorker"));
        resolveReady(registration);
        return Promise.resolve(registration);
    },
    addEventListener: (type, fn) => { if (type === "controllerchange") calls.controllerListeners.push(fn); },
};
Object.defineProperty(globalThis, "navigator", { value: { serviceWorker }, configurable: true });

const saves = [];
globalThis.fetch = async (url, opts) => {
    saves.push({ url: String(url), body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
};

const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

const { PushSubscriptionService } = await import(pathToFileURL(SERVICE).href);

function assertSavedBooking(bookingId) {
    assert.equal(saves.length, 1, "exactly one save-subscription request");
    assert.equal(saves[0].url, "vendors/api/save-subscription/");
    assert.deepEqual(saves[0].body, {
        endpoint: subscriptionJson.endpoint,
        keys: subscriptionJson.keys,
        browser_id: "browser-1",
        token_number: bookingId,
        vendor_id: 841164,
    }, "payload contract unchanged");
}

if (readyOnly && kind === "no_registration") {
    // First visit: no registration yet and no controlling worker.
    const done = PushSubscriptionService.subscribe(subscribeToken, 841164);
    await flush();
    await done;
    assert.deepEqual(calls.getRegistration, [base]);
    assert.deepEqual(calls.register, [{ url: `${base}service-worker.js`, options: { scope: base } }],
        "registers with the scripts.js URL and scope");
    assert.equal(calls.controllerListeners.length, 0, "no controller wait (ready-only flavour)");
    assert.ok(timerDelays.includes(5000), "5 s readiness timeout kept");
    assertSavedBooking(subscribeToken);
    assert.equal((globalThis.__appended || []).length, 0, "no 'notifications unavailable' chat message");
} else if (readyOnly && kind === "existing_registration") {
    existingRegistration = registration;
    resolveReady(registration);
    await PushSubscriptionService.subscribe(subscribeToken, 841164);
    assert.deepEqual(calls.getRegistration, [base]);
    assert.equal(calls.register.length, 0, "existing registration: never registers again");
    assert.equal(calls.controllerListeners.length, 0);
    assertSavedBooking(subscribeToken);
} else if (readyOnly && kind === "ready_timeout") {
    // Registration exists but never activates: the existing 5 s timeout ends the wait.
    existingRegistration = registration;
    const done = PushSubscriptionService.subscribe(subscribeToken, 841164);
    await flush();
    fireTimeout(5000);
    await done;
    assert.equal(calls.register.length, 0);
    assert.equal(saves.length, 0, "no save without a ready worker");
    assert.equal((globalThis.__appended || []).length, 1, "existing fallback chat message");
} else if (readyOnly && (kind === "slow_registration" || kind === "slow_lookup")) {
    // The lookup / register never settles (slow network): the 5 s timeout bounds the whole step.
    if (kind === "slow_registration") behaviour.register = "hang";
    else behaviour.lookup = "hang";
    let settled = false;
    const done = PushSubscriptionService.subscribe(subscribeToken, 841164).then((r) => { settled = true; return r; });
    await flush();
    assert.deepEqual(calls.getRegistration, [base]);
    assert.equal(calls.register.length, kind === "slow_registration" ? 1 : 0);
    assert.equal(settled, false, "still waiting on the slow registration step");
    fireTimeout(5000);
    await flush();
    assert.equal(settled, true, "the 5 s timeout ends the wait");
    assert.equal(await done, null, "subscribe returns null without a ready worker (existing behaviour)");
    assert.equal(saves.length, 0, "no save without a ready worker");
    assert.equal((globalThis.__appended || []).length, 1, "existing fallback chat message");
} else if (readyOnly && kind === "registration_error") {
    // register() rejects: the existing catch handles it without waiting for the timeout.
    behaviour.register = "reject";
    await PushSubscriptionService.subscribe(subscribeToken, 841164);
    assert.equal(calls.register.length, 1);
    assert.equal(saves.length, 0);
    assert.equal((globalThis.__appended || []).length, 1, "existing fallback chat message");
} else if (!readyOnly && kind === "unchanged") {
    // Hospital / Food Flash: unchanged — no registration lookup, controller wait kept.
    resolveReady(registration);
    const done = PushSubscriptionService.subscribe("638", 841164);
    await flush();
    assert.equal(calls.getRegistration.length, 0, "Hospital / Food Flash never look up a registration here");
    assert.equal(calls.register.length, 0, "other flavours never register here");
    assert.equal(calls.controllerListeners.length, 1, "other flavours still wait for a controller");
    assert.equal(saves.length, 0, "no save before the controller arrives");
    calls.controllerListeners[0]();
    await done;
    assert.ok(timerDelays.includes(5000));
    assertSavedBooking("638");
} else {
    throw new Error(`unknown scenario: ${scenario}`);
}
report(`[${scenario}] ok`);
process.exit(0);
