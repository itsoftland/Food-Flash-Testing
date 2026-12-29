// Hospital Flash background audio + server-made announcements + alert UI, with the real
// utils.js, notificationService.js and Hospital calling-settings adapter (browser simulated).
// Run: node hospitalBackgroundAudio.harness.mjs
// (re-spawns itself once per flavour because the services read window.BASE at import time)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS_ROOT = path.resolve(HERE, "../../..");
const FLAVOURS = ["/hospital_flash/", "/dine_flash_buffet/", "/dine_flash/", "/food_flash/", "/airline_flash/"];

if (!process.argv[2]) {
    for (const base of FLAVOURS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), base], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${base}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("hospitalBackgroundAudio.harness: all assertions passed");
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
const isHospital = base === "/hospital_flash/";

// ---------- browser mocks (as in buffetBackgroundAudio.harness.mjs) ----------
class FakeEventTarget {
    constructor() { this._l = {}; }
    addEventListener(t, fn) { (this._l[t] ||= new Set()).add(fn); }
    removeEventListener(t, fn) { this._l[t]?.delete(fn); }
    dispatch(t, ev = {}) { [...(this._l[t] || [])].forEach((fn) => fn({ target: this, ...ev })); }
}
const VOICE_SECONDS = 1.0;
const audios = [];
const timeline = [];
let shouldFail = () => false;
const blobSources = {};
let blobSeq = 0;
let voiceEndpointOk = true;
const isVoiceSrc = (src) => /hospital-voice-audio|^blob:voice/.test(src || "");
const voiceUrlOf = (src) => blobSources[src] || src;
class FakeAudio extends FakeEventTarget {
    constructor(src) {
        super();
        this.src = src || ""; this.paused = true; this.loop = false; this.volume = 1;
        this.currentTime = 0; this.onended = null; this.onerror = null; this.plays = []; this.ended = false;
        audios.push(this);
    }
    play() {
        if (shouldFail(this) || (!voiceEndpointOk && /hospital-voice-audio/.test(this.src))) {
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
}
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
    get state() { return "running"; }
    resume() { return Promise.resolve(); }
    createOscillator() { return { frequency: {}, connect() {}, disconnect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    decodeAudioData(buf, ok) { const b = { duration: buf?.voice ? VOICE_SECONDS : 0.8, voice: Boolean(buf?.voice) }; ok && ok(b); return Promise.resolve(b); }
    createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} }; }
};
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
    if (u.includes("hospital_flash_client_diag")) diagSteps.push(JSON.parse(opts.body));
    if (u.includes("/api/hospital-voice-audio/")) {
        voiceFetches.push(u);
        if (!voiceEndpointOk) return { ok: false, status: 404 };
        return { ok: true, blob: async () => ({ size: 50000, url: u }) };
    }
    if (u.includes("/api/hospital-calling-settings/")) {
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
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
// Timers of a minute or more (repeat cycles, Snooze, 1-hour cleanup) are held; tests fire them.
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
let wakeLockRequests = 0;
Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
        mediaSession: media,
        userAgent: "Android",
        wakeLock: { request: () => { wakeLockRequests += 1; return Promise.resolve({ release() {}, addEventListener() {} }); } },
    },
});
class FakeEl extends FakeEventTarget {
    constructor(tag) { super(); this.tagName = tag; this.children = []; this.style = {}; this.classList = new Set(); this.classList.add = (...c) => c.forEach((x) => Set.prototype.add.call(this.classList, x)); this.classList.remove = (...c) => c.forEach((x) => Set.prototype.delete.call(this.classList, x)); this.classList.contains = (c) => Set.prototype.has.call(this.classList, c); this.classList.toggle = (c, on) => (on ? Set.prototype.add.call(this.classList, c) : Set.prototype.delete.call(this.classList, c)); this.attrs = {}; this.textContent = ""; this.hidden = false; this.disabled = false; this.parentNode = null; }
    setAttribute(k, v) { this.attrs[k] = v; }
    appendChild(c) { this.children.push(c); c.parentNode = this; byId(c); return c; }
    insertBefore(c, ref) { const i = this.children.indexOf(ref); this.children.splice(i < 0 ? 0 : i, 0, c); c.parentNode = this; byId(c); return c; }
    closest() { return null; }
    contains(c) { return this.children.includes(c) || this.children.some((x) => x.contains?.(c)); }
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 0 }; }
    set innerHTML(v) { this._html = v; if (/hf-push-readiness-text/.test(v)) { const t = new FakeEl("span"); t.id = "hf-push-readiness-text"; byId(t); } }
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
    cookie: "",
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
const SPEECH_MS = 300;
globalThis.speechSynthesis = {
    getVoices: () => [{ lang: "en-US", name: "Google US English" }],
    get speaking() { return Date.now() < speakingUntil; },
    get pending() { return false; },
    cancel() { speakingUntil = 0; },
    speak(u) { if (u.volume === 0) return; spokenTexts.push(u.text); timeline.push("speak"); speakingUntil = Date.now() + SPEECH_MS; },
};
globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; this.volume = 1; } };
const origLog = console.log;
console.warn = () => {}; console.log = () => {}; console.info = () => {}; console.error = () => {};

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => realSetTimeout(r, 0)); };
const setVisibility = async (v) => { document.visibilityState = v; (docListeners.visibilitychange || []).forEach((f) => f()); await flush(); };

