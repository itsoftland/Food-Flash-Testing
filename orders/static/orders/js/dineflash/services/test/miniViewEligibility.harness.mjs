// Dine Flash Mini View eligibility: no booking-status restriction on any open / reopen path,
// last-updated booking wins, status shown as received, end-of-booking cleanup documented.
// Fakes a PiP-capable Android Chrome.
//
// Dine Flash wire statuses (core/config/status_choices.py): allocate → "allocated",
// occupied → "occupied", cancel → "booking_cancelled", close → "operation_closed"
// (pushed with type "thankyou").
// Run: node miniViewEligibility.harness.mjs
// (re-spawns itself once per flavour because the services read window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICES = path.resolve(HERE, "..");
const FLAVOURS = ["/dine_flash/", "/dine_flash_buffet/", "/food_flash/", "/hospital_flash/", "/cms/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
    }
    console.log("miniViewEligibility.harness: all assertions passed");
    process.exit(0);
}

const base = process.argv[2];
const isDineFlash = base === "/dine_flash/";

// ── Minimal browser fakes ──
class FakeTarget {
    constructor() { this.listeners = {}; }
    addEventListener(t, fn, opts) { (this.listeners[t] ||= []).push({ fn, once: Boolean(opts?.once) }); }
    removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((l) => l.fn !== fn); }
    dispatch(t, ev = { type: t }) {
        const ls = this.listeners[t] || [];
        this.listeners[t] = ls.filter((l) => !l.once);
        ls.forEach((l) => l.fn(ev));
    }
}
const pipRequests = [];
class FakeEl extends FakeTarget {
    constructor(tag) {
        super();
        this.tagName = tag; this.children = []; this.style = {}; this.attrs = {}; this.id = ""; this.className = "";
        const set = new Set();
        this.classList = { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: (c) => set.has(c), add: (c) => set.add(c), remove: (c) => set.delete(c) };
        this.innerHTML = ""; this.textContent = ""; this.hidden = false; this.parentNode = null;
        if (tag === "canvas") {
            this.getContext = () => new Proxy({}, { get: (_, k) => (k === "measureText" ? () => ({ width: 10 }) : k === "createLinearGradient" ? () => ({ addColorStop() {} }) : () => {}), set: () => true });
            this.captureStream = () => ({});
        }
        if (tag === "video") {
            this.readyState = 1; this.paused = true; this.srcObject = null;
            this.play = () => { this.paused = false; return Promise.resolve(); };
            this.pause = () => { this.paused = true; };
            this.requestPictureInPicture = () => {
                pipRequests.push(Date.now());
                document.pictureInPictureElement = this;
                this.dispatch("enterpictureinpicture");
                return Promise.resolve({});
            };
        }
    }
    setAttribute(k, v) { this.attrs[k] = v; }
    appendChild(c) { this.children.push(c); c.parentNode = this; if (c.id) ids[c.id] = c; return c; }
    insertBefore(c) { return this.appendChild(c); }
    contains(c) { return this.children.includes(c) || this.children.some((x) => x.contains?.(c)); }
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 0 }; }
    closest() { return null; }
    set innerHTML(v) { this._html = v; if (/df-push-readiness-text/.test(v)) { const t = new FakeEl("span"); t.id = "df-push-readiness-text"; ids[t.id] = t; } }
    get innerHTML() { return this._html; }
}
const ids = {};
const winListeners = {};
globalThis.window = globalThis;
globalThis.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
globalThis.dispatchEvent = (ev) => { (winListeners[ev.type] || []).forEach((fn) => fn(ev)); return true; };
globalThis.CustomEvent ||= class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
globalThis.BASE = base;
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/131" } });
globalThis.Notification = { permission: "granted", requestPermission: async () => "granted" };
globalThis.HTMLCanvasElement = class { }; HTMLCanvasElement.prototype.captureStream = () => ({});
globalThis.HTMLVideoElement = class { }; HTMLVideoElement.prototype.requestPictureInPicture = () => {};
const body = new FakeEl("body"); const head = new FakeEl("head");
const chat = new FakeEl("div"); chat.id = "chat-container"; body.appendChild(chat);
const doc = new FakeTarget();
globalThis.document = Object.assign(doc, {
    visibilityState: "visible",
    body, head,
    pictureInPictureEnabled: true,
    pictureInPictureElement: null,
    createElement: (t) => new FakeEl(t),
    getElementById: (id) => ids[id] || null,
    exitPictureInPicture() {
        const v = this.pictureInPictureElement;
        this.pictureInPictureElement = null;
        v?.dispatch("leavepictureinpicture");
        return Promise.resolve();
    },
});
globalThis.matchMedia = () => ({ matches: false });
const diagSteps = [];
globalThis.fetch = async (url, opts) => {
    if (String(url).includes("dine_flash_client_diag")) diagSteps.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({}) };
};
console.warn = () => {};
globalThis.PROJECT_NAME = isDineFlash ? "dine_flash" : base.replace(/\//g, "");
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.location = { origin: "https://x.test", pathname: base, href: `https://x.test${base}`, search: "" };

// The end-of-booking cleanup timer (closeMiniViewLater, 5 s) is held here and fired explicitly.
const CLEANUP_MS = 5000;
const cleanupTimers = [];
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms === CLEANUP_MS) { cleanupTimers.push(fn); return `cleanup-${cleanupTimers.length}`; }
    return realSetTimeout(fn, ms, ...rest);
};
const realClearTimeout = globalThis.clearTimeout;
globalThis.clearTimeout = (id) => {
    if (typeof id === "string" && id.startsWith("cleanup-")) { cleanupTimers[Number(id.slice(8)) - 1] = null; return; }
    realClearTimeout(id);
};
const pendingCleanups = () => cleanupTimers.filter(Boolean).length;
const runCleanups = () => { const due = cleanupTimers.splice(0).filter(Boolean); due.forEach((fn) => fn()); return due.length; };

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => realSetTimeout(r, 0)); };
const setVisibility = (v) => { document.visibilityState = v; document.dispatch("visibilitychange"); };
const diagOf = (step) => diagSteps.filter((d) => d.step === step);

