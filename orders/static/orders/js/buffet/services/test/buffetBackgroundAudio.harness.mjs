// Dine Flash Buffet background audio + recorded announcements + alert UI, with the real
// utils.js, notificationService.js and Buffet calling-settings adapter (browser simulated).
// Run: node buffetBackgroundAudio.harness.mjs
// (re-spawns itself once per flavour because the services read window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS_ROOT = path.resolve(HERE, "../../..");
const FLAVOURS = ["/dine_flash_buffet/", "/dine_flash/", "/food_flash/", "/hospital_flash/", "/airline_flash/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("buffetBackgroundAudio.harness: all assertions passed");
    process.exit(0);
}

// utils.js imports idb-keyval from a CDN and notificationService imports chatService: stub both.
register(
    "data:text/javascript," +
        encodeURIComponent(
            'export async function resolve(s,c,n){if(s.startsWith("https://"))return{shortCircuit:true,url:"data:text/javascript,export const get=async()=>undefined;export const set=async()=>{};"};if(s.includes("chatService.js"))return{shortCircuit:true,url:"data:text/javascript,export const updateChatOnPush=()=>{};"};return n(s,c);}'
        )
);

const base = process.argv[2];
const projectName = base.replace(/\//g, "");
const isBuffet = base === "/dine_flash_buffet/";

// ---------- browser mocks ----------
class FakeEventTarget {
    constructor() { this._l = {}; }
    addEventListener(t, fn) { (this._l[t] ||= new Set()).add(fn); }
    removeEventListener(t, fn) { this._l[t]?.delete(fn); }
    dispatch(t, ev = {}) { [...(this._l[t] || [])].forEach((fn) => fn({ target: this, ...ev })); }
}
const VOICE_SECONDS = 1.0; // stand-in length of one announcement call (bell + voice + gap)
const audios = [];
const timeline = [];                     // ordered audio events: play:/fail:<src>, speak, cancel
let shouldFail = () => false;
const blobSources = {};
let blobSeq = 0;
const isVoiceSrc = (src) => /buffet-voice-audio|^blob:voice/.test(src || "");
const voiceUrlOf = (src) => blobSources[src] || src;
class FakeAudio extends FakeEventTarget {
    constructor(src) {
        super();
        this.src = src || ""; this.paused = true; this.loop = false; this.volume = 1;
        this.currentTime = 0; this.onended = null; this.onerror = null; this.plays = []; this.ended = false;
        audios.push(this);
    }
    play() {
        // A live voice URL fails like a real element would while the endpoint answers 404.
        if (shouldFail(this) || (!voiceEndpointOk && /buffet-voice-audio/.test(this.src))) {
            timeline.push(`fail:${voiceUrlOf(this.src)}`);
            return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
        }
        timeline.push(`play:${voiceUrlOf(this.src)}`);
        this.paused = false; this.ended = false; this.plays.push(this.src);
        return Promise.resolve();
    }
    pause() { this.paused = true; }
    load() {}
    removeAttribute(a) { if (a === "src") this.src = ""; }
    get duration() { return isVoiceSrc(this.src) ? VOICE_SECONDS : 0.8; }
    wrap() { const d = this.duration; this.currentTime = d - 0.05; this.dispatch("timeupdate"); this.currentTime = 0.05; this.dispatch("timeupdate"); }
    systemPause() { this.paused = true; this.dispatch("pause"); }
}
const bufferStarts = [];
let ctxState = "running";
let badVoiceDecode = false;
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
        if (buf?.voice && badVoiceDecode) { const e = new Error("EncodingError"); fail && fail(e); return Promise.reject(e); }
        const b = { duration: buf?.voice ? VOICE_SECONDS : 0.8, voice: Boolean(buf?.voice) }; ok && ok(b); return Promise.resolve(b);
    }
    createBufferSource() { const s = { connect() {}, disconnect() {}, start: (t) => bufferStarts.push([t, s.buffer?.voice ? "voice" : "bell"]), stop() {} }; return s; }
};
let voiceEndpointOk = true;
const voiceFetches = [];
const settingsFetches = [];
let settingsResponse = { source: "builtin", version: "", calling_settings: {} };
// Static tone / bell copies get blob:static-* ids (never mistaken for a voice recording).
URL.createObjectURL = (blob) => {
    const kind = /\/static\/orders\/audio\//.test(blob.url || "") ? "static" : "voice";
    const id = `blob:${kind}-${++blobSeq}`; blobSources[id] = blob.url; return id;
};
URL.revokeObjectURL = () => {};
const diagSteps = [];
const fetched = [];
globalThis.fetch = async (url, opts) => {
    const u = String(url);
    fetched.push(u);
    if (u.includes("dine_flash_client_diag")) diagSteps.push(JSON.parse(opts.body));
    if (u.includes("/api/buffet-voice-audio/")) {
        voiceFetches.push(u);
        if (!voiceEndpointOk) return { ok: false, status: 404 };
        return { ok: true, blob: async () => ({ size: 50000, url: u }) };
    }
    if (u.includes("/api/buffet-calling-settings/")) {
        settingsFetches.push(u);
        return { ok: true, json: async () => settingsResponse };
    }
    if (u.startsWith("blob:voice")) return { ok: true, arrayBuffer: async () => ({ voice: true }) };
    if (/\/static\/orders\/audio\/.*\.(wav|mp3)$/.test(u)) {
        return { ok: true, blob: async () => ({ size: 64044, url: u }), arrayBuffer: async () => new ArrayBuffer(8) };
    }
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), json: async () => ({}) };
};
const lastDiag = (step) => [...diagSteps].reverse().find((d) => d.step === step);
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
// Timers of a minute or more (repeat cycles, Snooze, 1-hour cleanup) are held; tests fire them.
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
const snoozeTimers = () => [...longTimers].filter(([, t]) => t.ms === 60000 && !t.stack.includes("scheduleRepeat"));
const runTimers = (list) => { list.forEach(([id, t]) => { longTimers.delete(id); t.fn(); }); return list.length; };
const media = { metadata: null, playbackState: "none", handlers: {}, setActionHandler(a, h) { this.handlers[a] = h; } };
Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
        mediaSession: media,
        userAgent: "Android",
        wakeLock: { request: () => Promise.resolve({ release() {}, addEventListener() {} }) },
    },
});
class FakeEl extends FakeEventTarget {
    constructor(tag) { super(); this.tagName = tag; this.children = []; this.style = {}; this.classList = new Set(); this.classList.add = (...c) => c.forEach((x) => Set.prototype.add.call(this.classList, x)); this.classList.remove = (...c) => c.forEach((x) => Set.prototype.delete.call(this.classList, x)); this.classList.contains = (c) => Set.prototype.has.call(this.classList, c); this.attrs = {}; this.textContent = ""; this.hidden = false; this.disabled = false; this.parentNode = null; }
    setAttribute(k, v) { this.attrs[k] = v; }
    appendChild(c) { this.children.push(c); c.parentNode = this; byId(c); return c; }
    insertBefore(c, ref) { const i = this.children.indexOf(ref); this.children.splice(i < 0 ? 0 : i, 0, c); c.parentNode = this; byId(c); return c; }
    closest() { return null; }
    set innerHTML(v) { this._html = v; if (/bf-push-readiness-text/.test(v)) { const t = new FakeEl("span"); t.id = "bf-push-readiness-text"; byId(t); } }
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
    addEventListener(t, fn) { (docListeners[t] ||= []).push(fn); },
    removeEventListener() {},
    createElement: (t) => new FakeEl(t),
    getElementById: (id) => ids[id] || null,
    querySelector: (sel) => (sel === "#notificationModal .modal-body h5" ? modalHeaderEl : null),
};
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.location = { origin: "https://x.test", pathname: `${base}home/`, href: `https://x.test${base}home/`, search: "" };
const vibrations = [];
globalThis.VibrationManager = { start: (p, d) => vibrations.push([p, d]), stop: () => {} };
globalThis.Notification = { permission: "granted", requestPermission: async () => "granted" };
const spokenTexts = [];
let speakingUntil = 0;
let speechCancels = 0;
const SPEECH_MS = 300;
globalThis.speechSynthesis = {
    getVoices: () => [{ lang: "en-US", name: "Google US English" }],
    get speaking() { return Date.now() < speakingUntil; },
    get pending() { return false; },
    cancel() { if (Date.now() < speakingUntil) { speechCancels += 1; timeline.push("cancel"); } speakingUntil = 0; },
    speak(u) { if (u.volume === 0) return; spokenTexts.push(u.text); timeline.push("speak"); speakingUntil = Date.now() + SPEECH_MS; },
};
globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; this.volume = 1; } };
const origLog = console.log;
console.warn = () => {}; console.log = () => {}; console.info = () => {}; console.error = () => {};

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => realSetTimeout(r, 0)); };
const setVisibility = async (v) => { document.visibilityState = v; (docListeners.visibilitychange || []).forEach((f) => f()); await flush(); };

