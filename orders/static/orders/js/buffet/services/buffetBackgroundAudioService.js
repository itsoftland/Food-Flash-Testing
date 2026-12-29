// Dine Flash Buffet ONLY — background audio keep-alive, recorded announcements and handover.
//
// The Buffet port of the Dine Flash service (dineflash/services/backgroundAudioKeepAliveService.js),
// itself adapted from Food Flash (utils.js startOrderKeepAlive / playLockedBackgroundAlertSound).
// While the page tracks Buffet orders, an inaudible looping tone (plus a 20 Hz Web Audio
// tone) keeps Chrome treating the page as playing media, so it is not frozen when the PWA
// is backgrounded or the screen is locked.
//
// Two players, as in Dine Flash:
//   • keepAliveAudio — the tone, and background announcements (its .src is swapped to the
//     recording without pausing, so the player never loses the media focus);
//   • utils' unlockedNotificationAudio (borrowed through AppUtils.acquireNotificationPlayer)
//     — foreground announcements.
// Page shown during a background announcement → the background player goes back to the
// tone and the announcement restarts from the beginning on the foreground player. Page
// hidden during a foreground announcement → it continues on the background player. One
// announcement plays at a time (queue); each is a cycle of `plays` calls, repeated every
// `repeatIntervalMs` until the in-page popup for that order is acknowledged (OK / Snooze).
// If Android has paused our <audio> player (another app took the media sound) the
// announcement is played through Web Audio instead.
//
// Buffet adaptations (everything else follows Dine Flash):
//   • orders are keyed by vendor_id + token_no (a token number is unique per outlet only);
//   • announcements come from api/buffet-voice-audio/ and policies from the Buffet Voice
//     Calling Settings (buffetCallingSettingsAdapter.js) — never the Dine Flash ones;
//   • several station items of one order changing together ring (and speak) once;
//   • no Mini View / picture-in-picture (Buffet has none).
//
// Every entry point returns early unless the page is the Dine Flash Buffet surface
// ('/dine_flash_buffet/'), so Dine Flash and every other flavour are untouched.

import CallingSettings from "./buffetCallingSettingsAdapter.js?v=20261222_2";

const BASE = (typeof window !== "undefined" && window.BASE) || "/dine_flash_buffet/";
// Flavour-neutral tones shipped with Dine Flash (served from this deployment's static root).
const KEEPALIVE_SRC = `${BASE}static/orders/audio/dine_flash/keepalive_tone.wav`;
const BELL_SRC = `${BASE}static/orders/audio/dine_flash/bell_loud.wav`;
const LEGACY_BELL_SRC = `${BASE}static/orders/audio/0112.mp3`;
// Tone and bell are played from in-memory blob: copies once downloaded (Food Flash
// preloadedAudioBlobUrls; as Hospital Flash / Dine Flash), so going back to the tone after an
// announcement never needs the network (Android restricts it while the phone dozes). Until
// then the URL is used; the service worker serves these files cache-first.
const STATIC_AUDIO_SRCS = [KEEPALIVE_SRC, BELL_SRC];

// Announcement policy (Dine Flash ANNOUNCEMENT_POLICY): the only place call counts / gaps
// live. This is the policy of outlets without Voice Calling Settings; configured outlets
// get theirs from the settings adapter.
const ANNOUNCEMENT_POLICY = Object.freeze({
    plays: 3,                 // calls per cycle: bell + announcement (+ gap), or bell only
    tailMs: 900,              // gap after each call, built into the recording (tail_ms)
    repeatIntervalMs: 60000,  // next cycle until OK / Snooze
    // maxCycles (settings only): cycles per update incl. the first; absent = until OK / Snooze
});
function getAnnouncementPolicy(pushData) {
    try {
        return CallingSettings.policyFor(pushData, ANNOUNCEMENT_POLICY) || ANNOUNCEMENT_POLICY;
    } catch (_) {
        return ANNOUNCEMENT_POLICY;
    }
}

const ALERT_SAFETY_TIMEOUT_MS = 10000; // restore keep-alive even if `ended` never fires
const VOICE_SAFETY_TIMEOUT_MS = 60000; // until the voice WAV's real length is known
// Recorded announcement (orders/buffet/voice_announcement.py): one call = lead-in, bell,
// announcement, then tail gap; looped natively for the cycle's calls.
const VOICE_URL = `${BASE}api/buffet-voice-audio/`;
const VOICE_TAIL_MS = ANNOUNCEMENT_POLICY.tailMs;
const VOICE_KINDS = ["order_ready", "manager_message", "cancelled", "item_cancelled", "delivered", "item_delivered"];
const VOICE_CACHE_LIMIT = 18;          // 6 announcements × 3 orders
const VOICE_PRELOAD_DELAY_MS = 1500;   // after the status fetch, as Dine Flash defers voice preload
const ALERT_DEDUPE_MS = 3000;
const ALERT_QUEUE_LIMIT = 4;           // alerts arriving while one plays wait their turn
const FINISH_MARGIN_S = 0.12;          // end the last call inside its trailing silence
const MEDIA_ARTWORK = `${BASE}static/utils/Images/dineflash-mini-logo.webp`;
const DIAG_URL = `${BASE}api/dine_flash_client_diag/`;
const FOREGROUND_OWNER = "buffet_announcement";
const MONITORING_TITLE = "Monitoring your orders";

// Push types (and the check_status response) that alert the customer on Buffet.
const ALERT_TYPES = new Set([
    "buffet_manager",
    "item_preparing", "item_ready", "item_cancelled", "item_delivered", "item_operation_closed",
    "buffet_item_preparing", "buffet_item_ready", "buffet_item_cancelled", "buffet_item_delivered",
    "buffet_utilities_status", "buffet_utilities_ready", "buffet_pre_announcement",
    "order_delivered", "buffetstatus",
]);
// Order-level pushes (manager actions on the whole order) and the status check response.
const ORDER_LEVEL_TYPES = new Set(["buffet_item_ready", "buffet_item_preparing", "buffetstatus"]);
// Final order states (the order ends here). Item-level updates never end the order.
const INACTIVE_STATUSES = new Set(["delivered", "cancelled", "operation_closed"]);
const MEDIA_STATE_TEXT = {
    created: "order placed",
    pending: "order placed",
    preparing: "being prepared",
    ready: "ready to collect",
};
const VOICE_SOURCE_LABELS = new Set(["voice_cached", "voice_live", "web_audio_voice"]);
// Foreground speech-synthesis fallback (only after the recording failed or does not exist).
const TTS_START_WAIT_MS = 1500;
const TTS_MAX_MS = 30000;
const TTS_POLL_MS = 250;

let initialized = false;
let keepAliveAudio = null;
let monitoring = false;                 // page is monitoring orders (any number, including none)
let pageAway = false;                   // pagehide: audio released until the page is shown again
let teardownWhenIdle = false;           // stop() during an announcement: release after it
let userPaused = false;                 // Media Session Pause (until Play)
let playingAlert = false;               // a job is current (playing, starting or paused)
let alertSafetyTimer = null;
let alertEpoch = 0;                     // bumped on every start/stop/handover: stale callbacks drop
let screenWakeLock = null;
let audioCtx = null;
let webAudioKeepAlive = null;
let bellBuffer = null;
let bellBufferPromise = null;
let lastAlertKey = null;
let lastAlertAt = 0;
let lastStartDiagAt = 0;
let lastAlertSource = "none";
let mediaTitle = MONITORING_TITLE;
let mediaArtist = "";
let focusOrderKey = null;               // order shown on the media card
const orders = new Map();               // orderKey -> { status, tokenNo, outlet } (this page load)
const alertQueue = [];                  // jobs waiting their turn
let currentJob = null;                  // job playing now (null when idle)
let jobSeq = 0;
let foregroundEl = null;                // unlockedNotificationAudio while borrowed
const webAudioSources = new Set();      // AudioBufferSourceNodes of the current Web Audio alert
let webAudioRun = null;                 // { job, t0, duration, base } for counting finished calls
const awaitingAck = new Map();          // orderKey -> { pushData, timer } until OK / Snooze
const repeatCycles = new WeakMap();     // pushData -> repeat cycles already started (Voice Calling Settings)
let repeatHandler = null;               // (pushData) => re-present popup + announce (alert UI)