const { default: alertUi } = await import(pathToFileURL(`${SERVICES}/backgroundAlertUiService.js`).href);
const { DineFlashMiniViewService: miniView } = await import(pathToFileURL(`${SERVICES}/miniViewService.js`).href + "?v=20261221_3");
const { ChatTemplateService } = await import(pathToFileURL(`${SERVICES}/../../services/chatTemplateService.js`).href + "?v=20261221_1");

let activeBooking = true; // audio service's "has a non-final booking" (readiness bar / close-later only)
const fakeAudio = {
    hasWaitingBooking: () => activeBooking,
    isPlaying: () => true,
    isAlertPlaying: () => false,
    setRepeatHandler() {},
    startFromGesture() {},
};
alertUi.init({ audio: fakeAudio, showPopup: async () => true });

/** User closes the floating window (Android ✕): counts as a dismissal. */
const userClosesPip = async () => { await document.exitPictureInPicture(); await flush(); };
/** Page code closes the floating window (closeMiniViewLater path): not a dismissal. */
const pageClosesPip = async () => { await miniView.close(); miniView.hideInline(); await flush(); };
const chipFor = (status) => ChatTemplateService.build({ type: "dinestatus", booking_id: 9, booking_no: "C-9", status, alias_name: "Central" });

if (!isDineFlash) {
    // Other flavours: every entry point is a no-op — nothing opens, nothing is tracked.
    alertUi.onBookingTracked({ booking_id: 1, booking_no: "X-1", status: "allocated" }, 1);
    alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 1, booking_no: "X-1", status: "occupied" });
    setVisibility("hidden"); setVisibility("visible");
    dispatchEvent(new CustomEvent("df:auto-pip-request"));
    await flush();
    assert.equal(pipRequests.length, 0, `${base}: no Mini View`);
    assert.equal(miniView.hasBooking(), false, `${base}: no booking tracked`);
    assert.equal(diagSteps.length, 0, `${base}: no Dine Flash diagnostics`);
    assert.ok(!chipFor("allocated").includes("df-mini-view-chip"), `${base}: no Mini View chip`);
    process.exit(0);
}