const { default: audioSvc } = await import(pathToFileURL(`${JS_ROOT}/hospital/services/hospitalBackgroundAudioService.js`).href);
const { default: alertUi } = await import(pathToFileURL(`${JS_ROOT}/hospital/services/hospitalAlertUiService.js`).href);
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
const otherHookCalls = [];
notificationSvc.initNotificationModal(fakeModal, {
    onHospitalReminder: (data) => { reminders.push(data); void alertUi.remindAfterSnooze(data); },
    onHospitalAcknowledge: (data, action) => { acks.push([data, action]); alertUi.onAcknowledge(data, action); },
    onBuffetReminder: (data) => otherHookCalls.push(["buffet_reminder", data]),
    onBuffetAcknowledge: (data, action) => otherHookCalls.push(["buffet_ack", data, action]),
    onReminder: (data) => otherHookCalls.push(["reminder", data]),
    onAcknowledge: (data, action) => otherHookCalls.push(["ack", data, action]),
});

await AppUtils.unlockNotificationSound().catch(() => {});
await flush();
const unlocked = audios.find((a) => a.src.endsWith("/static/orders/audio/0112.mp3"));
assert.ok(unlocked, "unlocked 0112.mp3 element exists");
const chimes = () => unlocked.plays.filter((s) => s.endsWith("/static/orders/audio/0112.mp3")).length;
const isChimeReady = (el) => el.paused && el.loop === false && el.src.endsWith("/static/orders/audio/0112.mp3") && el.onended === null;
const existingPathCalls = [];

