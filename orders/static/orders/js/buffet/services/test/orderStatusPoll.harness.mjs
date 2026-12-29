// Dine Flash Buffet background order-status poll (orderStatusPollService.js), browser simulated.
// Run: node orderStatusPoll.harness.mjs
// (re-spawns itself once per flavour because the service reads window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLAVOURS = ["/dine_flash_buffet/", "/dine_flash/", "/hospital_flash/", "/food_flash/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("orderStatusPoll.harness: all assertions passed");
    process.exit(0);
}

const base = process.argv[2];
const isBuffet = base === "/dine_flash_buffet/";

// ---------- browser mocks ----------
const document = { visibilityState: "hidden" };
globalThis.document = document;
globalThis.window = { BASE: base, PROJECT_NAME: base.replace(/\//g, ""), location: { pathname: `${base}home/`, search: "" } };

// Controllable clock and timers (Android Doze may defer timers: nothing assumes they run on time).
let clock = 1_000_000;
Date.now = () => clock;
const timers = new Map();
let timerSeq = 0;
globalThis.setTimeout = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; };
globalThis.clearTimeout = (id) => { timers.delete(id); };
const pollTimers = () => [...timers.entries()].filter(([, t]) => t.ms >= 5000 && t.ms <= 60000);

// Server: per order, status + events (each created at a clock time).
const orders = new Map();
let networkUp = true;
const requests = [];
const diagSteps = [];
let eventSeq = 100;
globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("dine_flash_client_diag")) { diagSteps.push(JSON.parse(opts.body)); return { ok: true }; }
    requests.push(u);
    if (!networkUp) throw new TypeError("Failed to fetch");
    const params = new URL(u, "https://x").searchParams;
    const o = orders.get(Number(params.get("booking_id")));
    return {
        ok: true,
        json: async () => (o ? {
            found: true,
            booking_id: o.id,
            order_status: o.status,
            final: ["delivered", "cancelled", "operation_closed"].includes(o.status),
            events: o.events.map((e) => ({
                event_id: e.id, item_id: e.payload.item_id ?? null, type: e.payload.type, status: e.payload.status,
                age_seconds: e.at === null ? null : Math.round((clock - e.at) / 1000), payload: e.payload,
            })),
        } : { found: false, events: [] }),
    };
};
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const tickOnce = async () => {
    const due = pollTimers();
    assert.equal(due.length, 1, "exactly one poll scheduled");
    const [id, t] = due[0];
    timers.delete(id);
    clock += t.ms;
    t.fn();
    await flush();
    return t.ms;
};
const steps = (name) => diagSteps.filter((d) => d.step === name);

const { default: Poll } = await import(pathToFileURL(path.join(HERE, "../orderStatusPollService.js")).href);

const delivered = [];
const order = (id, status = "preparing") => { orders.set(id, { id, status, events: [] }); return orders.get(id); };
const itemPayload = (bookingId, itemId, st, extra = {}) => ({
    type: `item_${st}`, status: st, booking_id: bookingId, token_no: 12, item_id: itemId, vendor_id: 5001,
    title: `Order ${st}`, project: "dine_flash_buffet", ...extra,
});
const addEvent = (o, payload, agoSeconds = 0) => {
    o.events.push({ id: ++eventSeq, payload, at: agoSeconds === null ? null : clock - agoSeconds * 1000 });
};
const trackData = (o) => ({ type: "buffetstatus", vendor_id: 5001, booking_id: o.id, token_no: 12, status: o.status });