function isBuffetPage() {
    return (
        typeof window !== "undefined" &&
        typeof window.BASE === "string" &&
        window.BASE.includes("/dine_flash_buffet/")
    );
}

function normalize(value) {
    return value === null || value === undefined ? "" : String(value).trim().toLowerCase();
}

function digits(value) {
    const text = String(value ?? "").trim();
    return /^\d{1,12}$/.test(text) ? text : "";
}

/** Outlet + token of an update ("" when the token is missing). */
function orderKeyOf(data) {
    const token = String(data?.token_no ?? "").trim();
    if (!token) return "";
    let vendor = digits(data?.vendor_id);
    if (!vendor) {
        try { vendor = digits(window.AppUtils?.storageGet?.("activeVendor")); } catch (_) {}
    }
    return `${vendor}:${token}`;
}

/** The whole order has ended (Dine Flash isInactivePayload; item-level updates never end it). */
function isInactivePayload(data) {
    const type = normalize(data?.type);
    if (type === "order_delivered") return true;
    return ORDER_LEVEL_TYPES.has(type) && INACTIVE_STATUSES.has(normalize(data?.status));
}

function hasActiveOrder() {
    for (const info of orders.values()) {
        if (!INACTIVE_STATUSES.has(info.status)) return true;
    }
    return false;
}

/** Read-only copy of an order known on this page ({ status, tokenNo, outlet }), or null. */
function getOrderState(dataOrKey) {
    const key = typeof dataOrKey === "string" ? dataOrKey : orderKeyOf(dataOrKey);
    const info = key ? orders.get(key) : null;
    return info ? { key, ...info, active: !INACTIVE_STATUSES.has(info.status) } : null;
}

/** Keys of the orders still active on this page (oldest first). */
function activeOrderKeys() {
    return [...orders.keys()].filter((key) => !INACTIVE_STATUSES.has(orders.get(key).status));
}

/** Order known on this page and ended. Unknown orders are not "closed". */
function isOrderClosed(dataOrKey) {
    const key = typeof dataOrKey === "string" ? dataOrKey : orderKeyOf(dataOrKey);
    const info = orders.get(key);
    return Boolean(info && INACTIVE_STATUSES.has(info.status));
}

function rememberOrder(key, data) {
    const prev = orders.get(key) || {};
    let status = prev.status || "pending";
    if (isInactivePayload(data)) {
        status = normalize(data?.type) === "order_delivered" ? "delivered" : normalize(data.status);
    } else if (ORDER_LEVEL_TYPES.has(normalize(data?.type)) && normalize(data?.status)) {
        status = normalize(data.status);
    } else if (announcementKind(data) === "order_ready" && !INACTIVE_STATUSES.has(status)) {
        status = "ready"; // an item of the order is ready to collect
    }
    orders.set(key, {
        status,
        tokenNo: String(data?.token_no ?? prev.tokenNo ?? "").trim(),
        outlet: String(data?.alias_name || data?.name || prev.outlet || "").trim(),
    });
}

/** Media card follows the order that changed last; an ended order hands over to another active one. */
function refreshMediaFocus(preferredKey) {
    const active = (key) => key && orders.has(key) && !INACTIVE_STATUSES.has(orders.get(key).status);
    if (active(preferredKey)) {
        focusOrderKey = preferredKey;
    } else if (!active(focusOrderKey)) {
        focusOrderKey = null;
        for (const key of orders.keys()) {
            if (active(key)) focusOrderKey = key; // last active wins
        }
    }
    const info = focusOrderKey ? orders.get(focusOrderKey) : null;
    if (info) {
        const stateText = MEDIA_STATE_TEXT[info.status] || "live order";
        mediaTitle = info.tokenNo ? `Order ${info.tokenNo} – ${stateText}` : "Tracking your order";
        if (info.outlet) mediaArtist = info.outlet;
    } else {
        mediaTitle = MONITORING_TITLE; // no active order right now: monitoring continues
    }
    if (monitoring && !pageAway && !playingAlert && !userPaused) setMediaSession(mediaTitle, mediaArtist);
}

// Device diagnostics → existing /api/dine_flash_client_diag/ (logging only, fire-and-forget).
function diag(step, fields = {}) {
    try {
        fetch(DIAG_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            keepalive: true,
            body: JSON.stringify({ step, source: "buffet_audio", project: "dine_flash_buffet", page: "home", timestamp: Date.now(), ...fields }),
        }).catch(() => {});
    } catch (_) {}
}

function stateSummary() {
    let ms = "na";
    try { if ("mediaSession" in navigator) ms = navigator.mediaSession.playbackState || "none"; } catch (_) {}
    return [
        `vis=${typeof document !== "undefined" ? document.visibilityState : "na"}`,
        `ka=${keepAliveAudio ? (keepAliveAudio.paused ? "paused" : "playing") : "none"}`,
        `ctx=${audioCtx ? audioCtx.state : "none"}`,
        `wanted=${monitoring ? 1 : 0}`,
        `user_paused=${userPaused ? 1 : 0}`,
        `ms=${ms}`,
    ].join("|");
}

/** Vendor's vibration pattern when the update carries it (manager pushes), else the strong alert. */
function vibrate(data) {
    try {
        if (typeof VibrationManager !== "undefined" && typeof VibrationManager.start === "function") {
            const pattern = typeof data?.vibration_pattern === "string" && data.vibration_pattern ? data.vibration_pattern : "alert_strong";
            const duration = Number(data?.vibration_duration) > 0 ? Number(data.vibration_duration) : 3;
            VibrationManager.start(pattern, duration);
        } else if (typeof navigator.vibrate === "function") {
            navigator.vibrate([600, 150, 600, 150, 800]);
        }
    } catch (_) {}
}

// ── Web Audio keep-alive (mixed with other apps, survives media-focus loss) ──
function getAudioCtx() {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        if (!audioCtx) audioCtx = new AudioCtx();
        if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
        return audioCtx;
    } catch (_) {
        return null;
    }
}

function startWebAudioKeepAlive() {
    const ctx = getAudioCtx();
    if (!ctx || webAudioKeepAlive) return;
    try {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 20; // below what phone speakers reproduce
        gain.gain.value = 0.003;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        webAudioKeepAlive = { osc, gain };
    } catch (_) {}
}

function stopWebAudioKeepAlive() {
    if (!webAudioKeepAlive) return;
    try { webAudioKeepAlive.osc.stop(); } catch (_) {}
    try { webAudioKeepAlive.osc.disconnect(); webAudioKeepAlive.gain.disconnect(); } catch (_) {}
    webAudioKeepAlive = null;
}

function decodeAudio(ctx, buf) {
    return new Promise((resolve, reject) => {
        const p = ctx.decodeAudioData(buf, resolve, reject);
        if (p && typeof p.then === "function") p.then(resolve, reject);
    });
}

function preloadBellBuffer() {
    if (bellBuffer || bellBufferPromise) return bellBufferPromise;
    const ctx = getAudioCtx();
    if (!ctx || typeof fetch !== "function") return null;
    bellBufferPromise = fetch(BELL_SRC)
        .then((resp) => (resp && resp.ok ? resp.arrayBuffer() : null))
        .then((buf) => (buf ? decodeAudio(ctx, buf) : null))
        .then((decoded) => {
            bellBuffer = decoded || null;
            return bellBuffer;
        })
        .catch(() => {
            bellBufferPromise = null;
            return null;
        });
    return bellBufferPromise;
}

// ── In-memory tone / bell (static files, kept for the page's lifetime) ──
const staticBlobUrls = new Map();  // static URL -> blob: URL
const staticPromises = new Map();

function preloadStaticAudio(url) {
    if (!url || typeof fetch !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        return Promise.resolve(null);
    }
    if (staticBlobUrls.has(url)) return Promise.resolve(staticBlobUrls.get(url));
    if (staticPromises.has(url)) return staticPromises.get(url);
    const p = fetch(url)
        .then((resp) => (resp && resp.ok && typeof resp.blob === "function" ? resp.blob() : null))
        .then((blob) => {
            if (!blob || !blob.size) return null;
            const objUrl = URL.createObjectURL(blob);
            staticBlobUrls.set(url, objUrl);
            return objUrl;
        })
        .catch(() => null)
        .finally(() => staticPromises.delete(url));
    staticPromises.set(url, p);
    return p;
}

