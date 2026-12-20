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
class FakeAudio extends FakeEventTarget {
    constructor(src) {
        super();
        this.src = src || ""; this.paused = true; this.loop = false; this.volume = 1;
        this.currentTime = 0; this.onended = null; this.onerror = null; this.plays = []; this.ended = false;
        audios.push(this);
    }
    play() {
        if (shouldFail(this)) {
            timeline.push(`fail:${this.src}`);
            return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
        }
        timeline.push(`play:${this.src}`);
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
URL.createObjectURL = (blob) => { const id = `blob:voice-${++blobSeq}`; blobSources[id] = blob.url; return id; };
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
for (const id of ["ok-notification", "disable-notifications"]) { const b = new FakeEl("button"); b.id = id; body.appendChild(b); }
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
const { DineFlashMiniViewService: miniView } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/miniViewService.js`).href + "?v=20261217_1");
const { AppUtils } = await import(pathToFileURL(`${JS_ROOT}/utils.js`).href);
const notificationSvc = await import(pathToFileURL(`${JS_ROOT}/services/notificationService.js`).href);
let popupShows = 0;
const fakeModal = { show() { popupShows += 1; }, hide() {}, _element: new FakeEl("div") };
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
const keepAlive = audios.find((a) => a.src.includes("keepalive_tone.wav"));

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
        assert.ok(keepAlive.src.includes("keepalive_tone.wav") && !keepAlive.paused, "background player stays on the tone");
        assert.equal(voicesPlaying().length, 1, "one voice");
        assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED").branch, "foreground_element");
        assert.equal(existingPlays(), before, "no popup chime alongside the recording");
        assert.equal(spokenTexts.length, 0, "no speech synthesis alongside the recording");
        assert.equal(popupShows, shows + 1, "popup still shown");
        assert.ok(vibrations.length >= 1, "popup vibrates");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /fg=1\|src=voice_live/);
        unlocked.wrap(); unlocked.wrap(); unlocked.wrap(); await idle();
        assert.ok(isChimeReady(unlocked), "foreground player given back: paused, 0112.mp3, no loop, no handlers");
        assert.ok(keepAlive.src.includes("keepalive_tone.wav") && !keepAlive.paused, "tone kept after the foreground announcement");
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
        assert.ok(keepAlive.src.includes("keepalive_tone.wav") && keepAlive.loop && !keepAlive.paused && !keepAlive.ended, "tone restored");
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
        assert.ok(keepAlive.src.includes("keepalive_tone.wav"), "tone restored");
    }

    // Voice endpoint fails (not preloaded, server 404) → 3 bells.
    {
        voiceEndpointOk = false;
        shouldFail = (a) => a.src.includes("/api/dine-voice-audio/");
        await deliver({ type: "dinestatus", booking_id: 11, status: "utility_transfer", message_id: 21, booking_no: "T-24" });
        assert.ok(keepAlive.src.endsWith("/audio/dine_flash/bell_loud.wav"), "bell fallback");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /src=bell/);
        keepAlive.wrap(); keepAlive.wrap(); keepAlive.finish(); await flush();
        assert.ok(keepAlive.src.includes("keepalive_tone.wav"));
        voiceEndpointOk = true; shouldFail = () => false;
    }

    // Voice and bell both fail on the player → 0112.mp3 on the player.
    {
        shouldFail = (a) => a.src.includes("voice") || a.src.includes("bell_loud");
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
        assert.ok(!keepAlive.paused && keepAlive.src.includes("keepalive_tone.wav"), "tone restored");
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
        assert.ok(keepAlive.src.includes("keepalive_tone.wav"), "tone restored after Web Audio rings");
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
        assert.ok(keepAlive.src.includes("keepalive_tone.wav") && !keepAlive.paused, "tone kept with zero bookings");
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
        const ka = audios.filter((a) => a.src.includes("keepalive_tone.wav")).at(-1);
        assert.ok(ka && !ka.paused, "keep-alive running for VIP-13");
        assert.equal(media.metadata.title, "Booking VIP-13 – waiting for table");
        assert.ok(voiceFetches.some((u) => u.includes("booking_no=VIP-13") && u.includes("kind=occupied")), "occupied preloaded");
        setVisibility("hidden");

        // Occupied: recorded "enjoy your meal" ×3, background audio stays.
        await deliver({ type: "dinestatus", booking_id: 41, status: "occupied", message_id: 40, booking_no: "VIP-13", title: "Table Occupied" });
        assert.ok(blobSources[ka.src]?.includes("kind=occupied") && blobSources[ka.src].includes("booking_no=VIP-13"), "occupied announcement");
        assert.equal(audioSvc.isActive(), true, "occupied is not final: keep-alive stays");
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.ok(ka.src.includes("keepalive_tone.wav") && !ka.paused, "tone restored after occupied");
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
        assert.ok(ka.src.includes("keepalive_tone.wav") && !ka.paused, "keep-alive tone continues");
    }

    // ── Cancellation ends the lifecycle (booking 51) ──
    {
        setVisibility("visible");
        audioSvc.onBookingTracked({ booking_id: 51, booking_no: "AB-105", status: "waiting" }, 51);
        await flush();
        const ka = audios.filter((a) => a.src.includes("keepalive_tone.wav")).at(-1);
        setVisibility("hidden");
        await deliver({ type: "dinestatus", booking_id: 51, status: "booking_cancelled", message_id: 50, booking_no: "AB-105", title: "Order Booking_cancelled" });
        assert.ok(ka.src.includes("/api/dine-voice-audio/") && ka.src.includes("kind=cancelled") && ka.src.includes("booking_no=AB-105"), "cancel announcement");
        assert.equal(audioSvc.isActive(), true, "cancellation does not end monitoring");
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.ok(ka.src.includes("keepalive_tone.wav") && !ka.paused, "tone after the cancel announcement");
        assert.equal(media.metadata.title, "Monitoring your bookings");
        // Leaving monitoring explicitly releases everything; duplicate cleanup is harmless.
        audioSvc.stop(); audioSvc.stop();
        assert.equal(media.metadata, null);
        assert.ok(ka.paused && ka.src === "", "keep-alive released on stop");
    }

    // ── Multiple bookings are independent; one alert never cuts another (bookings 61, 62) ──
    {
        setVisibility("visible");
        audioSvc.onBookingTracked({ booking_id: 61, booking_no: "T-24", status: "waiting" }, 61);
        audioSvc.onBookingTracked({ booking_id: 62, booking_no: "VIP-12", status: "waiting" }, 62);
        await sleep(1700); await flush();
        const ka = audios.filter((a) => a.src.includes("keepalive_tone.wav")).at(-1);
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
        assert.ok(ka.src.includes("keepalive_tone.wav") && !ka.paused);
        assert.equal(media.metadata.title, "Booking VIP-12 – table ready", "card moved to the remaining booking");
    }

    // ── Background → foreground → background handover (Food Flash two-player mechanism) ──
    {
        const ka = audios.filter((a) => a.src.includes("keepalive_tone.wav") || a.src.startsWith("blob:")).at(-1);
        await deliver({ type: "dine_manager", booking_id: 62, status: "hello", message_id: 63, booking_no: "VIP-12" });
        assert.ok(blobSources[ka.src]?.includes("kind=manager_message"), "background announcement on the keep-alive");
        ka.wrap(); // first call done in the background
        const t0 = timeline.length; spokenTexts.length = 0;
        const shows = popupShows; const before = existingPlays(); const n = audios.length;
        setVisibility("visible"); await flush();
        assert.ok(ka.src.includes("keepalive_tone.wav") && !ka.paused && ka.loop, "background player back on the tone (not paused)");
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
        assert.ok(ka.src.includes("keepalive_tone.wav") && !ka.paused, "cycle complete → tone");
        assert.equal(existingPlays(), before, "still no chime");
        await idle();
    }

    // ── Keep-alive restore failure is detected and logged ──
    {
        setVisibility("hidden");
        const ka = audios.filter((a) => a.src.includes("keepalive_tone.wav") || a.src.startsWith("blob:")).at(-1);
        await deliver({ type: "dine_manager", booking_id: 62, status: "r", message_id: 65, booking_no: "VIP-12" });
        shouldFail = (a) => a.src.includes("keepalive_tone.wav");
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

    // 7. Same push twice (visible) → one announcement.
    {
        const t0 = timeline.length;
        const dup = { type: "dine_manager", booking_id: 62, status: "dup", message_id: 90, booking_no: "VIP-12" };
        await deliver(dup); await deliver(dup);
        const ka = audios.filter((a) => /blob:voice|dine-voice-audio/.test(a.src)).at(-1);
        ka.wrap(); ka.wrap(); ka.wrap(); await idle();
        assert.equal(voiceStarts(t0), 1, "duplicate push not replayed");
    }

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
    for (const id of [11, 41, 51, 61, 62, 63]) alertUi.onAcknowledge({ booking_id: id }, "ok");
    assert.equal(repeatTimers().length, 0, "earlier popups acknowledged: no cycles pending");
    audioSvc.onBookingTracked(A({ status: "waiting" }), 81);
    audioSvc.onBookingTracked(B({ status: "waiting" }), 82);
    await sleep(1700); await flush();
    const KA = audios.filter((a) => a !== unlocked && a.src.includes("keepalive_tone.wav")).at(-1);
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
        assert.ok(KA.src.includes("keepalive_tone.wav") && !KA.paused);
        alertUi.onAcknowledge(A(), "ok"); alertUi.onAcknowledge(A(), "ok"); // idempotent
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
        assert.ok(KA.src.includes("keepalive_tone.wav") && !KA.paused);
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
        for (const id of [62, 81, 82, 83]) alertUi.onAcknowledge({ booking_id: id }, "ok");
        assert.equal(audioSvc.hasActiveBooking(), false);
        assert.equal(audioSvc.isActive(), true, "monitoring continues with zero bookings");
        assert.ok(KA.src.includes("keepalive_tone.wav") && !KA.paused);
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
        const KA2 = audios.filter((a) => a !== unlocked && a !== KA && (a.src.includes("keepalive_tone.wav") || /blob:voice|dine-voice-audio/.test(a.src))).at(-1);
        assert.ok(KA2 && KA2 !== KA && !KA2.paused, "new keep-alive player on return");
        assert.ok(srcInfo(KA2).includes("D-84"), "held announcement resumes on return");
        assert.ok(media.metadata, "media card restored");
        KA2.wrap(); KA2.wrap(); KA2.wrap(); await idle();
        assert.ok(KA2.src.includes("keepalive_tone.wav") && !KA2.paused);
        alertUi.onAcknowledge({ booking_id: 84 }, "ok");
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
