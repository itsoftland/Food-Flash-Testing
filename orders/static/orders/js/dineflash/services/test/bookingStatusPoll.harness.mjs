// Dine Flash background booking-status poll (bookingStatusPollService.js), browser simulated.
// Run: node bookingStatusPoll.harness.mjs
// (re-spawns itself once per flavour because the service reads window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLAVOURS = ["/dine_flash/", "/dine_flash_buffet/", "/hospital_flash/", "/food_flash/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("bookingStatusPoll.harness: all assertions passed");
    process.exit(0);
}

const base = process.argv[2];
const isDine = base === "/dine_flash/";

// ---------- browser mocks ----------
const document = { visibilityState: "hidden" };
globalThis.document = document;
globalThis.window = { BASE: base, PROJECT_NAME: base.replace(/\//g, ""), location: { pathname: `${base}home/`, search: "" } };

// Controllable timers (Android Doze may defer timers: nothing assumes they run on time).
const timers = new Map();
let timerSeq = 0;
globalThis.setTimeout = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; };
globalThis.clearTimeout = (id) => { timers.delete(id); };
const pollTimers = () => [...timers.entries()].filter(([, t]) => t.ms >= 5000 && t.ms <= 60000);

// Server state per booking: status + age (seconds since it entered that status).
const server = new Map();
let networkUp = true;
const requests = [];
const diagSteps = [];
const payloadFor = (r) => {
    if (!["allocated", "occupied", "booking_cancelled", "operation_closed"].includes(r.status)) return null;
    return {
        type: r.status === "operation_closed" ? "thankyou" : "dinestatus",
        status: r.status, booking_id: r.booking_id, booking_no: `VIP-${r.booking_id}`,
        vendor_id: 5001, message_id: null, project: "dine_flash",
    };
};
globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("dine_flash_client_diag")) { diagSteps.push(JSON.parse(opts.body)); return { ok: true }; }
    requests.push(u);
    if (!networkUp) throw new TypeError("Failed to fetch");
    const params = new URL(u, "https://x").searchParams;
    const r = server.get(Number(params.get("booking_id")));
    return {
        ok: true,
        json: async () => ({
            found: Boolean(r),
            bookings: r ? [{ booking_id: r.booking_id, status: r.status, status_age_seconds: r.age, payload: payloadFor(r) }] : [],
        }),
    };
};
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const tickOnce = async () => {
    const due = pollTimers();
    assert.equal(due.length, 1, "exactly one poll scheduled");
    const [id, t] = due[0];
    timers.delete(id);
    t.fn();
    await flush();
    return t.ms;
};
const steps = (name) => diagSteps.filter((d) => d.step === name);

const { default: Poll } = await import(pathToFileURL(path.join(HERE, "../bookingStatusPollService.js")).href);

const delivered = [];
const pageStatus = new Map(); // booking_id -> status the page knows (audio service bookings map)
const setRow = (booking_id, status, age = 3) => server.set(booking_id, { booking_id, status, age });
const statusData = (booking_id) => ({ type: "dinestatus", vendor_id: 5001, booking_id, status: server.get(booking_id).status });