function preloadStaticAudioAll() {
    STATIC_AUDIO_SRCS.forEach((url) => { void preloadStaticAudio(url); });
}

function staticSrc(url) {
    return staticBlobUrls.get(url) || url;
}

/** The player is on the keep-alive tone (its URL or its in-memory copy). */
function isToneSrc(src) {
    const text = String(src || "");
    return text.includes("keepalive_tone.wav") || (staticBlobUrls.has(KEEPALIVE_SRC) && text === staticBlobUrls.get(KEEPALIVE_SRC));
}

// ── Recorded voice announcement (Dine Flash voiceUrlFor / preloadVoice adapted) ──
const voiceBlobUrls = new Map();   // voice URL -> in-memory blob: URL (plays with the screen locked)
const voicePromises = new Map();
const voiceBuffers = new Map();    // voice URL -> decoded AudioBuffer (Web Audio fallback)
const preloadScheduled = new Set();    // order keys with a preload timer pending

/**
 * Update → announcement kind (Dine Flash announcementKind mapped to Buffet pushes);
 * null = bell only (and no repeat cycles), as Dine Flash does for statuses without a recording.
 */
function announcementKind(payload) {
    const type = normalize(payload?.type);
    if (!ALERT_TYPES.has(type)) return null;
    const status = normalize(payload?.status);
    if (type === "buffet_manager") return "manager_message";
    if (type === "order_delivered") return "delivered";
    if (type === "buffet_utilities_ready") return "order_ready";
    if (type === "buffet_utilities_status") {
        const blocks = Array.isArray(payload?.utilities) ? payload.utilities : [];
        const anyReady = blocks.some((b) => Array.isArray(b?.lines) && b.lines.some((ln) => normalize(ln?.status) === "ready"));
        return anyReady ? "order_ready" : null;
    }
    if (type === "buffet_pre_announcement") return null; // informational: bell only
    if (ORDER_LEVEL_TYPES.has(type)) {
        if (status === "ready") return "order_ready";
        if (status === "cancelled") return "cancelled";
        if (status === "delivered") return "delivered";
        return null; // preparing, created …: bell only
    }
    // Item-level updates (item_* / buffet_item_* except the order-level ones above).
    if (type.endsWith("_ready") || status === "ready") return "order_ready";
    if (type.endsWith("_cancelled") || status === "cancelled") return "item_cancelled";
    if (type.endsWith("_delivered") || status === "delivered") return "item_delivered";
    return null;
}

/**
 * `data` (the update or tracked order) names the outlet: the server then applies its Buffet
 * Voice Calling Settings (gap, voice on/off, restaurant name); `v` changes with them.
 */
function voiceUrlFor(tokenNo, kind, data = null) {
    const ref = String(tokenNo ?? "").trim();
    if (!ref || !kind) return null;
    const { tailMs } = getAnnouncementPolicy(data);
    const params = new URLSearchParams({ token_no: ref, kind, tail_ms: String(tailMs ?? VOICE_TAIL_MS) });
    let extra = null;
    try { extra = CallingSettings.voiceQueryFor(data); } catch (_) {}
    if (extra?.vendor_id) params.set("vendor_id", extra.vendor_id);
    if (extra?.v) params.set("v", extra.v);
    return `${VOICE_URL}?${params.toString()}`;
}

function preloadVoice(url) {
    if (!url || typeof fetch !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        return Promise.resolve(null);
    }
    if (voiceBlobUrls.has(url)) return Promise.resolve(voiceBlobUrls.get(url));
    if (voicePromises.has(url)) return voicePromises.get(url);
    const p = fetch(url, { cache: "no-store" })
        .then((resp) => (resp && resp.ok ? resp.blob() : null))
        .then((blob) => {
            if (!blob || blob.size < 100) return null;
            const objUrl = URL.createObjectURL(blob);
            voiceBlobUrls.set(url, objUrl);
            evictVoices(url);
            return objUrl;
        })
        .catch(() => null)
        .finally(() => voicePromises.delete(url));
    voicePromises.set(url, p);
    return p;
}

function orderKeyOfVoiceUrl(url) {
    try {
        const q = new URL(url, "http://local").searchParams;
        return `${q.get("vendor_id") || ""}:${q.get("token_no") || ""}`;
    } catch (_) {
        return "";
    }
}

/** Over the limit: drop ended orders' announcements first, then the oldest. */
function evictVoices(keepUrl) {
    while (voiceBlobUrls.size > VOICE_CACHE_LIMIT) {
        const keys = [...voiceBlobUrls.keys()].filter((k) => k !== keepUrl);
        const victim = keys.find((k) => isOrderClosed(orderKeyOfVoiceUrl(k)) || !orders.has(orderKeyOfVoiceUrl(k))) || keys[0];
        if (!victim) return;
        try { URL.revokeObjectURL(voiceBlobUrls.get(victim)); } catch (_) {}
        voiceBlobUrls.delete(victim);
        voiceBuffers.delete(victim);
    }
}

/** Download every announcement for this order now, so alerts work with the screen locked. */
function preloadOrderVoices(key, data) {
    const tokenNo = String(data?.token_no ?? "").trim();
    if (!key || !tokenNo || preloadScheduled.has(key)) return;
    const urls = VOICE_KINDS.map((kind) => voiceUrlFor(tokenNo, kind, data));
    if (urls.every((u) => voiceBlobUrls.has(u) || voicePromises.has(u))) return;
    preloadScheduled.add(key);
    setTimeout(() => {
        preloadScheduled.delete(key);
        // Built again now: the outlet's settings (URL version) usually arrived meanwhile.
        VOICE_KINDS.map((kind) => voiceUrlFor(tokenNo, kind, data)).forEach((u) => { void preloadVoice(u); });
    }, VOICE_PRELOAD_DELAY_MS);
}

async function decodeVoiceBuffer(url) {
    if (!url) return null;
    if (voiceBuffers.has(url)) return voiceBuffers.get(url);
    const ctx = getAudioCtx();
    const blobUrl = voiceBlobUrls.get(url) || (await preloadVoice(url));
    if (!ctx || !blobUrl) return null;
    try {
        const buf = await fetch(blobUrl).then((r) => r.arrayBuffer());
        const decoded = await decodeAudio(ctx, buf);
        voiceBuffers.set(url, decoded || null);
        return decoded || null;
    } catch (_) {
        voiceBuffers.set(url, null); // undecodable → bell
        return null;
    }
}

/**
 * Element sources in order: announcement (memory copy, then server), bell, legacy bell.
 * `voiceOnly` (page visible): recording only; speech synthesis is the fallback, not a bell.
 */
function alertSources(pushData, { voiceOnly = false } = {}) {
    const sources = [];
    const url = voiceUrlFor(pushData?.token_no, announcementKind(pushData), pushData);
    if (url) {
        const cached = voiceBlobUrls.get(url);
        if (cached) sources.push({ src: cached, label: "voice_cached", voice: true });
        sources.push({ src: url, label: "voice_live", voice: true });
    }
    if (!voiceOnly) {
        sources.push({ src: staticSrc(BELL_SRC), label: "bell" }, { src: LEGACY_BELL_SRC, label: "legacy_bell" });
    }
    return { sources, voiceUrl: url };
}

// ── Media Session ──
function setMediaSession(title, artist) {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title,
            artist: artist || window.PROJECT_DISPLAY_NAME || "Dine Flash Buffet",
            album: "Dine Flash Buffet Live Order",
            artwork: [{ src: MEDIA_ARTWORK, sizes: "192x192", type: "image/webp" }],
        });
        navigator.mediaSession.playbackState = userPaused ? "paused" : "playing";
        // Pause silences every source (element, Web Audio, speech) and holds announcements until Play.
        navigator.mediaSession.setActionHandler("pause", () => pauseAnnouncements("media_pause"));
        navigator.mediaSession.setActionHandler("play", () => resumeAnnouncements("media_play"));
        navigator.mediaSession.setActionHandler("stop", () => pauseAnnouncements("media_stop"));
        try {
            // Chrome's automatic picture-in-picture → open the floating Mini View (buffetAlertUiService).
            navigator.mediaSession.setActionHandler("enterpictureinpicture", () => {
                window.dispatchEvent(new CustomEvent("buffet:auto-pip-request"));
            });
        } catch (_) {}
    } catch (_) {}
}

function clearMediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = "none";
        ["pause", "play", "stop", "enterpictureinpicture"].forEach((action) => {
            try { navigator.mediaSession.setActionHandler(action, null); } catch (_) {}
        });
    } catch (_) {}
}

// ── Wake Lock (while monitoring and on screen; the browser releases it when hidden) ──
function requestWakeLock() {
    if (!monitoring || pageAway || !("wakeLock" in navigator) || screenWakeLock || document.visibilityState !== "visible") return;
    navigator.wakeLock.request("screen").then((lock) => {
        if (!monitoring || pageAway) {
            try { lock.release(); } catch (_) {}
            return;
        }
        screenWakeLock = lock;
        lock.addEventListener?.("release", () => { if (screenWakeLock === lock) screenWakeLock = null; });
    }).catch(() => {});
}

function releaseWakeLock() {
    if (!screenWakeLock) return;
    try { screenWakeLock.release(); } catch (_) {}
    screenWakeLock = null;
}

// ── Keep-alive element ──
function playKeepAliveTone(reason) {
    if (!keepAliveAudio) {
        keepAliveAudio = new Audio(staticSrc(KEEPALIVE_SRC));
        keepAliveAudio.preload = "auto";
        keepAliveAudio.playsInline = true;
    } else if (!isToneSrc(keepAliveAudio.src)) {
        keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);
    }
    keepAliveAudio.loop = true;
    keepAliveAudio.volume = 1.0;
    if (!keepAliveAudio.paused) return;
    const p = keepAliveAudio.play();
    if (p && typeof p.then === "function") {
        p.catch((err) => {
            // Usually NotAllowedError: no tap on this page yet (e.g. opened by the QR redirect).
            const now = Date.now();
            if (now - lastStartDiagAt > 30000) {
                lastStartDiagAt = now;
                diag("BUFFET_AUDIO_KEEPALIVE_BLOCKED", { reason, error: err?.name || "play_failed", branch: stateSummary() });
            }
            window.dispatchEvent(new CustomEvent("buffet:keepalive-blocked"));
        });
    }
}

/** Start (or refresh) monitoring: tone, Media Session and wake lock, whatever the order count. */
function startKeepAlive(reason) {
    if (!isBuffetPage()) return;
    monitoring = true;
    teardownWhenIdle = false;
    if (pageAway) return;
    startWebAudioKeepAlive();
    void preloadBellBuffer();
    preloadStaticAudioAll();
    if (!userPaused && !playingAlert) {
        try { playKeepAliveTone(reason); } catch (_) {}
        setMediaSession(mediaTitle, mediaArtist);
    }
    requestWakeLock();
}

/** Release every audio resource (keep-alive, foreground lease, Web Audio, wake lock, card). */
function teardownAudio() {
    releaseStandaloneAlertAudio();
    releaseForeground();
    stopWebAudioSources();
    stopWebAudioKeepAlive();
    releaseWakeLock();
    clearMediaSession();
    if (keepAliveAudio) {
        try {
            keepAliveAudio.onended = null;
            keepAliveAudio.onerror = null;
            keepAliveAudio.loop = false;
            keepAliveAudio.pause();
            keepAliveAudio.removeAttribute("src");
            keepAliveAudio.load();
        } catch (_) {}
        keepAliveAudio = null;
    }
}

/** Explicitly leave the monitoring state (the page itself closing is handled by pagehide). */
function stopMonitoring() {
    monitoring = false;
    for (const key of [...awaitingAck.keys()]) clearAwaitingAck(key);
    if (userPaused && currentJob?.paused) dropAllJobs(); // nothing will resume it
    userPaused = false;
    // Final announcement(s) first: finishAlert() tears down once the queue is empty.
    if (playingAlert || alertQueue.length) {
        teardownWhenIdle = true;
        return;
    }
    teardownAudio();
}

function dropAllJobs() {
    while (alertQueue.length) {
        const job = alertQueue.shift();
        job.cancelled = true;
        settleJob(job, true, true);
    }
    if (currentJob && playingAlert) {
        currentJob.cancelled = true;
        settleJob(currentJob, true, true);
        alertEpoch += 1;
        stopJobOutput(currentJob);
        currentJob.paused = false;
        finishAlert();
    }
}

// ── Players ──
let detachAlertListeners = null;
let standaloneAlertAudio = null; // transient player for an alert when no keep-alive player exists

function detachAlert() {
    if (detachAlertListeners) {
        detachAlertListeners();
        detachAlertListeners = null;
    }
}

/** Stop and clear the standalone alert player (never the keep-alive player). Idempotent. */
function releaseStandaloneAlertAudio() {
    const el = standaloneAlertAudio;
    if (!el) return;
    standaloneAlertAudio = null;
    try {
        el.onended = null;
        el.onerror = null;
        el.loop = false;
        el.pause();
        el.removeAttribute("src");
        el.load();
    } catch (_) {}
}

/** Borrow utils' unlocked notification element (null before the first unlock tap). */
function acquireForeground() {
    if (foregroundEl) return foregroundEl;
    try {
        foregroundEl = window.AppUtils?.acquireNotificationPlayer?.(FOREGROUND_OWNER) || null;
    } catch (_) {
        foregroundEl = null;
    }
    if (foregroundEl) foregroundEl.playsInline = true;
    return foregroundEl;
}

/** Give it back: utils pauses it and restores the 0112.mp3 chime. Idempotent. */
function releaseForeground() {
    const el = foregroundEl;
    if (!el) return;
    foregroundEl = null;
    try { el.onended = null; el.onerror = null; } catch (_) {}
    let released = false;
    try { released = Boolean(window.AppUtils?.releaseNotificationPlayer?.(FOREGROUND_OWNER)); } catch (_) {}
    if (!released) {
        try { el.loop = false; el.pause(); } catch (_) {}
    }
}

/** Stop the scheduled Web Audio calls of the current alert. Idempotent. */
function stopWebAudioSources() {
    for (const src of webAudioSources) {
        try { src.onended = null; } catch (_) {}
        try { src.stop(); } catch (_) {}
        try { src.disconnect(); } catch (_) {}
    }
    webAudioSources.clear();
    webAudioRun = null;
}

/** Calls already finished by a Web Audio alert (so a resume does not repeat them). */
function syncWebAudioProgress(job) {
    const run = webAudioRun;
    if (!run || run.job !== job || !audioCtx || !(run.duration > 0)) return;
    const done = Math.floor((audioCtx.currentTime - run.t0) / run.duration);
    job.ringsDone = Math.min(job.plays, run.base + Math.max(0, done));
}

/**
 * Silence the job on whatever it plays on (element listeners, Web Audio, speech, transient
 * players). The keep-alive element is left to the caller (tone restore or pause).
 */
function stopJobOutput(job) {
    detachAlert();
    if (alertSafetyTimer) {
        clearTimeout(alertSafetyTimer);
        alertSafetyTimer = null;
    }
    syncWebAudioProgress(job);
    stopWebAudioSources();
    if (job?.player === "tts") cancelSpeech();
    releaseStandaloneAlertAudio();
    releaseForeground(); // also when it was still starting (player not set yet)
    if (keepAliveAudio) {
        keepAliveAudio.onended = null;
        keepAliveAudio.onerror = null;
    }
    if (job) job.player = null;
}

