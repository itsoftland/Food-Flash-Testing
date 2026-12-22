// Dine Flash Buffet Mini View: the shared Mini View (dineflash/services/miniViewService.js)
// driven by the real Buffet audio service + Buffet alert UI, in the order scripts.js calls
// them (audio service first, then the alert UI). Fakes a PiP-capable Android Chrome.
//
// Buffet order statuses (core/config/status_choices.py "dine_flash_buffet"):
// created / preparing / ready / delivered / cancelled / operation_closed. Buffet has no
// "allocated" / "occupied" (those are Dine Flash table-booking statuses).
// Run: node buffetMiniView.harness.mjs
// (re-spawns itself once per flavour because the services read window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS_ROOT = path.resolve(HERE, "../../..");
const FLAVOURS = ["/dine_flash_buffet/", "/dine_flash/", "/food_flash/", "/hospital_flash/", "/airline_flash/", "/cms/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("buffetMiniView.harness: all assertions passed");
    process.exit(0);
}

const base = process.argv[2];
const isBuffet = base === "/dine_flash_buffet/";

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
        for (const id of ["bf-push-readiness-text", "bf-mini-view-chip", "df-push-readiness-text"]) {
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
const diagSteps = [];
globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("dine_flash_client_diag")) diagSteps.push(JSON.parse(opts.body));
    if (u.includes("/api/buffet-calling-settings/")) return { ok: true, json: async () => ({ source: "builtin", version: "", calling_settings: {} }) };
    return { ok: false, status: 404, json: async () => ({}) };
};
console.warn = () => {}; console.info = () => {};
const origLog = console.log;

// The Mini View end-of-order timer (5 s) is held and fired explicitly; long audio timers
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

