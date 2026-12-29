// Hospital Flash Mini View: the shared Mini View (dineflash/services/miniViewService.js)
// driven by the real Hospital audio service + Hospital alert UI, in the order scripts.js calls
// them (audio service first, then the alert UI). Fakes a PiP-capable Android Chrome.
//
// Hospital department visit statuses: registered / waiting / called / completed / cancelled.
// The floating window must only open from a tap (card, first tap after return) or Chrome's
// automatic picture-in-picture action — never by itself after registration or on hide.
// Run: node hospitalMiniView.harness.mjs
// (re-spawns itself once per flavour because the services read window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS_ROOT = path.resolve(HERE, "../../..");
const FLAVOURS = ["/hospital_flash/", "/dine_flash/", "/dine_flash_buffet/", "/food_flash/", "/airline_flash/", "/cms/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("hospitalMiniView.harness: all assertions passed");
    process.exit(0);
}

const base = process.argv[2];
const isHospital = base === "/hospital_flash/";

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
const ids = {};
const pipRequests = [];
class FakeEl extends FakeTarget {
    constructor(tag) {
        super();
        this.tagName = tag; this.children = []; this.style = {}; this.attrs = {}; this.id = ""; this.className = "";
        const set = new Set();
        this.classList = { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: (c) => set.has(c), add: (...c) => c.forEach((x) => set.add(x)), remove: (...c) => c.forEach((x) => set.delete(x)) };
        this._html = ""; this.textContent = ""; this.hidden = false; this.parentNode = null;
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
    set innerHTML(v) {
        this._html = v;
        for (const id of ["hf-push-readiness-text", "hf-mini-view-chip"]) {
            if (v.includes(`id="${id}"`)) { const t = new FakeEl(id.endsWith("chip") ? "button" : "span"); t.id = id; t.hidden = /hidden>/.test(v); ids[id] = t; }
        }
    }
    get innerHTML() { return this._html; }
}

globalThis.window = globalThis;
const winListeners = {};
globalThis.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = (ev) => { (winListeners[ev.type] || []).forEach((fn) => fn(ev)); return true; };
globalThis.CustomEvent ||= class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
globalThis.BASE = base;
globalThis.PROJECT_NAME = base.replace(/\//g, "");
globalThis.PROJECT_DISPLAY_NAME = "Test";
const media = { metadata: null, playbackState: "none", handlers: {}, setActionHandler(a, h) { this.handlers[a] = h; } };
Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
        userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/131",
        mediaSession: media,
        wakeLock: { request: () => Promise.resolve({ release() {}, addEventListener() {} }) },
    },
});
globalThis.Notification = { permission: "granted", requestPermission: async () => "granted" };
globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
const audioPlays = [];
globalThis.Audio = class extends FakeTarget {
    constructor(src) { super(); this.src = src || ""; this.paused = true; this.loop = false; this.volume = 1; this.currentTime = 0; this.duration = 0.8; }
    play() { this.paused = false; audioPlays.push(this.src); return Promise.resolve(); }
    pause() { this.paused = true; }
    load() {}
    removeAttribute(a) { if (a === "src") this.src = ""; }
};
globalThis.AudioContext = class {
    constructor() { this.destination = {}; this.currentTime = 10; }
    get state() { return "running"; }
    resume() { return Promise.resolve(); }
    createOscillator() { return { frequency: {}, connect() {}, disconnect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    decodeAudioData(_buf, ok) { const b = { duration: 0.8 }; ok && ok(b); return Promise.resolve(b); }
    createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} }; }
};
globalThis.speechSynthesis = { getVoices: () => [], speaking: false, pending: false, cancel() {}, speak() {} };
globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
const body = new FakeEl("body"); const head = new FakeEl("head");
const chat = new FakeEl("div"); chat.id = "chat-container"; body.appendChild(chat);
const doc = new FakeTarget();
globalThis.document = Object.assign(doc, {
    visibilityState: "visible",
    readyState: "complete",
    body, head,
    pictureInPictureEnabled: true,
    pictureInPictureElement: null,
    createElement: (t) => new FakeEl(t),
    getElementById: (id) => ids[id] || null,
    querySelector: () => null,
    exitPictureInPicture() {
        const v = this.pictureInPictureElement;
        this.pictureInPictureElement = null;
        v?.dispatch("leavepictureinpicture");
        return Promise.resolve();
    },
});
globalThis.matchMedia = () => ({ matches: false });
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.location = { origin: "https://x.test", pathname: `${base}home/`, href: `https://x.test${base}home/`, search: "" };
const hospitalDiag = [];
const otherDiag = [];
globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("hospital_flash_client_diag")) hospitalDiag.push(JSON.parse(opts.body));
    else if (u.includes("client_diag")) otherDiag.push(u);
    if (u.includes("/api/hospital-calling-settings/")) return { ok: true, json: async () => ({ source: "builtin", version: "", calling_settings: {} }) };
    return { ok: false, status: 404, json: async () => ({}) };
};
console.warn = () => {}; console.info = () => {};
const origLog = console.log;