if (isBuffet) {
    // Not initialised (no service-worker handler on this page): never polls.
    const o0 = order(40);
    Poll.track(trackData(o0));
    assert.equal(pollTimers().length, 0, "no handler → no polling");

    Poll.init({ deliver: (payload) => delivered.push(payload) });

    // Order with history the page already shows (items preparing): first observation silent.
    const o = order(41);
    addEvent(o, itemPayload(41, 301, "preparing"), 300);
    addEvent(o, itemPayload(41, 302, "preparing"), 200);
    Poll.track(trackData(o));
    assert.equal(Poll.isPolling(), true);
    assert.equal(await tickOnce(), 5000, "hidden page polls every 5 s");
    assert.equal(delivered.length, 0, "first observation is silent");
    assert.ok(requests.at(-1).includes("booking_id=41") && requests.at(-1).includes("vendor_id=5001"));
    assert.ok(requests.every((u) => !u.includes("check-status")), "never the side-effecting check-status");

    // Two station items ready (pushes held by Android): each delivered, separately, in order.
    addEvent(o, itemPayload(41, 301, "ready"), 2);
    addEvent(o, itemPayload(41, 302, "ready"), 1);
    await tickOnce();
    assert.deepEqual(delivered.map((p) => [p.item_id, p.type, p.delivery_source]), [[301, "item_ready", "poll"], [302, "item_ready", "poll"]]);
    assert.equal(steps("BUFFET_POLL_STATUS_CHANGE").length, 2);
    await tickOnce();
    assert.equal(delivered.length, 2, "an event is never delivered twice");

    // The held pushes arrive later: dropped once each (heard once); another item's is not.
    assert.equal(Poll.consumePollDelivery(itemPayload(41, 301, "ready")), true);
    assert.equal(Poll.consumePollDelivery(itemPayload(41, 301, "ready")), false, "only once");
    assert.equal(Poll.consumePollDelivery(itemPayload(41, 302, "ready")), true);
    assert.equal(Poll.consumePollDelivery(itemPayload(41, 303, "ready")), false, "other item");
    assert.equal(Poll.consumePollDelivery({ ...itemPayload(41, 301, "ready"), delivery_source: "poll" }), false);
    // Not status pushes: never treated as duplicates.
    assert.equal(Poll.consumePollDelivery({ type: "buffet_manager", status: "Hi", booking_id: 41 }), false);

    // Push first for item 303 → the poll skips that change.
    Poll.notePushStatus(itemPayload(41, 303, "ready"));
    addEvent(o, itemPayload(41, 303, "ready"), 1);
    await tickOnce();
    assert.equal(delivered.length, 2, "already delivered by push");
    // Notes from manager messages / pre-announcements are ignored (not status changes).
    Poll.notePushStatus({ type: "buffet_pre_announcement", status: "preparing", booking_id: 41, item_id: 304 });

    // Stale change (timer deferred by Doze for minutes): never replayed, only remembered.
    addEvent(o, itemPayload(41, 301, "delivered"), 600);
    await tickOnce();
    assert.equal(delivered.length, 2, "stale change skipped");
    assert.equal(steps("BUFFET_POLL_STALE_SKIPPED").length, 1);
    // Unknown age counts as stale; a payload that is not a status push is ignored.
    addEvent(o, itemPayload(41, 302, "delivered"), null);
    addEvent(o, { type: "buffet_utilities_status", booking_id: 41, token_no: 12 }, 1);
    await tickOnce();
    assert.equal(delivered.length, 2);

    // Order-level manager update and then booking delivered: delivered, then polling stops.
    document.visibilityState = "visible";
    addEvent(o, { type: "buffet_item_ready", status: "ready", booking_id: 41, token_no: 12, project: "dine_flash_buffet" }, 1);
    assert.equal(await tickOnce(), 5000, "that tick was scheduled while hidden");
    assert.equal(delivered.at(-1).type, "buffet_item_ready");
    assert.equal(await tickOnce(), 15000, "visible page polls every 15 s");
    o.status = "delivered";
    addEvent(o, { type: "order_delivered", status: "", booking_id: 41, token_no: 12, project: "dine_flash_buffet" }, 1);
    await tickOnce();
    assert.equal(delivered.at(-1).type, "order_delivered");
    assert.equal(pollTimers().length, 0, "final order: polling stops");

    // A change made right after the page started tracking (before the first poll) is not
    // swallowed by the silent first observation.
    Poll.stop();
    delivered.length = 0;
    document.visibilityState = "hidden";
    const o2 = order(50);
    addEvent(o2, itemPayload(50, 401, "preparing"), 90);
    Poll.track(trackData(o2));
    clock += 1000;
    addEvent(o2, itemPayload(50, 401, "ready"), 0); // 1 s after tracking … polled 5 s later
    clock += 3000;
    await tickOnce();
    assert.deepEqual(delivered.map((p) => [p.item_id, p.type]), [], "within the first-sight slack: silent");
    const o3 = order(51);
    Poll.track(trackData(o3));
    clock += 10000; // poll deferred; the change happened 9 s after tracking
    addEvent(o3, itemPayload(51, 501, "ready"), 1);
    await tickOnce();
    assert.deepEqual(delivered.map((p) => [p.item_id, p.type]), [[501, "item_ready"]], "after tracking: delivered");

    // Network interruption: back-off, one failure diag, then recovery.
    networkUp = false;
    await tickOnce();
    const failedDelays = [];
    for (let i = 0; i < 6; i++) failedDelays.push(await tickOnce());
    assert.deepEqual(failedDelays, [10000, 20000, 40000, 60000, 60000, 60000], "exponential back-off, capped at 60 s");
    assert.equal(steps("BUFFET_POLL_FAILED").length, 2, "one failure breadcrumb per order (two tracked) per outage");
    networkUp = true;
    assert.equal(await tickOnce(), 60000);
    assert.equal(await tickOnce(), 5000, "interval back to normal after recovery");

    // A delivery handler that throws never breaks polling.
    Poll.stop();
    Poll.init({ deliver: () => { throw new Error("boom"); } });
    const o4 = order(60);
    Poll.track(trackData(o4));
    clock += 10000;
    addEvent(o4, itemPayload(60, 601, "ready"), 1);
    const origWarn = console.warn; console.warn = () => {};
    await tickOnce();
    console.warn = origWarn;
    assert.equal(pollTimers().length, 1, "still polling after a handler error");
    Poll.stop();
    assert.equal(pollTimers().length, 0);
    console.log(`[${base}] ok`);
} else {
    // Other flavours: completely inert.
    Poll.init({ deliver: (p) => delivered.push(p) });
    const o = order(41);
    Poll.track(trackData(o));
    Poll.notePushStatus(itemPayload(41, 301, "ready"));
    assert.equal(Poll.consumePollDelivery(itemPayload(41, 301, "ready")), false);
    assert.equal(pollTimers().length, 0, "no polling outside Buffet");
    assert.equal(requests.length, 0, "no requests outside Buffet");
    assert.equal(delivered.length, 0);
    console.log(`[${base}] ok`);
}
process.exit(0);