const { default: audioSvc } = await import(pathToFileURL(`${JS_ROOT}/buffet/services/buffetBackgroundAudioService.js`).href);
const { default: alertUi } = await import(pathToFileURL(`${JS_ROOT}/buffet/services/buffetAlertUiService.js`).href);
const { AppUtils } = await import(pathToFileURL(`${JS_ROOT}/utils.js`).href);
const notificationSvc = await import(pathToFileURL(`${JS_ROOT}/services/notificationService.js`).href);

let popupShows = 0;
const modalEl = new FakeEl("div"); modalEl.id = "notificationModal"; body.appendChild(modalEl);
const fakeModal = {
    show() { popupShows += 1; modalEl.classList.add("show"); },
    hide() { if (!modalEl.classList.contains("show")) return; modalEl.classList.remove("show"); realSetTimeout(() => modalEl.dispatch("hidden.bs.modal"), 0); },
    _element: modalEl,
};
const click = async (id) => { document.getElementById(id).dispatch("click"); await flush(); };
const okAll = async () => {
    for (let i = 0; i < 10 && modalEl.classList.contains("show"); i++) { await click("ok-notification"); await sleep(5); }
    assert.equal(modalEl.classList.contains("show"), false, "no popup left waiting");
};
const reminders = [];
const acks = [];
const dineHookCalls = [];
notificationSvc.initNotificationModal(fakeModal, {
    onBuffetReminder: (data) => { reminders.push(data); void alertUi.remindAfterSnooze(data); },
    onBuffetAcknowledge: (data, action) => { acks.push([data, action]); alertUi.onAcknowledge(data, action); },
    onReminder: (data) => dineHookCalls.push(["reminder", data]),
    onAcknowledge: (data, action) => dineHookCalls.push(["ack", data, action]),
});