// Mirrors the Hospital cases of the PUSH_STATUS_UPDATE handler in scripts.js.
const deliver = async (pushData) => {
    const locked = audioSvc.onPushStatusUpdate(pushData);
    alertUi.onPushStatusUpdate(pushData);
    if (locked?.duplicate) return locked; // scripts.js drops the whole update
    const source = pushData.type === "hospital_manager" ? "notification" : "push";
    const batch = Array.isArray(pushData.departments) && pushData.departments.length > 0;
    if (batch) { await flush(); return locked; } // registration snapshot: card only
    const handled = Boolean(locked && !locked.duplicate) && (await alertUi.presentAlert(pushData, source, locked));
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
const voiceRe = (bookingId, kind) => new RegExp(`hospital-voice-audio/\\?booking_id=${bookingId}&.*kind=${kind}`);
const voicePlays = (from = 0) => timeline.slice(from).filter((e) => /^play:.*hospital-voice-audio/.test(e));
const wraps = (el, n) => { for (let i = 0; i < n; i++) el.wrap(); };
let msgSeq = 100;
// Two department visits of one registration. Both carry the SAME token_no on purpose: the alert
// identity must be booking_id + department, never token_no.
const LAB = { booking_id: 41, booking_no: "LAB-1", utility_name: "Lab", token_no: 7 };
const XRAY = { booking_id: 42, booking_no: "XRY-1", utility_name: "X-Ray", token_no: 7 };
const common = { vendor_id: 5001, alias_name: "City Hospital", registration_batch_id: "b1", vibration_pattern: "alert_strong", vibration_duration: 3 };
const status = (visit, st, extra = {}) => ({ type: "hospitalstatus", status: st, title: "Department Status Update", ...common, ...visit, ...extra });
const preAnn = (visit, distance, extra = {}) => ({ type: "hospital_pre_announcement", status: "waiting", department_name: visit.utility_name, distance_from_called: distance, title: "Almost Your Turn", ...common, ...visit, ...extra });
const manager = (visit, text) => ({ type: "hospital_manager", status: text, message_id: ++msgSeq, title: "Message from Hospital", ...common, ...visit });
const snapshot = () => ({
    type: "hospitalstatus", ...common, booking_id: undefined,
    departments: [
        { booking_id: LAB.booking_id, booking_no: LAB.booking_no, utility_name: LAB.utility_name, status: "waiting", token_no: 7 },
        { booking_id: XRAY.booking_id, booking_no: XRAY.booking_no, utility_name: XRAY.utility_name, status: "waiting", token_no: 7 },
    ],
});
const LAB_KEY = "5001:41:lab";
const XRAY_KEY = "5001:42:x-ray";

if (isHospital) {
    audioSvc.init();
    alertUi.init({
        audio: audioSvc,
        showPopup: (data, source) => notificationSvc.showNotificationModal(data, source, { hospitalSilent: true }),
        playFallbackSound: (data) => AppUtils.playNotificationSound(data?.vibration_pattern, data?.vibration_duration),
    });

    // Identity: booking_id + department; registration snapshots have none.
    assert.equal(audioSvc.alertKeyOf(status(LAB, "called")), LAB_KEY);
    assert.equal(audioSvc.alertKeyOf(status(XRAY, "called")), XRAY_KEY);
    assert.equal(audioSvc.alertKeyOf(snapshot()), "");
    assert.equal(audioSvc.announcementKind(status(LAB, "registered")), "waiting");
    assert.equal(audioSvc.announcementKind(status(LAB, "called")), "called");
    assert.equal(audioSvc.announcementKind(preAnn(LAB, 1)), "pre_announcement");
    assert.equal(audioSvc.announcementKind(manager(LAB, "hi")), "manager_message");
    assert.equal(audioSvc.announcementKind(snapshot()), null);

    // Tracking the registration: keep-alive blocked until a tap, then tone + media card + wake lock;
    // each waiting visit's "called" and "almost your turn" announcements downloaded ahead.
    shouldFail = (el) => isTone(el);
    audioSvc.onVisitsTracked(snapshot());
    alertUi.onVisitsTracked();
    await flush();
    const keepAlive = audios.find(isTone);
    assert.ok(keepAlive && keepAlive.paused && lastDiag("HOSPITAL_AUDIO_KEEPALIVE_BLOCKED"), "keep-alive blocked without a gesture");
    assert.match(document.getElementById("hf-push-readiness-text").textContent, /Tap here to turn on sound alerts for your token/);
    shouldFail = () => false;
    (docListeners.pointerdown || []).forEach((f) => f());
    await flush();
    assert.ok(!keepAlive.paused && isTone(keepAlive), "tone after the tap");
    assert.ok(wakeLockRequests >= 1, "screen wake lock requested");
    assert.match(media.metadata.title, /^Token (LAB|XRY)-1 \((Lab|X-Ray)\) – waiting$/);
    assert.equal(typeof media.handlers.pause, "function");
    await sleep(1700);
    {
        const got = voiceFetches.map((u) => { const q = new URL(u, "http://x").searchParams; return `${q.get("booking_id")}:${q.get("booking_no")}:${q.get("kind")}`; }).sort();
        // Every announcement kind of each waiting visit is preloaded (production 2026-12-28:
        // a live "cancelled" download missed the start timeout → bell instead of voice).
        const kinds = ["called", "cancelled", "completed", "manager_message", "pre_announcement"];
        assert.deepEqual(got, [...kinds.map((k) => `41:LAB-1:${k}`), ...kinds.map((k) => `42:XRY-1:${k}`)]);
        assert.ok(voiceFetches.every((u) => /vendor_id=5001/.test(u) && /tail_ms=900/.test(u)), "outlet + default gap in every voice URL");
        assert.ok(settingsFetches.some((u) => /hospital-calling-settings\/\?vendor_id=5001/.test(u)), "Hospital settings fetched for the outlet");
        assert.ok(!fetched.some((u) => /dine-voice-audio|buffet-voice-audio|dine-calling-settings|buffet-calling-settings/.test(u)), "never another flavour's endpoints");
    }

    // A registration snapshot push never alerts (card only).
    assert.equal(audioSvc.onPushStatusUpdate(snapshot()), null);

    // "called" in the foreground: server announcement on the foreground player, silent popup,
    // three calls per cycle, then a cycle every 60 s until OK.
    {
        const c = chimes(); const shows = popupShows; spokenTexts.length = 0; vibrations.length = 0;
        const rec = await deliver(status(LAB, "called"));
        assert.ok(rec && rec.started, "queued as an alert");
        assert.ok(playing(unlocked, voiceRe(41, "called")) && unlocked.loop, "announcement on the foreground player");
        assert.ok(unlocked.src.startsWith("blob:voice"), "preloaded copy used");
        assert.ok(isTone(keepAlive) && !keepAlive.paused, "background player stays on the tone");
        assert.equal(popupShows, shows + 1);
        assert.equal(chimes(), c, "no popup chime alongside the announcement");
        assert.equal(spokenTexts.length, 0, "no speech alongside the announcement");
        assert.ok(vibrations.length >= 1, "popup vibrates");
        assert.ok(lastDiag("AUDIO_PLAY_STARTED").reason.startsWith("foreground_element"));
        wraps(unlocked, 2);
        assert.ok(playing(unlocked, voiceRe(41, "called")), "still playing after two calls");
        unlocked.wrap(); await idle();
        assert.ok(isChimeReady(unlocked), "foreground player given back");
        assert.equal(repeatTimers().length, 1, "called repeats");
        assert.equal(repeatTimers()[0][1].ms, 60000, "cycle every 60 s");
        for (let cycle = 2; cycle <= 4; cycle++) {
            const s2 = popupShows; const t = timeline.length;
            runTimers(repeatTimers()); await flush();
            assert.equal(voicePlays(t).length, 1, `cycle ${cycle}: announcement again`);
            assert.equal(popupShows, s2 + 1, `cycle ${cycle}: popup again`);
            wraps(unlocked, 3); await idle();
            assert.equal(repeatTimers().length, 1, `cycle ${cycle}: still repeating until OK / Snooze`);
        }
        await click("ok-notification");
        assert.equal(acks.at(-1)[1], "ok");
        assert.equal(repeatTimers().length, 0, "OK stops the cycles");
        assert.equal(audioSvc.isAwaitingAcknowledgement(LAB_KEY), false);
        assert.equal(otherHookCalls.length, 0, "Dine Flash / Buffet hooks ignored on Hospital");
        // Popup state is per visit (booking_id + department), never token_no.
        const states = AppUtils.loadOrderStates();
        assert.ok(states["hospital:5001:41:lab"]?.acknowledged, "visit state acknowledged");
        assert.equal(states["7"], undefined, "no token_no state");
    }

    // Duplicate suppression: the same update again (immediately, or later / after a reload) is dropped.
    {
        const t = timeline.length; const shows = popupShows;
        assert.deepEqual(audioSvc.onPushStatusUpdate(status(LAB, "called")), { duplicate: true });
        await deliver(preAnn(XRAY, 2)); await idle(); await okAll();
        const again = await deliver(status(LAB, "called"));
        assert.deepEqual(again, { duplicate: true }, "persistent: same visit + status already announced");
        assert.ok(JSON.parse(store["hospital_flash:announcedAlerts:v1"])["5001:41:lab|hospitalstatus|called"], "stored for reloads");
        assert.equal(voicePlays(t).filter((e) => /booking_id=41&.*kind=called/.test(e)).length, 0, "no replay");
        assert.equal(popupShows, shows + 1, "only the pre-announcement popup");
        assert.ok(lastDiag("HOSPITAL_AUDIO_DUPLICATE_SKIPPED"));
    }

    // Other updates are announced once (one call, no cycles): pre-announcement, waiting, staff message.
    {
        const t = timeline.length;
        await deliver(preAnn(XRAY, 1));
        assert.ok(playing(unlocked, voiceRe(42, "pre_announcement")));
        assert.equal(audioSvc.getAnnouncementPolicy(preAnn(XRAY, 1)).plays, 1);
        unlocked.wrap(); await idle();
        assert.equal(voicePlays(t).length, 1, "a single call");
        assert.equal(repeatTimers().length, 0, "no repeat cycle");
        await okAll();
        const s = popupShows;
        await deliver(manager(XRAY, "Please bring your report"));
        assert.ok(playing(unlocked, voiceRe(42, "manager_message")));
        unlocked.wrap(); await idle();
        assert.equal(repeatTimers().length, 0);
        assert.equal(popupShows, s + 1);
        await okAll();
    }

    // Two visits with the same token number: OK on one never stops the other's cycles.
    {
        const LABB = { booking_id: 43, booking_no: "LAB-9", utility_name: "Lab", token_no: 7 };
        await deliver(status(XRAY, "called"));
        await deliver(status(LABB, "called"));      // same token_no 7, other department visit
        wraps(unlocked, 3); await sleep(20); wraps(unlocked, 3); await idle();
        assert.equal(audioSvc.isAwaitingAcknowledgement(XRAY_KEY), true);
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:43:lab"), true);
        await click("ok-notification");             // the X-Ray popup (shown first)
        assert.equal(audioSvc.isAwaitingAcknowledgement(XRAY_KEY), false, "OK of the X-Ray popup acknowledges X-Ray");
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:43:lab"), true, "the Lab visit with the same token keeps repeating");
        assert.equal(repeatTimers().length, 1);
        await sleep(20);
        await okAll();
        assert.equal(audioSvc.isAwaitingAcknowledgement("5001:43:lab"), false);
        assert.equal(repeatTimers().length, 0);
        await deliver(status(XRAY, "completed"));
        assert.ok(playing(unlocked, voiceRe(42, "completed")));
        assert.equal(document.getElementById("disable-notifications").disabled, true, "no Snooze for a completed visit");
        unlocked.wrap(); await idle(); await okAll();
        assert.equal(audioSvc.isVisitClosed(XRAY_KEY), true);
    }

    // Hidden / locked: announcement on the keep-alive player; repeat cycles while away leave ONE
    // popup on return; handover to the foreground player when the page is shown mid-announcement.
    const LAB2 = { booking_id: 51, booking_no: "LAB-2", utility_name: "Lab", token_no: 8 };
    {
        await setVisibility("hidden");
        const shows = popupShows; const c = chimes(); spokenTexts.length = 0; vibrations.length = 0;
        const rec = await deliver(status(LAB2, "called"));
        assert.ok(playing(keepAlive, voiceRe(51, "called")) && keepAlive.loop, "announcement on the keep-alive player");
        assert.equal(popupShows, shows, "popup waits for the page");
        assert.deepEqual(vibrations[0], ["alert_strong", 3]);
        assert.equal(await rec.spoken, true);
        assert.ok(lastDiag("AUDIO_PLAY_STARTED").reason.startsWith("keepalive_element"));
        wraps(keepAlive, 3); await flush();
        assert.ok(isTone(keepAlive) && !keepAlive.paused, "back on the tone");
        assert.ok(keepAlive.src.startsWith("blob:static"), "tone restored from its in-memory copy (no network)");
        runTimers(repeatTimers()); await flush();
        assert.ok(playing(keepAlive, voiceRe(51, "called")), "repeat cycle while locked");
        keepAlive.wrap();
        await setVisibility("visible"); await sleep(50);
        assert.ok(isTone(keepAlive) && !keepAlive.paused, "background player back on the tone");
        assert.ok(playing(unlocked, voiceRe(51, "called")), "announcement restarts on the foreground player");
        assert.equal(popupShows, shows + 1, "one popup for the visit, not one per cycle");
        assert.equal(chimes(), c, "silent popup");
        wraps(unlocked, 3); await idle();
        await click("disable-notifications"); // Snooze
        assert.equal(acks.at(-1)[1], "snooze");
        assert.equal(repeatTimers().length, 0, "Snooze stops the cycles");
        assert.equal(snoozeTimers().length, 1, "Snooze reminder armed");
        // The visit is completed before the Snooze ends: no reminder for an ended visit.
        await deliver(status(LAB2, "completed"));
        unlocked.wrap(); await idle(); await okAll();
        const t = timeline.length;
        runTimers(snoozeTimers()); await flush();
        assert.equal(reminders.length, 0, "the visit's later popup was acknowledged: no Snooze reminder");
        assert.equal(voicePlays(t).length, 0, "no reminder for an ended visit");
        assert.equal(await alertUi.remindAfterSnooze(status(LAB2, "called")), false, "reminder guard: visit has ended");
        assert.equal(voicePlays(t).length, 0);
    }

    // Fallbacks: announcement unavailable in the foreground → existing Hospital speech, never a
    // bell; in the background → bell on the keep-alive player, then speech on return.
    const LAB3 = { booking_id: 61, booking_no: "LAB-3", utility_name: "Lab", token_no: 9 };
    {
        voiceEndpointOk = false;
        spokenTexts.length = 0;
        await deliver(status(LAB3, "called"));
        await sleep(40);
        assert.deepEqual(spokenTexts, ["Token LAB-3. Please proceed to the Lab department. Your token is now being called."], "foreground: existing Hospital wording");
        assert.ok(lastDiag("AUDIO_PLAY_STARTED").reason.startsWith("tts_fallback"));
        await idle(); await click("ok-notification");
        await setVisibility("hidden");
        await deliver(preAnn(LAB3, 1));
        assert.ok(isBell(keepAlive) && !keepAlive.paused, "background: bell when the announcement is unavailable");
        assert.ok(keepAlive.src.startsWith("blob:static"), "bell from its in-memory copy (no network)");
        keepAlive.wrap(); await flush();
        spokenTexts.length = 0;
        await setVisibility("visible"); await sleep(50); await idle();
        assert.deepEqual(spokenTexts, ["Token LAB-3. Your turn is approaching. Please be ready to proceed to the Lab department."], "spoken on return after a bell-only alert");
        await okAll();
        voiceEndpointOk = true;
    }

    // Voice Calling Settings carried by the update: limited mode (2 calls, one cycle) and voice off.
    {
        const limited = { voice_enabled: true, voice_call_mode: "limited", voice_repeat_count: 2, voice_interval_sec: 3, locked_repeat_enabled: false, locked_repeat_interval_sec: 30, locked_repeat_max: 5 };
        const LAB4 = { booking_id: 71, booking_no: "LAB-4", utility_name: "Lab", token_no: 10 };
        const push = status(LAB4, "called", { calling_settings: limited, calling_settings_source: "company", calling_settings_version: "abc" });
        const policy = audioSvc.getAnnouncementPolicy(push);
        assert.deepEqual({ plays: policy.plays, tailMs: policy.tailMs, maxCycles: policy.maxCycles }, { plays: 2, tailMs: 3000, maxCycles: 1 });
        const url = audioSvc.voiceUrlFor(push, "called");
        assert.match(url, /tail_ms=3000/); assert.match(url, /v=abc/);
        await deliver(push);
        wraps(unlocked, 2); await idle();
        assert.equal(repeatTimers().length, 0, "one cycle only");
        assert.ok(lastDiag("HOSPITAL_AUDIO_REPEAT_LIMIT"));
        await okAll();

        const LAB5 = { booking_id: 81, booking_no: "LAB-5", utility_name: "Lab", token_no: 11 };
        voiceEndpointOk = false;
        spokenTexts.length = 0;
        await deliver(status(LAB5, "called", { calling_settings: { ...limited, voice_enabled: false }, calling_settings_source: "outlet", calling_settings_version: "def" }));
        await sleep(40);
        assert.equal(spokenTexts.length, 0, "voice off: never speech");
        assert.ok(isBell(unlocked) || isBell(keepAlive), "voice off + recording unavailable: bell");
        voiceEndpointOk = true;
        await sleep(3000); await idle(); await okAll();
    }

    // Stop control and Media Session pause.
    {
        const LAB6 = { booking_id: 91, booking_no: "LAB-6", utility_name: "Lab", token_no: 12 };
        await deliver(status(LAB6, "called"));
        assert.match(document.getElementById("hf-push-readiness-text").textContent, /Announcement playing — Tap to stop/);
        assert.equal(alertUi.stopAlert(), true);
        await flush();
        assert.equal(audioSvc.isAlertPlaying(), false);
        assert.equal(repeatTimers().length, 0, "stop acknowledges the visit");
        await okAll();
        media.handlers.pause(); await flush();
        assert.equal(audioSvc.isPaused(), true);
        media.handlers.play(); await flush();
        assert.equal(audioSvc.isPaused(), false);
    }

    // Snooze on an active "called" visit: reminder after 60 s through the coordinated alert.
    {
        const LAB7 = { booking_id: 101, booking_no: "LAB-7", utility_name: "Lab", token_no: 13 };
        await deliver(status(LAB7, "called"));
        wraps(unlocked, 3); await idle();
        await click("disable-notifications");
        assert.equal(repeatTimers().length, 0);
        const t = timeline.length; const shows = popupShows;
        assert.equal(runTimers(snoozeTimers()), 1);
        await flush();
        assert.equal(reminders.length, 1, "reminder routed through the Hospital alert");
        assert.ok(playing(unlocked, voiceRe(101, "called")), "announced again");
        assert.equal(popupShows, shows + 1, "popup again");
        assert.equal(voicePlays(t).length, 1);
        wraps(unlocked, 3); await idle(); await okAll();
    }

    // ── Preload of every announcement kind (production 2026-12-28 fix) ──
    const kindsOf = (from, id) => voiceFetches.slice(from)
        .filter((u) => new URL(u, "http://x").searchParams.get("booking_id") === String(id))
        .map((u) => new URL(u, "http://x").searchParams.get("kind")).sort();
    const visitOf = (d) => ({ booking_id: d.booking_id, booking_no: d.booking_no, utility_name: d.utility_name, token_no: d.token_no });
    // A visit already called when tracked (e.g. page reloaded after the call) still preloads
    // what it can get next; "almost your turn" is past.
    {
        const CALLED = { booking_id: 320, booking_no: "CL-1", utility_name: "Cardio", token_no: 60 };
        const from = voiceFetches.length;
        audioSvc.onVisitsTracked(status(CALLED, "called"));
        await sleep(1700);
        assert.deepEqual(kindsOf(from, 320), ["called", "cancelled", "completed", "manager_message"]);
    }

    // Preloading continues after a status change: a waiting visit whose downloads failed gets
    // them when it is called.
    {
        const LATE = { booking_id: 330, booking_no: "LT-1", utility_name: "Ortho", token_no: 61 };
        voiceEndpointOk = false;
        audioSvc.onVisitsTracked(status(LATE, "waiting"));
        await sleep(1700);
        voiceEndpointOk = true;
        const from = voiceFetches.length;
        await deliver(status(LATE, "called"));
        wraps(unlocked, 3); await idle(); await okAll();
        await sleep(1700);
        const got = kindsOf(from, 330);
        for (const k of ["cancelled", "completed", "manager_message"]) assert.ok(got.includes(k), `${k} preloaded after the call`);
        assert.ok(!got.includes("pre_announcement"), "past kinds not downloaded");
    }

    // Eight departments of one registration: all five recordings of each, kept in memory.
    const DEPTS = Array.from({ length: 8 }, (_, i) => ({ booking_id: 300 + i, booking_no: `D${i}-1`, utility_name: `Dept ${i}`, status: "waiting", token_no: 40 + i }));
    const BATCH = { type: "hospitalstatus", ...common, registration_batch_id: "b9", booking_id: undefined, departments: DEPTS };
    {
        await setVisibility("visible"); await idle(); await okAll();
        const from = voiceFetches.length;
        audioSvc.onVisitsTracked(BATCH);
        await sleep(1700);
        for (const d of DEPTS) {
            assert.deepEqual(kindsOf(from, d.booking_id), ["called", "cancelled", "completed", "manager_message", "pre_announcement"], `all five kinds for ${d.utility_name}`);
        }
        // Tracking again reuses the recordings in memory: no duplicate downloads.
        const n = voiceFetches.length;
        audioSvc.onVisitsTracked(BATCH);
        await sleep(1700);
        assert.equal(voiceFetches.length, n, "recordings reused, nothing downloaded twice");
    }

    // Hidden: cancellation, completion and staff message all play the recording from memory
    // on the keep-alive player — no live download, no bell.
    {
        await setVisibility("hidden");
        const checks = [
            [visitOf(DEPTS[0]), (v) => status(v, "cancelled"), "cancelled"],
            [visitOf(DEPTS[1]), (v) => status(v, "completed"), "completed"],
            [visitOf(DEPTS[2]), (v) => manager(v, "Please bring your report"), "manager_message"],
        ];
        for (const [visit, make, kind] of checks) {
            const fetchedBefore = voiceFetches.length;
            const rec = await deliver(make(visit));
            assert.ok(playing(keepAlive, voiceRe(visit.booking_id, kind)), `hidden ${kind}: voice on the keep-alive player`);
            assert.ok(keepAlive.src.startsWith("blob:voice"), `hidden ${kind}: in-memory recording`);
            assert.ok(!isBell(keepAlive), `hidden ${kind}: not the bell`);
            assert.match(lastDiag("AUDIO_PLAY_STARTED").reason, /src=voice_cached/);
            assert.equal(voiceFetches.length, fetchedBefore, `hidden ${kind}: nothing downloaded at alert time`);
            assert.equal(await rec.spoken, true);
            wraps(keepAlive, 1); await idle();
        }
        // The same cancellation again (late push / poll): dropped, nothing played.
        const t = timeline.length;
        const dup = await deliver(status(visitOf(DEPTS[0]), "cancelled"));
        assert.equal(dup.duplicate, true, "duplicate cancellation dropped");
        assert.equal(voicePlays(t).length, 0);
    }

    // Many visits: over the memory limit, ended visits' recordings go first — the last
    // department (still waiting) keeps its recordings.
    {
        for (let i = 0; i < 3; i++) {
            audioSvc.onVisitsTracked(status({ booking_id: 340 + i, booking_no: `EX-${i}`, utility_name: `Extra ${i}`, token_no: 70 + i }, "waiting"));
        }
        await sleep(1700);
        const last = visitOf(DEPTS[7]);
        const fetchedBefore = voiceFetches.length;
        await deliver(status(last, "completed"));
        assert.ok(playing(keepAlive, voiceRe(last.booking_id, "completed")) && keepAlive.src.startsWith("blob:voice"), "still in memory after other visits were added");
        assert.equal(voiceFetches.length, fetchedBefore, "not evicted, not downloaded again");
        wraps(keepAlive, 1); await idle();
        await setVisibility("visible"); await sleep(50); await idle(); await okAll();
    }

    // ── Keep-alive pause breadcrumb (logging only) ──
    {
        assert.ok(isTone(keepAlive) && !keepAlive.paused, "on the tone");
        const crumbs = () => diagSteps.filter((d) => d.step === "HOSPITAL_AUDIO_KEEPALIVE_PAUSED");
        // Paused by something else (e.g. Android audio focus): unexpected.
        keepAlive.paused = true; keepAlive.dispatch("pause");
        await sleep(500);
        let c = crumbs().at(-1);
        assert.ok(c, "breadcrumb sent");
        assert.equal(c.expected, "0");
        assert.match(c.reason, /^unexpected\|src=tone\|alert=0\|rings_done=-\|ctx=\w+\|ms=\w+\|pages=1$/);
        assert.equal(c.visibility_state, "visible");
        assert.ok(Number(c.paused_at) > 0);
        // At most one unexpected breadcrumb per 2 s.
        const count = crumbs().length;
        keepAlive.dispatch("pause"); await sleep(500);
        assert.equal(crumbs().length, count, "rate-limited");
        // Pause right after the player's source changed: expected.
        keepAlive.dispatch("loadstart"); keepAlive.dispatch("pause"); await sleep(500);
        c = crumbs().at(-1);
        assert.equal(c.expected, "1");
        assert.match(c.reason, /^expected:src_change\|/);
        // Another open Hospital page answering the ping is counted.
        const other = new BroadcastChannel("hospital_flash_pages");
        other.onmessage = (ev) => { if (ev.data?.type === "ping") other.postMessage({ type: "pong", id: ev.data.id, to: ev.data.from, from: "other-page" }); };
        await sleep(2100);
        keepAlive.dispatch("pause"); await sleep(700);
        c = crumbs().at(-1);
        assert.match(c.reason, /^unexpected\|.*\|pages=2$/, "two pages open");
        other.close();
        // Playback is never touched by the breadcrumb.
        keepAlive.paused = false;
        assert.equal(audioSvc.isPlaying(), true);
    }
    origLog(`[${base}] ok`);
} else {
    // Other flavours: Hospital services inert, existing notification behaviour unchanged.
    audioSvc.init();
    alertUi.init({ audio: audioSvc, showPopup: () => { throw new Error("must not be called"); } });
    assert.equal(Object.keys(docListeners).length, 0, "no document listeners registered");
    assert.equal(winListeners.pagehide, undefined, "no pagehide listener");
    audioSvc.onVisitsTracked(snapshot());
    await sleep(1700);
    assert.equal(audios.filter(isTone).length, 0, "no keep-alive");
    assert.equal(media.metadata, null, "no media card");
    assert.equal(voiceFetches.length + settingsFetches.length, 0, "no Hospital endpoints");
    assert.equal(document.getElementById("hf-push-readiness-bar"), null, "no readiness bar");
    assert.equal(audioSvc.onPushStatusUpdate(status(LAB, "called")), null);
    assert.equal(audioSvc.announce(status(LAB, "called")), null);
    assert.equal(audioSvc.acknowledgeVisit(LAB_KEY), false);
    assert.equal(await alertUi.presentAlert(status(LAB, "called"), "push", null), false);
    assert.equal(await alertUi.remind(status(LAB, "called")), false);
    // Hospital hooks ignored: popup state keyed by token_no, chime plays, hospitalSilent ignored.
    const c = chimes();
    await notificationSvc.showNotificationModal(status(LAB, "called"), "push", { hospitalSilent: true });
    assert.equal(chimes(), c + 1, "hospitalSilent ignored outside Hospital");
    assert.ok(AppUtils.loadOrderStates()["7"], "token_no state as before");
    assert.equal(Object.keys(AppUtils.loadOrderStates()).some((k) => k.startsWith("hospital:")), false);
    await click("ok-notification");
    assert.equal(acks.length, 0, "Hospital acknowledge hook never called");
    origLog(`[${base}] ok`);
}
process.exit(0);