// ── 0. No tracked booking yet: nothing opens (having a booking is the only gate left) ──
setVisibility("hidden");
dispatchEvent(new CustomEvent("df:auto-pip-request"));
setVisibility("visible");
await flush();
assert.equal(pipRequests.length, 0, "no booking → no Mini View");
assert.equal(miniView.isInlineVisible(), false);
assert.equal(diagOf("MINI_VIEW_AUTO_PIP_EVENT").at(-1).reason, "no_booking");

/**
 * Every Mini View open / reopen path for one status update (status push moves the Mini View
 * to that booking). The status itself must come through unchanged.
 */
async function assertEligible(status, { type = "dinestatus", bookingId, bookingNo }) {
    const label = `[${type}/${status}]`;
    await pageClosesPip();
    activeBooking = true; // cleanup timers from final statuses stay no-ops in this section
    alertUi.onPushStatusUpdate({ type, booking_id: bookingId, booking_no: bookingNo, status });
    runCleanups();
    const expected = type === "thankyou" ? "operation_closed" : status;
    assert.equal(miniView.getState().bookingNo, bookingNo, `${label} Mini View follows the update`);
    assert.equal(miniView.getState().status, expected, `${label} status shown as received`);

    // Leaving the page: floating Mini View.
    let n = pipRequests.length;
    setVisibility("hidden"); await flush();
    assert.equal(pipRequests.length, n + 1, `${label} hidden page opens Mini View`);
    assert.equal(diagOf("MINI_VIEW_HIDDEN_VIS").at(-1).outcome, "open_requested");

    // Back on screen with the window closed: in-page card, first tap floats it.
    await pageClosesPip();
    setVisibility("visible"); await flush();
    assert.equal(miniView.isInlineVisible(), true, `${label} in-page card on return`);
    n = pipRequests.length;
    document.dispatch("pointerdown", { type: "pointerdown", target: new FakeEl("div") });
    await flush();
    assert.equal(pipRequests.length, n + 1, `${label} first tap reopens Mini View`);
    assert.equal(miniView.isInlineVisible(), false, `${label} only one Mini View`);

    // Chrome auto-PiP when not dismissed.
    await pageClosesPip();
    assert.equal(miniView.wasDismissed(), false);
    n = pipRequests.length;
    dispatchEvent(new CustomEvent("df:auto-pip-request")); await flush();
    assert.equal(pipRequests.length, n + 1, `${label} auto-PiP opens Mini View`);
    assert.equal(diagOf("MINI_VIEW_AUTO_PIP_EVENT").at(-1).outcome, "open_requested");

    // Mini View chip on that status's chat card.
    assert.equal((chipFor(status).match(/df-mini-view-chip/g) || []).length, 1, `${label} chat card has the Mini View chip`);
    assert.equal(chipFor(status).includes("df-waiting-hint-text"), status === "waiting", `${label} waiting hint only when waiting`);
    assert.equal(miniView.getState().status, expected, `${label} status unchanged by the Mini View paths`);
}

// ── 1. Booking tracked while already allocated (page reload): opens straight away ──
alertUi.onBookingTracked({ booking_id: 1, booking_no: "VIP-1", status: "allocated", utility_name: "Hall A", table_number: "7" }, 1);
await flush();
assert.equal(pipRequests.length, 1, "allocated booking tracked → Mini View opened");
assert.equal(miniView.getState().status, "allocated");
assert.equal(miniView.getState().tableNo, "7");

// Same for a status the client has never heard of.
await pageClosesPip();
alertUi.onBookingTracked({ booking_id: 3, booking_no: "N-3", status: "table_on_hold" }, 3);
await flush();
assert.equal(pipRequests.length, 2, "unknown status tracked → Mini View opened");
assert.equal(miniView.getState().status, "table_on_hold");