const { default: audioSvc } = await import(pathToFileURL(`${JS_ROOT}/buffet/services/buffetBackgroundAudioService.js`).href + "?v=20261222_3");
const { default: alertUi, BUFFET_MINI_VIEW_PROFILE } = await import(pathToFileURL(`${JS_ROOT}/buffet/services/buffetAlertUiService.js`).href + "?v=20261222_3");
// Dine Flash's own Mini View instance (same shared module, its own import URL).
const { DineFlashMiniViewService: dineMiniView } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/miniViewService.js`).href + "?v=20261221_3");
const miniView = alertUi.miniView;

let popups = 0;
audioSvc.init();
alertUi.init({ audio: audioSvc, showPopup: async () => { popups += 1; return true; } });

// Mirrors scripts.js: status check response, then PUSH_STATUS_UPDATE (audio first, alert UI next).
const track = async (data) => {
    const full = { type: "buffetstatus", vendor_id: 5001, alias_name: "Main Buffet", ...data };
    audioSvc.onOrderTracked(full);
    alertUi.onOrderTracked(full);
    await flush();
};
let msgSeq = 0;
const push = async (data, { present = false } = {}) => {
    const full = { vendor_id: 5001, alias_name: "Main Buffet", message_id: ++msgSeq, ...data };
    const locked = audioSvc.onPushStatusUpdate(full);
    alertUi.onPushStatusUpdate(full);
    if (present) await alertUi.presentAlert(full, full.type === "buffet_manager" ? "notification" : "push", locked);
    await flush();
    return full;
};
const userClosesPip = async () => { await document.exitPictureInPicture(); await flush(); };
const pageClosesPip = async () => { await miniView.close(); miniView.hideInline(); await flush(); };
const tapChip = async () => {
    const chip = ids["bf-mini-view-chip"];
    ids["bf-push-readiness-bar"].dispatch("click", { type: "click", target: { closest: (sel) => (sel.includes("bf-mini-view-chip") ? chip : null) } });
    await flush();
};
const tapInlineCard = async () => {
    ids["bf-mini-bar"].dispatch("click", { type: "click", target: { closest: () => null } });
    await flush();
};
const tapPage = async () => { document.dispatch("pointerdown", { type: "pointerdown", target: new FakeEl("div") }); await flush(); };

if (!isBuffet) {
    // Other flavours: Buffet hooks are no-ops — no Mini View, no bar, no auto-PiP handler.
    await track({ token_no: 12, status: "preparing" });
    await push({ type: "buffet_item_ready", token_no: 12, status: "ready" });
    await setVisibility("hidden"); await setVisibility("visible");
    dispatchEvent(new CustomEvent("buffet:auto-pip-request"));
    await flush();
    assert.equal(pipRequests.length, 0, `${base}: no Mini View`);
    assert.equal(miniView.hasBooking(), false, `${base}: no order on the Mini View`);
    assert.equal(miniView.isInlineVisible(), false);
    assert.equal(ids["bf-push-readiness-bar"], undefined, `${base}: no Buffet readiness bar`);
    assert.equal(media.handlers.enterpictureinpicture, undefined, `${base}: no Buffet auto-PiP handler`);
    assert.equal(dineMiniView.hasBooking(), false, `${base}: Dine Flash Mini View untouched`);
    origLog(`[${base}] ok`);
    process.exit(0);
}

// ── Profile: Buffet wording on the shared Mini View; Dine Flash's instance keeps its own ──
assert.equal(BUFFET_MINI_VIEW_PROFILE.inlineId, "bf-mini-bar");
assert.notEqual(miniView, dineMiniView, "Buffet has its own Mini View instance");
assert.equal(dineMiniView.getState().outletName, "Dine Flash");
assert.equal(miniView.getState().outletName, "Dine Flash Buffet");

// ── 0. No tracked order: nothing opens, no chip ──
await setVisibility("hidden");
dispatchEvent(new CustomEvent("buffet:auto-pip-request"));
await setVisibility("visible");
assert.equal(pipRequests.length, 0, "no order → no Mini View");
assert.equal(miniView.isInlineVisible(), false);

// ── 1. Tracked order (Buffet's active states) → Mini View appears ──
await track({ token_no: 12, status: "preparing" });
assert.equal(pipRequests.length, 1, "tracked preparing order → Mini View opened");
assert.equal(miniView.isActive(), true);
assert.deepEqual(
    { no: miniView.getState().bookingNo, id: miniView.getState().bookingId, st: miniView.getState().status, outlet: miniView.getState().outletName },
    { no: "12", id: "5001:12", st: "preparing", outlet: "Main Buffet" },
);
assert.equal(miniView.isWaiting(), true, "preparing is a waiting state");
assert.equal(ids["bf-mini-view-chip"].hidden, false, "Mini View chip on the readiness bar");
assert.equal(ids["bf-push-readiness-bar"].hidden, false);
assert.equal(diagSteps.some((d) => d.source === "mini_view"), false, "no Dine Flash Mini View diagnostics on Buffet");

// Chrome auto-PiP handler registered by the Buffet audio media card.
assert.equal(typeof media.handlers.enterpictureinpicture, "function", "Buffet media card registers auto-PiP");

// ── 2. Status changes refresh the open Mini View without reopening it ──
let n = pipRequests.length;
await push({ type: "buffet_item_ready", token_no: 12, status: "ready" }, { present: true });
assert.equal(miniView.getState().status, "ready", "order-level ready shown");
assert.equal(miniView.isWaiting(), false);
assert.equal(pipRequests.length, n, "no reopen on status change");
assert.equal(miniView.isActive(), true);
assert.equal(popups, 1, "OK/Snooze popup still shown with the Mini View open");
await push({ type: "buffet_item_preparing", token_no: 12, status: "preparing" });
assert.equal(miniView.getState().status, "preparing");
// Item-level ready (one station's item) → order "ready to collect".
await push({ type: "item_ready", token_no: 12, status: "ready", item_id: 3, item_name: "Dosa" });
assert.equal(miniView.getState().status, "ready", "item ready → order ready");
assert.equal(pipRequests.length, n);
// Manager message: refreshes, never changes the status.
await push({ type: "buffet_manager", token_no: 12, message: "Counter 2 please" });
assert.equal(miniView.getState().status, "ready");

// OK on the popup acknowledges the order; the Mini View is unaffected.
alertUi.onAcknowledge({ type: "buffet_item_ready", token_no: 12, vendor_id: 5001 }, "ok");
await flush();
assert.equal(miniView.isActive(), true, "OK leaves the Mini View open");
assert.equal(audioSvc.isAwaitingAcknowledgement("5001:12"), false, "OK still acknowledges the order");

// ── 3. Page hidden / visible / tap paths (window closed by the page meanwhile) ──
await pageClosesPip();
n = pipRequests.length;
await setVisibility("hidden");
assert.equal(pipRequests.length, n + 1, "leaving the page opens Mini View");
await pageClosesPip();
await setVisibility("visible");
assert.equal(miniView.isInlineVisible(), true, "in-page card on return");
assert.equal(ids["bf-mini-bar"].style.display, "block");
n = pipRequests.length;
await tapPage();
assert.equal(pipRequests.length, n + 1, "first tap floats it");
assert.equal(miniView.isInlineVisible(), false, "only one Mini View");
await pageClosesPip();
n = pipRequests.length;
media.handlers.enterpictureinpicture();
await flush();
assert.equal(pipRequests.length, n + 1, "Chrome auto-PiP opens Mini View");

// ── 4. Multiple orders ──
await track({ token_no: 15, status: "created" });
assert.equal(miniView.getState().bookingNo, "15", "latest tracked order shown");
assert.equal(miniView.getState().status, "created");
await push({ type: "buffet_item_ready", token_no: 12, status: "ready" });
assert.equal(miniView.getState().bookingNo, "15", "order 12 already ready: no status change, no switch");
await push({ type: "buffet_item_preparing", token_no: 12, status: "preparing" });
assert.equal(miniView.getState().bookingNo, "12", "order-status change moves Mini View to that order");
await push({ type: "buffet_manager", token_no: 15, message: "hello" });
assert.equal(miniView.getState().bookingNo, "12", "message for another order does not switch");
await push({ type: "item_preparing", token_no: 15, status: "preparing", item_id: 9 });
assert.equal(miniView.getState().bookingNo, "12", "item update without order-status change does not switch");
await push({ type: "buffet_item_preparing", token_no: 15, status: "preparing" });
assert.equal(miniView.getState().bookingNo, "15", "order 15 status change moves it");
assert.equal(miniView.getState().status, "preparing");
await push({ type: "buffet_item_preparing", token_no: 12, status: "preparing" });
assert.equal(miniView.getState().bookingNo, "15", "duplicate status of order 12 does not switch");
n = pipRequests.length;
assert.equal(miniView.isActive(), true);

// Shown order ends while another is active: final status shown, then the active one takes over.
await push({ type: "order_delivered", token_no: 15 });
assert.equal(miniView.getState().bookingNo, "15");
assert.equal(miniView.getState().status, "delivered", "final status shown");
assert.equal(pendingCleanups(), 1, "one end-of-order cleanup");
runCleanups(); await flush();
assert.equal(miniView.getState().bookingNo, "12", "active order 12 takes over");
assert.equal(miniView.getState().status, "preparing");
assert.equal(miniView.isActive(), true, "window stays open on handover");
assert.equal(pipRequests.length, n, "handover never reopens the window");

// Last active order ends: cleanup closes window + card (page close, not a dismissal).
await push({ type: "buffet_item_ready", token_no: 12, status: "cancelled" });
assert.equal(miniView.getState().status, "cancelled");
runCleanups(); await flush();
assert.equal(miniView.isActive(), false, "no active order → window closed");
assert.equal(miniView.isInlineVisible(), false);
assert.equal(miniView.wasDismissed(), false, "cleanup is not a customer dismissal");

// Ended order tracked again (reload): not opened straight away, cleanup scheduled.
n = pipRequests.length;
await track({ token_no: 15, status: "delivered" });
assert.equal(pipRequests.length, n, "ended order on tracking: no immediate open");
assert.equal(pendingCleanups(), 1);
runCleanups(); await flush();

// ── 5. Dismissal (Android ✕) respected on every automatic path ──
await track({ token_no: 21, status: "preparing" });
assert.equal(miniView.isActive(), true, "new order opens Mini View");
await userClosesPip();
assert.equal(miniView.wasDismissed(), true, "✕ marks it dismissed");
n = pipRequests.length;
await setVisibility("hidden");
assert.equal(pipRequests.length, n, "hidden page respects dismissal");
dispatchEvent(new CustomEvent("buffet:auto-pip-request")); await flush();
media.handlers.enterpictureinpicture(); await flush();
assert.equal(pipRequests.length, n, "auto-PiP respects dismissal");
await setVisibility("visible");
assert.equal(miniView.isInlineVisible(), false, "return to page shows no card");
await tapPage();
assert.equal(pipRequests.length, n, "tap on page does not reopen");
// Duplicates, item updates and messages for the same order keep the dismissal.
await push({ type: "buffet_item_preparing", token_no: 21, status: "preparing" });
await push({ type: "item_preparing", token_no: 21, status: "preparing", item_id: 4 });
await push({ type: "buffet_manager", token_no: 21, message: "hi" });
assert.equal(miniView.wasDismissed(), true, "duplicate / item / message keep dismissal");
await setVisibility("hidden");
assert.equal(pipRequests.length, n, "still not reopened");
await setVisibility("visible");

// ── 6. Manual reopen: chip → in-page card (even when dismissed) → tap card → floating ──
await tapChip();
assert.equal(miniView.isInlineVisible(), true, "chip shows the in-page card");
n = pipRequests.length;
await tapInlineCard();
assert.equal(pipRequests.length, n + 1, "tapping the card floats it");
assert.equal(miniView.isActive(), true);
assert.equal(miniView.wasDismissed(), false, "user-opened Mini View clears dismissal");
await tapChip();
assert.equal(miniView.isActive(), false, "chip again closes it");
assert.equal(miniView.wasDismissed(), false, "chip close is not a dismissal");
// Card ✕ closes the card; automatic paths keep it closed until the next update.
await tapChip();
assert.equal(miniView.isInlineVisible(), true);
ids["bf-mini-bar"].dispatch("click", { type: "click", target: { closest: (sel) => (sel === "button[data-act]" ? { dataset: { act: "close" } } : null) } });
await flush();
assert.equal(miniView.isInlineVisible(), false, "card ✕ hides the card");

// ── 7. A genuine new status restores eligibility after a dismissal ──
await miniView.open(null, { silent: true });
await userClosesPip();
assert.equal(miniView.wasDismissed(), true);
await push({ type: "buffet_item_ready", token_no: 21, status: "ready" });
assert.equal(miniView.wasDismissed(), false, "new order status clears dismissal");
n = pipRequests.length;
await setVisibility("hidden");
assert.equal(pipRequests.length, n + 1, "eligible again when leaving the page");
await setVisibility("visible");

// ── 8. Readiness bar tap still starts sound alerts (Mini View chip is separate) ──
ids["bf-push-readiness-bar"].dispatch("click", { type: "click", target: { closest: () => null } });
await flush();
assert.equal(miniView.isActive(), true, "bar tap does not toggle Mini View");
assert.ok(audioPlays.some((s) => /keepalive_tone\.wav$/.test(s)), "background audio keep-alive running");

origLog(`[${base}] ok`);
process.exit(0);