function finishAlert() {
    if (alertSafetyTimer) {
        clearTimeout(alertSafetyTimer);
        alertSafetyTimer = null;
    }
    detachAlert();
    stopWebAudioSources();
    releaseStandaloneAlertAudio();
    releaseForeground();
    if (!playingAlert) return;
    playingAlert = false;
    if (keepAliveAudio) {
        keepAliveAudio.onended = null;
        keepAliveAudio.onerror = null;
    }
    const job = currentJob;
    currentJob = null;
    // Cycle complete without acknowledgement → next cycle later (OK / Snooze cancel it).
    if (job && !job.cancelled) scheduleRepeat(job.orderKey);
    // Next queued alert plays straight away on the same player (no stop in between).
    if (alertQueue.length && !userPaused && !pageAway) {
        runAlert(alertQueue.shift());
        return;
    }
    if (!monitoring || teardownWhenIdle) {
        if (!alertQueue.length) {
            teardownWhenIdle = false;
            teardownAudio(); // monitoring ended: cleanup only after its final announcement
        }
    } else if (keepAliveAudio && !userPaused) {
        restoreKeepAliveTone();
    } else if (!keepAliveAudio && !userPaused && !pageAway) {
        // Monitoring started while this alert played (e.g. the order-entry announcement):
        // create the tone now. Blocked autoplay → the next tap retries.
        try { playKeepAliveTone("after_alert"); } catch (_) {}
        refreshMediaFocus();
    } else if (keepAliveAudio) {
        // Paused from the media card: back on the tone but silent (never left looping a recording).
        try {
            keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);
            keepAliveAudio.loop = true;
            keepAliveAudio.pause();
        } catch (_) {}
    }
    window.dispatchEvent(new CustomEvent("buffet:alert-idle"));
}

/** Back to the inaudible tone without pausing, so Chrome keeps media focus; failures are logged. */
function restoreKeepAliveTone() {
    if (!keepAliveAudio) return;
    refreshMediaFocus();
    setMediaSession(mediaTitle, mediaArtist);
    if (isToneSrc(keepAliveAudio.src) && !keepAliveAudio.paused) return; // already on the tone
    keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);
    keepAliveAudio.loop = true;
    keepAliveAudio.volume = 1.0;
    const p = keepAliveAudio.play();
    if (p && typeof p.then === "function") {
        p.catch((err) => {
            // The Web Audio tone keeps running; the next tap / visibility change retries.
            diag("BUFFET_AUDIO_KEEPALIVE_RESTORE_FAILED", { error: err?.name || "play_failed", branch: stateSummary() });
            window.dispatchEvent(new CustomEvent("buffet:keepalive-blocked"));
        });
    }
}

function scheduleSafety(ms) {
    if (alertSafetyTimer) clearTimeout(alertSafetyTimer);
    const epoch = alertEpoch;
    alertSafetyTimer = setTimeout(() => {
        if (epoch === alertEpoch) finishAlert();
    }, ms);
}

/**
 * Web Audio alert (mixes over other apps): plays the job's remaining calls of the decoded
 * announcement WAV or, failing that, the bell. Every source is kept so Pause / OK / handover
 * can stop it.
 */
async function playAlertViaWebAudio(job, epoch, voiceUrl, { voiceOnly = false } = {}) {
    const ctx = getAudioCtx();
    if (!ctx) return false;
    if (ctx.state !== "running") {
        try { await ctx.resume(); } catch (_) {}
    }
    if (ctx.state !== "running") return false;
    const voiceBuffer = voiceUrl ? await decodeVoiceBuffer(voiceUrl) : null;
    if (voiceOnly && !voiceBuffer) return false;
    const buffer = voiceBuffer || bellBuffer || (await preloadBellBuffer());
    if (!buffer || epoch !== alertEpoch) return false;
    lastAlertSource = voiceBuffer ? "web_audio_voice" : "web_audio_bell";
    const plays = Math.max(1, job.plays - job.ringsDone);
    try {
        const t0 = ctx.currentTime + 0.05;
        for (let i = 0; i < plays; i++) {
            const src = ctx.createBufferSource();
            src.buffer = buffer;
            src.connect(ctx.destination);
            src.start(t0 + i * buffer.duration);
            webAudioSources.add(src);
            src.onended = () => webAudioSources.delete(src);
        }
        webAudioRun = { job, t0, duration: buffer.duration, base: job.ringsDone };
        job.player = "webaudio";
        const totalMs = Math.ceil(plays * buffer.duration * 1000) + 200;
        if (alertSafetyTimer) clearTimeout(alertSafetyTimer);
        alertSafetyTimer = setTimeout(() => {
            if (epoch !== alertEpoch) return;
            job.ringsDone = job.plays;
            finishAlert();
        }, totalMs);
        return true;
    } catch (_) {
        stopWebAudioSources();
        return false;
    }
}

function speechBusy() {
    try {
        return Boolean(window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending));
    } catch (_) {
        return false;
    }
}

/** Resolves when the fallback speech has finished (or never started / timed out). */
function waitForSpeechEnd() {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        let heard = false;
        const tick = () => {
            const busy = speechBusy();
            if (busy) heard = true;
            const elapsed = Date.now() - startedAt;
            if ((heard && !busy) || (!heard && elapsed >= TTS_START_WAIT_MS) || elapsed >= TTS_MAX_MS) {
                resolve();
                return;
            }
            setTimeout(tick, TTS_POLL_MS);
        };
        setTimeout(tick, TTS_POLL_MS);
    });
}

/** Buffet Voice Calling Settings: false when the outlet turned spoken announcements off (unknown → true). */
function voiceEnabledFor(pushData) {
    try {
        return CallingSettings.isVoiceEnabled(pushData) !== false;
    } catch (_) {
        return true;
    }
}

/** Existing Buffet foreground wording (utils.notifyOrderReady). Never when voice is off. */
function speakFallback(pushData) {
    try {
        if (!voiceEnabledFor(pushData)) return false;
        if (typeof window.AppUtils?.notifyOrderReady !== "function") return false;
        window.AppUtils.notifyOrderReady(pushData);
        return true;
    } catch (_) {
        return false;
    }
}

function cancelSpeech() {
    try { window.speechSynthesis?.cancel(); } catch (_) {}
}

/**
 * Plays the job's remaining calls on an <audio> element, looping natively (no stop between
 * calls) and counting loops via `timeupdate`. Sources are tried in order: announcement WAV
 * (bell + voice + gap), then bell, then legacy bell. Resolves true once playback started.
 * If the system pauses it before the last call, the remaining calls continue through Web
 * Audio; our own pauses (Pause, handover, OK) detach first or bump the epoch.
 */
function playAlertOnElement(audioEl, epoch, sources, job) {
    return new Promise((resolve) => {
        let sourceIdx = 0;
        let lastT = 0;
        let started = false;
        const onTimeUpdate = () => {
            if (!playingAlert || epoch !== alertEpoch) return;
            const t = audioEl.currentTime || 0;
            if (t + 0.3 < lastT) {
                job.ringsDone += 1; // wrapped around → next call started
                if (job.ringsDone >= job.plays) {
                    // Inside the next call's silent lead-in: back to the tone, player never stops.
                    finishAlert();
                    return;
                }
            } else if (job.ringsDone >= job.plays - 1) {
                const d = Number(audioEl.duration);
                if (Number.isFinite(d) && d > 0 && t >= d - FINISH_MARGIN_S) {
                    job.ringsDone = job.plays;
                    finishAlert(); // last call reached its trailing silence
                    return;
                }
            }
            lastT = t;
        };
        const onPause = () => {
            if (!playingAlert || epoch !== alertEpoch || audioEl.ended || userPaused || pageAway) return;
            // Paused by the system (e.g. another app took the media sound): the rest via Web Audio.
            diag("BUFFET_AUDIO_ALERT_INTERRUPTED", { reason: `rings_done=${job.ringsDone}|src=${lastAlertSource}`, branch: stateSummary() });
            detachAlert();
            const wasForeground = audioEl === foregroundEl;
            if (wasForeground) releaseForeground();
            if (audioEl === standaloneAlertAudio) releaseStandaloneAlertAudio();
            void playAlertViaWebAudio(job, epoch, job.voiceUrl, { voiceOnly: wasForeground && !job.voiceOff }).then((ok) => {
                if (!ok && epoch === alertEpoch) finishAlert();
            });
        };
        audioEl.addEventListener("timeupdate", onTimeUpdate);
        // `pause` is only watched once the alert is playing: swapping .src fires its own events.
        let current = null;
        const markStarted = () => {
            if (epoch !== alertEpoch) { // paused / cancelled / handed over while starting
                resolve(false);
                return;
            }
            started = true;
            lastAlertSource = current?.label || "unknown";
            // Restore the keep-alive even if `ended` never fires: remaining calls + a margin.
            const duration = Number(audioEl.duration);
            const remaining = Math.max(1, job.plays - job.ringsDone);
            if (Number.isFinite(duration) && duration > 0) {
                scheduleSafety(Math.ceil(duration * remaining * 1000) + 3000);
            } else {
                scheduleSafety(current?.voice ? VOICE_SAFETY_TIMEOUT_MS : ALERT_SAFETY_TIMEOUT_MS);
            }
            audioEl.addEventListener("pause", onPause);
            resolve(true);
        };
        detachAlertListeners = () => {
            audioEl.removeEventListener("timeupdate", onTimeUpdate);
            audioEl.removeEventListener("pause", onPause);
        };
        const tryNextSource = () => {
            if (started) return;
            if (epoch !== alertEpoch || sourceIdx >= sources.length) {
                resolve(false);
                return;
            }
            current = sources[sourceIdx++];
            lastT = 0;
            audioEl.onerror = tryNextSource;
            audioEl.onended = () => { if (epoch === alertEpoch) finishAlert(); };
            // Swap .src directly WITHOUT pausing first so Chrome keeps the media focus.
            audioEl.src = current.src;
            audioEl.loop = true; // finishAlert() swaps back to the tone; the player never reaches `ended`
            audioEl.volume = 1.0;
            const p = audioEl.play();
            if (p && typeof p.then === "function") {
                p.then(markStarted).catch(tryNextSource);
            } else {
                markStarted();
            }
        };
        tryNextSource();
    });
}

