// Hospital Flash background status poll (hospitalStatusPollService.js), browser simulated.
// Run: node hospitalStatusPoll.harness.mjs
// (re-spawns itself once per flavour because the service reads window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLAVOURS = ["/hospital_flash/", "/dine_flash/", "/dine_flash_buffet/", "/food_flash/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("hospitalStatusPoll.harness: all assertions passed");
    process.exit(0);
}

const base = process.argv[2];
const isHospital = base === "/hospital_flash/";

// ---------- browser mocks ----------
const document = { visibilityState: "hidden" };
globalThis.document = document;
globalThis.window = { BASE: base, PROJECT_NAME: base.replace(/\//g, ""), location: { pathname: `${base}home/`, search: "" } };

// Controllable timers: the poll schedules with setTimeout; tests fire them explicitly
// (Android Doze may defer timers, so nothing here assumes they run on time).
const timers = new Map();
let timerSeq = 0;
globalThis.setTimeout = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; };
globalThis.clearTimeout = (id) => { timers.delete(id); };
const pollTimers = () => [...timers.entries()].filter(([, t]) => t.ms >= 5000 && t.ms <= 60000);

// Server state: rows per order, status + age (seconds since it changed).
const server = new Map();
let networkUp = true;
const requests = [];
const diagSteps = [];
globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("hospital_flash_client_diag")) { diagSteps.push(JSON.parse(opts.body)); return { ok: true }; }
    requests.push(u);
    if (!networkUp) throw new TypeError("Failed to fetch");
    const params = new URL(u, "https://x").searchParams;
    const rows = [...server.values()].filter((r) =>
        params.get("registration_batch_id") ? r.batch === params.get("registration_batch_id") : String(r.booking_id) === params.get("booking_id"));
    return {
        ok: true,
        json: async () => ({
            found: rows.length > 0,
            departments: rows.map((r) => ({
                booking_id: r.booking_id,
                status: r.status,
                status_age_seconds: r.age,
                payload: { type: "hospitalstatus", status: r.status, booking_id: r.booking_id, vendor_id: 5001, utility_name: r.dept, project: "hospital_flash" },
            })),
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

const { default: Poll } = await import(pathToFileURL(path.join(HERE, "../hospitalStatusPollService.js")).href);

const delivered = [];
const pageStatus = new Map(); // booking_id -> status the page knows (HospitalBackgroundAudio visits)
const setRow = (booking_id, status, age = 3, dept = "Lab") => server.set(booking_id, { booking_id, status, age, dept, batch: "b1" });
const snapshot = () => ({
    type: "hospitalstatus", vendor_id: 5001, registration_batch_id: "b1",
    departments: [...server.values()].map((r) => ({ booking_id: r.booking_id, status: r.status, utility_name: r.dept })),
});

if (isHospital) {
    // Not initialised (no service-worker handler on this page): never polls.
    setRow(41, "waiting");
    Poll.track(snapshot());
    assert.equal(pollTimers().length, 0, "no handler → no polling");

    Poll.init({
        deliver: (payload) => delivered.push(payload),
        pageStatusOf: (payload) => pageStatus.get(payload.booking_id) || "",
    });

    // Multi-department registration: Lab + X-Ray, both waiting. Tracking seeds silently.
    setRow(41, "waiting", 30, "Lab");
    setRow(42, "waiting", 30, "X-Ray");
    Poll.track(snapshot());
    assert.equal(Poll.isPolling(), true);
    assert.equal(await tickOnce(), 5000, "hidden page polls every 5 s");
    assert.equal(delivered.length, 0, "unchanged statuses never announce");
    assert.ok(requests.at(-1).includes("registration_batch_id=b1") && requests.at(-1).includes("vendor_id=5001"));
    assert.equal(requests.filter((u) => u.includes("hospital-live-status")).length, 1, "one request per batch");

    // Fresh "called" for Lab (push held by Android): announced once, through the page handler.
    setRow(41, "called", 4, "Lab");
    await tickOnce();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].booking_id, 41);
    assert.equal(delivered[0].status, "called");
    assert.equal(delivered[0].delivery_source, "poll");
    assert.equal(steps("HOSPITAL_POLL_STATUS_CHANGE").length, 1);
    await tickOnce();
    assert.equal(delivered.length, 1, "same status never announced twice");

    // Push arrives first for X-Ray (page knows it) → poll skips it.
    setRow(42, "called", 2, "X-Ray");
    pageStatus.set(42, "called");
    await tickOnce();
    assert.equal(delivered.length, 1, "already delivered by push");

    // notePushStatus: the push handler marks a status known before the poll sees it.
    Poll.notePushStatus({ type: "hospitalstatus", vendor_id: 5001, booking_id: 42, status: "completed" });
    setRow(42, "completed", 1, "X-Ray");
    await tickOnce();
    assert.equal(delivered.length, 1, "push-noted status not announced by poll");

    // Stale change (timer deferred by Doze for minutes): never replayed, only remembered.
    setRow(41, "completed", 600, "Lab");
    document.visibilityState = "visible";
    const t = await tickOnce();
    assert.equal(delivered.length, 1, "stale change skipped");
    assert.equal(steps("HOSPITAL_POLL_STALE_SKIPPED").length, 1);
    // Every visit ended → polling stops.
    assert.equal(pollTimers().length, 0, "polling stops when all visits ended");
    assert.equal(t, 5000, "that tick was scheduled while hidden");

    // New single visit (no batch): visible interval 15 s; non-announced statuses silent.
    Poll.stop();
    server.clear();
    server.set(77, { booking_id: 77, status: "registered", age: 3, dept: "Dental", batch: null });
    Poll.track({ type: "hospitalstatus", vendor_id: 5001, booking_id: 77, status: "registered", utility_name: "Dental" });
    server.get(77).status = "waiting";
    assert.equal(await tickOnce(), 15000, "visible page polls every 15 s");
    assert.ok(requests.at(-1).includes("booking_id=77"));
    assert.equal(delivered.length, 1, "registered → waiting is not a pushed status: silent");

    // Network interruption: back-off, one failure diag, then recovery announces a fresh change.
    networkUp = false;
    document.visibilityState = "hidden";
    await tickOnce();
    const failedDelays = [];
    for (let i = 0; i < 6; i++) failedDelays.push(await tickOnce());
    assert.deepEqual(failedDelays, [10000, 20000, 40000, 60000, 60000, 60000], "exponential back-off, capped at 60 s");
    assert.equal(steps("HOSPITAL_POLL_FAILED").length, 1, "one failure breadcrumb per outage");
    networkUp = true;
    server.get(77).status = "called";
    server.get(77).age = 5;
    await tickOnce();
    assert.equal(delivered.length, 2, "recovered: fresh call announced");
    assert.equal(delivered[1].booking_id, 77);
    assert.equal(await tickOnce(), 5000, "interval back to normal after recovery");

    // Unknown age (no history) is treated as stale.
    server.get(77).status = "cancelled";
    server.get(77).age = null;
    await tickOnce();
    assert.equal(delivered.length, 2, "unknown age never announced");
    assert.equal(pollTimers().length, 0);

    // A delivery handler that throws never breaks polling.
    Poll.stop();
    Poll.init({ deliver: () => { throw new Error("boom"); }, pageStatusOf: () => "" });
    server.clear();
    setRow(90, "waiting");
    Poll.track(snapshot());
    setRow(90, "called", 1);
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
    Poll.track(snapshot());
    Poll.notePushStatus({ type: "hospitalstatus", vendor_id: 5001, booking_id: 41, status: "called" });
    assert.equal(pollTimers().length, 0, "no polling outside Hospital");
    assert.equal(requests.length, 0, "no requests outside Hospital");
    assert.equal(delivered.length, 0);
    console.log(`[${base}] ok`);
}
process.exit(0);