if (isDine) {
    // Not initialised (no service-worker handler on this page): never polls.
    setRow(41, "waiting");
    Poll.track(statusData(41), 41);
    assert.equal(pollTimers().length, 0, "no handler → no polling");

    Poll.init({
        deliver: (payload) => delivered.push(payload),
        pageStatusOf: (bookingId) => pageStatus.get(Number(bookingId)) || "",
    });

    // Two bookings (multi-booking), both waiting: tracking seeds silently.
    setRow(41, "waiting", 30);
    setRow(42, "waiting", 30);
    Poll.track(statusData(41), 41);
    Poll.track(statusData(42), "42");
    assert.equal(Poll.isPolling(), true);
    assert.equal(await tickOnce(), 5000, "hidden page polls every 5 s");
    assert.equal(delivered.length, 0, "unchanged statuses never announce");
    const liveRequests = requests.filter((u) => u.includes("dine-live-status"));
    assert.equal(liveRequests.length, 2, "one request per booking");
    assert.ok(liveRequests.every((u) => u.includes("vendor_id=5001")));
    assert.ok(requests.every((u) => !u.includes("check-status")), "never the side-effecting check-status");

    // Fresh "allocated" for 41 (push held by Android): announced once, through the page handler.
    setRow(41, "allocated", 4);
    await tickOnce();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].booking_id, 41);
    assert.equal(delivered[0].status, "allocated");
    assert.equal(delivered[0].type, "dinestatus");
    assert.equal(delivered[0].delivery_source, "poll");
    assert.equal(steps("DINE_POLL_STATUS_CHANGE").length, 1);
    await tickOnce();
    assert.equal(delivered.length, 1, "same status never announced twice");

    // The held push for that update arrives later: dropped once (heard once).
    const heldPush = { type: "dinestatus", status: "allocated", booking_id: 41, message_id: null, project: "dine_flash" };
    assert.equal(Poll.consumePollDelivery(heldPush), true, "push after poll delivery is a duplicate");
    assert.equal(Poll.consumePollDelivery(heldPush), false, "only once");
    assert.equal(Poll.consumePollDelivery({ ...heldPush, delivery_source: "poll" }), false);
    assert.equal(Poll.consumePollDelivery({ ...heldPush, status: "occupied" }), false, "other status: not a duplicate");

    // Push arrives first for 42 (page knows it) → poll skips it.
    setRow(42, "allocated", 2);
    pageStatus.set(42, "allocated");
    await tickOnce();
    assert.equal(delivered.length, 1, "already delivered by push");

    // notePushStatus: the push handler marks a status known before the poll sees it.
    Poll.notePushStatus({ type: "dinestatus", booking_id: 42, status: "occupied" });
    setRow(42, "occupied", 1);
    await tickOnce();
    assert.equal(delivered.length, 1, "push-noted status not announced by poll");
    // A table transfer push is not a status: the booking stays occupied.
    Poll.notePushStatus({ type: "dinestatus", booking_id: 42, status: "utility_transfer" });
    await tickOnce();
    assert.equal(delivered.length, 1, "transfer neither announced nor recorded as a status");
    // A thankyou push is the closing status; the audio service records a final status as
    // "operation_closed" (cancelled included): both final statuses read the same.
    Poll.notePushStatus({ type: "thankyou", booking_id: 42, status: "operation_closed" });
    setRow(42, "operation_closed", 1);
    await tickOnce();
    assert.equal(delivered.length, 1, "closing push already delivered");
    pageStatus.set(41, "operation_closed");
    setRow(41, "booking_cancelled", 2);
    await tickOnce();
    assert.equal(delivered.length, 1, "page already knows the booking ended");
    assert.equal(pollTimers().length, 1, "polling continues after every booking ended");

    // Stale change (timer deferred by Doze for minutes): never replayed, only remembered.
    Poll.stop();
    pageStatus.clear();
    server.clear();
    document.visibilityState = "visible";
    setRow(50, "allocated", 30);
    Poll.track(statusData(50), 50);
    setRow(50, "occupied", 600);
    assert.equal(await tickOnce(), 15000, "visible page polls every 15 s");
    assert.equal(delivered.length, 1, "stale change skipped");
    assert.equal(steps("DINE_POLL_STALE_SKIPPED").length, 1);
    // Unknown age (no status history) is treated as stale.
    setRow(50, "booking_cancelled", null);
    await tickOnce();
    assert.equal(delivered.length, 1, "unknown age never announced");

    // created → waiting (check-status) is not a pushed status: silent.
    Poll.stop();
    server.clear();
    setRow(60, "created");
    Poll.track(statusData(60), 60);
    setRow(60, "waiting", 2);
    await tickOnce();
    assert.equal(delivered.length, 1, "waiting is silent");

    // Network interruption: back-off, one failure diag, then recovery announces a fresh change.
    networkUp = false;
    document.visibilityState = "hidden";
    await tickOnce();
    const failedDelays = [];
    for (let i = 0; i < 6; i++) failedDelays.push(await tickOnce());
    assert.deepEqual(failedDelays, [10000, 20000, 40000, 60000, 60000, 60000], "exponential back-off, capped at 60 s");
    assert.equal(steps("DINE_POLL_FAILED").length, 1, "one failure breadcrumb per outage");
    networkUp = true;
    setRow(60, "operation_closed", 5);
    await tickOnce();
    assert.equal(delivered.length, 2, "recovered: fresh closing announced");
    assert.equal(delivered[1].type, "thankyou");
    assert.equal(pollTimers().length, 1, "final status: polling continues");

    // No visibility / focus / pageshow wake-up poll: nothing is scheduled by those events.
    assert.equal(timers.size, 1, "only the regular poll timer");

    // After Cancel, a later manager change still reaches the page (booking_cancelled → allocated
    // → occupied → operation_closed), each announced once.
    Poll.stop();
    server.clear();
    pageStatus.clear();
    delivered.length = 0;
    setRow(70, "allocated", 30);
    Poll.track(statusData(70), 70);
    setRow(70, "booking_cancelled", 2);
    await tickOnce();
    assert.equal(delivered.length, 1, "cancel announced");
    await tickOnce();
    assert.equal(delivered.length, 1, "cancel not repeated");
    setRow(70, "allocated", 3);
    await tickOnce();
    assert.equal(delivered.length, 2, "re-allocation after cancel announced");
    assert.equal(delivered[1].status, "allocated");
    setRow(70, "occupied", 2);
    await tickOnce();
    setRow(70, "operation_closed", 2);
    await tickOnce();
    assert.deepEqual(delivered.map((d) => d.status), ["booking_cancelled", "allocated", "occupied", "operation_closed"]);
    assert.equal(pollTimers().length, 1, "still polling after close");

    // A delivery handler that throws never breaks polling.
    Poll.stop();
    Poll.init({ deliver: () => { throw new Error("boom"); }, pageStatusOf: () => "" });
    server.clear();
    setRow(90, "waiting");
    Poll.track(statusData(90), 90);
    setRow(90, "allocated", 1);
    const origWarn = console.warn; console.warn = () => {};
    await tickOnce();
    console.warn = origWarn;
    assert.equal(pollTimers().length, 1, "still polling after a handler error");
    Poll.stop();
    assert.equal(pollTimers().length, 0);
    console.log(`[${base}] ok`);
} else {
    // Other flavours: completely inert.
    Poll.init({ deliver: (p) => delivered.push(p), pageStatusOf: () => "" });
    setRow(41, "waiting");
    Poll.track(statusData(41), 41);
    Poll.notePushStatus({ type: "dinestatus", booking_id: 41, status: "allocated" });
    assert.equal(Poll.consumePollDelivery({ type: "dinestatus", booking_id: 41, status: "allocated" }), false);
    assert.equal(pollTimers().length, 0, "no polling outside Dine Flash");
    assert.equal(requests.length, 0, "no requests outside Dine Flash");
    assert.equal(delivered.length, 0);
    console.log(`[${base}] ok`);
}
process.exit(0);