/**
 * One cycle (or its remainder) of a job. Foreground: recording on the borrowed foreground
 * player (background player back on the tone first), else speech. Background: recording on
 * the keep-alive stream, else bells, Web Audio. Resolves true/false once started or failed,
 * null when superseded meanwhile.
 */
async function playJob(job) {
    alertEpoch += 1;
    const epoch = alertEpoch;
    detachAlert();
    stopWebAudioSources();
    releaseStandaloneAlertAudio();
    playingAlert = true;
    window.dispatchEvent(new CustomEvent("buffet:alert-active")); // bar shows the stop control
    lastAlertSource = "none";
    job.player = null;
    const pushData = job.pushData;
    const opts = job.opts || {};
    // Decided when the alert actually starts (a queued alert may wait across a visibility change).
    // Foreground: recording, else speech — never a bell/chime. Background: recording, else bells.
    // Voice off (Calling Settings): the recording is the bell; if it fails, the bells — on
    // both players — and never speech. Nothing playable → silent.
    const foreground = document.visibilityState === "visible";
    if (!foreground) releaseForeground();
    job.voiceOff = !voiceEnabledFor(pushData);
    const voiceOnly = foreground && !job.voiceOff;
    const { sources, voiceUrl } = opts.speechOnly
        ? { sources: [], voiceUrl: null }
        : alertSources(pushData, { voiceOnly });
    job.voiceUrl = voiceUrl;
    scheduleSafety(voiceUrl ? VOICE_SAFETY_TIMEOUT_MS : ALERT_SAFETY_TIMEOUT_MS);

    // Foreground player first; the background player goes back to the tone before it speaks.
    const fgEl = foreground && sources.length ? acquireForeground() : null;
    if (fgEl && keepAliveAudio && !isToneSrc(keepAliveAudio.src)) {
        keepAliveAudio.onended = null;
        keepAliveAudio.onerror = null;
        restoreKeepAliveTone();
    }
    if (!foreground && !job.vibrated) vibrate(pushData); // on screen the (silent) popup vibrates
    job.vibrated = true;
    if (pushData?.token_no != null && String(pushData.token_no).trim()) {
        setMediaSession(`🔔 ${pushData.title || "Order update"} – Order ${String(pushData.token_no).trim()}`, mediaArtist);
    }

    let mode = "none";
    let played = false;
    if (fgEl) {
        played = await playAlertOnElement(fgEl, epoch, sources, job);
        if (played) {
            mode = "foreground_element";
            job.player = "fg";
        } else if (epoch === alertEpoch) {
            releaseForeground(); // blocked: the existing chain below takes over
        }
    }
    // Android paused our keep-alive player (music/video app holds the media sound):
    // play through Web Audio, which is mixed instead of competing for that focus.
    const mediaFocusLost = Boolean(monitoring && keepAliveAudio && keepAliveAudio.paused && !userPaused);
    if (!played && epoch === alertEpoch && mediaFocusLost && sources.length) {
        played = await playAlertViaWebAudio(job, epoch, voiceUrl, { voiceOnly });
        if (played) mode = "web_audio_focus_lost";
    }
    if (!played && epoch === alertEpoch && sources.length) {
        // Prefer the live keep-alive element (already holds media focus while hidden).
        const standalone = !keepAliveAudio;
        const audioEl = keepAliveAudio || new Audio();
        audioEl.playsInline = true;
        if (standalone) standaloneAlertAudio = audioEl;
        played = await playAlertOnElement(audioEl, epoch, sources, job);
        if (played) {
            mode = standalone ? "standalone_element" : "keepalive_element";
            job.player = standalone ? "standalone" : "bg";
        } else if (standalone && standaloneAlertAudio === audioEl) {
            releaseStandaloneAlertAudio(); // every source failed: nothing left on it
        }
    }
    if (!played && epoch === alertEpoch && (voiceUrl || !foreground) && !opts.speechOnly) {
        played = await playAlertViaWebAudio(job, epoch, voiceUrl, { voiceOnly });
        if (played) mode = "web_audio_fallback";
    }
    if (!played && foreground && epoch === alertEpoch && !job.voiceOff) {
        // Recording unavailable or failed for sure: speak it, and hold the queue until speech ends.
        if (speakFallback(pushData)) {
            played = true;
            mode = "tts_fallback";
            lastAlertSource = "tts";
            job.player = "tts";
            scheduleSafety(TTS_MAX_MS + 2000);
            void waitForSpeechEnd().then(() => {
                if (epoch === alertEpoch && playingAlert) {
                    job.ringsDone = job.plays;
                    finishAlert();
                }
            });
        }
    }
    if (epoch !== alertEpoch) return null; // paused, acknowledged or handed over while starting
    diag(played ? "BUFFET_AUDIO_ALERT_STARTED" : "BUFFET_AUDIO_ALERT_FAILED", {
        branch: mode,
        reason: `${stateSummary()}|fg=${foreground ? 1 : 0}|src=${lastAlertSource}`,
        token_no: pushData?.token_no,
        vendor_id: pushData?.vendor_id,
        type: pushData?.type,
        message_id: pushData?.message_id,
        item_id: pushData?.item_id,
        delivery_source: opts.replay ? "page" : pushData?.delivery_source || "push",
    });
    if (!played) finishAlert();
    return played;
}

/** Resolve the job's `started` / `spoken` promises once (first real outcome wins). */
function settleJob(job, started, spoken) {
    if (!job || job.settled) return;
    job.settled = true;
    const saidIt = spoken !== undefined
        ? Boolean(spoken)
        : Boolean(started && (VOICE_SOURCE_LABELS.has(lastAlertSource) || lastAlertSource === "tts"));
    job.resolveSpoken(saidIt);
    job.resolveStarted(Boolean(started));
}

function startJob(job) {
    playJob(job)
        .then((played) => { if (played !== null) settleJob(job, played); })
        .catch(() => settleJob(job, false));
}

function runAlert(job) {
    currentJob = job;
    startJob(job);
}

// ── Pause / Play (Media Session) ──

/** Hold the current job: silence it everywhere, keep its finished-call count. */
function holdCurrentJob() {
    const job = currentJob;
    if (!job || !playingAlert || job.paused) return;
    alertEpoch += 1;
    stopJobOutput(job);
    job.paused = true;
}

function pauseAnnouncements(reason) {
    if (!isBuffetPage()) return;
    userPaused = true;
    holdCurrentJob();
    try { keepAliveAudio?.pause(); } catch (_) {}
    try { navigator.mediaSession.playbackState = "paused"; } catch (_) {}
    diag("BUFFET_AUDIO_USER_PAUSED", { reason, branch: stateSummary() });
}

