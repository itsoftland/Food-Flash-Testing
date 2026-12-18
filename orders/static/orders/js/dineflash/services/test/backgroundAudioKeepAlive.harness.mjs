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
const spokenTexts = [];
globalThis.speechSynthesis = {
    getVoices: () => [{ lang: "en-US", name: "Google US English" }],
    cancel() {},
    speak(u) { if (u.volume !== 0) spokenTexts.push(u.text); },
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
    flushAlert: async (data, source, opts = {}) => { flushed.push({ ...data, _skipVoice: Boolean(opts.skipVoice) }); },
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

    // Visible again: the deferred voice + popup replay once.
    {
        flushed.length = 0;
        setVisibility("visible"); await flush();
        assert.equal(flushed.length, 1, "pending alert replayed on visible");
        assert.equal(flushed[0]._skipVoice, true, "recorded announcement already spoke it → popup only");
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

    // ── Regression: alert with keepAliveAudio === null uses a standalone player that must be released ──
    {
        const nothingPlaying = () => audios.filter((a) => a !== unlocked && !a.paused).map((a) => a.src);
        const released = (el) => el.paused && el.src === "" && el.loop === false && el.onended === null && el.onerror === null;
        setVisibility("hidden");
        assert.equal(audioSvc.isActive(), false, "booking 11 finished: no keep-alive player");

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
        assert.equal(audioSvc.isActive(), false, "booking finished");
        assert.ok(media.metadata, "media card kept until the final announcement completes");
        ka.wrap(); ka.wrap(); await flush();
        assert.ok(media.metadata, "still playing the last call");
        ka.wrap(); await flush();
        assert.equal(media.metadata, null, "media card released after the final announcement");
        assert.ok(ka.paused, "keep-alive released");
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
        assert.equal(audioSvc.isActive(), false);
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.equal(media.metadata, null, "released after the cancel announcement");
        // Duplicate cleanup is harmless.
        audioSvc.stop(); audioSvc.stop();
        assert.equal(media.metadata, null);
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

    // ── Visible while an announcement plays: foreground voice waits, then popup only ──
    {
        const ka = audios.filter((a) => a.src.includes("keepalive_tone.wav")).at(-1);
        await deliver({ type: "dine_manager", booking_id: 62, status: "hello", message_id: 63, booking_no: "VIP-12" });
        flushed.length = 0; ttsCalls.length = 0;
        setVisibility("visible"); await flush();
        await deliver({ type: "dine_manager", booking_id: 62, status: "second", message_id: 64, booking_no: "VIP-12" });
        assert.equal(ttsCalls.length, 0, "no speech over the playing announcement");
        assert.equal(flushed.length, 0, "deferred until the announcement ends");
        ka.wrap(); ka.wrap(); ka.wrap(); await flush();
        assert.equal(flushed.length, 1, "replayed once the announcement finished");
        assert.equal(flushed[0].message_id, 64);
        assert.equal(flushed[0]._skipVoice, false, "this update was not announced → speech allowed");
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