// ── 2. Actual Dine Flash statuses: allocate, occupied, cancel, close ──
await assertEligible("allocated", { bookingId: 1, bookingNo: "VIP-1" });
await assertEligible("occupied", { bookingId: 1, bookingNo: "VIP-1" });
await assertEligible("booking_cancelled", { bookingId: 1, bookingNo: "VIP-1" });
await assertEligible("operation_closed", { type: "thankyou", bookingId: 1, bookingNo: "VIP-1" });
await assertEligible("waiting", { bookingId: 2, bookingNo: "T-2" });

// ── 3. Statuses outside any predefined list: eligibility does not depend on one ──
for (const status of ["table_on_hold", "allocate", "cancel", "close", "SOME_NEW_STATUS"]) {
    await assertEligible(status, { bookingId: 3, bookingNo: "N-3" });
}

// ── 4. Already open: status changes refresh content, never close / reopen the window ──
await pageClosesPip();
await miniView.open(null, { silent: true });
let n = pipRequests.length;
for (const status of ["waiting", "allocated", "occupied", "table_on_hold"]) {
    alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 1, booking_no: "VIP-1", status });
    assert.equal(miniView.getState().status, status);
}
await flush();
assert.equal(pipRequests.length, n, "no reopen on status change");
assert.equal(miniView.isActive(), true);

// ── 5. Last-updated booking wins (unchanged) ──
alertUi.onBookingTracked({ booking_id: 2, booking_no: "T-2", status: "waiting" }, 2);
assert.equal(miniView.getState().bookingNo, "T-2", "latest tracked booking shown");
alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 1, booking_no: "VIP-1", status: "allocated" });
assert.equal(miniView.getState().bookingNo, "VIP-1", "status update moves Mini View to that booking");
alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 2, booking_no: "T-2", status: "occupied" });
assert.equal(miniView.getState().bookingNo, "T-2");
assert.equal(miniView.getState().status, "occupied");
alertUi.onPushStatusUpdate({ type: "dine_manager", booking_id: 1, booking_no: "VIP-1", status: "allocated", message: "hi" });
assert.equal(miniView.getState().bookingNo, "T-2", "message for another booking does not switch");
assert.equal(miniView.getState().status, "occupied", "message does not change the status");
await flush();
assert.equal(pipRequests.length, n, "switching bookings never reopens the window");
runCleanups();

// ── 6. End of booking (cancel / close): existing 5 s cleanup, then what happens next ──
// CURRENT BEHAVIOUR, documented here (not changed):
//   • A final status (booking_cancelled, or type "thankyou" / operation_closed) shows on the
//     Mini View and schedules one 5 s cleanup.
//   • After 5 s: if no booking on the page is still active, the window and in-page card close
//     (page close — not a customer dismissal). If another booking is active, nothing closes and
//     the ended booking stays on the Mini View until the next status update (last update wins).
//   • After the cleanup closed it, the Mini View CAN reopen: leaving the page opens the floating
//     window again (showing the final status), returning shows the in-page card, and Chrome
//     auto-PiP opens it too — there is no status gate any more.
//   • Only the backend's final statuses trigger the cleanup; any other value (including literal
//     "cancel" / "close") is treated like an active status.
//   • A booking tracked when already final (page reload) does not open straight away
//     (onBookingTracked schedules the cleanup instead); the page-hidden path still opens it.
for (const end of [
    { type: "dinestatus", status: "booking_cancelled", shown: "booking_cancelled" },
    { type: "thankyou", status: "operation_closed", shown: "operation_closed" },
]) {
    const label = `[end ${end.status}]`;
    await pageClosesPip();
    runCleanups();
    alertUi.onBookingTracked({ booking_id: 5, booking_no: "E-5", status: "allocated" }, 5);
    await flush();
    assert.equal(miniView.isActive(), true, `${label} open while allocated`);

    // Final status, no other active booking.
    activeBooking = false;
    alertUi.onPushStatusUpdate({ type: end.type, booking_id: 5, booking_no: "E-5", status: end.status });
    await flush();
    assert.equal(miniView.getState().status, end.shown, `${label} final status shown`);
    assert.equal(miniView.isActive(), true, `${label} still open before the 5 s cleanup`);
    assert.equal(pendingCleanups(), 1, `${label} one 5 s cleanup scheduled`);

    runCleanups(); await flush();
    assert.equal(miniView.isActive(), false, `${label} window closed by the 5 s cleanup`);
    assert.equal(miniView.isInlineVisible(), false, `${label} card hidden by the 5 s cleanup`);
    assert.equal(miniView.wasDismissed(), false, `${label} cleanup is not a customer dismissal`);
    assert.equal(miniView.getState().status, end.shown, `${label} booking state kept`);

    // Customer leaves the page afterwards: the Mini View reopens with the final status.
    n = pipRequests.length;
    setVisibility("hidden"); await flush();
    assert.equal(pipRequests.length, n + 1, `${label} Mini View reopens when the page is left after the cleanup`);
    assert.equal(miniView.getState().status, end.shown);
    assert.equal(pendingCleanups(), 0, `${label} no new cleanup is scheduled by reopening`);
    // …and back on screen (window closed meanwhile): in-page card again.
    await pageClosesPip();
    setVisibility("visible"); await flush();
    assert.equal(miniView.isInlineVisible(), true, `${label} in-page card shown again on return`);
    // …and Chrome auto-PiP.
    miniView.hideInline();
    n = pipRequests.length;
    dispatchEvent(new CustomEvent("df:auto-pip-request")); await flush();
    assert.equal(pipRequests.length, n + 1, `${label} auto-PiP reopens it`);
}

