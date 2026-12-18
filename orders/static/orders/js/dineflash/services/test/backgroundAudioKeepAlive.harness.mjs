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
            'export async function resolve(s,c,n){if(s.startsWith("https://"))return{shortCircuit:true,url:"data:text/javascript,export const get=async()=>undefined;export const set=async()=>{};"};return n(s,c);}'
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
let shouldFail = () => false;
class FakeAudio extends FakeEventTarget {
    constructor(src) {
        super();
        this.src = src || ""; this.paused = true; this.loop = false; this.volume = 1;
        this.currentTime = 0; this.onended = null; this.onerror = null; this.plays = []; this.ended = false;
        audios.push(this);
    }
    play() {
        if (shouldFail(this)) return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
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
    createBufferSource() { return { connect() {}, start: (t) => bufferStarts.push(t) }; }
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
const media = { metadata: null, playbackState: "none", handlers: {}, setActionHandler(a, h) { this.handlers[a] = h; } };
Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaSession: media, userAgent: "Android", wakeLock: { request: () => Promise.resolve({ release() {}, addEventListener() {} }) } },
});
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
    querySelector: () => null,
};
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.location = { origin: "https://x.test", pathname: base, href: `https://x.test${base}`, search: "" };
const vibrations = [];
globalThis.VibrationManager = { start: (p, d) => vibrations.push([p, d]) };
globalThis.Notification = { permission: "granted", requestPermission: async () => "granted" };
const origLog = console.log;
console.warn = () => {}; console.log = () => {}; console.info = () => {};

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
const setVisibility = (v) => { document.visibilityState = v; (docListeners.visibilitychange || []).forEach((f) => f()); };

const { default: audioSvc } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/backgroundAudioKeepAliveService.js`).href);
const { default: alertUi } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/backgroundAlertUiService.js`).href);
const { DineFlashMiniViewService: miniView } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/miniViewService.js`).href + "?v=20261217_1");
const { AppUtils } = await import(pathToFileURL(`${JS_ROOT}/utils.js`).href);

await AppUtils.unlockNotificationSound().catch(() => {});
await flush();
const unlocked = audios.find((a) => a.src.endsWith("/static/orders/audio/0112.mp3"));
assert.ok(unlocked, "unlocked 0112.mp3 element exists");
const existingPlays = () => unlocked.plays.length;

// Mirrors the PUSH_STATUS_UPDATE handler in scripts.js for the Dine cases.
const flushed = [];
const ttsCalls = [];
const fallbackSounds = [];
const deliver = async (pushData) => {
    let locked = null;
    if (isDineFlash) {
        locked = audioSvc.onPushStatusUpdate(pushData);
        alertUi.onPushStatusUpdate(pushData);
    }
    const deferred = isDineFlash && alertUi.deferIfHidden(pushData, "push", locked);
    if (!deferred) {
        ttsCalls.push(pushData);                         // AppUtils.notifyOrderReady
        AppUtils.playNotificationSound("alert_strong", 3); // showNotificationModal's sound
    }
    await flush();
};

audioSvc.init();
alertUi.init({
    audio: audioSvc,
    flushAlert: async (data) => { flushed.push(data); },
    playFallbackSound: (data) => { fallbackSounds.push(data); AppUtils.playNotificationSound("alert_strong", 3); },
});
audioSvc.onBookingTracked({ booking_id: 11, booking_no: "VIP-3", status: "waiting", alias_name: "Central Main" }, 11);
alertUi.onBookingTracked({ booking_id: 11, booking_no: "VIP-3", status: "waiting", alias_name: "Central Main" }, 11);
await flush();
const keepAlive = audios.find((a) => a.src.includes("keepalive_tone.wav"));

// Foreground: existing behaviour unchanged (voice + modal sound + vibration).
{
    document.visibilityState = "visible";
    const before = existingPlays(); vibrations.length = 0; ttsCalls.length = 0;
    await deliver({ type: "dinestatus", booking_id: 11, status: "allocated", message_id: 1 });
    assert.equal(existingPlays(), before + 1, "foreground: existing 0112.mp3 plays");
    assert.equal(ttsCalls.length, 1, "foreground: voice runs");
    assert.equal(vibrations.length, 1, "foreground: vibration runs");
}

if (isDineFlash) {
    assert.ok(keepAlive, "dine_flash: keep-alive running");

    // Announcement WAVs for the tracked booking are downloaded ahead of time (kept in memory).
    await sleep(1700); await flush();
    assert.equal(voiceFetches.length, 4, "4 announcements preloaded");
    for (const kind of ["table_ready", "manager_message", "cancelled", "closed"]) {
        assert.ok(voiceFetches.some((u) => u.includes(`kind=${kind}`) && u.includes("booking_no=VIP-3") && u.includes("tail_ms=900")), kind);
    }
    audioSvc.onBookingTracked({ booking_id: 11, booking_no: "VIP-3", status: "waiting" }, 11);
    await sleep(1700); await flush();
    assert.equal(voiceFetches.length, 4, "preload reused, not fetched again");
    assert.equal(media.metadata.title, "Booking VIP-3 — waiting for table");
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
        keepAlive.wrap(); assert.equal(keepAlive.loop, true);
        keepAlive.wrap(); assert.equal(keepAlive.loop, false, "last ring plays to the end");
        keepAlive.finish(); await flush();
        assert.ok(keepAlive.src.includes("keepalive_tone.wav") && keepAlive.loop && !keepAlive.paused, "tone restored");
        assert.equal(existingPlays(), before, "no duplicate page sound");
        assert.equal(ttsCalls.length, 0, "no voice while hidden");
        assert.equal(fallbackSounds.length, 0);
        assert.ok(vibrations.length >= 1, "alert vibrates");
        assert.equal(miniView.getState().place, "VIP Section");
        assert.equal(miniView.getState().tableNo, "14");
        assert.equal(lastDiag("BG_AUDIO_ALERT_STARTED").branch, "keepalive_element");
        assert.match(lastDiag("BG_AUDIO_ALERT_STARTED").reason, /src=voice_cached/);
    }

    // Visible again: the deferred voice + popup replay once.
    {
        flushed.length = 0;
        setVisibility("visible"); await flush();
        assert.equal(flushed.length, 1, "pending alert replayed on visible");
        setVisibility("hidden"); setVisibility("visible"); await flush();
        assert.equal(flushed.length, 1, "replayed only once");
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

    // Terminal: keep-alive + media session stop after the bell.
    {
        await deliver({ type: "thankyou", booking_id: 11, status: "operation_closed", title: "Operation Closed" });
        assert.equal(audioSvc.isActive(), false);
        keepAlive.wrap(); keepAlive.wrap(); keepAlive.finish(); await flush();
        assert.equal(media.metadata, null);
        assert.equal(miniView.getState().status, "operation_closed");
        setVisibility("visible"); await flush();
        assert.ok(document.getElementById("df-push-readiness-bar").hidden, "bar hidden when no booking waits");
    }

    // Occupied has no announcement wording → bell only (no voice source).
    {
        setVisibility("hidden");
        const n = audios.length;
        await deliver({ type: "dinestatus", booking_id: 11, status: "occupied", message_id: 30, booking_no: "VIP-3" });
        const el = audios.slice(n).at(-1);
        assert.ok(el && el.src.endsWith("/audio/dine_flash/bell_loud.wav"), "occupied → bell");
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
}

console.log = origLog;
console.log(`[${base}] ok`);
