// Dine Flash background-audio keep-alive + utils.playNotificationSound fallback.
// Run: node backgroundAudioKeepAlive.harness.mjs
// (re-spawns itself once per flavour because the service reads window.BASE at import time)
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
const audios = [];
let shouldFail = () => false;
class FakeAudio {
    constructor(src) {
        this.src = src || ""; this.paused = true; this.loop = false; this.volume = 1;
        this.currentTime = 0; this.onended = null; this.onerror = null; this.plays = [];
        audios.push(this);
    }
    play() {
        if (shouldFail(this)) return Promise.reject(new Error("NotAllowedError"));
        this.paused = false; this.plays.push(this.src);
        return Promise.resolve();
    }
    pause() { this.paused = true; }
    load() {}
    removeAttribute(a) { if (a === "src") this.src = ""; }
    end() { this.paused = true; this.onended && this.onended(); }
}
const docListeners = {};
const media = { metadata: null, playbackState: "none", setActionHandler() {} };
globalThis.window = globalThis;
globalThis.BASE = base;
window.PROJECT_NAME = projectName;
window.PROJECT_DISPLAY_NAME = "Test";
globalThis.Audio = FakeAudio;
globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
globalThis.AudioContext = class {
    constructor() { this.state = "running"; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createOscillator() { return { frequency: {}, connect() {}, disconnect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
};
Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaSession: media, userAgent: "Android", wakeLock: { request: () => Promise.resolve({ release() {}, addEventListener() {} }) } },
});
globalThis.document = {
    visibilityState: "visible",
    addEventListener(t, fn) { (docListeners[t] ||= []).push(fn); },
    createElement: () => ({ setAttribute() {}, style: {} }),
    head: { appendChild() {} }, querySelector: () => null, getElementById: () => null,
};
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.location = { origin: "https://x.test", pathname: base, href: `https://x.test${base}`, search: "" };
const vibrations = [];
globalThis.VibrationManager = { start: (p, d) => vibrations.push([p, d]) };
const origWarn = console.warn; const origLog = console.log; const origInfo = console.info;
console.warn = () => {}; console.log = () => {}; console.info = () => {};

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const { default: svc } = await import(pathToFileURL(`${JS_ROOT}/dineflash/services/backgroundAudioKeepAliveService.js`).href);
const { AppUtils } = await import(pathToFileURL(`${JS_ROOT}/utils.js`).href);

// Existing gesture unlock creates the 0112.mp3 element used by playNotificationSound.
await AppUtils.unlockNotificationSound().catch(() => {});
await flush();
const unlocked = audios.find((a) => a.src.endsWith("/static/orders/audio/0112.mp3"));
assert.ok(unlocked, "unlocked 0112.mp3 element exists");
const existingPlays = () => unlocked.plays.length;

// Mirrors the existing PUSH_STATUS_UPDATE order: service hook first, then the modal's sound.
const deliver = async (pushData) => {
    if (isDineFlash) svc.onPushStatusUpdate(pushData);
    AppUtils.playNotificationSound("alert_strong", 3);
    await flush();
};

svc.init();
svc.onBookingTracked({ booking_id: 11, booking_no: "TB1-4", status: "booked" }, 11);
await flush();
const keepAlive = audios.find((a) => a.src.includes("keepalive_tone.wav"));

// 1. Foreground: existing sound unchanged, vibration runs.
{
    document.visibilityState = "visible";
    const before = existingPlays(); vibrations.length = 0;
    await deliver({ type: "dinestatus", booking_id: 11, status: "allocated", message_id: 1 });
    assert.equal(existingPlays(), before + 1, "foreground: existing 0112.mp3 plays");
    assert.equal(vibrations.length, 1, "foreground: vibration runs");
}

if (isDineFlash) {
    assert.ok(keepAlive, "dine_flash: keep-alive running");

    // 2. Hidden + bell starts → no duplicate page-side sound; vibration still runs.
    {
        document.visibilityState = "hidden";
        const before = existingPlays(); vibrations.length = 0;
        await deliver({ type: "dinestatus", booking_id: 11, status: "allocated", message_id: 2 });
        assert.ok(keepAlive.plays.at(-1).endsWith("/audio/dine_flash/bell_loud.wav"), "bell playing on keep-alive");
        assert.equal(existingPlays(), before, "hidden + bell started: existing sound suppressed");
        assert.equal(vibrations.length, 1, "hidden: vibration runs");
        keepAlive.end(); keepAlive.end(); keepAlive.end(); await flush();
        assert.ok(keepAlive.src.includes("keepalive_tone.wav"), "tone restored");
    }

    // 3. Hidden + background alert fails to start (bell AND its 0112 fallback) → existing 0112.mp3 plays.
    {
        shouldFail = (a) => a !== unlocked;
        const before = existingPlays(); vibrations.length = 0;
        await deliver({ type: "dine_manager", booking_id: 11, status: "hello", message_id: 3 });
        assert.equal(existingPlays(), before + 1, "hidden + alert failed: existing 0112.mp3 fallback plays");
        assert.equal(vibrations.length, 1, "vibration runs on failure path");
        assert.ok(keepAlive.src.includes("keepalive_tone.wav"), "keep-alive restored after failure");
        shouldFail = () => false;
    }

    // 4. Duplicate push protection still holds (no second bell, no extra existing sound).
    {
        const dup = { type: "dine_manager", booking_id: 11, status: "dup", message_id: 4 };
        await deliver(dup);
        const bells = keepAlive.plays.length; const before = existingPlays();
        keepAlive.end(); keepAlive.end(); keepAlive.end(); await flush();
        const afterFirstAlert = keepAlive.plays.length;
        svc.onPushStatusUpdate(dup); await flush();
        assert.equal(keepAlive.plays.length, afterFirstAlert, "duplicate push does not ring again");
        assert.ok(bells > 0);
        assert.equal(existingPlays(), before, "first delivery suppressed existing sound");
    }

    // 5. Stale alert record (>5s) does not suppress a later hidden sound.
    {
        window.__dineFlashLockedAlert = { at: Date.now() - 10000, started: Promise.resolve(true) };
        const before = existingPlays();
        AppUtils.playNotificationSound("p", 1); await flush();
        assert.equal(existingPlays(), before + 1, "stale alert record ignored");
    }
} else {
    // 6. Other flavours: service inert, hidden sound always plays even if a record exists.
    assert.equal(keepAlive, undefined, "no keep-alive on other flavours");
    assert.equal(Object.keys(docListeners).length, 0, "service registered no listeners");
    document.visibilityState = "hidden";
    window.__dineFlashLockedAlert = { at: Date.now(), started: Promise.resolve(true) };
    const before = existingPlays(); vibrations.length = 0;
    AppUtils.playNotificationSound("p", 1); await flush();
    assert.equal(existingPlays(), before + 1, "other flavour: hidden sound unchanged");
    assert.equal(vibrations.length, 1, "other flavour: vibration unchanged");
}

console.warn = origWarn; console.log = origLog; console.info = origInfo;
console.log(`[${base}] ok`);