// Final status while another booking is still active: the cleanup leaves the Mini View open.
await pageClosesPip();
runCleanups();
alertUi.onBookingTracked({ booking_id: 6, booking_no: "W-6", status: "waiting" }, 6);
alertUi.onBookingTracked({ booking_id: 7, booking_no: "E-7", status: "allocated" }, 7);
await flush();
activeBooking = true; // W-6 still waiting
alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 7, booking_no: "E-7", status: "booking_cancelled" });
runCleanups(); await flush();
assert.equal(miniView.isActive(), true, "another active booking: cleanup does not close");
assert.equal(miniView.getState().bookingNo, "E-7", "ended booking stays shown until the next update");
assert.equal(miniView.getState().status, "booking_cancelled");
alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 6, booking_no: "W-6", status: "allocated" });
assert.equal(miniView.getState().bookingNo, "W-6", "next status update moves it on");

// Literal "cancel" / "close" are not backend final statuses: no cleanup is scheduled.
for (const status of ["cancel", "close"]) {
    alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 6, booking_no: "W-6", status });
    assert.equal(pendingCleanups(), 0, `[${status}] no end-of-booking cleanup`);
    assert.equal(miniView.getState().status, status);
}

// Booking tracked when already final (reload): not opened straight away, cleanup scheduled;
// leaving the page still opens it.
await pageClosesPip();
runCleanups();
activeBooking = false;
n = pipRequests.length;
alertUi.onBookingTracked({ booking_id: 8, booking_no: "R-8", status: "operation_closed" }, 8);
await flush();
assert.equal(pipRequests.length, n, "already-final booking on tracking: no immediate open");
assert.equal(pendingCleanups(), 1, "already-final booking on tracking: 5 s cleanup scheduled");
runCleanups();
setVisibility("hidden"); await flush();
assert.equal(pipRequests.length, n + 1, "already-final booking: leaving the page opens Mini View");
setVisibility("visible"); await flush();

// Diagnostics: existing fields intact, removed skip reason never reported.
assert.match(diagOf("MINI_VIEW_HIDDEN_VIS").at(-1).branch, /^vis=hidden\|st=operation_closed\|has=1\|wait=0\|sup=1\|act=[01]\|dismissed=0$/); // act: fake PiP enters synchronously
assert.ok(!diagSteps.some((d) => d.reason === "dismissed_not_waiting"));