await AppUtils.unlockNotificationSound().catch(() => {});
await flush();
const unlocked = audios.find((a) => a.src.endsWith("/static/orders/audio/0112.mp3"));
assert.ok(unlocked, "unlocked 0112.mp3 element exists");
const chimes = () => unlocked.plays.filter((s) => s.endsWith("/static/orders/audio/0112.mp3")).length;
const isChimeReady = (el) => el.paused && el.loop === false && el.src.endsWith("/static/orders/audio/0112.mp3") && el.onended === null;
const fallbackSounds = [];
const existingPathCalls = [];

// Mirrors the Buffet cases of the PUSH_STATUS_UPDATE handler in scripts.js.
const deliver = async (pushData) => {
    const locked = audioSvc.onPushStatusUpdate(pushData);
    alertUi.onPushStatusUpdate(pushData);
    const source = pushData.type === "buffet_manager" ? "notification" : "push";
    const handled = await alertUi.presentAlert(pushData, source, locked);
    if (!handled) {
        existingPathCalls.push(pushData);
        AppUtils.notifyOrderReady(pushData);
        await notificationSvc.showNotificationModal(pushData, source);
    }
    await flush();
    return locked;
};
const idle = async (ms = 6000) => {
    const end = Date.now() + ms;
    while (audioSvc.isAlertPlaying() && Date.now() < end) await sleep(40);
    assert.equal(audioSvc.isAlertPlaying(), false, "audio queue idle");
};
const isTone = (el) => /keepalive_tone\.wav$/.test(voiceUrlOf(el.src));
const isBell = (el) => /bell_loud\.wav$/.test(voiceUrlOf(el.src));
const playing = (el, re) => !el.paused && re.test(voiceUrlOf(el.src));
const voiceRe = (token, kind) => new RegExp(`buffet-voice-audio/\\?token_no=${token}&kind=${kind}`);
const voicePlays = (from = 0) => timeline.slice(from).filter((e) => /^play:.*buffet-voice-audio/.test(e));
const bellPlays = (from = 0) => timeline.slice(from).filter((e) => /^play:.*bell_loud\.wav$/.test(e)).length;
const wraps = (el, n) => { for (let i = 0; i < n; i++) el.wrap(); };
let msgSeq = 100;
const ready = (token, extra = {}) => ({ type: "item_ready", status: "ready", token_no: token, vendor_id: 5001, booking_id: token * 10, item_id: 1, item_name: "Dosa", alias_name: "Main Buffet", title: "Order Ready", message_id: ++msgSeq, ...extra });
const BUFFET_READY_TEXT = (t) => `Your order ${t} is now ready. Please collect it.`;