/** Play: tone back, then the held announcement (from the start of its interrupted call), then the queue. */
function resumeAnnouncements(reason) {
    if (!isBuffetPage()) return;
    userPaused = false;
    try { navigator.mediaSession.playbackState = "playing"; } catch (_) {}
    if (pageAway) return;
    resumeHeldAnnouncements();
    if (reason) diag("BUFFET_AUDIO_USER_RESUMED", { reason, branch: stateSummary() });
}

function resumeHeldAnnouncements() {
    if (monitoring) {
        startWebAudioKeepAlive();
        requestWakeLock();
    }
    const job = currentJob;
    if (job && playingAlert && job.paused) {
        job.paused = false;
        if (monitoring) {
            // (Re)creates the keep-alive player after pagehide; the job then swaps it to the recording.
            try { playKeepAliveTone(); } catch (_) {}
        }
        startJob(job);
    } else if (!playingAlert && alertQueue.length) {
        runAlert(alertQueue.shift());
    } else if (!playingAlert && monitoring) {
        try { playKeepAliveTone(); } catch (_) {}
        setMediaSession(mediaTitle, mediaArtist);
    }
}

// ── Foreground / background handover (single owner: the visibility listener in init) ──

/** Page shown during a background announcement: tone back, restart it on the foreground player. */
function handToForeground(job) {
    if (!job.voiceUrl) {
        // Bell-only background alert: stop the bells; the popup replay says the update.
        alertEpoch += 1;
        stopJobOutput(job);
        finishAlert();
        return;
    }
    if (!acquireForeground()) return; // not unlocked yet: stays on the background player
    releaseForeground(); // only checked here; playJob borrows it again
    alertEpoch += 1;
    stopJobOutput(job);
    job.ringsDone = 0; // on screen the announcement restarts from the beginning (Dine Flash / Food Flash)
    job.handover = true;
    diag("BUFFET_AUDIO_HANDOVER", { reason: "to_foreground", token_no: job.pushData?.token_no, branch: stateSummary() });
    startJob(job);
}

/** Page hidden during a foreground announcement: stop it, continue on the background player. */
function handToBackground(job) {
    alertEpoch += 1;
    stopJobOutput(job); // pauses the foreground player and restores its chime
    job.handover = true; // count continues; the interrupted call restarts
    diag("BUFFET_AUDIO_HANDOVER", { reason: "to_background", token_no: job.pushData?.token_no, branch: stateSummary() });
    startJob(job);
}

function onVisibilityChange() {
    if (pageAway) return;
    const visible = document.visibilityState === "visible";
    const job = playingAlert ? currentJob : null;
    if (job && !job.paused && !userPaused) {
        if (!visible && job.player === "tts") {
            cancelSpeech(); // speech is foreground-only; the next cycle / alert plays as a recording
            stopJobOutput(job);
            finishAlert();
        } else if (visible && (job.player === "bg" || job.player === "webaudio" || job.player === "standalone")) {
            handToForeground(job);
        } else if (!visible && job.player === "fg") {
            handToBackground(job);
        }
    }
    if (!monitoring) return;
    if (visible) {
        startKeepAlive(); // re-request wake lock (released on hide) and resume tone
    } else if (!userPaused && !playingAlert && keepAliveAudio && keepAliveAudio.paused) {
        keepAliveAudio.play().catch(() => {});
    }
}

// ── Page lifecycle: release on leave, restore on return ──
function onPageHide() {
    if (!monitoring || pageAway) return;
    pageAway = true;
    holdCurrentJob();
    teardownAudio();
}

function onPageShow() {
    if (!pageAway) return;
    pageAway = false;
    if (!monitoring) return;
    startKeepAlive("pageshow");
    setMediaSession(mediaTitle, mediaArtist); // card + Pause/Play handlers back (also mid-announcement)
    if (!userPaused) resumeHeldAnnouncements();
}

// ── Acknowledgement (in-page OK / Snooze) ──

function orderHasJob(key) {
    return Boolean(
        (currentJob && playingAlert && currentJob.orderKey === key) ||
        alertQueue.some((j) => j.orderKey === key)
    );
}

function clearAwaitingAck(key) {
    const entry = awaitingAck.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    awaitingAck.delete(key);
}

/**
 * Next cycle for an order still waiting for OK / Snooze, once nothing of it is playing.
 * A policy `maxCycles` (limited mode) caps the cycles of one update, the first included.
 * Each repeat re-arms the acknowledgement with the same pushData object (alert UI
 * remind → presentAlert → awaitAcknowledgement), so the count is kept per update object:
 * a new push starts again at one, and OK / Snooze clears it.
 */
function scheduleRepeat(key) {
    const entry = key ? awaitingAck.get(key) : null;
    if (!entry || entry.timer || !monitoring || orderHasJob(key)) return;
    const { repeatIntervalMs, maxCycles } = getAnnouncementPolicy(entry.pushData);
    const repeatsDone = repeatCycles.get(entry.pushData) || 0;
    if (Number.isFinite(maxCycles) && repeatsDone + 1 >= maxCycles) {
        diag("BUFFET_AUDIO_REPEAT_LIMIT", { token_no: entry.pushData?.token_no, reason: `cycles=${repeatsDone + 1}/${maxCycles}` });
        return;
    }
    entry.timer = setTimeout(() => {
        entry.timer = null;
        if (awaitingAck.get(key) !== entry || !monitoring) return;
        repeatCycles.set(entry.pushData, repeatsDone + 1);
        diag("BUFFET_AUDIO_REPEAT", { token_no: entry.pushData?.token_no, type: entry.pushData?.type, branch: stateSummary() });
        if (repeatHandler) repeatHandler(entry.pushData);
        else announce(entry.pushData);
    }, repeatIntervalMs);
}

/**
 * The in-page popup for this update is showing (or waits for the page): repeat its
 * announcement in cycles until OK / Snooze. Only updates with a recorded announcement.
 */
function awaitAcknowledgement(pushData) {
    if (!isBuffetPage() || !pushData) return;
    const key = orderKeyOf(pushData);
    if (!key || !announcementKind(pushData)) return;
    clearAwaitingAck(key);
    awaitingAck.set(key, { pushData, timer: null });
    scheduleRepeat(key);
}

/** Popup could not be shown (e.g. already acknowledged): no more cycles, audio untouched. */
function dropAcknowledgement(dataOrKey) {
    clearAwaitingAck(typeof dataOrKey === "string" ? dataOrKey : orderKeyOf(dataOrKey));
}

/**
 * OK / Snooze for one order: stop its current announcement, drop its queued ones and its
 * next cycle. Other orders, the queue order and monitoring are untouched. Idempotent.
 */
function acknowledgeOrder(dataOrKey, reason = "ok") {
    if (!isBuffetPage()) return false;
    const key = typeof dataOrKey === "string" ? dataOrKey : orderKeyOf(dataOrKey);
    if (!key) return false;
    const acked = awaitingAck.get(key);
    if (acked) repeatCycles.delete(acked.pushData); // a later Snooze reminder starts a fresh count
    clearAwaitingAck(key);
    let stopped = false;
    for (let i = alertQueue.length - 1; i >= 0; i--) {
        const job = alertQueue[i];
        if (job.orderKey !== key) continue;
        alertQueue.splice(i, 1);
        job.cancelled = true;
        settleJob(job, true, true); // handled: no fallback sound / speech replay for it
        stopped = true;
    }
    const job = currentJob;
    if (job && playingAlert && job.orderKey === key) {
        job.cancelled = true;
        settleJob(job, true, true);
        alertEpoch += 1;
        stopJobOutput(job);
        job.paused = false;
        finishAlert(); // next order's announcement, or back to the tone
        stopped = true;
    }
    diag("BUFFET_AUDIO_ORDER_ACK", { reason, token_no: key.split(":")[1], outcome: stopped ? "stopped" : "idle", branch: stateSummary() });
    return stopped;
}

/**
 * Silence the playing / waiting announcements of every order except `exceptToken` (customer
 * switched chats). The orders keep waiting for OK / Snooze: their next repeat cycle is
 * re-armed, nothing is acknowledged. Returns true when something was silenced.
 */
