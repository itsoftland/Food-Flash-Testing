// Dine Flash background-audio keep-alive, alert UI, Mini View and utils.playNotificationSound fallback.
// Run: node backgroundAudioKeepAlive.harness.mjs
// (re-spawns itself once per flavour because the services read window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS_ROOT = path.resolve(HERE, "../../..");
const FLAVOURS = ["/dine_flash/", "/dine_flash_buffet/", "/food_flash/", "/hospital_flash/", "/airline_flash/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
    }
    console.log("backgroundAudioKeepAlive.harness: all assertions passed");
    process.exit(0);
}

// utils.js imports idb-keyval from a CDN; stub it.
register(
    "data:text/javascript," +
        encodeURIComponent(
            'export async function resolve(s,c,n){if(s.startsWith("https://"))return{shortCircuit:true,url:"data:text/javascript,export const get=async()=>undefined;export const set=async()=>{};"};if(s.includes("chatService.js"))return{shortCircuit:true,url:"data:text/javascript,export const updateChatOnPush=()=>{};"};return n(s,c);}'
        )
);

const base = process.argv[2];
const projectName = base.replace(/\//g, "");
const isDineFlash = base === "/dine_flash/";

// ---------- browser mocks ----------
class FakeEventTarget {
    constructor() { this._l = {}; }
    addEventListener(t, fn) { (this._l[t] ||= new Set()).add(fn); }
    removeEventListener(t, fn) { this._l[t]?.delete(fn); }
    dispatch(t, ev = {}) { [...(this._l[t] || [])].forEach((fn) => fn({ target: this, ...ev })); }
}
const audios = [];
const timeline = [];                     // ordered audio events: play:/fail:<src>, speak, cancel
let shouldFail = () => false;
let customPlay = null;
class FakeAudio extends FakeEventTarget {
    constructor(src) {
        super();
        this.src = src || ""; this.paused = true; this.loop = false; this.volume = 1;
        this.currentTime = 0; this.onended = null; this.onerror = null; this.plays = []; this.ended = false;
        audios.push(this);
    }
    play() {
        if (customPlay) return customPlay(this);
        if (shouldFail(this)) {
            timeline.push(`fail:${srcLabel(this.src)}`);
            return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
        }
        timeline.push(`play:${srcLabel(this.src)}`);
        this.paused = false; this.ended = false; this.plays.push(this.src);
        return Promise.resolve();
    }
    pause() { this.paused = true; }
    load() {}
    removeAttribute(a) { if (a === "src") this.src = ""; }
    get duration() { return this.src.includes("voice") ? VOICE_SECONDS : 0.8; }
    // Simulate one native loop wrap (timeupdate with currentTime going back to ~0).
    wrap() { this.currentTime = 0.75; this.dispatch("timeupdate"); this.currentTime = 0.05; this.dispatch("timeupdate"); }
    // Simulate reaching the end (non-looping): spec fires pause then ended.
    finish() { this.ended = true; this.paused = true; this.dispatch("pause"); this.onended && this.onended(); this.dispatch("ended"); }
    systemPause() { this.paused = true; this.dispatch("pause"); }
}
const bufferStarts = [];
const bufferStops = [];
let ctxState = "running";
globalThis.window = globalThis;
const winListeners = {};
globalThis.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = (ev) => { (winListeners[ev.type] || []).forEach((fn) => fn(ev)); return true; };
globalThis.CustomEvent ||= class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
globalThis.BASE = base;
window.PROJECT_NAME = projectName;
window.PROJECT_DISPLAY_NAME = "Test";
globalThis.Audio = FakeAudio;
globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
globalThis.AudioContext = class {
    constructor() { this.destination = {}; this.currentTime = 10; }
    get state() { return ctxState; }
    resume() { return Promise.resolve(); }
    createOscillator() { return { frequency: {}, connect() {}, disconnect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    decodeAudioData(buf, ok, fail) {
        if (buf?.voice && badVoiceDecode) {
            const err = new Error("EncodingError"); fail && fail(err); return Promise.reject(err);
        }
        const b = { duration: buf?.voice ? VOICE_SECONDS : 0.8 }; ok && ok(b); return Promise.resolve(b);
    }
    createBufferSource() { return { connect() {}, disconnect() {}, start: (t) => bufferStarts.push(t), stop: () => bufferStops.push(1) }; }
};
const VOICE_SECONDS = 1.0; // stand-in length of one announcement call (bell + voice + gap)
let voiceEndpointOk = true;
let badVoiceDecode = false;
const voiceFetches = [];
const blobSources = {};
let blobSeq = 0;
// Static tone / bell copies get blob:static-* ids (never mistaken for a voice recording);
// srcOf() maps any blob id back to the URL it was made from.
URL.createObjectURL = (blob) => {
    const kind = /\/static\/orders\/audio\//.test(blob.url || "") ? "static" : "voice";
    const id = `blob:${kind}-${++blobSeq}`; blobSources[id] = blob.url; return id;
};
const srcOf = (src) => blobSources[src] || src;
// Timeline label: an in-memory static copy also names its file (voice blobs unchanged).
function srcLabel(src) {
    return String(src).startsWith("blob:static") ? `${src}#${srcOf(src)}` : src;
}
URL.revokeObjectURL = () => {};
const diagSteps = [];
globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("dine_flash_client_diag")) diagSteps.push(JSON.parse(opts.body));
    if (u.includes("/api/dine-voice-audio/")) {
        voiceFetches.push(u);
        if (!voiceEndpointOk) return { ok: false, status: 404 };
        return { ok: true, blob: async () => ({ size: 50000, url: u }) };
    }
    if (u.startsWith("blob:voice")) return { ok: true, arrayBuffer: async () => ({ voice: true }) };
    if (/\/static\/orders\/audio\/.*\.(wav|mp3)$/.test(u)) {
        return { ok: true, blob: async () => ({ size: 64044, url: u }), arrayBuffer: async () => new ArrayBuffer(8) };
    }
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), json: async () => ({}) };
};
const lastDiag = (step) => [...diagSteps].reverse().find((d) => d.step === step);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Timers of a minute or more (announcement repeat cycles, Snooze, 1-hour cleanup, voice safety)
// are held here instead of running; tests fire them explicitly.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const longTimers = new Map();
let longSeq = 0;
globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms >= 60000) {
        const id = `long-${++longSeq}`;
        longTimers.set(id, { fn, ms, stack: new Error().stack || "" });
        return id;
    }
    return realSetTimeout(fn, ms, ...rest);
};
globalThis.clearTimeout = (id) => {
    if (typeof id === "string" && longTimers.has(id)) { longTimers.delete(id); return; }
    realClearTimeout(id);
};
const repeatTimers = () => [...longTimers].filter(([, t]) => t.stack.includes("scheduleRepeat"));
const runRepeatTimers = () => {
    const due = repeatTimers();
    due.forEach(([id, t]) => { longTimers.delete(id); t.fn(); });
    return due.length;
};
const media = { metadata: null, playbackState: "none", handlers: {}, setActionHandler(a, h) { this.handlers[a] = h; } };
Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaSession: media, userAgent: "Android", wakeLock: { request: () => Promise.resolve({ release() {}, addEventListener() {} }) } },
});
const wakeLocks = [];
navigator.wakeLock.request = () => {
    const lock = { released: false, release() { this.released = true; }, addEventListener() {} };
    wakeLocks.push(lock);
    return Promise.resolve(lock);
};
// Minimal DOM: chat container + body/head for the readiness bar, Mini View card and styles.
class FakeEl extends FakeEventTarget {
    constructor(tag) { super(); this.tagName = tag; this.children = []; this.style = { setProperty() {} }; this.classList = new Set(); this.classList.add = this.classList.add.bind(this.classList); this.classList.remove = (...c) => c.forEach((x) => Set.prototype.delete.call(this.classList, x)); this.classList.toggle = (c, on) => (on ? Set.prototype.add.call(this.classList, c) : Set.prototype.delete.call(this.classList, c)); this.classList.contains = (c) => Set.prototype.has.call(this.classList, c); this.attrs = {}; this.innerHTML = ""; this.textContent = ""; this.hidden = false; this.parentNode = null; }
    setAttribute(k, v) { this.attrs[k] = v; }
    appendChild(c) { this.children.push(c); c.parentNode = this; byId(c); return c; }
    insertBefore(c, ref) { const i = this.children.indexOf(ref); this.children.splice(i < 0 ? 0 : i, 0, c); c.parentNode = this; byId(c); return c; }
    contains(c) { return this.children.includes(c) || this.children.some((x) => x.contains?.(c)); }
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 0 }; }
    closest() { return null; }
    set innerHTML(v) { this._html = v; if (this.id === "df-push-readiness-bar" || /df-push-readiness-text/.test(v)) { const t = new FakeEl("span"); t.id = "df-push-readiness-text"; byId(t); } }
    get innerHTML() { return this._html; }
}
const ids = {};
const byId = (el) => { if (el.id) ids[el.id] = el; };
const body = new FakeEl("body"); const head = new FakeEl("head"); const shell = new FakeEl("div");
body.appendChild(shell);
const chat = new FakeEl("div"); chat.id = "chat-container"; shell.appendChild(chat);
const modalHeaderEl = new FakeEl("h5");
for (const id of ["ok-notification", "disable-notifications"]) { const b = new FakeEl("button"); b.id = id; b.blur = () => {}; body.appendChild(b); }
const docListeners = {};
globalThis.document = {
    visibilityState: "visible",
    readyState: "complete",
    body, head,
    pictureInPictureEnabled: false,
    addEventListener(t, fn) { (docListeners[t] ||= []).push(fn); },
    removeEventListener() {},
    createElement: (t) => new FakeEl(t),
    getElementById: (id) => ids[id] || null,
    querySelector: (sel) => (sel === "#notificationModal .modal-body h5" ? modalHeaderEl : null),
};
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.location = { origin: "https://x.test", pathname: base, href: `https://x.test${base}`, search: "" };
const vibrations = [];
globalThis.VibrationManager = { start: (p, d) => vibrations.push([p, d]), stop: () => {} };
globalThis.Notification = { permission: "granted", requestPermission: async () => "granted" };
const spokenTexts = [];
let speakingUntil = 0;
let speechCancels = 0;
const SPEECH_MS = 400;
globalThis.speechSynthesis = {
    getVoices: () => [{ lang: "en-US", name: "Google US English" }],
    get speaking() { return Date.now() < speakingUntil; },
    get pending() { return false; },
    cancel() {
        if (Date.now() < speakingUntil) { speechCancels += 1; timeline.push("cancel"); }
        speakingUntil = 0;
    },
    speak(u) {
        if (u.volume === 0) return;
        spokenTexts.push(u.text);
        timeline.push("speak");
        speakingUntil = Date.now() + SPEECH_MS;
    },
};
globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; this.volume = 1; } };
const origLog = console.log;
console.warn = () => {}; console.log = () => {}; console.info = () => {};

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
const setVisibility = (v) => { document.visibilityState = v; (docListeners.visibilitychange || []).forEach((f) => f()); };