// The Mini View end-of-visit timer (5 s) is held and fired explicitly; long audio timers
// (repeat cycles, cleanup) are held and never fired here.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const held = new Map();
let heldSeq = 0;
globalThis.setTimeout = (fn, ms, ...rest) => {
    const stack = new Error().stack || "";
    if (stack.includes("closeMiniViewLater") || ms >= 60000) {
        const id = `held-${++heldSeq}`;
        held.set(id, { fn, mini: stack.includes("closeMiniViewLater") });
        return id;
    }
    return realSetTimeout(fn, ms, ...rest);
};
globalThis.clearTimeout = (id) => {
    if (typeof id === "string" && held.has(id)) { held.delete(id); return; }
    realClearTimeout(id);
};
const pendingCleanups = () => [...held.values()].filter((t) => t.mini).length;
const runCleanups = () => {
    const due = [...held].filter(([, t]) => t.mini);
    due.forEach(([id, t]) => { held.delete(id); t.fn(); });
    return due.length;
};

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => realSetTimeout(r, 0)); };
const setVisibility = async (v) => { document.visibilityState = v; document.dispatch("visibilitychange"); await flush(); };

const { default: audioSvc } = await import(pathToFileURL(`${JS_ROOT}/hospital/services/hospitalBackgroundAudioService.js`).href + "?v=20261229_2");
const { default: alertUi, HOSPITAL_MINI_VIEW_PROFILE } = await import(pathToFileURL(`${JS_ROOT}/hospital/services/hospitalAlertUiService.js`).href + "?v=20261229_1");
// Dine Flash's own Mini View instance (same shared module, its own import URL).
const { DineFlashMiniViewService: dineMiniView } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/miniViewService.js`).href + "?v=20261221_3");
const miniView = alertUi.miniView;

let popups = 0;
audioSvc.init();
alertUi.init({ audio: audioSvc, showPopup: async () => { popups += 1; return true; } });

const HOSPITAL = { vendor_id: 7001, alias_name: "City Hospital" };
const CARDIO = { booking_id: 501, booking_no: 12, department_name: "Cardiology" };
const ORTHO = { booking_id: 502, booking_no: 34, department_name: "Orthopaedics" };
const CARDIO_KEY = "7001:501:cardiology";
const ORTHO_KEY = "7001:502:orthopaedics";

// Mirrors scripts.js: status check response, then PUSH_STATUS_UPDATE (audio first, alert UI next).
const track = async (data) => {
    const full = { type: "hospitalstatus", ...HOSPITAL, ...data };
    audioSvc.onVisitsTracked(full);
    alertUi.onVisitsTracked(full);
    await flush();
};
let msgSeq = 0;
const push = async (data, { present = false } = {}) => {
    const full = { type: "hospitalstatus", ...HOSPITAL, message_id: ++msgSeq, ...data };
    const locked = audioSvc.onPushStatusUpdate(full);
    alertUi.onPushStatusUpdate(full);
    if (present) await alertUi.presentAlert(full, full.type === "hospital_manager" ? "notification" : "push", locked);
    await flush();
    return full;
};
const userClosesPip = async () => { await document.exitPictureInPicture(); await flush(); };
const pageClosesPip = async () => { await miniView.close(); miniView.hideInline(); await flush(); };
const tapChip = async () => {
    const chip = ids["hf-mini-view-chip"];
    ids["hf-push-readiness-bar"].dispatch("click", { type: "click", target: { closest: (sel) => (sel.includes("hf-mini-view-chip") ? chip : null) } });
    await flush();
};
const tapInlineCard = async () => {
    ids["hf-mini-bar"].dispatch("click", { type: "click", target: { closest: () => null } });
    await flush();
};
const closeInlineCard = async () => {
    ids["hf-mini-bar"].dispatch("click", { type: "click", target: { closest: (sel) => (sel === "button[data-act]" ? { dataset: { act: "close" } } : null) } });
    await flush();
};
// A touch pointerdown is not a user activation on Android; the reopen listens for click.
const touchPage = async () => { document.dispatch("pointerdown", { type: "pointerdown", target: new FakeEl("div") }); await flush(); };
const tapPage = async () => { document.dispatch("click", { type: "click", target: new FakeEl("div") }); await flush(); };

if (!isHospital) {
    // Other flavours: Hospital hooks are no-ops — no Mini View, no bar, no auto-PiP handler.
    await track({ ...CARDIO, status: "waiting" });
    await push({ ...CARDIO, status: "called" });
    await setVisibility("hidden"); await setVisibility("visible");
    dispatchEvent(new CustomEvent("hospital:auto-pip-request"));
    await tapPage();
    assert.equal(pipRequests.length, 0, `${base}: no Mini View`);
    assert.equal(miniView.hasBooking(), false, `${base}: no visit on the Mini View`);
    assert.equal(miniView.isInlineVisible(), false);
    assert.equal(ids["hf-push-readiness-bar"], undefined, `${base}: no Hospital readiness bar`);
    assert.equal(ids["hf-mini-bar"], undefined, `${base}: no Hospital Mini View card`);
    assert.equal(media.handlers.enterpictureinpicture, undefined, `${base}: no Hospital auto-PiP handler`);
    assert.equal(dineMiniView.hasBooking(), false, `${base}: Dine Flash Mini View untouched`);
    assert.equal(hospitalDiag.length, 0, `${base}: no Hospital diagnostics`);
    origLog(`[${base}] ok`);
    process.exit(0);
}

// ── Profile: Hospital wording on the shared Mini View; Dine Flash's instance keeps its own ──
assert.equal(HOSPITAL_MINI_VIEW_PROFILE.inlineId, "hf-mini-bar");
assert.equal(HOSPITAL_MINI_VIEW_PROFILE.anchorBarId, "hf-push-readiness-bar");
assert.equal(HOSPITAL_MINI_VIEW_PROFILE.numberLabel, "Token");
assert.deepEqual([...HOSPITAL_MINI_VIEW_PROFILE.waitingStatuses].sort(), ["registered", "waiting"]);
assert.deepEqual([...HOSPITAL_MINI_VIEW_PROFILE.readyStatuses], ["called"]);
assert.deepEqual(Object.keys(HOSPITAL_MINI_VIEW_PROFILE.statusText).sort(), ["called", "cancelled", "completed", "registered", "waiting"]);
assert.ok(!JSON.stringify(HOSPITAL_MINI_VIEW_PROFILE.statusText).toLowerCase().includes("almost"), "no 'almost your turn' state");
assert.notEqual(miniView, dineMiniView, "Hospital has its own Mini View instance");
assert.equal(dineMiniView.getState().outletName, "Dine Flash");
assert.equal(miniView.getState().outletName, "Hospital Flash");

// ── 0. No tracked visit: nothing opens, no chip ──
await setVisibility("hidden");
dispatchEvent(new CustomEvent("hospital:auto-pip-request"));
await setVisibility("visible");
await tapPage();
assert.equal(pipRequests.length, 0, "no visit → no Mini View");
assert.equal(miniView.isInlineVisible(), false);

// ── 1. Token registration → in-page card only (the floating window waits for a tap) ──
await track({ ...CARDIO, status: "registered" });
assert.equal(pipRequests.length, 0, "registration never opens picture-in-picture by itself");
assert.equal(miniView.isInlineVisible(), true, "registration shows the in-page card");
assert.equal(ids["hf-mini-bar"].style.display, "block");
assert.deepEqual(
    { no: miniView.getState().bookingNo, id: miniView.getState().bookingId, st: miniView.getState().status, outlet: miniView.getState().outletName },
    { no: "12", id: CARDIO_KEY, st: "registered", outlet: "City Hospital" },
);
assert.equal(miniView.isWaiting(), true, "registered is a waiting state");
let card = ids["hf-mini-bar"].innerHTML;
assert.ok(card.includes("Token 12") && card.includes("City Hospital"), "card: token + hospital name");
assert.ok(!card.includes("Cardiology"), "department hidden while not called");
assert.ok(card.includes("TOKEN REGISTERED"));
assert.equal(ids["hf-mini-view-chip"].hidden, false, "Mini View chip on the readiness bar");
assert.equal(ids["hf-push-readiness-bar"].hidden, false);
assert.equal(typeof media.handlers.enterpictureinpicture, "function", "Hospital media card registers auto-PiP");
assert.equal(otherDiag.length, 0, "no Dine Flash Mini View diagnostics on Hospital");

// Hiding the page never opens the floating window (no user gesture).
await setVisibility("hidden");
assert.equal(pipRequests.length, 0, "hidden page: no picture-in-picture without a tap");
await setVisibility("visible");

// ── 2. Tap the card → floating window; status changes refresh it without reopening ──
await tapInlineCard();
assert.equal(pipRequests.length, 1, "tapping the card floats it");
assert.equal(miniView.isActive(), true);
assert.equal(miniView.isInlineVisible(), false, "only one Mini View");
let n = pipRequests.length;
await push({ ...CARDIO, status: "waiting" });
assert.equal(miniView.getState().status, "waiting");
assert.ok(!miniView.getState().place, "no department while waiting");
await push({ ...CARDIO, status: "called" }, { present: true });
assert.equal(miniView.getState().status, "called");
assert.equal(miniView.isWaiting(), false);
assert.equal(miniView.getState().place, "Cardiology", "department shown while called");
assert.equal(pipRequests.length, n, "no reopen on status change");
assert.equal(popups, 1, "OK/Snooze popup still shown with the Mini View open");

// Staff message and pre-announcement never change the visit status.
await push({ ...CARDIO, type: "hospital_manager", status: "Please come to room 4", message: "Please come to room 4" });
assert.equal(miniView.getState().status, "called", "staff message text is not a visit status");
assert.equal(audioSvc.getVisitState(CARDIO_KEY).status, "called");
await push({ ...CARDIO, type: "hospital_pre_announcement", status: "waiting", distance_from_called: 1 });
assert.equal(miniView.getState().status, "called", "pre-announcement keeps the visit status");

// OK acknowledges the visit; the Mini View is unaffected.
alertUi.onAcknowledge({ ...HOSPITAL, ...CARDIO, type: "hospitalstatus", status: "called" }, "ok");
await flush();
assert.equal(miniView.isActive(), true, "OK leaves the Mini View open");
assert.equal(audioSvc.isAwaitingAcknowledgement(CARDIO_KEY), false, "OK still acknowledges the visit");

// ── 3. Return to the page / tap / Chrome auto-PiP (window closed by the page meanwhile) ──
await pageClosesPip();
await setVisibility("hidden");
await setVisibility("visible");
assert.equal(miniView.isInlineVisible(), true, "in-page card on return");
n = pipRequests.length;
await touchPage();
assert.equal(pipRequests.length, n, "touch pointerdown (no activation) does not try picture-in-picture");
await tapPage();
assert.equal(pipRequests.length, n + 1, "first tap after return floats it");
assert.equal(miniView.isInlineVisible(), false);
assert.ok(hospitalDiag.some((d) => d.step === "HOSPITAL_MINI_VIEW_OPEN" && d.outcome === "ok" && /src=return_tap\|vis=visible/.test(d.reason)));
await pageClosesPip();
n = pipRequests.length;
media.handlers.enterpictureinpicture();
await flush();
assert.equal(pipRequests.length, n + 1, "Chrome auto-PiP opens Mini View");
assert.ok(hospitalDiag.some((d) => d.step === "HOSPITAL_MINI_VIEW_OPEN" && /src=auto_pip/.test(d.reason)));

// ── 4. Multiple department visits ──
// State: Cardiology called, on the floating window (opened by Chrome auto-PiP above).
const DERM = { booking_id: 505, booking_no: 90, department_name: "Dermatology" };
const PAED = { booking_id: 506, booking_no: 91, department_name: "Paediatrics" };
const SURG = { booking_id: 507, booking_no: 92, department_name: "Surgery" };
const DERM_KEY = "7001:505:dermatology";
n = pipRequests.length;

// 4a. Waiting update while another visit is called: the called visit stays.
await push({ ...ORTHO, status: "waiting" });
assert.equal(miniView.getState().bookingNo, "12", "waiting visit never replaces a called visit");
assert.equal(miniView.getState().status, "called");
assert.equal(miniView.getState().place, "Cardiology");
await push({ ...ORTHO, status: "registered" });
assert.equal(miniView.getState().bookingNo, "12", "registered visit never replaces a called visit");

// 4b. Unrelated department cancelled while the visit shown is called: no switch, no close,
// and the patient's ✕ on the floating window is kept.
await userClosesPip();
assert.equal(miniView.wasDismissed(), true);
await push({ ...ORTHO, status: "cancelled" });
assert.equal(miniView.getState().bookingNo, "12", "ended unrelated visit never takes over");
assert.equal(miniView.getState().status, "called");
assert.equal(pendingCleanups(), 0, "no end-of-visit close for an unrelated visit");
assert.equal(miniView.wasDismissed(), true, "unrelated cancellation keeps the dismissal");
await tapChip(); await tapInlineCard(); // patient floats it again
assert.equal(miniView.isActive(), true);
n = pipRequests.length;

// 4c. Messages / pre-announcements / duplicates for other visits never switch.
await push({ ...DERM, status: "waiting" });
assert.equal(miniView.getState().bookingNo, "12", "new waiting visit does not replace the called one");
await push({ ...DERM, type: "hospital_manager", status: "hello" });
await push({ ...DERM, type: "hospital_pre_announcement", status: "waiting", distance_from_called: 2 });
assert.equal(miniView.getState().bookingNo, "12", "message / pre-announcement for another visit does not switch");
assert.equal(audioSvc.getVisitState(DERM_KEY).status, "waiting", "staff message text is not a visit status");

// 4d. Another visit called: the latest called visit is shown; a repeated push does not switch back.
await push({ ...DERM, status: "called" });
assert.equal(miniView.getState().bookingNo, "90", "called visit replaces a called visit (latest wins)");
assert.equal(miniView.getState().place, "Dermatology");
await push({ ...CARDIO, status: "called" });
assert.equal(miniView.getState().bookingNo, "90", "repeated status (duplicate push) does not switch");
await push({ ...PAED, status: "waiting" }); // most recently updated, but not called
assert.equal(miniView.getState().bookingNo, "90");

// 4e. Visit shown ends with others active: immediate handover, called visit preferred.
await push({ ...DERM, status: "completed" });
assert.equal(miniView.getState().bookingNo, "12", "called Cardiology preferred over newer waiting Paediatrics");
assert.equal(miniView.getState().status, "called");
assert.equal(miniView.getState().place, "Cardiology");
assert.equal(pendingCleanups(), 0, "handover is immediate (no 5 s final-status wait)");
assert.equal(miniView.isActive(), true, "window stays open on handover");
assert.equal(pipRequests.length, n, "handover never reopens the window");

// 4f. Returning to the page during an end-of-visit transition (handover while hidden).
await pageClosesPip();
await setVisibility("hidden");
await push({ ...CARDIO, status: "completed" });
assert.equal(miniView.getState().bookingNo, "91", "Paediatrics takes over at once while hidden");
assert.equal(miniView.getState().status, "waiting");
assert.ok(!miniView.getState().place, "no department while waiting");
assert.equal(pendingCleanups(), 0);
assert.equal(pipRequests.length, n, "hidden handover never opens picture-in-picture");
await setVisibility("visible");
assert.equal(miniView.isInlineVisible(), true, "card for the new visit on return");
assert.ok(ids["hf-mini-bar"].innerHTML.includes("Token 91"));
await tapPage();
assert.equal(pipRequests.length, n + 1, "first tap after return floats it");
await pageClosesPip();

// Handover while visible: the card is shown for the next visit.
await push({ ...SURG, status: "waiting" });
assert.equal(miniView.getState().bookingNo, "92", "new visit replaces a waiting visit");
miniView.hideInline();
await push({ ...SURG, status: "cancelled" });
assert.equal(miniView.getState().bookingNo, "91", "Paediatrics takes over");
assert.equal(miniView.isInlineVisible(), true, "visible page: card shown on handover");
assert.equal(pendingCleanups(), 0);

// Last active visit ends while hidden; the patient returns during the 5 s final status.
await setVisibility("hidden");
await push({ ...PAED, status: "cancelled" });
assert.equal(miniView.getState().bookingNo, "91");
assert.equal(miniView.getState().status, "cancelled", "final status shown");
assert.equal(pendingCleanups(), 1, "no active visit left: one 5 s end-of-visit close");
await setVisibility("visible");
assert.equal(miniView.getState().status, "cancelled", "final status still shown on return");
n = pipRequests.length;
await tapPage();
assert.equal(pipRequests.length, n, "ended visit: return tap does not open picture-in-picture");
runCleanups(); await flush();
assert.equal(miniView.isActive(), false, "no active visit → window closed");
assert.equal(miniView.isInlineVisible(), false);
assert.equal(miniView.wasDismissed(), false, "cleanup is not a patient dismissal");
await setVisibility("hidden"); await setVisibility("visible");
assert.equal(miniView.isInlineVisible(), false, "ended visit: no card on return");

// Ended visit tracked again (reload): it never takes over.
await track({ ...ORTHO, status: "completed" });
assert.equal(miniView.getState().bookingNo, "91", "ended visit on tracking does not take over");
assert.equal(miniView.isInlineVisible(), false, "ended visit on tracking: no card");
assert.equal(pendingCleanups(), 0);

// Registration snapshot (departments[]): latest active visit goes on the card.
const NEURO = { booking_id: 503, booking_no: 56, department_name: "Neurology" };
const ENT = { booking_id: 504, booking_no: 78, department_name: "ENT" };
await track({ departments: [{ ...NEURO, status: "registered" }, { ...ENT, status: "waiting" }] });
assert.equal(miniView.isInlineVisible(), true, "registration snapshot shows the card");
assert.equal(miniView.getState().bookingNo, "78", "latest active visit of the snapshot");
assert.equal(pipRequests.length, n, "snapshot never opens picture-in-picture");

// Snapshot followed by a repeated status push for the other visit: not a change, no switch.
// (Before the fix the first push of a snapshot visit always counted as a change.)
await push({ ...NEURO, status: "registered" });
assert.equal(miniView.getState().bookingNo, "78", "same status as the snapshot is not a new status");
assert.equal(miniView.isActive(), false);
const shownVisit = ENT;

// ── 5. Dismissal (Android ✕) respected on every automatic path ──
await tapInlineCard();
assert.equal(miniView.isActive(), true);
await userClosesPip();
assert.equal(miniView.wasDismissed(), true, "✕ marks it dismissed");
n = pipRequests.length;
dispatchEvent(new CustomEvent("hospital:auto-pip-request")); await flush();
media.handlers.enterpictureinpicture(); await flush();
assert.equal(pipRequests.length, n, "auto-PiP respects dismissal");
await setVisibility("hidden"); await setVisibility("visible");
assert.equal(miniView.isInlineVisible(), false, "return to page shows no card");
await tapPage();
assert.equal(pipRequests.length, n, "tap on page does not reopen");
await push({ ...shownVisit, type: "hospital_manager", status: "hi" });
assert.equal(miniView.wasDismissed(), true, "staff message keeps dismissal");

// ── 6. Manual reopen: chip → in-page card (even when dismissed) → tap card → floating ──
await tapChip();
assert.equal(miniView.isInlineVisible(), true, "chip shows the in-page card");
n = pipRequests.length;
await tapInlineCard();
assert.equal(pipRequests.length, n + 1, "tapping the card floats it");
assert.equal(miniView.wasDismissed(), false, "patient-opened Mini View clears dismissal");
await tapChip();
assert.equal(miniView.isActive(), false, "chip again closes it");
assert.equal(miniView.wasDismissed(), false, "chip close is not a dismissal");

// Card ✕: stays closed on return, comes back when the visit is called.
await tapChip();
assert.equal(miniView.isInlineVisible(), true);
await closeInlineCard();
assert.equal(miniView.isInlineVisible(), false, "card ✕ hides the card");
await setVisibility("hidden"); await setVisibility("visible");
assert.equal(miniView.isInlineVisible(), false, "card closed by the patient stays closed on return");
await push({ ...shownVisit, status: "called" });
assert.equal(miniView.getState().bookingNo, shownVisit === NEURO ? "56" : "78");
assert.equal(miniView.isInlineVisible(), true, "card reappears when the visit is called");
card = ids["hf-mini-bar"].innerHTML;
assert.ok(card.includes(shownVisit.department_name) && card.includes("PLEASE PROCEED NOW"), "called card: department + status");

// ── 7. A genuine new status restores eligibility after a dismissal ──
await tapInlineCard();
await userClosesPip();
assert.equal(miniView.wasDismissed(), true);
await push({ ...shownVisit, status: "waiting" });
assert.equal(miniView.wasDismissed(), false, "new visit status clears dismissal");
n = pipRequests.length;
media.handlers.enterpictureinpicture(); await flush();
assert.equal(pipRequests.length, n + 1, "eligible again for Chrome auto-PiP");

// ── 8. Readiness bar tap still starts sound alerts (Mini View chip is separate) ──
ids["hf-push-readiness-bar"].dispatch("click", { type: "click", target: { closest: () => null } });
await flush();
assert.equal(miniView.isActive(), true, "bar tap does not toggle Mini View");
assert.ok(audioPlays.some((s) => /keepalive_tone\.wav$/.test(s)), "background audio keep-alive running");
assert.equal(typeof media.handlers.pause, "function", "Hospital pause handler unchanged");

// ── 9. Cleanup: the media card's auto-PiP handler is removed with the card (pagehide) and
// restored with it (pageshow) ──
dispatchEvent({ type: "pagehide" });
await flush();
assert.equal(media.handlers.enterpictureinpicture, null, "auto-PiP handler cleared with the media card");
assert.equal(media.handlers.pause, null);
dispatchEvent({ type: "pageshow" });
await flush();
assert.equal(typeof media.handlers.enterpictureinpicture, "function", "auto-PiP handler back with the media card");
assert.equal(typeof media.handlers.pause, "function");

origLog(`[${base}] ok`);
process.exit(0);