// ── 7. Explicit user dismissal (✕) respected on automatic paths, restored on new booking/status ──
for (const status of ["allocated", "occupied", "table_on_hold"]) {
    const label = `[dismiss ${status}]`;
    await pageClosesPip();
    alertUi.onBookingTracked({ booking_id: 20, booking_no: "D-20", status }, 20);
    await flush();
    assert.equal(miniView.isActive(), true, `${label} open before dismissal`);

    // Customer closes PiP using ✕.
    await userClosesPip();
    assert.equal(miniView.wasDismissed(), true, `${label} marked dismissed`);

    // Visibility transitions, tap-reopen, and auto-PiP do NOT reopen.
    n = pipRequests.length;
    setVisibility("hidden"); await flush();
    assert.equal(pipRequests.length, n, `${label} hidden page respects dismissal`);
    assert.equal(diagOf("MINI_VIEW_HIDDEN_VIS").at(-1).outcome, "skipped");
    assert.equal(diagOf("MINI_VIEW_HIDDEN_VIS").at(-1).reason, "dismissed");

    dispatchEvent(new CustomEvent("df:auto-pip-request")); await flush();
    assert.equal(pipRequests.length, n, `${label} auto-PiP respects dismissal`);
    assert.equal(diagOf("MINI_VIEW_AUTO_PIP_EVENT").at(-1).outcome, "skipped");
    assert.equal(diagOf("MINI_VIEW_AUTO_PIP_EVENT").at(-1).reason, "dismissed");

    setVisibility("visible"); await flush();
    assert.equal(miniView.isInlineVisible(), false, `${label} return to page does not show inline card`);
    document.dispatch("pointerdown", { type: "pointerdown", target: new FakeEl("div") });
    await flush();
    assert.equal(pipRequests.length, n, `${label} tap on page does not reopen`);

    // Duplicate push or chat message does NOT clear dismissal.
    alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 20, booking_no: "D-20", status });
    alertUi.onPushStatusUpdate({ type: "dine_manager", booking_id: 20, booking_no: "D-20", status, message: "hello" });
    assert.equal(miniView.wasDismissed(), true, `${label} duplicate/message keeps dismissal`);
    setVisibility("hidden"); await flush();
    assert.equal(pipRequests.length, n, `${label} still dismissed after duplicate/message`);
    setVisibility("visible"); await flush();
}

// Normal user-initiated opening still works while dismissed (chip toggle → inline card → tap to open).
assert.equal(miniView.wasDismissed(), true);
await miniView.toggle();
assert.equal(miniView.isInlineVisible(), true, "chip toggle shows inline card even when dismissed");
n = pipRequests.length;
const openedByUser = await miniView.open();
assert.equal(openedByUser, true, "user-initiated open succeeds while dismissed");
assert.equal(pipRequests.length, n + 1);
assert.equal(miniView.wasDismissed(), false, "user-initiated open clears dismissal");

// Legitimate new status event restores eligibility.
await userClosesPip();
assert.equal(miniView.wasDismissed(), true);
alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 20, booking_no: "D-20", status: "allocated" });
assert.equal(miniView.wasDismissed(), false, "new status clears dismissal");
n = pipRequests.length;
setVisibility("hidden"); await flush();
assert.equal(pipRequests.length, n + 1, "eligible again on visibility hidden after new status");
await pageClosesPip();

// Genuinely new booking restores eligibility even with the same status.
await miniView.open(null, { silent: true });
await userClosesPip();
assert.equal(miniView.wasDismissed(), true);
alertUi.onPushStatusUpdate({ type: "dinestatus", booking_id: 21, booking_no: "D-21", status: "allocated" });
assert.equal(miniView.wasDismissed(), false, "new booking clears dismissal");
assert.equal(miniView.getState().bookingNo, "D-21");
n = pipRequests.length;
dispatchEvent(new CustomEvent("df:auto-pip-request")); await flush();
assert.equal(pipRequests.length, n + 1, "eligible again for auto-PiP on new booking");

console.log(`[${base}] ok`);
process.exit(0);