if (isBuffet) {
    audioSvc.init();
    alertUi.init({
        audio: audioSvc,
        showPopup: (data, source) => notificationSvc.showNotificationModal(data, source, { buffetSilent: true }),
        playFallbackSound: (data) => { fallbackSounds.push(data); AppUtils.playNotificationSound(data?.vibration_pattern, data?.vibration_duration); },
    });

    // Browser playback restriction: keep-alive blocked until a tap.
    shouldFail = (el) => isTone(el);
    audioSvc.onOrderTracked({ type: "buffetstatus", token_no: 12, vendor_id: 5001, status: "preparing", alias_name: "Main Buffet" });
    alertUi.onOrderTracked();
    await flush();
    const keepAlive = audios.find(isTone);
    assert.ok(keepAlive.paused && lastDiag("BUFFET_AUDIO_KEEPALIVE_BLOCKED"), "keep-alive blocked without a gesture");
    assert.match(document.getElementById("bf-push-readiness-text").textContent, /Tap here to turn on sound alerts/);
    shouldFail = () => false;
    (docListeners.pointerdown || []).forEach((f) => f());
    await flush();
    assert.ok(!keepAlive.paused && isTone(keepAlive), "tone after the tap");

    // 6. Every announcement of the tracked order is downloaded ahead (works with the screen locked).
    await sleep(1700);
    {
        const kinds = voiceFetches.filter((u) => /token_no=12&/.test(u)).map((u) => new URL(u, "http://x").searchParams.get("kind"));
        assert.deepEqual(kinds.sort(), ["cancelled", "delivered", "item_cancelled", "item_delivered", "manager_message", "order_ready"]);
        assert.ok(voiceFetches.every((u) => /vendor_id=5001/.test(u) && /tail_ms=900/.test(u)), "outlet + default gap in every voice URL");
        assert.ok(settingsFetches.some((u) => /buffet-calling-settings\/\?vendor_id=5001/.test(u)), "Buffet settings fetched for the outlet");
        assert.ok(!fetched.some((u) => /dine-voice-audio|dine-calling-settings/.test(u)), "never the Dine Flash endpoints");
    }

    // 5 + 1 + 2. Foreground: recording on the foreground player, silent popup; repeats every
    //    60 s with no cycle limit (Dine Flash built-in policy) until OK.
    {
        const c = chimes(); const shows = popupShows; spokenTexts.length = 0; vibrations.length = 0;
        await deliver(ready(12));
        assert.ok(playing(unlocked, voiceRe(12, "order_ready")) && unlocked.loop, "recording on the foreground player");
        assert.ok(unlocked.src.startsWith("blob:voice"), "preloaded copy used");
        assert.ok(isTone(keepAlive) && !keepAlive.paused, "background player stays on the tone");
        assert.equal(popupShows, shows + 1);
        assert.equal(chimes(), c, "no popup chime alongside the recording");
        assert.ok(vibrations.length >= 1, "popup vibrates");
        assert.equal(spokenTexts.length, 0, "no speech alongside the recording");
        assert.equal(lastDiag("BUFFET_AUDIO_ALERT_STARTED").branch, "foreground_element");
        wraps(unlocked, 3); await idle();
        assert.ok(isChimeReady(unlocked), "foreground player given back");
        AppUtils.playNotificationSound("alert_strong", 1);
        assert.equal(chimes(), c + 1, "chime works again afterwards");
        assert.equal(repeatTimers().length, 1);
        assert.equal(repeatTimers()[0][1].ms, 60000, "cycle every 60 s");
        for (let cycle = 2; cycle <= 13; cycle++) {
            const s2 = popupShows; const t = timeline.length;
            runTimers(repeatTimers()); await flush();
            assert.equal(voicePlays(t).length, 1, `cycle ${cycle}: announcement again`);
            assert.equal(popupShows, s2 + 1, `cycle ${cycle}: popup again (same modal, no new entries)`);
            wraps(unlocked, 3); await idle();
            assert.equal(repeatTimers().length, 1, `cycle ${cycle}: still repeating (no Buffet-specific cap)`);
        }
        await click("ok-notification");
        assert.equal(acks.at(-1)[1], "ok");
        assert.equal(repeatTimers().length, 0, "OK stops the cycles");
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:12"), false);
        assert.equal(dineHookCalls.length, 0, "Dine Flash hooks ignored on Buffet");
    }

    // 6 + 4. Hidden / locked: recording on the keep-alive player (bell is inside it, never a
    //    separate bell); repeat cycles while away leave ONE popup for the order on return.
    {
        await setVisibility("hidden");
        const t = timeline.length; const shows = popupShows; const c = chimes(); spokenTexts.length = 0; vibrations.length = 0;
        const rec = await deliver(ready(12, { item_id: 2 }));
        assert.ok(playing(keepAlive, voiceRe(12, "order_ready")) && keepAlive.loop, "recording on the keep-alive player");
        assert.equal(bellPlays(t), 0, "no separate bell next to the recording");
        assert.equal(popupShows, shows, "popup waits for the page");
        assert.deepEqual(vibrations[0], ["alert_strong", 3]);
        assert.equal(await rec.spoken, true);
        assert.equal(lastDiag("BUFFET_AUDIO_ALERT_STARTED").branch, "keepalive_element");
        wraps(keepAlive, 3); await flush();
        assert.ok(isTone(keepAlive) && !keepAlive.paused, "back on the tone");
        assert.ok(keepAlive.src.startsWith("blob:static"), "tone restored from its in-memory copy (no network)");
        for (let i = 0; i < 2; i++) {
            runTimers(repeatTimers()); await flush();
            assert.ok(playing(keepAlive, voiceRe(12, "order_ready")), "repeat cycle while locked");
            wraps(keepAlive, 3); await flush();
        }
        await setVisibility("visible"); await sleep(50);
        assert.equal(popupShows, shows + 1, "one popup for the order, not one per cycle");
        assert.equal(spokenTexts.length, 0, "recording already said it: no speech replay");
        assert.equal(chimes(), c, "silent popup");
        await idle(); await okAll();
        assert.equal(repeatTimers().length, 0);
    }

    // Handover both ways.
    {
        await setVisibility("hidden");
        await deliver(ready(12, { item_id: 3 }));
        assert.ok(playing(keepAlive, voiceRe(12, "order_ready")));
        keepAlive.wrap();
        await setVisibility("visible");
        assert.ok(isTone(keepAlive) && !keepAlive.paused, "background player back on the tone");
        assert.ok(playing(unlocked, voiceRe(12, "order_ready")), "announcement restarts on the foreground player");
        unlocked.wrap();
        await setVisibility("hidden");
        assert.ok(isChimeReady(unlocked), "foreground player given back when hidden");
        assert.ok(playing(keepAlive, voiceRe(12, "order_ready")), "continues on the background player");
        wraps(keepAlive, 2); await flush();
        assert.ok(isTone(keepAlive), "count continued: two calls left");
        await setVisibility("visible"); await idle(); await okAll();
    }

    // 7. Fallbacks: recording cannot play → bell (and the message is spoken on return);
    //    recording unavailable in the foreground → speech, never a bell; media focus lost →
    //    Web Audio recording; nothing playable → the existing notification sound.
    {
        await setVisibility("hidden");
        shouldFail = (el) => isVoiceSrc(el.src);
        let t = timeline.length;
        const rec = await deliver(ready(12, { item_id: 4 }));
        assert.ok(isBell(keepAlive) && !keepAlive.paused, "bell fallback on the keep-alive player");
        assert.ok(keepAlive.src.startsWith("blob:static"), "bell from its in-memory copy (no network)");
        assert.equal(await rec.spoken, false);
        wraps(keepAlive, 3); await flush();
        shouldFail = () => false;
        spokenTexts.length = 0;
        await setVisibility("visible"); await sleep(50);
        await idle();
        assert.deepEqual(spokenTexts, [BUFFET_READY_TEXT(12)], "spoken on return after a bell-only alert");
        await okAll();

        voiceEndpointOk = false;
        spokenTexts.length = 0; t = timeline.length;
        await deliver(ready(34, { item_id: 1 }));    // not preloaded, endpoint down
        await sleep(40);
        assert.deepEqual(spokenTexts, [BUFFET_READY_TEXT(34)], "foreground: speech fallback");
        assert.equal(bellPlays(t), 0, "foreground: no bell instead of the recording");
        assert.equal(lastDiag("BUFFET_AUDIO_ALERT_STARTED").branch, "tts_fallback");
        await idle(); await okAll();
        await setVisibility("hidden");
        t = timeline.length;
        await deliver(ready(34, { item_id: 2 }));
        assert.ok(isBell(keepAlive), "background: bell when the recording is unavailable");
        wraps(keepAlive, 3); await flush();
        voiceEndpointOk = true;

        keepAlive.systemPause();
        const starts = bufferStarts.length;
        await deliver(ready(12, { item_id: 5 }));
        assert.deepEqual(bufferStarts.slice(starts).map((s) => s[1]), ["voice", "voice", "voice"], "Web Audio recording when another app holds the sound");
        assert.equal(lastDiag("BUFFET_AUDIO_ALERT_STARTED").branch, "web_audio_focus_lost");
        await idle();
        await keepAlive.play();

        ctxState = "suspended"; shouldFail = (el) => isVoiceSrc(el.src) || isBell(el) || /0112\.mp3$/.test(el.src);
        const fb = fallbackSounds.length;
        const failed = await deliver(ready(12, { item_id: 6 }));
        assert.equal(await failed.started, false);
        await flush();
        assert.equal(fallbackSounds.length, fb + 1, "existing notification sound when nothing could play");
        ctxState = "running"; shouldFail = () => false;
        await keepAlive.play();
        await setVisibility("visible"); await idle(); await okAll();
    }

    // 8 + 4. Two orders: each hears its own announcement, in turn; OK on one never touches the other.
    {
        await setVisibility("hidden");
        const t = timeline.length;
        const p = ready(12, { item_id: 7 });
        const r12 = await deliver(p);
        assert.equal(await deliver({ ...p }), null, "exact duplicate dropped");
        assert.equal(await deliver(ready(12, { item_id: 8, item_name: "Idli" })), r12, "second item of the same order: one announcement");
        await deliver(ready(34, { item_id: 3 }));
        assert.ok(playing(keepAlive, voiceRe(12, "order_ready")));
        wraps(keepAlive, 3); await flush();
        assert.ok(playing(keepAlive, voiceRe(34, "order_ready")), "order 34's own announcement follows");
        wraps(keepAlive, 3); await flush();
        assert.deepEqual(voicePlays(t).map((e) => new URL(e.slice(5), "http://x").searchParams.get("token_no")), ["12", "34"]);
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:12"), true);
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:34"), true);
        alertUi.onAcknowledge(ready(12), "ok");
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:12"), false);
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:34"), true, "order 34 still waits for its own OK");
        // Manager message for 34 while hidden: its own announcement kind.
        await deliver({ type: "buffet_manager", token_no: 34, vendor_id: 5001, message_id: ++msgSeq, title: "Order Update by Manager" });
        assert.ok(playing(keepAlive, voiceRe(34, "manager_message")));
        wraps(keepAlive, 3); await flush();
        const shows = popupShows;
        await setVisibility("visible"); await sleep(50);
        assert.equal(popupShows, shows + 1, "one popup per order");
        await idle(); await okAll();
        assert.equal(String(acks.at(-1)[0].token_no), "34");
        assert.equal(repeatTimers().length, 0);
        // OK for order 12 while order 34's announcement waits in the queue: 34 plays at once.
        await setVisibility("hidden");
        await deliver(ready(12, { item_id: 11 }));
        await deliver(ready(34, { item_id: 4 }));
        assert.ok(playing(keepAlive, voiceRe(12, "order_ready")));
        alertUi.onAcknowledge(ready(12), "ok"); await flush();
        assert.ok(playing(keepAlive, voiceRe(34, "order_ready")), "the other order's queued announcement survives the OK");
        wraps(keepAlive, 3); await flush();
        await setVisibility("visible"); await idle(); await okAll();
    }

    // 3. Snooze (Dine Flash rules): stops the cycles, one reminder later; no Snooze for a final
    //    order state; no reminder for an order that has ended.
    {
        await deliver(ready(56, { item_id: 1 }));
        wraps(unlocked, 3); await idle();
        assert.equal(repeatTimers().length, 1);
        assert.equal(document.getElementById("disable-notifications").disabled, false);
        await click("disable-notifications");
        assert.equal(acks.at(-1)[1], "snooze");
        assert.equal(repeatTimers().length, 0, "Snooze cancels the cycles");
        const t = timeline.length; const shows = popupShows;
        assert.equal(runTimers(snoozeTimers()), 1); await flush();
        assert.equal(reminders.length, 1);
        assert.equal(voicePlays(t).length, 1, "reminder: the announcement again");
        assert.equal(popupShows, shows + 1);
        wraps(unlocked, 3); await idle();
        assert.equal(repeatTimers().length, 1, "reminder starts a fresh cycle count");
        await okAll();

        await deliver({ type: "order_delivered", token_no: 56, vendor_id: 5001, booking_id: 560, message_id: ++msgSeq });
        assert.ok(playing(unlocked, voiceRe(56, "delivered")));
        assert.equal(document.getElementById("disable-notifications").disabled, true, "no Snooze for a final order state");
        const a = acks.length;
        await click("disable-notifications");
        assert.equal(acks.length, a, "Snooze ignored for a final state");
        await click("ok-notification");
        assert.equal(audioSvc.isAlertPlaying(), false);
        assert.equal(audioSvc.isOrderClosed("5001:56"), true);
        assert.equal(await alertUi.remindAfterSnooze(ready(56, { item_id: 2 })), false, "no reminder after the order ended");
        // Item-level updates never end the order: Snooze stays available.
        await deliver({ type: "item_delivered", status: "delivered", token_no: 12, vendor_id: 5001, item_id: 9, message_id: ++msgSeq });
        assert.equal(document.getElementById("disable-notifications").disabled, false);
        assert.ok(playing(unlocked, voiceRe(12, "item_delivered")));
        await click("ok-notification"); await idle();
    }

    // Bell-only updates (no recording): 3 bells per cycle as in Dine Flash, no repeat cycle.
    {
        await setVisibility("hidden");
        const t = timeline.length;
        await deliver({ type: "buffet_item_preparing", status: "preparing", token_no: 12, vendor_id: 5001, booking_id: 120, message_id: ++msgSeq });
        assert.ok(isBell(keepAlive));
        assert.equal(voicePlays(t).length, 0);
        wraps(keepAlive, 2); await flush();
        assert.ok(isBell(keepAlive), "three calls per cycle");
        keepAlive.wrap(); await flush();
        assert.ok(isTone(keepAlive));
        assert.equal(repeatTimers().length, 0, "no cycles without a recorded announcement");
        await setVisibility("visible"); await idle(); await okAll();
    }

    // Media Session Pause / Play and page lifecycle with recordings.
    {
        await setVisibility("hidden");
        await deliver(ready(12, { item_id: 10 }));
        keepAlive.wrap();
        media.handlers.pause();
        assert.ok(keepAlive.paused, "paused from the media card");
        media.handlers.play(); await flush();
        assert.ok(playing(keepAlive, voiceRe(12, "order_ready")), "held announcement resumes on Play");
        winListeners.pagehide.forEach((f) => f({ persisted: true }));
        assert.equal(media.metadata, null, "released on pagehide");
        winListeners.pageshow.forEach((f) => f({ persisted: true })); await flush();
        const ka2 = audios.at(-1);
        assert.ok(ka2 !== keepAlive && playing(ka2, voiceRe(12, "order_ready")), "resumes on a new keep-alive player");
        wraps(ka2, 3); await flush();
        await setVisibility("visible"); await idle(); await okAll();
    }
    const keepAlive2 = audios.filter(isTone).at(-1);

    // Voice Calling Settings (Buffet): inline in the push, limited mode, voice off.
    {
        await setVisibility("hidden");
        const settings = (extra) => ({
            vendor_id: 6001, calling_settings_source: "outlet", calling_settings_version: "abc123",
            calling_settings: { voice_enabled: true, voice_call_mode: "limited", voice_repeat_count: 2, voice_interval_sec: 3,
                locked_repeat_enabled: true, locked_repeat_interval_sec: 90, locked_repeat_max: 2, ...extra },
        });
        await deliver(ready(78, settings({})));
        assert.ok(playing(keepAlive2, /token_no=78&kind=order_ready&tail_ms=3000&vendor_id=6001&v=abc123/), "outlet gap + settings version in the voice URL");
        wraps(keepAlive2, 2); await flush();
        assert.ok(isTone(keepAlive2), "2 calls per cycle");
        assert.equal(repeatTimers()[0][1].ms, 90000, "outlet time between cycles");
        runTimers(repeatTimers()); await flush();
        wraps(keepAlive2, 2); await flush();
        assert.equal(repeatTimers().length, 0, "limited: 2 cycles in total");
        assert.ok(lastDiag("BUFFET_AUDIO_REPEAT_LIMIT"));
        await setVisibility("visible"); await idle(); await okAll();
        // Voice off: the (bell-only) recording plays, never speech.
        spokenTexts.length = 0;
        await deliver(ready(79, settings({ voice_enabled: false, voice_call_mode: "continuous", calling_settings: undefined })));
        assert.ok(playing(unlocked, /token_no=79/), "server recording (bell only) in the foreground");
        voiceEndpointOk = false;
        await click("ok-notification"); await idle();
        await deliver(ready(80, settings({ voice_enabled: false })));
        await sleep(40);
        assert.equal(spokenTexts.length, 0, "voice off: no speech fallback");
        assert.ok(isBell(unlocked) && !unlocked.paused, "voice off + recording unavailable: bell");
        voiceEndpointOk = true;
        await click("ok-notification"); await idle();
    }

    // Chat navigation never plays audio (select / switch / refresh / restore). Mirrors the hook
    // in scripts.js: silence other orders, onOrderTracked; no announcement, popup or repeat.
    {
        const statusData = (token, status) => ({ type: "buffetstatus", status, token_no: token, vendor_id: 5001, alias_name: "Main Buffet" });
        const openChat = async (token, status) => {
            const data = statusData(token, status);
            audioSvc.silenceOtherOrders(token, "chat_open");
            audioSvc.onOrderTracked(data); alertUi.onOrderTracked();
            await flush();
        };
        const stopBar = async () => { document.getElementById("bf-push-readiness-bar").dispatch("click"); await flush(); };
        const bar = () => document.getElementById("bf-push-readiness-text").textContent;
        await okAll();
        // Order 7 delivered while another chat is open; its announcement is playing.
        audioSvc.onOrderTracked(statusData(7, "preparing")); audioSvc.onOrderTracked(statusData(6, "preparing"));
        let t = timeline.length; let shows = popupShows;
        await deliver({ type: "order_delivered", token_no: 7, vendor_id: 5001, booking_id: 70, message_id: ++msgSeq });
        assert.ok(playing(unlocked, voiceRe(7, "delivered")), "push announcement playing");
        assert.match(bar(), /Tap to stop/, "stop control visible while an announcement plays");
        const playsBefore = voicePlays(t).length;
        // Opening order 7 (same order) from the list: no second announcement, the first one lives on.
        shows = popupShows;
        await openChat(7, "delivered");
        assert.equal(voicePlays(t).length, playsBefore, "opening the order starts no duplicate announcement");
        assert.equal(popupShows, shows, "no extra popup either");
        assert.ok(playing(unlocked, voiceRe(7, "delivered")), "its own notification audio is not cut by opening it");
        // Stop control silences it and its repeat cycle.
        await stopBar();
        assert.equal(audioSvc.isAlertPlaying(), false, "stop control silences the announcement");
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:7"), false);
        assert.equal(repeatTimers().length, 0, "no repeat after stop");
        await okAll();
        // Switch: order 6's playing announcement does not carry on over order 7's chat.
        t = timeline.length;
        await deliver(ready(6, { item_id: 21 }));
        assert.ok(playing(unlocked, voiceRe(6, "order_ready")));
        await openChat(7, "delivered");
        assert.equal(audioSvc.isAlertPlaying(), false, "previous order's audio stopped on switch");
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:6"), true, "order 6 still waits for its OK");
        assert.equal(repeatTimers().length, 1, "its repeat cycle is kept");
        await okAll(); alertUi.onAcknowledge(ready(6), "ok");
        // Switching between chats / refresh / restore with unchanged statuses: no audio at all.
        t = timeline.length; shows = popupShows;
        for (const [tok, st] of [[6, "ready"], [7, "delivered"], [6, "ready"], [7, "delivered"], [6, "ready"]]) {
            await openChat(tok, st);
        }
        assert.equal(voicePlays(t).length + bellPlays(t), 0, "switching chats plays nothing");
        assert.equal(audioSvc.isAlertPlaying(), false);
        assert.equal(popupShows, shows);
        // Refresh / restore after a reload: the order is unknown to the page → silent.
        await openChat(55, "ready");
        assert.equal(voicePlays(t).length, 0, "refresh / restore plays nothing");
        // A status that changed and is discovered only by the status check of a chat open: silent,
        // no popup, no repeat cycle (only a push announces it).
        t = timeline.length; shows = popupShows;
        await openChat(6, "delivered");
        await openChat(7, "cancelled");
        assert.equal(voicePlays(t).length + bellPlays(t), 0, "changed status found while opening: no audio");
        assert.equal(audioSvc.isAlertPlaying(), false);
        assert.equal(popupShows, shows, "no popup");
        assert.equal(repeatTimers().length, 0, "no repeat cycle started by opening a chat");
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:6"), false);
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:7"), false);
        // A genuine incoming status-change event still announces.
        await deliver({ type: "order_delivered", token_no: 6, vendor_id: 5001, booking_id: 60, message_id: ++msgSeq });
        assert.ok(playing(unlocked, voiceRe(6, "delivered")), "genuine push announces");
        await click("ok-notification"); await idle(); await okAll();
        // Opening the chat right after the notification does not replay it.
        t = timeline.length;
        await deliver(ready(8, { item_id: 40 }));
        assert.ok(playing(unlocked, voiceRe(8, "order_ready")));
        const n = voicePlays(t).length;
        await openChat(8, "ready");
        assert.equal(voicePlays(t).length, n, "opening after a notification: no replay");
        wraps(unlocked, 3); await idle();
        assert.equal(repeatTimers().length, 1, "only the notification's own repeat cycle, not a second one");
        await click("ok-notification"); await idle(); await okAll();
        t = timeline.length;
        await deliver(ready(7, { item_id: 30 }));
        assert.ok(playing(unlocked, voiceRe(7, "order_ready")), "genuine push after navigation announces normally");
        wraps(unlocked, 3); await idle();
        assert.equal(repeatTimers().length, 1, "repeat cycle intact");
        await click("ok-notification"); await idle(); await okAll();
    }

    // Order entry (`usercheck`) speaks its recording.
    {
        const t = timeline.length;
        await alertUi.remind({ type: "buffetstatus", status: "ready", token_no: 91, vendor_id: 5001, alias_name: "Main Buffet" }, "usercheck");
        await flush();
        assert.equal(voicePlays(t).length, 1);
        assert.match(voicePlays(t)[0], /token_no=91&kind=order_ready/);
        await click("ok-notification"); await idle();
    }
} else {
    // 9. Other flavours: Buffet services inert, existing notification behaviour unchanged.
    audioSvc.init();
    alertUi.init({ audio: audioSvc, showPopup: () => { throw new Error("must not be called"); } });
    assert.equal(Object.keys(docListeners).length, 0, "no document listeners registered");
    assert.equal(winListeners.pagehide, undefined, "no pagehide listener");
    audioSvc.onOrderTracked({ type: "buffetstatus", token_no: 12, vendor_id: 5001, status: "ready" });
    await sleep(1700);
    assert.equal(audios.filter(isTone).length, 0, "no keep-alive");
    assert.equal(media.metadata, null, "no media card");
    assert.equal(document.getElementById("bf-push-readiness-bar"), null, "no readiness bar");
    assert.equal(audioSvc.onPushStatusUpdate(ready(12)), null);
    assert.equal(audioSvc.announce(ready(12)), null);
    assert.equal(audioSvc.acknowledgeOrder("5001:12"), false);
    assert.equal(await alertUi.remind(ready(12)), false);
    // Dine Flash and Hospital Flash lend the player to their own announcement services.
    assert.equal(AppUtils.acquireNotificationPlayer("buffet_announcement") === unlocked, base === "/dine_flash/" || base === "/hospital_flash/", "player lease only for flavours with coordinated audio");
    AppUtils.releaseNotificationPlayer("buffet_announcement");
    const c = chimes(); spokenTexts.length = 0;
    await deliver(ready(12));
    assert.equal(existingPathCalls.length, 1, "existing notifyOrderReady + popup path");
    assert.equal(chimes(), c + 1, "existing popup chime");
    assert.equal(spokenTexts.length, 1);
    await notificationSvc.showNotificationModal(ready(13), "push", { buffetSilent: true });
    assert.equal(chimes(), c + 2, "buffetSilent ignored outside Buffet");
    await click("ok-notification");
    assert.equal(acks.length, 0, "onBuffetAcknowledge ignored outside Buffet");
    await notificationSvc.showNotificationModal({ type: "order_delivered", token_no: 14, vendor_id: 5001 }, "push");
    assert.equal(document.getElementById("disable-notifications").disabled, false, "Buffet Snooze rule inert");
    await click("disable-notifications");
    runTimers(snoozeTimers()); await flush();
    assert.equal(reminders.length, 0, "onBuffetReminder ignored outside Buffet");
    assert.equal(voiceFetches.length + settingsFetches.length, 0, "no Buffet voice / settings requests");
    assert.equal(diagSteps.filter((d) => d.source === "buffet_audio").length, 0, "no Buffet audio diagnostics");
}

console.log = origLog;
console.log(`[${base}] ok`);
process.exit(0);