const { default: audioSvc } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/backgroundAudioKeepAliveService.js`).href);
const { default: alertUi } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/backgroundAlertUiService.js`).href);
const { DineFlashMiniViewService: miniView } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/miniViewService.js`).href + "?v=20261221_3");
const { AppUtils } = await import(pathToFileURL(`${JS_ROOT}/utils.js`).href);
const notificationSvc = await import(pathToFileURL(`${JS_ROOT}/services/notificationService.js`).href);
let popupShows = 0;
// Like the Bootstrap modal: `show` class while open, `hidden.bs.modal` once closed (OK / Snooze).
const modalEl = new FakeEl("div"); modalEl.id = "notificationModal"; body.appendChild(modalEl);
const fakeModal = {
    show() { popupShows += 1; modalEl.classList.add("show"); },
    // `hidden.bs.modal` fires after the fade transition, i.e. after the click handler finished.
    hide() { if (!modalEl.classList.contains("show")) return; modalEl.classList.remove("show"); setTimeout(() => modalEl.dispatch("hidden.bs.modal"), 0); },
    _element: modalEl,
};
const popupText = () => modalHeaderEl.innerHTML;
// Direct acknowledgement shortcut: like the OK button, the popup closes and the next one may follow.
const ackPopup = (data, action) => {
    const r = alertUi.onAcknowledge(data, action);
    fakeModal.hide();
    return r;
};
// Scenario boundary: the customer OKs every popup still waiting (one OK per booking's popup).
const okAllPopups = async () => {
    for (let i = 0; i < 10 && modalEl.classList.contains("show"); i++) {
        document.getElementById("ok-notification").dispatch("click");
        for (let j = 0; j < 8; j++) await new Promise((r) => setTimeout(r, 0));
    }
    assert.equal(modalEl.classList.contains("show"), false, "no popup left waiting");
};
const reminders = [];
const acks = [];
// Mirrors scripts.js initNotificationModal options (Dine hooks are ignored elsewhere).
const modalOptions = (extra = {}) => ({
    onReminder: (data) => { reminders.push(data); void alertUi.remindAfterSnooze(data); },
    onAcknowledge: (data, action) => { acks.push([data, action]); alertUi.onAcknowledge(data, action); },
    ...extra,
});
notificationSvc.initNotificationModal(fakeModal, modalOptions());

await AppUtils.unlockNotificationSound().catch(() => {});
await flush();
const unlocked = audios.find((a) => a.src.endsWith("/static/orders/audio/0112.mp3"));
assert.ok(unlocked, "unlocked 0112.mp3 element exists");
// The 0112.mp3 chime only (the same element also speaks Dine Flash foreground announcements).
const existingPlays = () => unlocked.plays.filter((src) => src.endsWith("/static/orders/audio/0112.mp3")).length;
const voicesPlaying = () => audios.filter((a) => !a.paused && /dine-voice-audio|blob:voice/.test(a.src));
const isChimeReady = (el) => el.paused && el.loop === false && el.src.endsWith("/static/orders/audio/0112.mp3") && el.onended === null && el.onerror === null;

// Mirrors the PUSH_STATUS_UPDATE handler in scripts.js for the Dine cases.
const ttsCalls = [];
const fallbackSounds = [];
// Mirrors the Dine cases of the PUSH_STATUS_UPDATE handler in scripts.js.
const deliver = async (pushData) => {
    let locked = null;
    if (isDineFlash) {
        locked = audioSvc.onPushStatusUpdate(pushData);
        alertUi.onPushStatusUpdate(pushData);
    }
    const handled = isDineFlash && (await alertUi.presentAlert(pushData, "push", locked));
    if (!handled) {
        ttsCalls.push(pushData);                         // AppUtils.notifyOrderReady (other flavours)
        AppUtils.playNotificationSound("alert_strong", 3); // showNotificationModal's sound
    }
    await flush();
};
const idle = async (ms = 6000) => {
    const end = Date.now() + ms;
    while (audioSvc.isAlertPlaying() && Date.now() < end) await sleep(50);
    assert.equal(audioSvc.isAlertPlaying(), false, "audio queue idle");
};

audioSvc.init();
alertUi.init({
    audio: audioSvc,
    showPopup: (data, source) => notificationSvc.showNotificationModal(data, source, { silent: true }),
    playFallbackSound: (data) => { fallbackSounds.push(data); AppUtils.playNotificationSound("alert_strong", 3); },
});
audioSvc.onBookingTracked({ booking_id: 11, booking_no: "VIP-3", status: "waiting", alias_name: "Central Main" }, 11);
alertUi.onBookingTracked({ booking_id: 11, booking_no: "VIP-3", status: "waiting", alias_name: "Central Main" }, 11);
await flush();
const keepAlive = audios.find((a) => srcOf(a.src).includes("keepalive_tone.wav"));

// Foreground push.
{
    document.visibilityState = "visible";
    const before = existingPlays(); vibrations.length = 0; ttsCalls.length = 0; spokenTexts.length = 0;
    const shows = popupShows;
    await deliver({ type: "dinestatus", booking_id: 11, status: "allocated", message_id: 1, booking_no: "VIP-3" });
    if (isDineFlash) {
        // Dine Flash: ONE sound — the recorded announcement on the foreground player; popup silent but vibrating.
        assert.ok(unlocked.src.includes("/api/dine-voice-audio/") && unlocked.src.includes("kind=table_ready") && !unlocked.paused, "recording plays on the foreground player");
        assert.equal(unlocked.loop, true, "foreground announcement loops natively");
        assert.ok(srcOf(keepAlive.src).includes("keepalive_tone.wav") && !keepAlive.paused, "background player stays on the tone");
        assert.equal(voicesPlaying().length, 1, "one voice");
        assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED").branch, "foreground_element");
        assert.equal(existingPlays(), before, "no popup chime alongside the recording");
        assert.equal(spokenTexts.length, 0, "no speech synthesis alongside the recording");
        assert.equal(popupShows, shows + 1, "popup still shown");
        assert.ok(vibrations.length >= 1, "popup vibrates");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /fg=1\|src=voice_live/);
        unlocked.wrap(); unlocked.wrap(); unlocked.wrap(); await idle();
        assert.ok(isChimeReady(unlocked), "foreground player given back: paused, 0112.mp3, no loop, no handlers");
        assert.ok(srcOf(keepAlive.src).includes("keepalive_tone.wav") && !keepAlive.paused, "tone kept after the foreground announcement");
        // The borrowed player plays the ordinary chime again afterwards.
        const chimes = existingPlays();
        AppUtils.playNotificationSound("alert_strong", 1);
        assert.equal(existingPlays(), chimes + 1, "chime restored on the shared player");
    } else {
        // Other flavours: unchanged (voice + modal sound + vibration).
        assert.equal(existingPlays(), before + 1, "foreground: existing 0112.mp3 plays");
        assert.equal(ttsCalls.length, 1, "foreground: voice runs");
        assert.equal(vibrations.length, 1, "foreground: vibration runs");
    }
}

const voiceStartsSince = (from) => timeline.slice(from).filter((e) => /^play:.*(dine-voice-audio|blob:voice)/.test(e)).length;

if (isDineFlash) {
    assert.ok(keepAlive, "dine_flash: keep-alive running");

    // Announcement WAVs for the tracked booking are downloaded ahead of time (kept in memory).
    await sleep(1700); await flush();
    assert.equal(voiceFetches.length, 5, "5 announcements preloaded");
    for (const kind of ["table_ready", "manager_message", "cancelled", "closed", "occupied"]) {
        assert.ok(voiceFetches.some((u) => u.includes(`kind=${kind}`) && u.includes("booking_no=VIP-3") && u.includes("tail_ms=900")), kind);
    }
    audioSvc.onBookingTracked({ booking_id: 11, booking_no: "VIP-3", status: "waiting" }, 11);
    await sleep(1700); await flush();
    assert.equal(voiceFetches.length, 5, "preload reused, not fetched again");
    assert.equal(media.metadata.title, "Booking VIP-3 – waiting for table");
    assert.equal(media.metadata.album, "Dine Flash Live Booking");
    assert.equal(typeof media.handlers.enterpictureinpicture, "function", "PiP media-session hook set");
    const bar = document.getElementById("df-push-readiness-bar");
    assert.ok(bar && !bar.hidden, "readiness bar shown while booking waits");
    assert.match(document.getElementById("df-push-readiness-text").textContent, /Keep sound & screen ON/);

    // Mini View content follows Dine booking data.
    const st = miniView.getState();
    assert.equal(st.bookingNo, "VIP-3");
    assert.equal(st.status, "allocated");

    // Hidden + table allocated: recorded announcement WAV (in-memory copy) looped for 3 calls,
    // no speech synthesis / popup, tone restored afterwards.
    {
        setVisibility("hidden");
        const before = existingPlays(); ttsCalls.length = 0; vibrations.length = 0;
        const playsBefore = keepAlive.plays.length;
        await deliver({ type: "dinestatus", booking_id: 11, status: "allocated", message_id: 2, utility_name: "VIP Section", table_number: "14", booking_no: "VIP-3" });
        assert.match(keepAlive.src, /^blob:voice-/, "in-memory announcement copy");
        assert.ok(blobSources[keepAlive.src].includes("kind=table_ready"));
        assert.equal(keepAlive.loop, true, "announcement loops natively");
        assert.equal(keepAlive.plays.length, playsBefore + 1, "single play() for all 3 calls");
        keepAlive.wrap(); keepAlive.wrap();
        assert.match(keepAlive.src, /^blob:voice-/, "still on the 3rd call");
        assert.equal(keepAlive.loop, true, "loop kept on: the player never reaches `ended`");
        keepAlive.wrap(); await flush(); // 4th call's silent lead-in → back to the tone
        assert.ok(srcOf(keepAlive.src).includes("keepalive_tone.wav") && keepAlive.loop && !keepAlive.paused && !keepAlive.ended, "tone restored");
        assert.ok(keepAlive.src.startsWith("blob:static"), "tone restored from its in-memory copy (no network)");
        assert.equal(media.metadata.title, "Booking VIP-3 – table ready", "media card follows the booking state");
        assert.equal(existingPlays(), before, "no duplicate page sound");
        assert.equal(ttsCalls.length, 0, "no voice while hidden");
        assert.equal(fallbackSounds.length, 0);
        assert.ok(vibrations.length >= 1, "alert vibrates");
        assert.equal(miniView.getState().place, "VIP Section");
        assert.equal(miniView.getState().tableNo, "14");
        assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED").branch, "keepalive_element");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /src=voice_cached/);
    }

    // Visible again: the deferred popup appears once, silently; the recording already spoke it.
    {
        const shows = popupShows; const before = existingPlays(); spokenTexts.length = 0;
        const plays = audios.reduce((n, a) => n + a.plays.length, 0);
        setVisibility("visible"); await flush();
        assert.equal(popupShows, shows + 1, "pending popup shown on visible");
        assert.equal(spokenTexts.length, 0, "no speech repeat after a spoken recording");
        assert.equal(existingPlays(), before, "no chime");
        setVisibility("hidden"); setVisibility("visible"); await flush();
        assert.equal(popupShows, shows + 1, "duplicate visibility events: shown only once");
        assert.equal(audios.reduce((n, a) => n + a.plays.length, 0) - plays <= 2, true, "no announcement replay (only tone resumes)");
        assert.ok(!audios.some((a) => !a.paused && /dine-voice-audio|blob:voice/.test(a.src)), "no announcement playing");
    }

    // Manager message → "new message … regarding booking" announcement.
    {
        setVisibility("hidden");
        await deliver({ type: "dine_manager", booking_id: 11, status: "Please come", message_id: 20, booking_no: "VIP-3" });
        assert.ok(blobSources[keepAlive.src]?.includes("kind=manager_message"));
        keepAlive.wrap(); keepAlive.wrap(); keepAlive.finish(); await flush();
        assert.ok(srcOf(keepAlive.src).includes("keepalive_tone.wav"), "tone restored");
    }

    // Voice endpoint fails (not preloaded, server 404) → 3 bells.
    {
        voiceEndpointOk = false;
        shouldFail = (a) => a.src.includes("/api/dine-voice-audio/");
        await deliver({ type: "dinestatus", booking_id: 11, status: "utility_transfer", message_id: 21, booking_no: "T-24" });
        assert.ok(srcOf(keepAlive.src).endsWith("/audio/dine_flash/bell_loud.wav"), "bell fallback");
        assert.ok(keepAlive.src.startsWith("blob:static"), "bell from its in-memory copy (no network)");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /src=bell/);
        keepAlive.wrap(); keepAlive.wrap(); keepAlive.finish(); await flush();
        assert.ok(srcOf(keepAlive.src).includes("keepalive_tone.wav"));
        voiceEndpointOk = true; shouldFail = () => false;
    }

    // Voice and bell both fail on the player → 0112.mp3 on the player.
    {
        shouldFail = (a) => a.src.includes("voice") || srcOf(a.src).includes("bell_loud");
        await deliver({ type: "dine_manager", booking_id: 11, status: "m", message_id: 22, booking_no: "VIP-3" });
        assert.ok(keepAlive.src.endsWith("/audio/0112.mp3"), "legacy bell fallback");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /src=legacy_bell/);
        keepAlive.wrap(); keepAlive.wrap(); keepAlive.finish(); await flush();
        shouldFail = () => false;
    }

    // Player paused by Android → announcement through Web Audio, 3 back-to-back calls.
    {
        keepAlive.paused = true;
        bufferStarts.length = 0;
        await deliver({ type: "dine_manager", booking_id: 11, status: "w", message_id: 23, booking_no: "VIP-3" });
        assert.equal(bufferStarts.length, 3);
        assert.equal(Math.round((bufferStarts[1] - bufferStarts[0]) * 10) / 10, VOICE_SECONDS, "calls spaced by the WAV length");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /src=web_audio_voice/);
        await sleep(3500); await flush();
        assert.ok(!keepAlive.paused && srcOf(keepAlive.src).includes("keepalive_tone.wav"), "tone restored");
    }

    // Announcement cannot be decoded for Web Audio → bell through Web Audio.
    {
        badVoiceDecode = true;
        keepAlive.paused = true;
        bufferStarts.length = 0;
        await deliver({ type: "dinestatus", booking_id: 11, status: "allocated", message_id: 24, booking_no: "VIP-3" });
        assert.equal(bufferStarts.length, 3);
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /src=web_audio_bell/);
        await sleep(2700); await flush();
        assert.ok(!keepAlive.paused, "tone restored");
        badVoiceDecode = false;
    }

    // Interrupted after start → remaining rings through Web Audio.
    {
        setVisibility("hidden");
        bufferStarts.length = 0;
        await deliver({ type: "dine_manager", booking_id: 11, status: "hi", message_id: 3 });
        keepAlive.wrap(); // one ring done
        keepAlive.systemPause(); await flush();
        assert.equal(bufferStarts.length, 2, "remaining 2 rings via Web Audio");
        assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_ALERT_INTERRUPTED"));
        await new Promise((r) => setTimeout(r, 1900)); await flush();
        assert.ok(srcOf(keepAlive.src).includes("keepalive_tone.wav"), "tone restored after Web Audio rings");
    }

    // Keep-alive paused by Android before the push (media focus lost) → Web Audio rings.
    {
        keepAlive.paused = true;
        bufferStarts.length = 0;
        const playsBefore = keepAlive.plays.length;
        await deliver({ type: "dine_manager", booking_id: 11, status: "x", message_id: 4 });
        assert.equal(bufferStarts.length, 3, "3 rings via Web Audio");
        assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_ALERT_STARTED" && d.branch === "web_audio_focus_lost"));
        await new Promise((r) => setTimeout(r, 2700)); await flush();
        assert.ok(keepAlive.plays.length > playsBefore, "keep-alive tone retried after alert");
    }

    // Everything fails (no media, Web Audio suspended) → existing 0112.mp3 fallback plays.
    {
        shouldFail = (a) => a !== unlocked;
        ctxState = "suspended";
        keepAlive.paused = false;
        const before = existingPlays(); ttsCalls.length = 0;
        await deliver({ type: "dine_manager", booking_id: 11, status: "y", message_id: 5 });
        assert.equal(fallbackSounds.length, 1, "fallback sound requested");
        assert.equal(existingPlays(), before + 1, "existing 0112.mp3 plays when the alert cannot start");
        assert.equal(ttsCalls.length, 0, "still no voice while hidden");
        assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_ALERT_FAILED"));
        shouldFail = () => false; ctxState = "running";
        keepAlive.play();
    }

    // Duplicate push: no second ring, no fallback sound.
    {
        const dup = { type: "dine_manager", booking_id: 11, status: "dup", message_id: 6 };
        await deliver(dup);
        keepAlive.wrap(); keepAlive.wrap(); keepAlive.finish(); await flush();
        const plays = keepAlive.plays.length; const fb = fallbackSounds.length; const before = existingPlays();
        await deliver(dup);
        assert.equal(keepAlive.plays.length, plays, "duplicate does not ring again");
        assert.equal(fallbackSounds.length, fb);
        assert.equal(existingPlays(), before);
    }

    // Terminal: the booking ends, monitoring (tone + media card) continues with zero bookings.
    {
        await deliver({ type: "thankyou", booking_id: 11, status: "operation_closed", title: "Operation Closed" });
        assert.equal(audioSvc.isActive(), true, "monitoring is not tied to the booking count");
        assert.equal(audioSvc.hasActiveBooking(), false);
        keepAlive.wrap(); keepAlive.wrap(); keepAlive.finish(); await flush();
        assert.equal(media.metadata.title, "Monitoring your bookings", "media card kept for monitoring");
        assert.ok(srcOf(keepAlive.src).includes("keepalive_tone.wav") && !keepAlive.paused, "tone kept with zero bookings");
        assert.equal(miniView.getState().status, "operation_closed");
        setVisibility("visible"); await flush();
        assert.ok(document.getElementById("df-push-readiness-bar").hidden, "bar hidden when no booking waits");
        // That last background alert was bell-only → the update is said once, by speech, now on screen.
        await idle();
        assert.ok(spokenTexts.length >= 1, "bell-only background alert spoken on return");
    }

    // ── Regression: alert with keepAliveAudio === null uses a standalone player that must be released ──
    {
        const nothingPlaying = () => audios.filter((a) => a !== unlocked && !a.paused).map((a) => a.src);
        const released = (el) => el.paused && el.src === "" && el.loop === false && el.onended === null && el.onerror === null;
        setVisibility("hidden");
        audioSvc.stop(); // explicitly leave monitoring: no keep-alive player any more
        assert.equal(audioSvc.isActive(), false, "monitoring stopped: no keep-alive player");
        assert.equal(media.metadata, null, "media card released when monitoring stops");

        // 1. Completes normally.
        let n = audios.length;
        await deliver({ type: "dine_manager", booking_id: 11, status: "after close", message_id: 90, booking_no: "VIP-3" });
        let el = audios.slice(n).find((a) => a.plays.length);
        assert.ok(el && !el.paused && el.loop === true, "standalone player is playing the looping alert");
        assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED").branch, "standalone_element");
        el.wrap(); el.wrap(); el.wrap(); await flush();
        assert.ok(released(el), "standalone player paused, source cleared, handlers removed");
        assert.deepEqual(nothingPlaying(), [], "no audio left playing after the alert");
        assert.equal(audioSvc.isAlertPlaying(), false);

        // 2. Every source fails on the standalone player (and Web Audio is unavailable).
        shouldFail = (a) => a !== unlocked;
        ctxState = "suspended";
        n = audios.length;
        await deliver({ type: "dine_manager", booking_id: 11, status: "fail", message_id: 91, booking_no: "VIP-3" });
        el = audios.slice(n).at(-1);
        assert.ok(el && released(el), "failed standalone player released");
        assert.deepEqual(nothingPlaying(), []);
        shouldFail = () => false; ctxState = "running";

        // 3. Interrupted by Android: rest of the alert through Web Audio, player released at once.
        n = audios.length;
        bufferStarts.length = 0;
        await deliver({ type: "dine_manager", booking_id: 11, status: "interrupt", message_id: 92, booking_no: "VIP-3" });
        el = audios.slice(n).find((a) => a.plays.length);
        el.systemPause(); await flush();
        assert.ok(released(el), "interrupted standalone player released");
        assert.equal(bufferStarts.length, 3, "remaining calls continue through Web Audio");
        await sleep(3600); await flush();
        assert.equal(audioSvc.isAlertPlaying(), false);
        assert.deepEqual(nothingPlaying(), []);

        // 4. Service stopped while a standalone alert plays: released once that alert ends, never earlier.
        n = audios.length;
        await deliver({ type: "dine_manager", booking_id: 11, status: "stop", message_id: 93, booking_no: "VIP-3" });
        el = audios.slice(n).find((a) => a.plays.length);
        audioSvc.stop();
        assert.ok(!el.paused, "stop does not cut the announcement");
        el.wrap(); el.wrap(); el.wrap(); await flush();
        assert.ok(released(el));
        audioSvc.stop(); audioSvc.stop();
        assert.deepEqual(nothingPlaying(), [], "nothing playing after stop");
    }

    // ── Lifecycle: waiting → allocated → occupied → operation_closed (booking 41) ──
    {
        setVisibility("visible");
        audioSvc.onBookingTracked({ booking_id: 41, booking_no: "VIP-13", status: "waiting", alias_name: "Central Main" }, 41);
        alertUi.onBookingTracked({ booking_id: 41, booking_no: "VIP-13", status: "waiting", alias_name: "Central Main" }, 41);
        await sleep(1700); await flush();
        const ka = audios.filter((a) => srcOf(a.src).includes("keepalive_tone.wav")).at(-1);
        assert.ok(ka && !ka.paused, "keep-alive running for VIP-13");
        assert.equal(media.metadata.title, "Booking VIP-13 – waiting for table");
        assert.ok(voiceFetches.some((u) => u.includes("booking_no=VIP-13") && u.includes("kind=occupied")), "occupied preloaded");
        setVisibility("hidden");

        // Occupied: recorded "enjoy your meal" ×3, background audio stays.
        await deliver({ type: "dinestatus", booking_id: 41, status: "occupied", message_id: 40, booking_no: "VIP-13", title: "Table Occupied" });
        assert.ok(blobSources[ka.src]?.includes("kind=occupied") && blobSources[ka.src].includes("booking_no=VIP-13"), "occupied announcement");
        assert.equal(audioSvc.isActive(), true, "occupied is not final: keep-alive stays");
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.ok(srcOf(ka.src).includes("keepalive_tone.wav") && !ka.paused, "tone restored after occupied");
        assert.equal(media.metadata.title, "Booking VIP-13 – enjoying meal");
        assert.equal(miniView.getState().status, "occupied");
        assert.ok(!document.getElementById("df-push-readiness-bar").hidden, "bar stays while the booking is active");

        // operation_closed afterwards: still announced, cleanup only after it finished.
        await deliver({ type: "thankyou", booking_id: 41, status: "operation_closed", message_id: 41, booking_no: "VIP-13", title: "Operation Closed" });
        assert.ok(blobSources[ka.src]?.includes("kind=closed"), "closing announcement plays");
        assert.equal(audioSvc.hasActiveBooking(), false, "booking finished");
        assert.equal(audioSvc.isActive(), true, "monitoring continues");
        ka.wrap(); ka.wrap(); await flush();
        assert.ok(blobSources[ka.src]?.includes("kind=closed"), "still playing the last call");
        ka.wrap(); await flush();
        assert.equal(media.metadata.title, "Monitoring your bookings", "card back to monitoring after the final announcement");
        assert.ok(srcOf(ka.src).includes("keepalive_tone.wav") && !ka.paused, "keep-alive tone continues");
    }

    // ── Cancellation ends the lifecycle (booking 51) ──
    {
        setVisibility("visible");
        audioSvc.onBookingTracked({ booking_id: 51, booking_no: "AB-105", status: "waiting" }, 51);
        await flush();
        const ka = audios.filter((a) => srcOf(a.src).includes("keepalive_tone.wav")).at(-1);
        setVisibility("hidden");
        await deliver({ type: "dinestatus", booking_id: 51, status: "booking_cancelled", message_id: 50, booking_no: "AB-105", title: "Order Booking_cancelled" });
        assert.ok(ka.src.includes("/api/dine-voice-audio/") && ka.src.includes("kind=cancelled") && ka.src.includes("booking_no=AB-105"), "cancel announcement");
        assert.equal(audioSvc.isActive(), true, "cancellation does not end monitoring");
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.ok(srcOf(ka.src).includes("keepalive_tone.wav") && !ka.paused, "tone after the cancel announcement");
        assert.equal(media.metadata.title, "Monitoring your bookings");
        // Leaving monitoring explicitly releases everything; duplicate cleanup is harmless.
        audioSvc.stop(); audioSvc.stop();
        assert.equal(media.metadata, null);
        assert.ok(ka.paused && ka.src === "", "keep-alive released on stop");
    }

    // ── Multiple bookings are independent; one alert never cuts another (bookings 61, 62) ──
    {
        setVisibility("visible");
        // The customer OKs the popups still waiting (11's, then 41's closed): a popup is never
        // replaced by another booking's, so each one needs its own OK.
        await okAllPopups();
        audioSvc.onBookingTracked({ booking_id: 61, booking_no: "T-24", status: "waiting" }, 61);
        audioSvc.onBookingTracked({ booking_id: 62, booking_no: "VIP-12", status: "waiting" }, 62);
        await sleep(1700); await flush();
        const ka = audios.filter((a) => srcOf(a.src).includes("keepalive_tone.wav")).at(-1);
        assert.equal(media.metadata.title, "Booking VIP-12 – waiting for table", "latest tracked booking on the card");
        setVisibility("hidden");

        // 61 allocated starts; 61 closed + 62 allocated arrive while it plays → queued, not cutting it.
        await deliver({ type: "dinestatus", booking_id: 61, status: "allocated", message_id: 60, booking_no: "T-24" });
        const first = ka.src;
        assert.ok(blobSources[first]?.includes("booking_no=T-24") && blobSources[first].includes("kind=table_ready"));
        const vibBefore = vibrations.length;
        await deliver({ type: "thankyou", booking_id: 61, status: "operation_closed", message_id: 61, booking_no: "T-24" });
        await deliver({ type: "dinestatus", booking_id: 62, status: "allocated", message_id: 62, booking_no: "VIP-12" });
        assert.equal(ka.src, first, "queued alerts do not interrupt the current announcement");
        assert.equal(audioSvc.isAlertPlaying(), true);
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.ok(blobSources[ka.src]?.includes("kind=closed") && blobSources[ka.src].includes("T-24"), "61 closed plays next");
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.ok(blobSources[ka.src]?.includes("kind=table_ready") && blobSources[ka.src].includes("VIP-12"), "then 62 allocated");
        assert.ok(vibrations.length > vibBefore, "each alert still vibrates");
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.equal(audioSvc.isActive(), true, "62 still active after 61 closed");
        assert.ok(srcOf(ka.src).includes("keepalive_tone.wav") && !ka.paused);
        assert.equal(media.metadata.title, "Booking VIP-12 – table ready", "card moved to the remaining booking");
    }

    // ── Background → foreground → background handover (Food Flash two-player mechanism) ──
    {
        const ka = audios.filter((a) => srcOf(a.src).includes("keepalive_tone.wav") || a.src.startsWith("blob:")).at(-1);
        await deliver({ type: "dine_manager", booking_id: 62, status: "hello", message_id: 63, booking_no: "VIP-12" });
        assert.ok(blobSources[ka.src]?.includes("kind=manager_message"), "background announcement on the keep-alive");
        ka.wrap(); // first call done in the background
        const t0 = timeline.length; spokenTexts.length = 0;
        const shows = popupShows; const before = existingPlays(); const n = audios.length;
        setVisibility("visible"); await flush();
        assert.ok(srcOf(ka.src).includes("keepalive_tone.wav") && !ka.paused && ka.loop, "background player back on the tone (not paused)");
        assert.ok(blobSources[unlocked.src]?.includes("kind=manager_message") && !unlocked.paused, "announcement continues on the foreground player");
        assert.equal(voicesPlaying().length, 1, "never two voices");
        assert.equal(voiceStartsSince(t0), 1, "restarted once");
        assert.equal(audios.length, n, "no new player");
        assert.equal(popupShows, shows + 1, "its popup shown silently");
        assert.equal(spokenTexts.length, 0, "no speech over the announcement");
        assert.equal(existingPlays(), before, "no chime");
        assert.ok(lastDiag("BG_AUDIO_HANDOVER")?.reason === "to_foreground");
        // Restarted from the beginning: a full cycle of 3 calls on screen.
        unlocked.wrap(); unlocked.wrap();
        assert.ok(blobSources[unlocked.src]?.includes("kind=manager_message"), "3rd call still to come after restart");
        // A visible push meanwhile waits its turn.
        await deliver({ type: "dine_manager", booking_id: 62, status: "second", message_id: 64, booking_no: "VIP-12" });
        assert.ok(blobSources[unlocked.src]?.includes("kind=manager_message") && !unlocked.paused, "not cut by the queued push");
        unlocked.wrap(); await flush();
        assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED").message_id, 64, "queued update plays next");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /fg=1/);
        assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED").branch, "foreground_element");
        // Foreground → background: one call done on screen, the rest on the keep-alive.
        unlocked.wrap();
        const t1 = timeline.length;
        setVisibility("hidden"); await flush();
        assert.ok(isChimeReady(unlocked), "foreground player stopped and given back");
        assert.ok(blobSources[ka.src]?.includes("kind=manager_message") && !ka.paused, "continues on the background player");
        assert.equal(voicesPlaying().length, 1, "never two voices");
        assert.equal(voiceStartsSince(t1), 1);
        assert.equal(lastDiag("BG_AUDIO_HANDOVER").reason, "to_background");
        ka.wrap();
        assert.ok(blobSources[ka.src]?.includes("kind=manager_message"), "count continues (2 of 3)");
        ka.wrap(); await flush();
        assert.ok(srcOf(ka.src).includes("keepalive_tone.wav") && !ka.paused, "cycle complete → tone");
        assert.equal(existingPlays(), before, "still no chime");
        await idle();
    }

    // ── Keep-alive restore failure is detected and logged ──
    {
        setVisibility("hidden");
        const ka = audios.filter((a) => srcOf(a.src).includes("keepalive_tone.wav") || a.src.startsWith("blob:")).at(-1);
        await deliver({ type: "dine_manager", booking_id: 62, status: "r", message_id: 65, booking_no: "VIP-12" });
        shouldFail = (a) => srcOf(a.src).includes("keepalive_tone.wav");
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.ok(lastDiag("BG_AUDIO_KEEPALIVE_RESTORE_FAILED"), "restore failure logged");
        shouldFail = () => false;
    }

    // ══ Coordinated audio: one sound per update in the foreground and background ══
    const voiceStarts = voiceStartsSince;
    const captureSnoozeTimer = async (act) => {
        // Run `act` with setTimeout intercepted for the 60 s Snooze delay; returns that callback.
        const realSetTimeout = globalThis.setTimeout;
        let snoozeFn = null;
        globalThis.setTimeout = (fn, ms, ...rest) => {
            if (ms === 60000) { snoozeFn = fn; return 0; }
            return realSetTimeout(fn, ms, ...rest);
        };
        try { await act(); } finally { globalThis.setTimeout = realSetTimeout; }
        return snoozeFn;
    };
    setVisibility("visible"); await flush(); await idle();
    await okAllPopups();

    // 1. Foreground, recording unavailable (endpoint + memory copy + Web Audio all fail) → speech only, after failure.
    {
        voiceEndpointOk = false; badVoiceDecode = true;
        shouldFail = (a) => /dine-voice-audio|blob:voice/.test(a.src);
        const t0 = timeline.length; const before = existingPlays(); spokenTexts.length = 0;
        await deliver({ type: "dine_manager", booking_id: 62, status: "fallback", message_id: 70, booking_no: "VIP-12" });
        await sleep(100);
        assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED").branch, "tts_fallback");
        assert.equal(spokenTexts.length, 1, "speech fallback once");
        const events = timeline.slice(t0);
        const speakAt = events.indexOf("speak");
        assert.ok(speakAt > 0 && events.slice(0, speakAt).some((e) => e.startsWith("fail:")), "speech only after the recording failed");
        assert.equal(events.filter((e) => e.startsWith("play:") && /dine-voice-audio|blob:voice|bell|0112/.test(e)).length, 0, "no recording/bell/chime played");
        assert.equal(existingPlays(), before, "no popup chime with speech");
        assert.equal(audioSvc.isAlertPlaying(), true, "queue held while speaking");
        await idle();
        voiceEndpointOk = true; badVoiceDecode = false; shouldFail = () => false;
    }

    await okAllPopups(); // previous scenario's popups OK'd: each scenario starts with no popup
    // 2. Booking entry (usercheck) for a status without a recording → speech directly, no chime.
    {
        const t0 = timeline.length; const before = existingPlays(); spokenTexts.length = 0; const shows = popupShows;
        await alertUi.remind({ type: "dinestatus", status: "waiting", booking_id: 63, booking_no: "VIP-14", token_no: 901 }, "usercheck");
        await sleep(100);
        assert.match(spokenTexts[0] || "", /waiting for table allocation/);
        assert.equal(voiceStarts(t0), 0);
        assert.equal(existingPlays(), before);
        assert.equal(popupShows, shows + 1, "popup shown (silent)");
        await idle();
    }

    await okAllPopups(); // previous scenario's popups OK'd: each scenario starts with no popup
    // 3. Page hidden while speech runs → speech cancelled, then the next update as a recording (never together).
    {
        voiceEndpointOk = false; badVoiceDecode = true;
        shouldFail = (a) => /dine-voice-audio|blob:voice/.test(a.src);
        await deliver({ type: "dine_manager", booking_id: 62, status: "speaking", message_id: 71, booking_no: "VIP-12" });
        await sleep(50);
        assert.ok(speechSynthesis.speaking, "speech running");
        voiceEndpointOk = true; badVoiceDecode = false; shouldFail = () => false;
        const cancels = speechCancels; const t0 = timeline.length;
        setVisibility("hidden"); await flush();
        assert.equal(speechCancels, cancels + 1, "speech cancelled when the page is hidden");
        assert.equal(speechSynthesis.speaking, false);
        await deliver({ type: "dine_manager", booking_id: 62, status: "after hide", message_id: 72, booking_no: "VIP-12" });
        const events = timeline.slice(t0);
        const firstVoice = events.findIndex((e) => /^play:.*(dine-voice-audio|blob:voice)/.test(e));
        assert.ok(firstVoice > events.indexOf("cancel"), "recording starts only after speech stopped");
        const ka = audios.filter((a) => /blob:voice|dine-voice-audio/.test(a.src)).at(-1);
        ka.wrap(); ka.wrap(); ka.wrap(); await idle();
        setVisibility("visible"); await flush(); await idle();
    }

    await okAllPopups(); // previous scenario's popups OK'd: each scenario starts with no popup
    // 4. Snooze reminder while visible → coordinated recording, silent popup, no speech/chime.
    {
        const data = { type: "dinestatus", status: "allocated", booking_id: 62, booking_no: "VIP-12", token_no: 592, message_id: 80 };
        await notificationSvc.showNotificationModal(data, "push", { silent: true });
        const fn = await captureSnoozeTimer(async () => { document.getElementById("disable-notifications").dispatch("click"); await flush(); });
        assert.equal(typeof fn, "function", "Snooze timer set (60 s, unchanged)");
        const t0 = timeline.length; const before = existingPlays(); spokenTexts.length = 0; const r = reminders.length; const shows = popupShows;
        fn(); await flush();
        assert.equal(reminders.length, r + 1, "reminder routed to the coordinated handler");
        assert.equal(voiceStarts(t0), 1, "recording plays for the reminder");
        assert.equal(spokenTexts.length, 0); assert.equal(existingPlays(), before);
        assert.equal(popupShows, shows + 1, "reminder popup shown");
        const ka = audios.filter((a) => /blob:voice|dine-voice-audio/.test(a.src)).at(-1);
        ka.wrap(); ka.wrap(); ka.wrap(); await idle();
    }

    await okAllPopups(); // previous scenario's popups OK'd: each scenario starts with no popup
    // 5. Snooze reminder while hidden → background recording, popup waits, no speech/chime.
    {
        const data = { type: "dinestatus", status: "allocated", booking_id: 62, booking_no: "VIP-12", token_no: 592, message_id: 81 };
        await notificationSvc.showNotificationModal(data, "push", { silent: true });
        const fn = await captureSnoozeTimer(async () => { document.getElementById("disable-notifications").dispatch("click"); await flush(); });
        setVisibility("hidden"); await flush();
        const t0 = timeline.length; const before = existingPlays(); spokenTexts.length = 0; const shows = popupShows;
        fn(); await flush();
        assert.equal(voiceStarts(t0), 1, "background recording for the reminder");
        assert.equal(popupShows, shows, "popup deferred while hidden");
        assert.equal(spokenTexts.length, 0); assert.equal(existingPlays(), before);
        const ka = audios.filter((a) => /blob:voice|dine-voice-audio/.test(a.src)).at(-1);
        ka.wrap(); ka.wrap(); ka.wrap(); await idle();
        setVisibility("visible"); await flush(); await idle();
        assert.equal(popupShows, shows + 1, "deferred reminder popup on return");
        assert.equal(spokenTexts.length, 0, "recording already said it");
    }

    await okAllPopups(); // previous scenario's popups OK'd: each scenario starts with no popup
    // 6. After reload: expired Snooze + booking-entry check for the same update → announced once.
    {
        const data = { type: "dinestatus", status: "allocated", booking_id: 62, booking_no: "VIP-12", token_no: 592, message_id: 82 };
        await notificationSvc.showNotificationModal(data, "push", { silent: true });
        await captureSnoozeTimer(async () => { document.getElementById("disable-notifications").dispatch("click"); await flush(); });
        const t0 = timeline.length; const r = reminders.length;
        const realNow = Date.now;
        Date.now = () => realNow() + 61000; // reload after the Snooze expired
        try {
            notificationSvc.initNotificationModal(fakeModal, modalOptions({ activeToken: "592" }));
        } finally { Date.now = realNow; }
        await flush();
        await alertUi.remind({ type: "dinestatus", status: "allocated", booking_id: 62, booking_no: "VIP-12", token_no: 592 }, "usercheck");
        await flush();
        assert.equal(reminders.length, r + 1, "restored reminder routed to the coordinated handler");
        assert.equal(voiceStarts(t0), 1, "one announcement, not two");
        const ka = audios.filter((a) => /blob:voice|dine-voice-audio/.test(a.src)).at(-1);
        ka.wrap(); ka.wrap(); ka.wrap(); await idle();
        assert.equal(voiceStarts(t0), 1, "nothing queued behind it");
    }

    await okAllPopups(); // previous scenario's popups OK'd: each scenario starts with no popup
    // 7. Same push twice (visible) → one announcement.
    {
        const t0 = timeline.length;
        const dup = { type: "dine_manager", booking_id: 62, status: "dup", message_id: 90, booking_no: "VIP-12" };
        await deliver(dup); await deliver(dup);
        const ka = audios.filter((a) => /blob:voice|dine-voice-audio/.test(a.src)).at(-1);
        ka.wrap(); ka.wrap(); ka.wrap(); await idle();
        assert.equal(voiceStarts(t0), 1, "duplicate push not replayed");
    }

    await okAllPopups(); // previous scenario's popups OK'd: each scenario starts with no popup
    // ══ Acknowledgement, repeat cycles, Pause/Play and monitoring lifecycle ══
    const srcInfo = (el) => blobSources[el.src] || el.src;
    const playsOf = (from, ref) => timeline.slice(from).filter((e) => e.startsWith("play:") && srcInfo({ src: e.slice(5) }).includes(ref)).length;
    const okFor = async (data) => {
        await notificationSvc.showNotificationModal(data, "push", { silent: true });
        document.getElementById("ok-notification").dispatch("click"); await flush();
    };
    const snoozeFor = async (data) => {
        await notificationSvc.showNotificationModal(data, "push", { silent: true });
        const before = new Set(longTimers.keys());
        document.getElementById("disable-notifications").dispatch("click"); await flush();
        const added = [...longTimers].find(([id, t]) => !before.has(id) && t.stack.includes("notificationService"));
        return added ? () => { longTimers.delete(added[0]); added[1].fn(); } : null;
    };
    const A = (extra) => ({ booking_id: 81, booking_no: "A-81", token_no: 8101, ...extra });
    const B = (extra) => ({ booking_id: 82, booking_no: "B-82", token_no: 8201, ...extra });
    const C = (extra) => ({ booking_id: 83, booking_no: "C-83", token_no: 8301, ...extra });
    await idle();
    for (const id of [11, 41, 51, 61, 62, 63]) ackPopup({ booking_id: id }, "ok");
    assert.equal(repeatTimers().length, 0, "earlier popups acknowledged: no cycles pending");
    audioSvc.onBookingTracked(A({ status: "waiting" }), 81);
    audioSvc.onBookingTracked(B({ status: "waiting" }), 82);
    await sleep(1700); await flush();
    const KA = audios.filter((a) => a !== unlocked && srcOf(a.src).includes("keepalive_tone.wav")).at(-1);
    assert.ok(KA && !KA.paused, "monitoring tone running");

    // OK on the booking that is playing: stops it and its queued announcement; B plays at once.
    {
        setVisibility("hidden"); await flush();
        await deliver(A({ type: "dinestatus", status: "allocated", message_id: 200 }));
        assert.ok(srcInfo(KA).includes("booking_no=A-81") && srcInfo(KA).includes("kind=table_ready"));
        await deliver(B({ type: "dinestatus", status: "allocated", message_id: 201 }));
        await deliver(A({ type: "dine_manager", status: "come", message_id: 202 }));
        const t0 = timeline.length; const fb = fallbackSounds.length;
        await okFor(A({ type: "dinestatus", status: "allocated", message_id: 200 }));
        assert.equal(acks.at(-1)[1], "ok");
        assert.equal(String(acks.at(-1)[0].booking_id), "81", "OK carries booking_id");
        assert.ok(srcInfo(KA).includes("booking_no=B-82") && srcInfo(KA).includes("kind=table_ready") && !KA.paused, "B continues straight away");
        assert.equal(voicesPlaying().length, 1);
        KA.wrap(); KA.wrap(); KA.wrap(); await idle();
        assert.equal(playsOf(t0, "A-81"), 0, "A's queued announcement dropped");
        assert.equal(fallbackSounds.length, fb, "no fallback chime for the dropped announcements");
        assert.equal(audioSvc.isAwaitingAcknowledgement(81), false);
        assert.equal(audioSvc.isAwaitingAcknowledgement(82), true, "B still waits for its own OK");
        assert.equal(repeatTimers().length, 1, "only B repeats");
        assert.equal(audioSvc.isActive(), true, "monitoring untouched by OK");
        assert.ok(srcOf(KA.src).includes("keepalive_tone.wav") && !KA.paused);
        ackPopup(A(), "ok"); ackPopup(A(), "ok"); // idempotent
        assert.equal(repeatTimers().length, 1);
    }

    // OK on a queued booking while another plays: the playing one is not cut.
    {
        await deliver(B({ type: "dine_manager", status: "b1", message_id: 203 }));
        const playing = KA.src;
        await deliver(A({ type: "dine_manager", status: "a1", message_id: 204 }));
        const t0 = timeline.length;
        await okFor(A({ type: "dine_manager", status: "a1", message_id: 204 }));
        assert.equal(KA.src, playing, "B not interrupted"); assert.ok(!KA.paused);
        KA.wrap(); KA.wrap(); KA.wrap(); await idle();
        assert.equal(playsOf(t0, "A-81"), 0, "queued A removed");
    }

    // Snooze: stops A now (and its queued one), B's queued announcement continues, reminder after 60 s.
    {
        const t0 = timeline.length;
        await deliver(A({ type: "dinestatus", status: "allocated", message_id: 205 }));
        await deliver(A({ type: "dine_manager", status: "a2", message_id: 206 }));
        await deliver(B({ type: "dine_manager", status: "b2", message_id: 207 }));
        const fn = await snoozeFor(A({ type: "dinestatus", status: "allocated", message_id: 205 }));
        assert.equal(typeof fn, "function", "Snooze reminder scheduled (existing 60 s)");
        assert.equal(acks.at(-1)[1], "snooze");
        assert.ok(srcInfo(KA).includes("booking_no=B-82") && srcInfo(KA).includes("kind=manager_message"), "B's queued announcement plays");
        KA.wrap(); KA.wrap(); KA.wrap(); await idle();
        assert.equal(playsOf(t0, "A-81"), 1, "A's queued announcement did not defeat Snooze");
        assert.equal(audioSvc.isAwaitingAcknowledgement(81), false);
        const t1 = timeline.length;
        fn(); await flush();
        assert.ok(srcInfo(KA).includes("booking_no=A-81") && srcInfo(KA).includes("kind=table_ready"), "reminder announces A again");
        assert.equal(audioSvc.isAwaitingAcknowledgement(81), true, "reminder waits for OK again");
        KA.wrap(); KA.wrap(); KA.wrap(); await idle();
        assert.equal(playsOf(t1, "A-81"), 1);
    }

    // Final statuses: no Snooze; a pending reminder for a booking that has ended is dropped.
    {
        const fnA = await snoozeFor(A({ type: "dinestatus", status: "allocated", message_id: 208 }));
        await deliver(A({ type: "dinestatus", status: "booking_cancelled", message_id: 209, title: "Booking Cancelled" }));
        assert.ok(srcInfo(KA).includes("kind=cancelled"), "cancel announcement unchanged");
        KA.wrap(); KA.wrap(); KA.wrap(); await idle();
        const t1 = timeline.length; const r = reminders.length;
        fnA(); await flush();
        assert.equal(reminders.length, r + 1, "Snooze timer fired");
        assert.equal(voiceStartsSince(t1), 0, "but nothing announced for the cancelled booking");
        await notificationSvc.showNotificationModal(A({ type: "dinestatus", status: "booking_cancelled", message_id: 209 }), "push", { silent: true });
        const snoozeBtn = document.getElementById("disable-notifications");
        assert.equal(snoozeBtn.disabled, true, "Snooze disabled for a final status");
        const n = longTimers.size; const a = acks.length;
        snoozeBtn.dispatch("click"); await flush();
        assert.equal(longTimers.size, n, "no Snooze timer for a final status");
        assert.equal(acks.length, a, "Snooze inert");
        document.getElementById("ok-notification").dispatch("click"); await flush();
        assert.equal(acks.at(-1)[1], "ok", "OK still acknowledges it");
        assert.equal(audioSvc.isAwaitingAcknowledgement(81), false);
        await notificationSvc.showNotificationModal(B({ type: "dine_manager", status: "x", message_id: 210 }), "push", { silent: true });
        assert.equal(snoozeBtn.disabled, false, "Snooze back for an active booking");
        document.getElementById("ok-notification").dispatch("click"); await flush();
        assert.equal(repeatTimers().length, 0);
    }

    // Foreground: three plays per cycle, cycles repeat until OK; popup re-shown silently each cycle.
    {
        setVisibility("visible"); await flush(); await idle();
        const shows = popupShows; const t0 = timeline.length; const before = existingPlays(); const n = audios.length;
        await deliver(B({ type: "dinestatus", status: "allocated", message_id: 220 }));
        assert.ok(srcInfo(unlocked).includes("booking_no=B-82") && !unlocked.paused, "foreground player");
        assert.equal(popupShows, shows + 1);
        // A tap that unlocks sound again / a test chime during the announcement: same element, no chime.
        await AppUtils.unlockNotificationSound();
        AppUtils.playNotificationSound("alert_strong", 1);
        assert.ok(!unlocked.paused && srcInfo(unlocked).includes("B-82"), "unlock does not cut the announcement");
        assert.equal(audios.length, n, "unlock reuses the element on Dine Flash");
        assert.equal(existingPlays(), before, "no chime over the announcement");
        unlocked.wrap(); unlocked.wrap(); unlocked.wrap(); await idle();
        assert.deepEqual(
            { plays: audioSvc.getAnnouncementPolicy().plays, repeat: audioSvc.getAnnouncementPolicy().repeatIntervalMs },
            { plays: 3, repeat: 60000 },
        );
        assert.equal(repeatTimers().length, 1, "next cycle scheduled while unacknowledged");
        runRepeatTimers(); await flush();
        assert.ok(srcInfo(unlocked).includes("booking_no=B-82") && srcInfo(unlocked).includes("kind=table_ready"), "next cycle");
        assert.equal(popupShows, shows + 2, "popup re-presented with the cycle");
        assert.equal(voiceStartsSince(t0), 2);
        unlocked.wrap(); unlocked.wrap(); unlocked.wrap(); await idle();
        assert.equal(repeatTimers().length, 1, "and again");
        await okFor(B({ type: "dinestatus", status: "allocated", message_id: 220 }));
        assert.equal(repeatTimers().length, 0, "OK ends the cycles");
        assert.equal(existingPlays(), before, "no chime at any point");
    }

    // Opening the page from the Android notification (visibility only) never acknowledges.
    {
        setVisibility("hidden"); await flush();
        await deliver(B({ type: "dine_manager", status: "tap", message_id: 221 }));
        const a = acks.length; const ackDiags = diagSteps.filter((d) => d.step === "BG_AUDIO_BOOKING_ACK").length;
        setVisibility("visible"); await flush();
        assert.equal(acks.length, a, "no OK / Snooze");
        assert.equal(diagSteps.filter((d) => d.step === "BG_AUDIO_BOOKING_ACK").length, ackDiags, "no cancellation");
        assert.equal(audioSvc.isAwaitingAcknowledgement(82), true, "still waiting for the in-page OK");
        assert.ok(srcInfo(unlocked).includes("kind=manager_message") && !unlocked.paused, "announcement continues on screen");
        unlocked.wrap(); unlocked.wrap(); unlocked.wrap(); await idle();
        await okFor(B({ type: "dine_manager", status: "tap", message_id: 221 }));
    }

    // Foreground player blocked during a handover → the background player keeps the announcement.
    {
        setVisibility("hidden"); await flush();
        await deliver(B({ type: "dine_manager", status: "blocked", message_id: 222 }));
        shouldFail = (a) => a === unlocked && /voice|dine-voice-audio/.test(a.src);
        setVisibility("visible"); await flush();
        assert.ok(isChimeReady(unlocked), "failed foreground player given back");
        assert.ok(srcInfo(KA).includes("kind=manager_message") && !KA.paused, "background player takes over");
        assert.equal(voicesPlaying().length, 1);
        shouldFail = () => false;
        KA.wrap(); KA.wrap(); KA.wrap(); await idle();
        await okFor(B({ type: "dine_manager", status: "blocked", message_id: 222 }));
        setVisibility("hidden"); await flush();
    }

    // Media Session Pause: every source silent, new announcements held; Play resumes, then the queue.
    {
        audioSvc.onBookingTracked(C({ status: "waiting" }), 83);
        await deliver(B({ type: "dine_manager", status: "p1", message_id: 230 }));
        KA.wrap(); // 1 of 3 done
        const starts = bufferStarts.length; const t0 = timeline.length;
        media.handlers.pause(); await flush();
        assert.equal(voicesPlaying().length, 0, "Pause silences the announcement");
        assert.ok(KA.paused, "keep-alive paused");
        assert.equal(media.playbackState, "paused");
        assert.equal(audioSvc.isPaused(), true);
        KA.systemPause(); await flush();
        assert.equal(bufferStarts.length, starts, "no Web Audio continuation after Pause");
        await deliver(C({ type: "dine_manager", status: "p2", message_id: 231 }));
        assert.equal(voiceStartsSince(t0), 0, "new announcement held while paused");
        assert.equal(audioSvc.isAlertPlaying(), true);
        assert.equal(fallbackSounds.length >= 0 && existingPlays() >= 0, true);
        media.handlers.play(); await flush();
        assert.equal(media.playbackState, "playing");
        assert.ok(srcInfo(KA).includes("B-82") && srcInfo(KA).includes("kind=manager_message") && !KA.paused, "held announcement resumes");
        assert.equal(voicesPlaying().length, 1);
        KA.wrap();
        assert.ok(srcInfo(KA).includes("B-82"), "only the remaining calls (2 of 3)");
        KA.wrap(); await flush();
        assert.ok(srcInfo(KA).includes("C-83") && srcInfo(KA).includes("kind=manager_message"), "then the held update");
        KA.wrap(); KA.wrap(); KA.wrap(); await idle();
        assert.ok(srcOf(KA.src).includes("keepalive_tone.wav") && !KA.paused);
    }

    // Pause during a Web Audio announcement stops all scheduled sources.
    {
        KA.paused = true; // media focus lost
        bufferStarts.length = 0; bufferStops.length = 0;
        await deliver(B({ type: "dine_manager", status: "wa", message_id: 232 }));
        assert.equal(bufferStarts.length, 3);
        media.handlers.pause(); await flush();
        assert.equal(bufferStops.length, 3, "every Web Audio source stopped");
        await sleep(3500); await flush();
        assert.equal(audioSvc.isAlertPlaying(), true, "held, not silently completed");
        media.handlers.play(); await flush();
        assert.ok(srcInfo(KA).includes("B-82") && !KA.paused, "resumed on the keep-alive player");
        KA.wrap(); KA.wrap(); KA.wrap(); await idle();
    }

    // Zero active bookings: monitoring, tone, media card and wake lock stay.
    {
        const V = (extra) => ({ booking_id: 62, booking_no: "VIP-12", token_no: 592, ...extra });
        for (const [bk, mk] of [[B, 240], [C, 241], [V, 242]]) {
            await deliver(bk({ type: "thankyou", status: "operation_closed", message_id: mk }));
            KA.wrap(); KA.wrap(); KA.wrap(); await idle();
        }
        for (const id of [62, 81, 82, 83]) ackPopup({ booking_id: id }, "ok");
        assert.equal(audioSvc.hasActiveBooking(), false);
        assert.equal(audioSvc.isActive(), true, "monitoring continues with zero bookings");
        assert.ok(srcOf(KA.src).includes("keepalive_tone.wav") && !KA.paused);
        assert.equal(media.metadata.title, "Monitoring your bookings");
        const locks = wakeLocks.length;
        setVisibility("visible"); await flush();
        assert.ok(wakeLocks.length >= locks, "wake lock kept / requested while monitoring");
        assert.ok(wakeLocks.length > 0 && !wakeLocks.at(-1).released, "wake lock held with zero bookings");
    }

    // Leaving the page releases everything; returning restores monitoring and a held announcement.
    {
        audioSvc.onBookingTracked({ booking_id: 84, booking_no: "D-84", status: "waiting" }, 84);
        setVisibility("hidden"); await flush();
        await deliver({ type: "dine_manager", booking_id: 84, booking_no: "D-84", status: "leave", message_id: 250 });
        assert.ok(srcInfo(KA).includes("D-84"));
        const lock = wakeLocks.at(-1);
        dispatchEvent(new CustomEvent("pagehide")); await flush();
        assert.ok(KA.paused && KA.src === "", "keep-alive released on pagehide");
        assert.equal(voicesPlaying().length, 0, "announcement silenced on pagehide");
        assert.equal(media.metadata, null, "media card released");
        assert.ok(lock.released, "wake lock released");
        assert.equal(audioSvc.isActive(), true, "monitoring intent kept for the return");
        dispatchEvent(new CustomEvent("pageshow")); await flush();
        const KA2 = audios.filter((a) => a !== unlocked && a !== KA && (srcOf(a.src).includes("keepalive_tone.wav") || /blob:voice|dine-voice-audio/.test(a.src))).at(-1);
        assert.ok(KA2 && KA2 !== KA && !KA2.paused, "new keep-alive player on return");
        assert.ok(srcInfo(KA2).includes("D-84"), "held announcement resumes on return");
        assert.ok(media.metadata, "media card restored");
        KA2.wrap(); KA2.wrap(); KA2.wrap(); await idle();
        assert.ok(srcOf(KA2.src).includes("keepalive_tone.wav") && !KA2.paused);
        ackPopup({ booking_id: 84 }, "ok");
    }

    // Voice Calling Settings: adapter → policy (plays, gap, cycle interval, max cycles) and voice URL.
    {
        // Same specifier as the service's import, so this is the service's adapter instance.
        const { default: settingsAdapter } = await import(
            pathToFileURL(`${JS_ROOT}/dineflash/services/callingSettingsAdapter.js`).href + "?v=20270101_1"
        );
        const settingsByVendor = {
            771: { source: "outlet", version: "ver771", calling_settings: { voice_enabled: true, voice_call_mode: "limited", voice_repeat_count: 2, voice_interval_sec: 3, locked_repeat_enabled: true, locked_repeat_interval_sec: 60, locked_repeat_max: 2 } },
            772: { source: "company", version: "ver772", calling_settings: { voice_enabled: true, voice_call_mode: "continuous", voice_repeat_count: 7, voice_interval_sec: 2, locked_repeat_enabled: false, locked_repeat_interval_sec: 60, locked_repeat_max: 1 } },
            773: { source: "builtin", version: "", calling_settings: { voice_enabled: true, voice_call_mode: "continuous", voice_repeat_count: 3, voice_interval_sec: 1, locked_repeat_enabled: true, locked_repeat_interval_sec: 60, locked_repeat_max: 10 } },
            777: { source: "outlet", version: "ver777", calling_settings: { voice_enabled: true, voice_call_mode: "continuous", voice_repeat_count: 3, voice_interval_sec: 4, locked_repeat_enabled: true, locked_repeat_interval_sec: 60, locked_repeat_max: 10 } },
            775: { source: "outlet", version: "ver775", calling_settings: { voice_enabled: false, voice_call_mode: "limited", voice_repeat_count: 1, voice_interval_sec: 0, locked_repeat_enabled: false, locked_repeat_interval_sec: 15, locked_repeat_max: 30 } },
        };
        const settingsFetches = [];
        const prevFetch = globalThis.fetch;
        globalThis.fetch = async (url, opts) => {
            const u = String(url);
            if (u.includes("/api/dine-calling-settings/")) {
                settingsFetches.push(u);
                const vid = new URL(u, "https://x.test").searchParams.get("vendor_id");
                if (vid === "774") return { ok: false, status: 500 };
                const body = settingsByVendor[vid] || settingsByVendor[773];
                return { ok: true, json: async () => body };
            }
            return prevFetch(url, opts);
        };
        const currentKA = () => audios.filter((a) => a !== unlocked && !a.paused && (srcOf(a.src).includes("keepalive_tone.wav") || /blob:voice|dine-voice-audio/.test(a.src))).at(-1);
        const LEGACY = { plays: 3, tailMs: 900, repeatIntervalMs: 60000 };
        await idle();
        assert.equal(repeatTimers().length, 0, "no cycles pending before the settings checks");

        // Not configured / unknown / fetch failure → the legacy policy object, unchanged.
        for (const vid of ["773", "774"]) {
            await settingsAdapter.prefetch(vid);
            const policy = audioSvc.getAnnouncementPolicy({ vendor_id: vid });
            assert.deepEqual({ ...policy }, LEGACY, `vendor ${vid}: legacy policy`);
            assert.ok(Object.isFrozen(policy) && policy.maxCycles === undefined);
        }
        assert.ok(settingsFetches.some((u) => u.endsWith("vendor_id=773")) && settingsFetches.some((u) => u.endsWith("vendor_id=774")));

        // Mapping of configured outlets.
        await Promise.all(["771", "772", "775"].map((v) => settingsAdapter.prefetch(v)));
        assert.deepEqual({ ...audioSvc.getAnnouncementPolicy({ vendor_id: 771 }) }, { plays: 2, tailMs: 3000, repeatIntervalMs: 60000, maxCycles: 2 }, "limited");
        assert.deepEqual({ ...audioSvc.getAnnouncementPolicy({ vendor_id: 772 }) }, { plays: 3, tailMs: 2000, repeatIntervalMs: 60000, maxCycles: Infinity }, "continuous: until OK / Snooze, 3 calls per cycle");
        assert.deepEqual({ ...audioSvc.getAnnouncementPolicy({ vendor_id: 775 }) }, { plays: 1, tailMs: 0, repeatIntervalMs: 15000, maxCycles: 1 }, "limited, cycles off: one cycle");
        // Out-of-range values from a tampered response are clamped, never endless.
        settingsAdapter._cache.set("776", { source: "outlet", version: "x", at: Date.now(), settings: { voice_call_mode: "limited", voice_repeat_count: 999, voice_interval_sec: -5, locked_repeat_enabled: true, locked_repeat_interval_sec: 1, locked_repeat_max: 1e9 } });
        assert.deepEqual({ ...audioSvc.getAnnouncementPolicy({ vendor_id: 776 }) }, { plays: 10, tailMs: 0, repeatIntervalMs: 15000, maxCycles: 30 });

        // Limited outlet: 2 calls per cycle, gap 3 s in the recording, outlet + version in the URL, 2 cycles max.
        const L = (extra) => ({ booking_id: 91, booking_no: "L-91", token_no: 9101, vendor_id: 771, ...extra });
        setVisibility("hidden"); await flush();
        const update = L({ type: "dinestatus", status: "allocated", message_id: 300 });
        await deliver(update);
        let ka = currentKA();
        const info = srcInfo(ka);
        assert.ok(info.includes("booking_no=L-91") && info.includes("vendor_id=771") && info.includes("v=ver771") && info.includes("tail_ms=3000"), info);
        ka.wrap(); ka.wrap(); await idle();
        assert.equal(repeatTimers().length, 1, "cycle 1 done: next cycle scheduled");
        runRepeatTimers(); await flush();
        ka = currentKA();
        assert.ok(srcInfo(ka).includes("booking_no=L-91"), "cycle 2 announces again");
        ka.wrap(); ka.wrap(); await idle();
        assert.equal(repeatTimers().length, 0, "limited: no cycle after locked_repeat_max");
        assert.equal(lastDiag("BG_AUDIO_REPEAT_LIMIT").reason, "cycles=2/2");
        assert.equal(audioSvc.isAwaitingAcknowledgement(91), true, "popup still waits for OK (silently)");
        // A new update of the same booking counts its own cycles.
        await deliver(L({ type: "dine_manager", status: "m1", message_id: 301 }));
        ka = currentKA(); ka.wrap(); ka.wrap(); await idle();
        assert.equal(repeatTimers().length, 1, "new update: cycles start again");
        // OK stops it and clears the count.
        ackPopup(L(), "ok");
        assert.equal(repeatTimers().length, 0);
        assert.equal(audioSvc.isAwaitingAcknowledgement(91), false);

        // Continuous outlet: cycles never run out before OK / Snooze; 3 calls per cycle.
        const C2 = (extra) => ({ booking_id: 92, booking_no: "C-92", token_no: 9201, vendor_id: 772, ...extra });
        await deliver(C2({ type: "dinestatus", status: "allocated", message_id: 310 }));
        for (let cycle = 1; cycle <= 4; cycle++) {
            ka = currentKA();
            assert.ok(srcInfo(ka).includes("booking_no=C-92") && srcInfo(ka).includes("tail_ms=2000"), `cycle ${cycle}`);
            ka.wrap(); ka.wrap(); ka.wrap(); await idle();
            assert.equal(repeatTimers().length, 1, `continuous: cycle ${cycle + 1} scheduled`);
            runRepeatTimers(); await flush();
        }
        ka = currentKA(); ka.wrap(); ka.wrap(); ka.wrap(); await idle();
        // Snooze also ends the cycles (its own reminder comes from notificationService).
        const snoozeFn = await snoozeFor(C2({ type: "dinestatus", status: "allocated", message_id: 310 }));
        assert.equal(typeof snoozeFn, "function");
        assert.equal(repeatTimers().length, 0, "Snooze stops the cycles");
        assert.equal(audioSvc.isAwaitingAcknowledgement(92), false);

        // Not configured outlet: URL names the outlet (server decides) but no version; legacy gap.
        const B3 = (extra) => ({ booking_id: 93, booking_no: "B-93", token_no: 9301, vendor_id: 773, ...extra });
        await deliver(B3({ type: "dinestatus", status: "allocated", message_id: 320 }));
        ka = currentKA();
        assert.ok(srcInfo(ka).includes("vendor_id=773") && !srcInfo(ka).includes("v=") && srcInfo(ka).includes("tail_ms=900"));
        ka.wrap(); ka.wrap(); ka.wrap(); await idle();
        ackPopup(B3(), "ok");
        assert.equal(repeatTimers().length, 0);

        // Tracking a booking of an outlet whose settings are not loaded yet: they are fetched
        // and the delayed preload already uses their version and gap.
        assert.equal(settingsAdapter._cache.has("777"), false);
        const fetchedBefore = voiceFetches.length;
        audioSvc.onBookingTracked({ booking_id: 94, booking_no: "P-94", vendor_id: 777, status: "waiting" }, 94);
        await sleep(1700); await flush();
        const preloaded = voiceFetches.slice(fetchedBefore).filter((u) => u.includes("booking_no=P-94"));
        assert.equal(preloaded.length, 5, "5 announcements preloaded");
        assert.ok(preloaded.every((u) => u.includes("vendor_id=777") && u.includes("v=ver777") && u.includes("tail_ms=4000")), preloaded.join("\n"));

        // Voice OFF (outlet 775): only the bell — never speech synthesis, on either player.
        assert.equal(settingsAdapter.isVoiceEnabled({ vendor_id: 775 }), false);
        assert.equal(settingsAdapter.isVoiceEnabled({ vendor_id: 773 }), true, "not configured → voice on");
        assert.equal(settingsAdapter.isVoiceEnabled({ vendor_id: 777 }), true);
        const endCall = (el) => { el.currentTime = el.duration - 0.05; el.dispatch("timeupdate"); };
        const playsSince = (from, re) => timeline.slice(from).filter((e) => e.startsWith("play:") && re.test(srcInfo({ src: e.slice(5) }))).length;
        const bgPlayer = () => audios.filter((a) => a !== unlocked && !a.paused).at(-1);
        const resetFailures = () => { voiceEndpointOk = true; badVoiceDecode = false; shouldFail = () => false; ctxState = "running"; };
        let msg = 400;
        const V = (extra) => ({ type: "dinestatus", status: "allocated", booking_id: 95, booking_no: "V-95", token_no: 9501, vendor_id: 775, message_id: ++msg, ...extra });
        const okV = async () => { ackPopup(V(), "ok"); await flush(); await idle(); };

        // 1. Foreground, bell-only recording plays → bell only, no speech.
        {
            setVisibility("visible"); await flush(); await idle();
            spokenTexts.length = 0;
            await deliver(V());
            assert.ok(unlocked.src.includes("vendor_id=775") || srcInfo(unlocked).includes("vendor_id=775"), "bell-only recording on the foreground player");
            assert.equal(spokenTexts.length, 0, "voice off: no speech");
            endCall(unlocked); await idle();
            assert.equal(spokenTexts.length, 0);
            await okV();
        }
        // 2. Foreground, bell-only recording fails → plain bell on the foreground player, no speech.
        {
            voiceEndpointOk = false; badVoiceDecode = true;
            shouldFail = (a) => /dine-voice-audio|blob:voice/.test(a.src);
            const t0 = timeline.length; spokenTexts.length = 0;
            await deliver(V());
            assert.ok(srcOf(unlocked.src).endsWith("/audio/dine_flash/bell_loud.wav") && !unlocked.paused, "bell fallback in the foreground");
            assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /fg=1\|src=bell/);
            assert.ok(timeline.slice(t0).some((e) => /^fail:.*dine-voice-audio/.test(e)), "recording was tried first");
            endCall(unlocked); await idle();
            assert.equal(spokenTexts.length, 0, "voice off: no speech after the recording failed");
            assert.equal(timeline.slice(t0).includes("speak"), false);
            resetFailures(); await okV();
        }
        // 3. Foreground, every recording and bell fails (players and Web Audio) → silent, no speech.
        {
            voiceEndpointOk = false; badVoiceDecode = true;
            shouldFail = (a) => /dine-voice-audio|blob:voice|bell_loud|0112\.mp3/.test(srcOf(a.src));
            ctxState = "suspended";
            const t0 = timeline.length; spokenTexts.length = 0;
            await deliver(V());
            await sleep(100); await idle();
            assert.equal(spokenTexts.length, 0, "all bells failed: still no speech");
            assert.equal(timeline.slice(t0).includes("speak"), false);
            assert.ok(timeline.slice(t0).some((e) => /^fail:.*bell_loud/.test(e)), "bell fallback was attempted");
            assert.equal(lastDiag("BG_AUDIO_ALERT_FAILED").booking_id, 95, "reported as failed, silently");
            resetFailures(); await okV();
        }
        // 4. Background, bell-only recording fails → bells; back on the page → no speech replay.
        {
            setVisibility("hidden"); await flush();
            voiceEndpointOk = false;
            shouldFail = (a) => /dine-voice-audio|blob:voice/.test(a.src);
            const t0 = timeline.length; spokenTexts.length = 0;
            await deliver(V());
            const ka = bgPlayer();
            assert.ok(srcOf(ka.src).endsWith("/audio/dine_flash/bell_loud.wav"), "background bell fallback");
            endCall(ka); await idle();
            resetFailures();
            setVisibility("visible"); await flush(); await sleep(100); await idle();
            assert.equal(spokenTexts.length, 0, "voice off: popup on return does not speak");
            assert.equal(playsSince(t0, /V-95/), 0, "no further announcement queued for the replay");
            await okV();
        }
        // 5. Background, everything fails → existing non-voice chime only, never speech.
        {
            setVisibility("hidden"); await flush();
            voiceEndpointOk = false; badVoiceDecode = true;
            shouldFail = (a) => a !== unlocked && /dine-voice-audio|blob:voice|bell_loud|0112\.mp3/.test(srcOf(a.src));
            ctxState = "suspended";
            const chimes = existingPlays(); spokenTexts.length = 0;
            await deliver(V());
            await sleep(100); await flush(); await idle();
            assert.equal(existingPlays(), chimes + 1, "existing notification chime as the last bell fallback");
            resetFailures();
            setVisibility("visible"); await flush(); await sleep(100); await idle();
            assert.equal(spokenTexts.length, 0, "no speech at any point");
            await okV();
        }
        // 6. Contrast — voice ON outlet (777): the same background failure is still spoken on return.
        {
            setVisibility("hidden"); await flush();
            voiceEndpointOk = false;
            shouldFail = (a) => /dine-voice-audio|blob:voice/.test(a.src);
            spokenTexts.length = 0;
            const W = { type: "dinestatus", status: "allocated", booking_id: 96, booking_no: "W-96", token_no: 9601, vendor_id: 777, message_id: ++msg };
            await deliver(W);
            const ka = bgPlayer();
            assert.ok(srcOf(ka.src).endsWith("/audio/dine_flash/bell_loud.wav"));
            ka.wrap(); ka.wrap(); ka.wrap(); await idle();
            resetFailures();
            setVisibility("visible"); await flush(); await sleep(100); await idle();
            assert.equal(spokenTexts.length, 1, "voice on: existing speech replay unchanged");
            ackPopup(W, "ok"); await flush();
        }
        assert.equal(repeatTimers().length, 0, "OK acknowledged every voice-off booking");

        // ── Settings carried by the update itself (push payload / check_status) ──
        // Outlets 781-789 have nothing cached and their settings fetch never answers: whatever
        // the first announcement uses can only come from the update.
        const hanging = new Set(["781", "783", "784", "785", "786", "787"]);
        const fetchBeforeInline = globalThis.fetch;
        globalThis.fetch = async (url, opts) => {
            const u = String(url);
            if (u.includes("/api/dine-calling-settings/")) {
                const vid = new URL(u, "https://x.test").searchParams.get("vendor_id");
                if (hanging.has(vid)) { settingsFetches.push(u); return new Promise(() => {}); }
            }
            return fetchBeforeInline(url, opts);
        };
        const inline = (vid, settings = {}, version = `inl${vid}`, source = "outlet") => ({
            vendor_id: vid,
            calling_settings: {
                voice_enabled: true, voice_call_mode: "continuous", voice_repeat_count: 3, voice_interval_sec: 1,
                locked_repeat_enabled: true, locked_repeat_interval_sec: 60, locked_repeat_max: 10, ...settings,
            },
            calling_settings_source: source,
            calling_settings_version: version,
        });

        // 1. First announcement after page load: inline limited settings, applied immediately.
        {
            setVisibility("hidden"); await flush(); await idle();
            assert.equal(settingsAdapter._cache.has("781"), false, "nothing cached for 781");
            const fetchesBefore = settingsFetches.length;
            const P = { type: "dinestatus", status: "allocated", booking_id: 101, booking_no: "F-101", token_no: 10101, message_id: 500,
                ...inline(781, { voice_call_mode: "limited", voice_repeat_count: 2, voice_interval_sec: 3, locked_repeat_max: 2 }) };
            await deliver(P);
            const ka = bgPlayer();
            const info = srcInfo(ka);
            assert.ok(info.includes("booking_no=F-101") && info.includes("vendor_id=781") && info.includes("v=inl781") && info.includes("tail_ms=3000"), info);
            assert.equal(settingsFetches.length, fetchesBefore, "no settings fetch needed (and none awaited)");
            assert.deepEqual({ ...audioSvc.getAnnouncementPolicy(P) }, { plays: 2, tailMs: 3000, repeatIntervalMs: 60000, maxCycles: 2 });
            ka.wrap(); ka.wrap(); await idle();
            assert.equal(repeatTimers().length, 1, "cycle 2 scheduled");
            runRepeatTimers(); await flush();
            bgPlayer().wrap(); bgPlayer().wrap(); await idle();
            assert.equal(repeatTimers().length, 0, "first update already limited to 2 cycles");
            assert.equal(settingsAdapter._cache.get("781").version, "inl781", "inline settings refresh the cache");
            ackPopup(P, "ok"); await flush();
        }

        // 2. Inline settings beat a different cached version; the cache is refreshed with them.
        {
            assert.equal(settingsAdapter._cache.get("772").version, "ver772");
            const P = { type: "dine_manager", status: "m", booking_id: 102, booking_no: "G-102", token_no: 10201, message_id: 501,
                ...inline(772, { voice_call_mode: "limited", voice_repeat_count: 1, voice_interval_sec: 5, locked_repeat_enabled: false }, "inl772b", "company") };
            assert.deepEqual({ ...audioSvc.getAnnouncementPolicy(P) }, { plays: 1, tailMs: 5000, repeatIntervalMs: 60000, maxCycles: 1 });
            await deliver(P);
            const info = srcInfo(bgPlayer());
            assert.ok(info.includes("v=inl772b") && info.includes("tail_ms=5000"), info);
            assert.equal(settingsAdapter._cache.get("772").version, "inl772b");
            endCall(bgPlayer()); await idle();
            assert.equal(repeatTimers().length, 0, "cycles off → one cycle");
            ackPopup(P, "ok"); await flush();
            // Without inline settings the refreshed cache answers.
            assert.equal(audioSvc.getAnnouncementPolicy({ vendor_id: 772 }).tailMs, 5000);
        }

        // 3. Incomplete or invalid inline settings are ignored as a whole (never mixed with defaults).
        {
            const full = inline(771).calling_settings;
            const { locked_repeat_max, ...missingOne } = full; // eslint-disable-line no-unused-vars
            const bad = [
                { calling_settings: missingOne, calling_settings_source: "outlet", calling_settings_version: "x1" },
                { ...inline(771), calling_settings: { ...full, voice_repeat_count: "2" } },
                { ...inline(771), calling_settings: { ...full, voice_enabled: "false" } },
                { ...inline(771), calling_settings: { ...full, voice_call_mode: "forever" } },
                { ...inline(771), calling_settings_source: "hacked" },
                { ...inline(771), calling_settings_version: undefined },
                { ...inline(771), calling_settings: "not json" },
                { ...inline(771), calling_settings: null },
            ];
            const cachedPolicy = { ...audioSvc.getAnnouncementPolicy({ vendor_id: 777 }) };
            for (const b of bad) {
                assert.deepEqual({ ...audioSvc.getAnnouncementPolicy({ ...b, vendor_id: 777 }) }, cachedPolicy, "falls back to the cache");
                assert.deepEqual({ ...audioSvc.getAnnouncementPolicy({ ...b, vendor_id: 786 }) }, LEGACY, "no cache → defaults, not a mix");
                assert.equal(audioSvc.getAnnouncementPolicy({ ...b, vendor_id: 786 }).maxCycles, undefined);
            }
            assert.equal(settingsAdapter._cache.get("777").version, "ver777", "an incomplete payload never overwrites the cache");
            assert.equal(settingsAdapter._cache.has("786"), false);
            // A JSON string (as some transports deliver it) is accepted when complete.
            const asString = { ...inline(787, { voice_interval_sec: 6 }), calling_settings: JSON.stringify(inline(787, { voice_interval_sec: 6 }).calling_settings) };
            assert.equal(audioSvc.getAnnouncementPolicy(asString).tailMs, 6000);
        }

        // 4. Inline "builtin" means not configured: legacy policy and no version, even over a custom cache.
        {
            const P = { type: "dinestatus", status: "allocated", booking_id: 103, booking_no: "H-103", token_no: 10301, message_id: 502,
                ...inline(775, {}, "", "builtin") };
            assert.equal(settingsAdapter._cache.get("775").settings.voice_enabled, false);
            assert.deepEqual({ ...audioSvc.getAnnouncementPolicy(P) }, LEGACY);
            assert.equal(settingsAdapter.isVoiceEnabled(P), true);
            await deliver(P);
            const info = srcInfo(bgPlayer());
            assert.ok(info.includes("vendor_id=775") && !info.includes("v=") && info.includes("tail_ms=900"), info);
            bgPlayer().wrap(); bgPlayer().wrap(); bgPlayer().wrap(); await idle();
            ackPopup(P, "ok"); await flush();
        }

        // 5. Voice OFF known only from the push (no cache, fetch pending): bell fallback, never speech.
        {
            const off = (extra) => ({ type: "dinestatus", status: "allocated", booking_id: 104, booking_no: "I-104", token_no: 10401,
                message_id: ++msg, ...inline(783, { voice_enabled: false }), ...extra });
            assert.equal(settingsAdapter._cache.has("783"), false);
            // Foreground: bell-only recording fails → plain bell, no speech.
            setVisibility("visible"); await flush(); await idle();
            voiceEndpointOk = false; badVoiceDecode = true;
            shouldFail = (a) => /dine-voice-audio|blob:voice/.test(a.src);
            spokenTexts.length = 0;
            await deliver(off());
            assert.ok(srcOf(unlocked.src).endsWith("/audio/dine_flash/bell_loud.wav") && !unlocked.paused, "foreground bell fallback");
            endCall(unlocked); await idle();
            assert.equal(spokenTexts.length, 0, "foreground: no speech");
            ackPopup(off(), "ok"); await flush();
            // Background: bells, and no speech replay back on the page.
            setVisibility("hidden"); await flush();
            await deliver(off());
            assert.ok(srcOf(bgPlayer().src).endsWith("/audio/dine_flash/bell_loud.wav"), "background bell fallback");
            endCall(bgPlayer()); await idle();
            resetFailures();
            setVisibility("visible"); await flush(); await sleep(100); await idle();
            assert.equal(spokenTexts.length, 0, "background: no speech on return");
            ackPopup(off(), "ok"); await flush();
        }

        // 6. Two bookings of two outlets at once: each update uses its own inline settings.
        {
            setVisibility("hidden"); await flush(); await idle();
            const A = { type: "dinestatus", status: "allocated", booking_id: 105, booking_no: "J-105", token_no: 10501, message_id: 510,
                ...inline(784, { voice_call_mode: "limited", voice_repeat_count: 1, voice_interval_sec: 2, locked_repeat_enabled: false }) };
            const B = { type: "dinestatus", status: "allocated", booking_id: 106, booking_no: "K-106", token_no: 10601, message_id: 511,
                ...inline(785, { voice_interval_sec: 4 }) };
            await deliver(A);
            await deliver(B); // queued behind A, not dropped
            let info = srcInfo(bgPlayer());
            assert.ok(info.includes("booking_no=J-105") && info.includes("v=inl784") && info.includes("tail_ms=2000"), info);
            endCall(bgPlayer()); await flush(); await sleep(50); await flush();
            info = srcInfo(bgPlayer());
            assert.ok(info.includes("booking_no=K-106") && info.includes("v=inl785") && info.includes("tail_ms=4000"), info);
            bgPlayer().wrap(); bgPlayer().wrap(); bgPlayer().wrap(); await idle();
            assert.equal(repeatTimers().length, 1, "only B (continuous) repeats; A had one cycle");
            assert.equal(audioSvc.isAwaitingAcknowledgement(105), true);
            ackPopup(B, "ok"); await flush();
            assert.equal(repeatTimers().length, 0, "OK for B clears only B");
            assert.equal(audioSvc.isAwaitingAcknowledgement(105), true, "A still waits for its own OK");
            ackPopup(A, "ok"); await flush();
        }

        // 7. Booking entry (usercheck) with check_status data: its inline settings are used.
        {
            setVisibility("visible"); await flush(); await idle();
            spokenTexts.length = 0;
            // Voice off + a status without a recording: plain bell instead of speech.
            await alertUi.remind({ type: "dinestatus", status: "waiting", booking_id: 107, booking_no: "L-107", token_no: 10701,
                ...inline(783, { voice_enabled: false }) }, "usercheck");
            await sleep(100);
            assert.equal(spokenTexts.length, 0, "usercheck, voice off: no speech");
            assert.ok(srcOf(unlocked.src).endsWith("/audio/dine_flash/bell_loud.wav"), "usercheck, voice off: bell");
            endCall(unlocked); await idle();
            // Allocated status from check_status: inline gap and version in the recording URL.
            const U = { type: "dinestatus", status: "allocated", booking_id: 108, booking_no: "M-108", token_no: 10801,
                ...inline(781, { voice_interval_sec: 7 }, "inl781u") };
            await alertUi.remind(U, "usercheck");
            const info = srcInfo(unlocked);
            assert.ok(info.includes("booking_no=M-108") && info.includes("v=inl781u") && info.includes("tail_ms=7000"), info);
            unlocked.wrap(); unlocked.wrap(); unlocked.wrap(); await idle();
            ackPopup(U, "ok"); ackPopup({ booking_id: 107 }, "ok"); await flush();
        }
        // 8. Audio version (voice URL `v`): a settings change that keeps the recording keeps the
        //    downloaded copy; a changed recording is never played from an outdated copy.
        {
            setVisibility("hidden"); await flush(); await idle();
            const limited = { voice_call_mode: "limited", voice_repeat_count: 1, locked_repeat_enabled: false };
            const withAudio = (settings, version, audio) => ({ ...inline(788, settings, version), calling_settings_audio_version: audio });
            const N = (extra) => ({ booking_id: 109, booking_no: "N-109", token_no: 10901, ...extra });
            const voiceFetchesOf = (from) => voiceFetches.slice(from).filter((u) => u.includes("booking_no=N-109"));

            // Tracked with audio version a1: every announcement preloaded with it (not the settings version).
            let from = voiceFetches.length;
            audioSvc.onBookingTracked(N({ status: "waiting", ...withAudio(limited, "s1", "a1") }), 109);
            await sleep(1700); await flush();
            const pre = voiceFetchesOf(from);
            assert.equal(pre.length, 5, "5 announcements preloaded");
            assert.ok(pre.every((u) => u.includes("v=a1") && !u.includes("v=s1")), pre.join("\n"));
            assert.equal(settingsAdapter._cache.get("788").audioVersion, "a1");

            // Unrelated change (settings version s2, same recording a1): the in-memory copy plays, nothing downloads.
            from = voiceFetches.length;
            const P1 = N({ type: "dinestatus", status: "allocated", message_id: 520, ...withAudio({ ...limited, locked_repeat_interval_sec: 120 }, "s2", "a1") });
            await deliver(P1);
            assert.match(bgPlayer().src, /^blob:voice-/, "cached recording plays");
            assert.ok(srcInfo(bgPlayer()).includes("v=a1"), srcInfo(bgPlayer()));
            endCall(bgPlayer()); await idle();
            await sleep(1700); await flush();
            assert.equal(voiceFetchesOf(from).length, 0, "no re-download for an unrelated setting");
            assert.equal(settingsAdapter._cache.get("788").version, "s2", "settings version still refreshed");
            ackPopup(P1, "ok"); await flush();

            // Recording changed (audio version a2): never the a1 copy; the new one is downloaded.
            from = voiceFetches.length;
            const P2 = N({ type: "dinestatus", status: "allocated", message_id: 521, ...withAudio(limited, "s3", "a2") });
            await deliver(P2);
            const src2 = bgPlayer().src;
            assert.ok(srcOf(src2).includes("v=a2") && !srcOf(src2).includes("v=a1"), srcOf(src2));
            endCall(bgPlayer()); await idle();
            await sleep(1700); await flush();
            const fresh = voiceFetchesOf(from);
            assert.ok(fresh.length >= 5 && fresh.every((u) => u.includes("v=a2")), fresh.join("\n"));
            ackPopup(P2, "ok"); await flush();
            // ...and the next alert plays the new in-memory copy.
            const P3 = N({ type: "dinestatus", status: "allocated", message_id: 522, ...withAudio(limited, "s3", "a2") });
            await deliver(P3);
            assert.match(bgPlayer().src, /^blob:voice-/);
            assert.ok(srcOf(bgPlayer().src).includes("v=a2"));
            endCall(bgPlayer()); await idle();
            ackPopup(P3, "ok"); await flush();

            // No audio version (older server / payload): the settings version, exactly as before.
            const P4 = N({ type: "dinestatus", status: "allocated", message_id: 523, ...inline(788, limited, "s4") });
            await deliver(P4);
            const info4 = srcInfo(bgPlayer());
            assert.ok(info4.includes("v=s4"), info4);
            assert.equal(settingsAdapter._cache.get("788").audioVersion, "");
            endCall(bgPlayer()); await idle();
            ackPopup(P4, "ok"); await flush();
            for (const bad of [null, 5, { x: 1 }]) {
                assert.equal(settingsAdapter.voiceQueryFor({ ...inline(788, limited, "s5"), calling_settings_audio_version: bad }).v, "s5", `audio version ${bad}`);
            }

            // Settings endpoint: audio_version used when present, else version.
            settingsByVendor[789] = { source: "outlet", version: "ver789", audio_version: "aud789", calling_settings: { ...settingsByVendor[777].calling_settings } };
            await settingsAdapter.prefetch("789");
            assert.equal(settingsAdapter.voiceQueryFor({ vendor_id: 789 }).v, "aud789");
            assert.equal(settingsAdapter.voiceQueryFor({ vendor_id: 777 }).v, "ver777", "endpoint without audio_version");
            assert.equal(settingsAdapter.voiceQueryFor({ vendor_id: 773 }).v, undefined, "not configured: no version");
        }
        globalThis.fetch = fetchBeforeInline;
        assert.equal(repeatTimers().length, 0);
        globalThis.fetch = prevFetch;
    }

    // Page reopened with the booking already Occupied: the booking-entry announcement plays
    // before tracking starts, so startKeepAlive skips the tone. When the announcement ends
    // the keep-alive player and the media card (with its handlers) must come back.
    {
        const OCC = (id, no) => ({ type: "dinestatus", status: "occupied", booking_id: id, booking_no: no, token_no: id * 100 });
        const keepAlivePlayersSince = (from) => audios.slice(from).filter((a) => srcOf(a.src).includes("keepalive_tone.wav"));
        const tap = () => (docListeners.pointerdown || []).forEach((fn) => fn({ target: body }));
        const realAcquire = window.AppUtils.acquireNotificationPlayer;
        const pipRequests = [];
        globalThis.addEventListener("df:auto-pip-request", () => pipRequests.push(1));

        // Fresh page: nothing monitored, no keep-alive, no media card, no unlocked foreground player yet.
        const freshPage = async () => {
            setVisibility("visible"); await flush(); await idle();
            audioSvc.stop(); await flush();
            assert.equal(audioSvc.isActive(), false);
            assert.equal(media.metadata, null, "card cleared like on pagehide");
            window.AppUtils.acquireNotificationPlayer = () => null;
        };
        // scripts.js order: entry announcement (remind 'usercheck') first, then onBookingTracked.
        const openOccupied = async (id, no) => {
            const data = OCC(id, no);
            await alertUi.remind(data, "usercheck");
            assert.equal(audioSvc.isAlertPlaying(), true, "entry announcement playing");
            audioSvc.onBookingTracked(data, id);
            alertUi.onBookingTracked(data, id);
            await flush();
            return data;
        };
        const finishEntry = async () => {
            const player = audios.filter((a) => !a.paused && /dine-voice-audio|blob:voice/.test(a.src)).at(-1);
            assert.ok(player && !srcOf(player.src).includes("keepalive_tone.wav"), "announcement on a standalone player");
            for (let i = 0; i < 6 && audioSvc.isAlertPlaying(); i++) { player.wrap(); await flush(); }
            await idle();
        };

        // 1. Recovery: one keep-alive player created after the announcement, card + handlers back.
        {
            await freshPage();
            const from = audios.length;
            const data = await openOccupied(110, "R-110");
            assert.equal(audioSvc.isActive(), true, "monitoring started during the announcement");
            assert.equal(keepAlivePlayersSince(from).length, 0, "keep-alive creation skipped while the announcement plays");
            await finishEntry();
            const created = keepAlivePlayersSince(from);
            assert.equal(created.length, 1, "exactly one keep-alive player");
            assert.ok(!created[0].paused && created[0].loop, "tone playing and looping");
            assert.equal(audioSvc.isPlaying(), true);
            assert.equal(lastDiag("BG_AUDIO_KEEPALIVE_STARTED").reason, "after_alert");
            assert.ok(media.metadata && media.metadata.title, "media card metadata restored");
            assert.equal(media.playbackState, "playing");
            for (const action of ["pause", "play", "stop", "enterpictureinpicture"]) {
                assert.equal(typeof media.handlers[action], "function", `${action} handler registered`);
            }
            const before = pipRequests.length;
            media.handlers.enterpictureinpicture();
            assert.equal(pipRequests.length, before + 1, "auto picture-in-picture request reaches the Mini View");

            // No duplicates: later announcements reuse the same player and return it to the tone.
            setVisibility("hidden"); await flush();
            await deliver({ ...OCC(110, "R-110"), status: "occupied", type: "dine_manager", message_id: 900 });
            const ka = created[0];
            assert.ok(/dine-voice-audio|blob:voice/.test(ka.src) && !ka.paused, "announcement on the keep-alive player");
            ka.wrap(); ka.wrap(); ka.wrap(); await idle();
            assert.equal(keepAlivePlayersSince(from).length, 1, "still one keep-alive player");
            assert.ok(srcOf(ka.src).includes("keepalive_tone.wav") && !ka.paused, "back on the tone");
            tap(); await flush();
            assert.equal(keepAlivePlayersSince(from).length, 1, "a tap does not restart or duplicate it");
            ackPopup(data, "ok"); await flush();
            window.AppUtils.acquireNotificationPlayer = realAcquire;
        }

        // 2. Autoplay blocked when the announcement ends: player created but paused, card set,
        //    the next tap starts the same player (no second one).
        {
            await freshPage();
            const from = audios.length;
            const data = await openOccupied(111, "R-111");
            shouldFail = (a) => srcOf(a.src).includes("keepalive_tone.wav");
            await finishEntry();
            const created = keepAlivePlayersSince(from);
            assert.equal(created.length, 1);
            assert.ok(created[0].paused, "blocked: created but not playing");
            assert.equal(lastDiag("BG_AUDIO_KEEPALIVE_BLOCKED").reason, "after_alert");
            assert.ok(media.metadata, "media card metadata still restored");
            assert.equal(typeof media.handlers.enterpictureinpicture, "function");
            shouldFail = () => false;
            tap(); await flush();
            assert.equal(keepAlivePlayersSince(from).length, 1, "tap retry reuses the player");
            assert.ok(!created[0].paused, "tap retry starts the tone");
            ackPopup(data, "ok"); await flush();
            window.AppUtils.acquireNotificationPlayer = realAcquire;
        }

    }

    // ══ Popups never replace another booking's popup: each OK acknowledges its own booking ══
    {
        const ok = async () => { document.getElementById("ok-notification").dispatch("click"); await flush(); };
        const voiceRefs = () => voicesPlaying().map((a) => blobSources[a.src] || a.src).join(" ");
        const track = (d) => { audioSvc.onBookingTracked(d, d.booking_id); alertUi.onBookingTracked(d, d.booking_id); };
        let msgId = 5000;

        // Replays the 21 Dec logs (VIP-10 875 cancelled / MH-12 877 closed, then VIP-5 859): the
        // terminal push arrives while hidden, the page re-resolves the remaining active booking and
        // its booking-entry check (usercheck) queues that booking's popup behind the terminal one.
        const cases = [
            { T: { booking_id: 875, booking_no: "VIP-10", token_no: 607 }, S: { booking_id: 859, booking_no: "VIP-5", token_no: 602 }, type: "dinestatus", status: "booking_cancelled", kind: "cancelled" },
            { T: { booking_id: 877, booking_no: "MH-12", token_no: 609 }, S: { booking_id: 860, booking_no: "VIP-6", token_no: 603 }, type: "thankyou", status: "operation_closed", kind: "closed" },
        ];
        for (const c of cases) {
            await okAllPopups(); setVisibility("visible"); await flush(); await idle();
            track({ ...c.S, status: "allocated", alias_name: "Central Main" });
            track({ ...c.T, status: "allocated", alias_name: "Central Main" });
            await sleep(1700); await flush(); await okAllPopups(); await idle();
            setVisibility("hidden"); await flush();
            const shows = popupShows;
            await deliver({ ...c.T, type: c.type, status: c.status, message_id: ++msgId, title: "Final" });
            assert.equal(String(lastDiag("BG_AUDIO_ALERT_STARTED").booking_id), String(c.T.booking_id), `${c.kind}: terminal alert plays`);
            assert.ok(voiceRefs().includes(`booking_no=${c.T.booking_no}`) && voiceRefs().includes(`kind=${c.kind}`), `${c.kind}: its announcement`);
            // fetchOrderStatusOnce for the re-resolved booking → DineFlashBackgroundAlertUi.remind(data, 'usercheck').
            await alertUi.remind({ ...c.S, type: "dinestatus", status: "allocated", alias_name: "Central Main" }, "usercheck");
            await flush();
            assert.equal(popupShows, shows, `${c.kind}: both popups wait while hidden`);

            setVisibility("visible"); await flush(); await sleep(50); await flush();
            assert.equal(popupShows, shows + 1, `${c.kind}: one popup at a time`);
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), String(c.T.booking_id), `${c.kind}: OK acknowledges the booking that generated the alert`);
            const ack = lastDiag("BG_AUDIO_BOOKING_ACK");
            assert.equal(String(ack.booking_id), String(c.T.booking_id));
            assert.equal(ack.outcome, "stopped", `${c.kind}: its announcement stopped`);
            await flush();
            assert.ok(!voiceRefs().includes(`booking_no=${c.T.booking_no}`), `${c.kind}: no ${c.T.booking_no} audio left (foreground or background)`);
            assert.equal(popupShows, shows + 2, `${c.kind}: the other booking's popup follows the OK`);
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), String(c.S.booking_id), `${c.kind}: second OK acknowledges the other booking`);
            await idle();
            assert.equal(repeatTimers().length, 0, `${c.kind}: no repeat cycle left for either booking`);
            assert.equal(modalEl.classList.contains("show"), false);
        }

        // Visible: booking A's popup is on screen when booking B's update arrives → B waits for A's OK.
        {
            await okAllPopups(); await idle();
            const A1 = { booking_id: 901, booking_no: "A-901", token_no: 9901 };
            const B1 = { booking_id: 902, booking_no: "B-902", token_no: 9902 };
            track({ ...A1, status: "waiting" }); track({ ...B1, status: "waiting" });
            await sleep(1700); await flush(); await okAllPopups(); await idle();
            const shows = popupShows;
            await deliver({ ...A1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await deliver({ ...B1, type: "dinestatus", status: "booking_cancelled", message_id: ++msgId });
            assert.equal(popupShows, shows + 1, "B's popup does not replace A's");
            // A newer update of the booking on screen still refreshes its own popup.
            await deliver({ ...A1, type: "dine_manager", status: "Please come in", message_id: ++msgId });
            assert.equal(popupShows, shows + 2, "same booking: popup refreshed in place");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "901", "OK acknowledges A");
            assert.equal(popupShows, shows + 3, "then B's popup");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "902", "OK acknowledges B");
            await idle();
            assert.equal(repeatTimers().length, 0, "no cycles left");
        }

        // A popup dismissed without OK (backdrop / Escape) lets the next one through; its own
        // announcement keeps its repeat cycle (unchanged behaviour), so it comes back later.
        {
            await okAllPopups(); await idle();
            const C1 = { booking_id: 903, booking_no: "C-903", token_no: 9903 };
            const D1 = { booking_id: 904, booking_no: "D-904", token_no: 9904 };
            track({ ...C1, status: "waiting" }); track({ ...D1, status: "waiting" });
            await sleep(1700); await flush(); await okAllPopups(); await idle();
            const shows = popupShows; const a = acks.length;
            await deliver({ ...C1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await deliver({ ...D1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            fakeModal.hide(); await flush();
            assert.equal(acks.length, a, "dismissal is not an acknowledgement");
            assert.equal(popupShows, shows + 2, "next booking's popup after the dismissal");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "904");
            ackPopup({ booking_id: 903 }, "ok"); await idle();
        }

        // Snoozing booking A while booking B is queued: B's popup follows Snooze, and A's
        // snoozed reminder later queues behind B if B is still on screen.
        {
            await okAllPopups(); await idle();
            const E1 = { booking_id: 905, booking_no: "E-905", token_no: 9905 };
            const F1 = { booking_id: 906, booking_no: "F-906", token_no: 9906 };
            track({ ...E1, status: "waiting" }); track({ ...F1, status: "waiting" });
            await sleep(1700); await flush(); await okAllPopups(); await idle();
            const shows = popupShows;
            await deliver({ ...E1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await deliver({ ...F1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            assert.equal(popupShows, shows + 1, "F waits while E is on screen");
            const snoozeFn = await captureSnoozeTimer(async () => {
                document.getElementById("disable-notifications").dispatch("click");
                await flush();
            });
            assert.equal(String(acks.at(-1)[0].booking_id), "905", "Snooze acknowledges E");
            assert.equal(acks.at(-1)[1], "snooze");
            assert.equal(popupShows, shows + 2, "F's popup follows E's Snooze");
            // E's snooze timer fires while F is still on screen → E queues behind F.
            snoozeFn(); await flush();
            assert.equal(popupShows, shows + 2, "snoozed reminder queues behind F");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "906", "OK acknowledges F");
            assert.equal(popupShows, shows + 3, "E's snoozed reminder follows F's OK");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "905", "OK acknowledges E's reminder");
            await idle();
        }

        // Three bookings queued sequentially: each OK advances to the next in FIFO order.
        {
            await okAllPopups(); await idle();
            const G1 = { booking_id: 907, booking_no: "G-907", token_no: 9907 };
            const H1 = { booking_id: 908, booking_no: "H-908", token_no: 9908 };
            const I1 = { booking_id: 909, booking_no: "I-909", token_no: 9909 };
            track({ ...G1, status: "waiting" }); track({ ...H1, status: "waiting" }); track({ ...I1, status: "waiting" });
            await sleep(1700); await flush(); await okAllPopups(); await idle();
            setVisibility("hidden"); await flush();
            const shows = popupShows;
            await deliver({ ...G1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await deliver({ ...H1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await deliver({ ...I1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            setVisibility("visible"); await flush(); await sleep(50); await flush();
            assert.equal(popupShows, shows + 1, "only first of 3 bookings shown");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "907");
            assert.equal(popupShows, shows + 2, "second booking follows first OK");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "908");
            assert.equal(popupShows, shows + 3, "third booking follows second OK");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "909");
            assert.equal(modalEl.classList.contains("show"), false);
            await idle();
        }

        // Concurrent popup requests while the first popup is still being prepared asynchronously:
        // the second booking queues instead of overwriting, even before the modal opens.
        {
            await okAllPopups(); await idle();
            const J1 = { booking_id: 910, booking_no: "J-910", token_no: 9910 };
            const K1 = { booking_id: 911, booking_no: "K-911", token_no: 9911 };
            const L1 = { booking_id: 912, booking_no: "L-912", token_no: 9912 };
            const shows = popupShows;
            const p1 = alertUi.presentAlert({ ...J1, type: "dinestatus", status: "allocated", message_id: ++msgId }, "push", null);
            const p2 = alertUi.presentAlert({ ...J1, type: "dine_manager", status: "Update", message_id: ++msgId }, "push", null);
            const p3 = alertUi.presentAlert({ ...K1, type: "dinestatus", status: "allocated", message_id: ++msgId }, "push", null);
            await Promise.all([p1, p2, p3]); await flush();
            assert.equal(popupShows, shows + 2, "same-booking concurrent refresh allowed, K queued");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "910");
            assert.equal(popupShows, shows + 3, "K follows J's OK");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "911");

            // Unkeyed notification (missing/empty booking_id) does not bypass queue or get overwritten.
            const shows2 = popupShows;
            await alertUi.presentAlert({ booking_no: "U-1", token_no: 9914, type: "dinestatus", status: "allocated", message_id: ++msgId }, "push", null);
            await alertUi.presentAlert({ ...L1, type: "dinestatus", status: "allocated", message_id: ++msgId }, "push", null);
            assert.equal(popupShows, shows2 + 1, "keyed booking waits behind unkeyed popup");
            await ok();
            assert.equal(popupShows, shows2 + 2, "keyed booking follows unkeyed OK");
            await ok();
            assert.equal(String(acks.at(-1)[0].booking_id), "912");
            await idle();
        }

        // ── Playback-start timeout, fallback, late-resolution guard & pending-ack cancellation ──
        {
            await okAllPopups(); await idle();
            document.visibilityState = "visible";
            const T1 = { booking_id: 950, booking_no: "T-950", token_no: 9950 };
            await audioSvc.onBookingTracked({ ...T1, status: "waiting" }, T1.booking_id);
            await sleep(1600);

            // 1) Cached voice hangs -> times out (~3.5s) -> live voice fallback starts;
            //    late resolution of cached voice promise is ignored and does not disturb live voice.
            let resolveLateCached = null;
            diagSteps.length = 0;
            customPlay = (a) => {
                if (a === unlocked && a.src.startsWith("blob:")) {
                    timeline.push(`hang:${srcLabel(a.src)}`);
                    return new Promise((r) => { resolveLateCached = r; });
                }
                if (shouldFail(a)) {
                    timeline.push(`fail:${srcLabel(a.src)}`);
                    return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
                }
                timeline.push(`play:${srcLabel(a.src)}`);
                a.paused = false; a.ended = false; a.plays.push(a.src);
                return Promise.resolve();
            };
            await deliver({ ...T1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            const rec1 = window.__dineFlashLockedAlert;
            await sleep(3700);
            assert.equal(await rec1.started, true, "live voice fallback started after cached voice timeout");
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_SOURCE_TIMEOUT" && d.branch === "voice_cached"), "cached timeout logged");
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_FALLBACK_SELECTED" && d.branch === "voice_live"), "live fallback logged");
            assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED")?.branch, "foreground_element");
            assert.match(lastDiag("BG_AUDIO_ALERT_STARTED")?.reason || "", /src=voice_live/);
            // Late resolution of the timed-out cached promise must be ignored cleanly.
            resolveLateCached?.();
            await flush();
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_LATE_PLAY_IGNORED"), "late play resolution ignored");
            assert.ok(unlocked.src.includes("dine-voice-audio") && !unlocked.paused, "live voice keeps playing undisturbed");
            await ok(); await idle();

            // 2) Live voice also hangs on fgEl (and keepAlive) -> subsequent fallback (TTS) starts.
            diagSteps.length = 0;
            spokenTexts.length = 0;
            customPlay = (a) => {
                if (srcOf(a.src).includes("keepalive_tone.wav")) {
                    a.paused = false; a.ended = false; a.plays.push(a.src);
                    return Promise.resolve();
                }
                // Hang all recorded voice attempts on <audio> elements.
                if (a.src.startsWith("blob:") || a.src.includes("dine-voice-audio")) {
                    return new Promise(() => {});
                }
                a.paused = false; a.ended = false; a.plays.push(a.src);
                return Promise.resolve();
            };
            // Disable Web Audio decode so TTS fallback is reached cleanly after element timeouts.
            badVoiceDecode = true;
            await deliver({ ...T1, type: "dinestatus", status: "occupied", message_id: ++msgId });
            const rec2 = window.__dineFlashLockedAlert;
            await sleep(14500);
            assert.equal(await rec2.started, true, "TTS fallback started after element timeouts");
            assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED")?.branch, "tts_fallback");
            assert.ok(spokenTexts.length >= 1, "TTS spoke after live voice hung");
            badVoiceDecode = false;
            customPlay = null;
            await ok(); await idle();

            // 3) Playback starts just before timeout (~200ms < 3500ms) -> succeeds without timeout.
            diagSteps.length = 0;
            customPlay = (a) => {
                if (a === unlocked && a.src.startsWith("blob:")) {
                    return new Promise((r) => setTimeout(() => {
                        a.paused = false; a.ended = false; a.plays.push(a.src);
                        r();
                    }, 150));
                }
                a.paused = false; a.ended = false; a.plays.push(a.src);
                return Promise.resolve();
            };
            await deliver({ ...T1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            const rec3 = window.__dineFlashLockedAlert;
            await sleep(300);
            assert.equal(await rec3.started, true, "playback starting before timeout succeeds");
            assert.ok(!diagSteps.some((d) => d.step === "BG_AUDIO_SOURCE_TIMEOUT"), "no timeout when started in time");
            customPlay = null;
            await ok(); await idle();

            // 4) User taps OK while playback is pending -> cancelled cleanly, late resolution ignored.
            diagSteps.length = 0;
            let resolvePendingOk = null;
            customPlay = (a) => {
                if (a === unlocked) return new Promise((r) => { resolvePendingOk = r; });
                a.paused = false; a.ended = false; a.plays.push(a.src);
                return Promise.resolve();
            };
            await deliver({ ...T1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await flush();
            await ok();
            assert.equal(lastDiag("BG_AUDIO_BOOKING_ACK")?.reason, "ok");
            assert.equal(lastDiag("BG_AUDIO_BOOKING_ACK")?.outcome, "stopped");
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_ALERT_CANCELLED" && d.reason === "ok"), "cancelled on OK logged");
            resolvePendingOk?.();
            await flush();
            assert.equal(unlocked.paused, true, "late resolution after OK does not unpause fgEl");
            customPlay = null;
            await idle();

            // 5) User snoozes while playback is pending -> cancelled cleanly, Snooze reminder later plays.
            diagSteps.length = 0;
            let resolvePendingSnooze = null;
            customPlay = (a) => {
                if (a === unlocked) return new Promise((r) => { resolvePendingSnooze = r; });
                a.paused = false; a.ended = false; a.plays.push(a.src);
                return Promise.resolve();
            };
            await deliver({ ...T1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await flush();
            document.getElementById("disable-notifications").dispatch("click");
            await flush();
            assert.equal(lastDiag("BG_AUDIO_BOOKING_ACK")?.reason, "snooze");
            assert.equal(lastDiag("BG_AUDIO_BOOKING_ACK")?.outcome, "stopped");
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_ALERT_CANCELLED" && d.reason === "snooze"), "cancelled on Snooze logged");
            resolvePendingSnooze?.();
            await flush();
            customPlay = null;
            await idle();

            // 6) One booking cancelled while another booking is playing -> playing booking is unaffected.
            const T2 = { booking_id: 951, booking_no: "T-951", token_no: 9951 };
            await audioSvc.onBookingTracked({ ...T2, status: "waiting" }, T2.booking_id);
            await sleep(50);
            await deliver({ ...T1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await deliver({ ...T2, type: "dinestatus", status: "allocated", message_id: ++msgId });
            await flush();
            assert.equal(audioSvc.acknowledgeBooking(T2.booking_id, "ok"), true, "queued T2 cancelled");
            assert.equal(unlocked.paused, false, "T1 keeps playing when T2 is cancelled");
            await ok(); await idle();

            // 7) Audio element `onerror` during playback start -> falls back to live voice.
            diagSteps.length = 0;
            customPlay = (a) => {
                if (a === unlocked && a.src.startsWith("blob:")) {
                    setTimeout(() => { a.onerror?.(); }, 10);
                    return new Promise(() => {});
                }
                a.paused = false; a.ended = false; a.plays.push(a.src);
                return Promise.resolve();
            };
            await deliver({ ...T1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            const recErr = window.__dineFlashLockedAlert;
            await sleep(100);
            assert.equal(await recErr.started, true, "live voice starts after cached onerror");
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_SOURCE_PLAY_REJECTED" && d.error === "media_error"), "onerror logged");
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_FALLBACK_SELECTED" && d.branch === "voice_live"), "live fallback selected after onerror");
            assert.match(lastDiag("BG_AUDIO_ALERT_STARTED")?.reason || "", /src=voice_live/);
            customPlay = null;
            await ok(); await idle();

            // 8) `stalled` event followed by successful playback before timeout -> succeeds without timeout.
            diagSteps.length = 0;
            customPlay = (a) => {
                if (a === unlocked && a.src.startsWith("blob:")) {
                    setTimeout(() => { a.dispatch("stalled"); }, 20);
                    return new Promise((r) => setTimeout(() => {
                        a.paused = false; a.ended = false; a.plays.push(a.src);
                        r();
                    }, 150));
                }
                a.paused = false; a.ended = false; a.plays.push(a.src);
                return Promise.resolve();
            };
            await deliver({ ...T1, type: "dinestatus", status: "occupied", message_id: ++msgId });
            const recStall = window.__dineFlashLockedAlert;
            await sleep(300);
            assert.equal(await recStall.started, true, "stalled source still succeeds before timeout");
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_SOURCE_STALLED" && d.branch === "voice_cached"), "stalled logged");
            assert.ok(!diagSteps.some((d) => d.step === "BG_AUDIO_SOURCE_TIMEOUT"), "no timeout after transient stall");
            assert.match(lastDiag("BG_AUDIO_ALERT_STARTED")?.reason || "", /src=voice_cached/);
            customPlay = null;
            await ok(); await idle();

            // 9) `playing` event occurring before `play()` promise resolves -> starts immediately, late resolve ignored.
            diagSteps.length = 0;
            let resolveAfterPlaying = null;
            customPlay = (a) => {
                if (a === unlocked && a.src.startsWith("blob:")) {
                    setTimeout(() => {
                        a.paused = false; a.ended = false; a.plays.push(a.src);
                        a.dispatch("playing");
                    }, 20);
                    return new Promise((r) => { resolveAfterPlaying = r; });
                }
                a.paused = false; a.ended = false; a.plays.push(a.src);
                return Promise.resolve();
            };
            await deliver({ ...T1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            const recPlaying = window.__dineFlashLockedAlert;
            await sleep(80);
            assert.equal(await recPlaying.started, true, "playing event starts alert before play() resolves");
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_SOURCE_PLAYING" && d.branch === "voice_cached"), "playing event logged");
            assert.match(lastDiag("BG_AUDIO_ALERT_STARTED")?.reason || "", /src=voice_cached/);
            resolveAfterPlaying?.();
            await flush();
            assert.ok(diagSteps.some((d) => d.step === "BG_AUDIO_LATE_PLAY_IGNORED"), "late play() resolve after playing event ignored");
            assert.equal(unlocked.paused, false, "playing element stays active");
            customPlay = null;
            await ok(); await idle();

            // 10) Background `keepalive_element` timeout on all sources -> restores keepalive tone src & falls back to Web Audio.
            document.visibilityState = "hidden";
            await flush();
            diagSteps.length = 0;
            bufferStarts.length = 0;
            badVoiceDecode = false;
            customPlay = (a) => {
                if (srcOf(a.src).includes("keepalive_tone.wav")) {
                    a.paused = false; a.ended = false; a.plays.push(a.src);
                    return Promise.resolve();
                }
                return new Promise(() => {});
            };
            const activeKA = audios.filter((a) => a !== unlocked && srcOf(a.src).includes("keepalive_tone.wav")).at(-1);
            assert.ok(activeKA, "active keepAliveAudio exists");
            await deliver({ ...T1, type: "dinestatus", status: "allocated", message_id: ++msgId });
            const recBgTimeout = window.__dineFlashLockedAlert;
            await sleep(14500);
            assert.equal(await recBgTimeout.started, true, "Web Audio fallback starts after keepalive_element timeouts");
            assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED")?.branch, "web_audio_fallback");
            assert.ok(bufferStarts.length > 0, "Web Audio buffer sources scheduled");
            assert.ok(srcOf(activeKA.src).includes("keepalive_tone.wav"), "keepAliveAudio restored to tone src after all sources timed out");
            customPlay = null;
            document.visibilityState = "visible";
            await okAllPopups(); await idle();
        }
    }
} else {
    // Other flavours: services inert, hidden sound unchanged.
    assert.equal(keepAlive, undefined, "no keep-alive on other flavours");
    assert.equal(document.getElementById("df-push-readiness-bar"), null, "no readiness bar");
    assert.equal(Object.keys(docListeners).length, 0, "no listeners registered");
    assert.equal(media.metadata, null);
    document.visibilityState = "hidden";
    window.__dineFlashLockedAlert = { at: Date.now(), started: Promise.resolve(true) };
    const before = existingPlays(); vibrations.length = 0; ttsCalls.length = 0;
    await deliver({ type: "dinestatus", booking_id: 11, status: "allocated", message_id: 9 });
    assert.equal(existingPlays(), before + 1, "other flavour: hidden sound unchanged");
    assert.equal(ttsCalls.length, 1, "other flavour: voice unchanged");
    assert.equal(vibrations.length, 1, "other flavour: vibration unchanged");
    assert.equal(diagSteps.filter((d) => d.source === "bg_audio").length, 0, "no background-audio diagnostics sent");
    assert.equal(voiceFetches.length, 0, "no voice downloads on other flavours");
    // Shared notificationService hooks are inert outside Dine Flash.
    {
        document.visibilityState = "visible";
        const data = { type: "foodstatus", status: "ready", booking_id: 5, token_no: 55, message_id: 99 };
        const before = existingPlays(); vibrations.length = 0;
        await notificationSvc.showNotificationModal(data, "push", { silent: true });
        assert.equal(existingPlays(), before + 1, "silent option ignored: popup chime plays");
        const realSetTimeout = globalThis.setTimeout; let snoozeFn = null;
        globalThis.setTimeout = (fn, ms, ...rest) => (ms === 60000 ? ((snoozeFn = fn), 0) : realSetTimeout(fn, ms, ...rest));
        try { document.getElementById("disable-notifications").dispatch("click"); await flush(); } finally { globalThis.setTimeout = realSetTimeout; }
        const r = reminders.length; const before2 = existingPlays();
        snoozeFn(); await flush();
        assert.equal(reminders.length, r, "onReminder ignored outside Dine Flash");
        assert.equal(existingPlays(), before2 + 1, "Snooze keeps the original popup sound");
    }

}

// Foreground speech wording (shared utils.notifyOrderReady, Dine branches gated to dine_flash).
{
    spokenTexts.length = 0;
    AppUtils.notifyOrderReady({ type: "dinestatus", status: "occupied", booking_no: "VIP-13", token_no: 590 });
    AppUtils.notifyOrderReady({ type: "dinestatus", status: "utility_transfer", booking_no: "VIP-13", token_no: 590 });
    AppUtils.notifyOrderReady({ type: "dinestatus", status: "some_new_status", booking_no: "VIP-13", token_no: 590 });
    if (isDineFlash) {
        assert.match(spokenTexts[0], /^Booking V I P\b.*one three.*enjoy your meal\.$/);
        assert.match(spokenTexts[1], /^Your booking V I P\b.*one three.*moved to another area/);
        assert.match(spokenTexts[2], /^Your booking V I P\b.*one three.*has a new update/);
        assert.ok(spokenTexts.every((t) => !/order number/i.test(t)), "no Food Flash order wording");
    } else if (base !== "/hospital_flash/") {
        // Other flavours keep their previous default wording for these statuses.
        assert.ok(spokenTexts.every((t) => /^Your order number 590 has a new update/.test(t)), spokenTexts.join(" | "));
    }
}

console.log = origLog;
console.log(`[${base}] ok`);
// The real notificationService leaves its 1-hour auto-clear timer pending: end this child run.
process.exit(0);