function silenceOtherOrders(exceptToken, reason = "switch") {
    if (!isBuffetPage()) return false;
    const keep = String(exceptToken ?? "").trim();
    const tokenOf = (job) => String(job.orderKey || "").split(":")[1] || "";
    const silenced = new Set();
    for (let i = alertQueue.length - 1; i >= 0; i--) {
        const job = alertQueue[i];
        if (!job.orderKey || tokenOf(job) === keep) continue;
        alertQueue.splice(i, 1);
        job.cancelled = true;
        settleJob(job, true, true);
        silenced.add(job.orderKey);
    }
    const job = currentJob;
    if (job && playingAlert && job.orderKey && tokenOf(job) !== keep) {
        job.cancelled = true;
        settleJob(job, true, true);
        alertEpoch += 1;
        stopJobOutput(job);
        job.paused = false;
        silenced.add(job.orderKey);
        finishAlert(); // next order's announcement, or back to the tone
    }
    silenced.forEach((key) => scheduleRepeat(key));
    if (silenced.size) diag("BUFFET_AUDIO_SWITCH_SILENCED", { reason, token_no: keep, branch: stateSummary() });
    return silenced.size > 0;
}

/**
 * Customer's stop control: silence the announcement playing now (and that order's queued
 * ones and next cycle) like OK. Other orders' queued announcements are untouched.
 */
function stopCurrentAlert(reason = "user_stop") {
    if (!isBuffetPage() || !currentJob || !playingAlert || !currentJob.orderKey) return false;
    return acknowledgeOrder(currentJob.orderKey, reason);
}

// ── Public API ──

/** Called after Buffet starts tracking an order (status check response). */
function onOrderTracked(data) {
    if (!isBuffetPage() || !data) return;
    const key = orderKeyOf(data);
    if (!key) return;
    rememberOrder(key, data);
    refreshMediaFocus(key);
    startKeepAlive("order_tracked"); // the page now monitors orders (any number of them)
    if (!isInactivePayload(data)) preloadOrderVoices(key, data);
}

/** Called from a user tap (readiness bar): start audio while Chrome allows it. */
function startFromGesture() {
    if (!isBuffetPage() || !(monitoring || hasActiveOrder())) return false;
    startKeepAlive("user_tap");
    if (userPaused) resumeAnnouncements("user_tap");
    return true;
}

/**
 * Called from the PUSH_STATUS_UPDATE handler (after its filters pass). Plays the alert
 * through the coordinated queue (foreground/background chosen at play time) and returns
 * `{ at, started, spoken }`: `started` resolves once the alert is audible (false = failed →
 * existing sound instead), `spoken` once it is known whether the recorded announcement (or
 * speech, not just a bell) was played. null = not an alert, or a duplicate of one that rang.
 */
function onPushStatusUpdate(pushData) {
    if (!isBuffetPage() || !pushData) return null;
    const type = normalize(pushData.type);
    if (!ALERT_TYPES.has(type)) return null;
    const key = orderKeyOf(pushData);
    if (key) {
        rememberOrder(key, pushData);
        if (!playingAlert) refreshMediaFocus(key);
        // A push for an order on this page (e.g. after a reload) starts monitoring too.
        if (!monitoring && !isOrderClosed(key)) startKeepAlive("push");
        if (!isInactivePayload(pushData)) preloadOrderVoices(key, pushData);
    }
    // Visible and hidden pushes share one queue/player (foreground mode is chosen at play time).
    const dedupeKey = [pushData.message_id || "", key, type, normalize(pushData.status), pushData.item_id ?? ""].join(":");
    const now = Date.now();
    if (dedupeKey === lastAlertKey && now - lastAlertAt < ALERT_DEDUPE_MS) return null;
    lastAlertKey = dedupeKey;
    lastAlertAt = now;
    // A final status no longer ends monitoring: the page keeps watching for its orders.
    return enqueueAlert(pushData);
}

/**
 * Same order + same announcement already playing or waiting (Dine Flash isPendingFor):
 * several station items of one order changing together ring (and speak) once.
 */
function jobKey(data, opts = {}) {
    const kind = announcementKind(data) || `bell:${normalize(data?.type)}:${normalize(data?.status)}`;
    return `${orderKeyOf(data)}:${kind}:${opts.speechOnly ? "speech" : "alert"}`;
}

/**
 * Coordinated announcement for updates that do not come from a push: Snooze reminders,
 * repeat cycles, order entry (`usercheck`). Same queue and player as pushes. `speechOnly`:
 * say it with speech synthesis (popup replay after a bell-only background alert) — skipped
 * when the outlet's voice is off.
 */
function announce(pushData, opts = {}) {
    if (!isBuffetPage() || !pushData) return null;
    if (opts.speechOnly && !voiceEnabledFor(pushData)) return null;
    return enqueueAlert(pushData, { ...opts, replay: true }); // replay: diagnostics only
}

/** One alert at a time: a new alert waits for the current announcement instead of cutting it. */
function enqueueAlert(pushData, opts = {}) {
    const key = jobKey(pushData, opts);
    const pending = [currentJob && playingAlert ? currentJob : null, ...alertQueue]
        .find((j) => j && !j.cancelled && j.jobKey === key);
    if (pending) {
        if (pending !== currentJob) pending.pushData = pushData; // newest wording when it plays
        return pending.record;
    }
    let resolveStarted;
    let resolveSpoken;
    const record = {
        at: Date.now(),
        started: new Promise((r) => { resolveStarted = r; }),
        spoken: new Promise((r) => { resolveSpoken = r; }),
    };
    const job = {
        id: ++jobSeq,
        orderKey: orderKeyOf(pushData),
        jobKey: key,
        pushData,
        opts,
        plays: getAnnouncementPolicy(pushData).plays,
        ringsDone: 0,
        player: null,
        voiceUrl: null,
        paused: false,
        cancelled: false,
        settled: false,
        vibrated: false,
        handover: false,
        record,
        resolveStarted,
        resolveSpoken,
    };
    // Paused (media card) or page away: audible announcements wait for Play / return.
    if (playingAlert || userPaused || pageAway) {
        if (alertQueue.length >= ALERT_QUEUE_LIMIT) {
            // Oldest waiting alert is superseded: no extra fallback sound for it.
            settleJob(alertQueue.shift(), true, false);
        }
        alertQueue.push(job);
    } else {
        runAlert(job);
    }
    return record;
}

function init() {
    if (initialized || !isBuffetPage()) return;
    initialized = true;

    // The only audio handover trigger (the alert UI's listener only replays the popup).
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);

    // Autoplay needs a user gesture; if the first start was blocked (e.g. page opened
    // from a QR redirect), retry on the next tap.
    const retryOnGesture = () => {
        if (monitoring && !pageAway && !userPaused && !playingAlert && (!keepAliveAudio || keepAliveAudio.paused || audioCtx?.state !== "running")) {
            startKeepAlive("tap_retry");
        }
    };
    document.addEventListener("pointerdown", retryOnGesture, { capture: true, passive: true });
    document.addEventListener("keydown", retryOnGesture, { capture: true, passive: true });
    // Android: a touch pointerdown is not yet a user activation, so its play() is refused;
    // click comes after touchend (activation granted), so this retry is allowed to play.
    document.addEventListener("click", retryOnGesture, { capture: true, passive: true });
}

const BuffetBackgroundAudioService = {
    init,
    onOrderTracked,
    onPushStatusUpdate,
    startFromGesture,
    stop: stopMonitoring,
    isActive: () => monitoring,
    isPlaying: () => Boolean(keepAliveAudio && !keepAliveAudio.paused),
    isAlertPlaying: () => playingAlert || alertQueue.length > 0,
    isPaused: () => userPaused,
    announce,
    awaitAcknowledgement,
    dropAcknowledgement,
    acknowledgeOrder,
    silenceOtherOrders,
    stopCurrentAlert,
    isAwaitingAcknowledgement: (dataOrKey) => awaitingAck.has(typeof dataOrKey === "string" ? dataOrKey : orderKeyOf(dataOrKey)),
    setRepeatHandler: (fn) => { repeatHandler = typeof fn === "function" ? fn : null; },
    isOrderClosed,
    isFinalPayload: isInactivePayload,
    hasActiveOrder,
    getOrderState,
    activeOrderKeys,
    orderKeyOf,
    announcementKind,
    getAnnouncementPolicy,
};

export default BuffetBackgroundAudioService;
