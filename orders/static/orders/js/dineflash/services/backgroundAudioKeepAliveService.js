// Dine Flash ONLY — background audio keep-alive, announcements and foreground handover.
//
// Adapted from the Food Flash implementation (utils.js startOrderKeepAlive /
// playLockedBackgroundAlertSound / playReadyVoiceViaWebAudio / _stopLockedLoopAudio).
// While the page monitors bookings, an inaudible looping tone (plus a Web Audio tone)
// keeps Chrome treating the page as playing media, so it is not frozen when the PWA is
// backgrounded or the screen is locked.
//
// Two players, as in Food Flash:
//   • keepAliveAudio — the tone, and background announcements (its .src is swapped to the
//     recording without pausing, so the player never loses the media focus);
//   • utils' unlockedNotificationAudio (borrowed through AppUtils.acquireNotificationPlayer)
//     — foreground announcements.
// Page shown during a background announcement → the background player goes back to the
// tone and the announcement restarts from the beginning on the foreground player. Page
// hidden during a foreground announcement → it continues on the background player. One
// announcement plays at a time (queue); each is a cycle of `plays` calls, repeated every
// `repeatIntervalMs` until the in-page notification for that booking is acknowledged
// (OK / Snooze). If Android has paused our <audio> player (another app took the media
// sound) the announcement is played through Web Audio instead.
//
// Every entry point returns early unless the page is the Dine Flash table-booking
// surface ('/dine_flash/'), so Dine Flash Buffet and other flavours are untouched.

import CallingSettings from "./callingSettingsAdapter.js?v=20270101_1";

const BASE = (typeof window !== "undefined" && window.BASE) || "/dine_flash/";
const KEEPALIVE_SRC = `${BASE}static/orders/audio/dine_flash/keepalive_tone.wav`;
const BELL_SRC = `${BASE}static/orders/audio/dine_flash/bell_loud.wav`;
const LEGACY_BELL_SRC = `${BASE}static/orders/audio/0112.mp3`;
// Tone and bell are played from in-memory blob: copies once downloaded (Food Flash
// preloadedAudioBlobUrls; as Hospital Flash), so going back to the tone after an announcement
// never needs the network (Android restricts it while the phone dozes). Until then the URL is
// used; the service worker serves these files cache-first.
const STATIC_AUDIO_SRCS = [KEEPALIVE_SRC, BELL_SRC];

// Announcement policy: the only place call counts / gaps live. Playback and handover read
// the job's `plays` and the policy, never these numbers. This is the policy of outlets
// without Voice Calling Settings; configured outlets get theirs from the settings adapter.
const ANNOUNCEMENT_POLICY = Object.freeze({
    plays: 3,                 // calls per cycle: bell + announcement (+ gap), or bell only
    tailMs: 900,              // gap after each call, built into the recording (tail_ms)
    repeatIntervalMs: 60000,  // next cycle until OK / Snooze (Food Flash READY_REPEAT_INTERVAL_MS)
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
const PLAYBACK_START_TIMEOUT_MS = 3500; // per-source play() start timeout before fallback
// Recorded announcement (orders/dine_flash/voice_announcement.py): one call = lead-in,
// bell, announcement, then tail gap; looped natively for the cycle's calls.
const VOICE_URL = `${BASE}api/dine-voice-audio/`;
const VOICE_TAIL_MS = ANNOUNCEMENT_POLICY.tailMs;
const VOICE_KINDS = ["table_ready", "manager_message", "cancelled", "closed", "occupied"];
const VOICE_CACHE_LIMIT = 15;          // 5 announcements × 3 bookings
const VOICE_PRELOAD_DELAY_MS = 1500;   // after the status fetch / card, as Food Flash defers voice preload
const ALERT_DEDUPE_MS = 3000;
const ALERT_QUEUE_LIMIT = 4;           // alerts arriving while one plays wait their turn
const FINISH_MARGIN_S = 0.12;          // end the last call inside its trailing silence (never `ended`)
const MEDIA_ARTWORK = `${BASE}static/utils/Images/dineflash-mini-logo.webp`;
const DIAG_URL = `${BASE}api/dine_flash_client_diag/`;
const FOREGROUND_OWNER = "dine_flash_announcement";
const MONITORING_TITLE = "Monitoring your bookings";

// Final booking states (core/config/status_choices.py: the booking ends here). `occupied`
// is NOT final: the manager closes the operation afterwards, so audio stays available.
const INACTIVE_STATUSES = new Set(["booking_cancelled", "operation_closed"]);
const MEDIA_STATE_TEXT = {
    created: "waiting for table",
    waiting: "waiting for table",
    booked: "waiting for table",
    allocated: "table ready",
    utility_transfer: "table ready",
    occupied: "enjoying meal",
};
const VOICE_SOURCE_LABELS = new Set(["voice_cached", "voice_live", "web_audio_voice"]);
// Foreground speech-synthesis fallback (only after the recording failed or does not exist).
const TTS_START_WAIT_MS = 1500;        // speech may take a moment to report `speaking`
const TTS_MAX_MS = 30000;
const TTS_POLL_MS = 250;
const ALERT_TYPES = new Set(["dinestatus", "dine_manager", "manager", "thankyou"]);

let initialized = false;
let keepAliveAudio = null;
let monitoring = false;                 // page is monitoring bookings (any number, including none)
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
let lastKeepAlivePauseDiagAt = 0;
let restoringKeepAlive = false;
let mediaTitle = MONITORING_TITLE;
let mediaArtist = "";
let focusBookingId = null;              // booking shown on the media card
const bookings = new Map();             // booking_id -> { status, bookingNo, outlet } (this page load)
const alertQueue = [];                  // jobs waiting their turn
let currentJob = null;                  // job playing now (null when idle)
let jobSeq = 0;
let foregroundEl = null;                // unlockedNotificationAudio while borrowed
const webAudioSources = new Set();      // AudioBufferSourceNodes of the current Web Audio alert
let webAudioRun = null;                 // { job, t0, duration, base } for counting finished calls
const awaitingAck = new Map();          // booking_id -> { pushData, timer } until OK / Snooze
const repeatCycles = new WeakMap();     // pushData -> repeat cycles already started (Voice Calling Settings)
let repeatHandler = null;               // (pushData) => re-present popup + announce (alert UI)
let diagPipHandlerSet = false;          // TEMP diag only: mirrors the enterpictureinpicture handler (no getter exists)

function isDineFlashTableBookingPage() {
    return (
        typeof window !== "undefined" &&
        typeof window.BASE === "string" &&
        window.BASE.includes("/dine_flash/") &&
        !window.BASE.includes("/dine_flash_buffet/")
    );
}

function normalize(value) {
    return value === null || value === undefined ? "" : String(value).trim().toLowerCase();
}

function isInactivePayload(data) {
    if (normalize(data?.type) === "thankyou") return true;
    return INACTIVE_STATUSES.has(normalize(data?.status));
}

function statusOf(data) {
    return isInactivePayload(data) ? "operation_closed" : normalize(data?.status) || "waiting";
}

/** A booking on this page that is not in a final state (waiting, allocated, occupied …). */
function hasActiveBooking() {
    for (const info of bookings.values()) {
        if (!INACTIVE_STATUSES.has(info.status)) return true;
    }
    return false;
}

/** Booking known on this page and in a final state. Unknown bookings are not "closed". */
function isBookingClosed(bookingId) {
    const info = bookings.get(normalize(bookingId));
    return Boolean(info && INACTIVE_STATUSES.has(info.status));
}

function rememberBooking(id, data, status) {
    const prev = bookings.get(id) || {};
    bookings.set(id, {
        status,
        bookingNo: String(data?.booking_no || data?.table_booking_no || prev.bookingNo || "").trim(),
        outlet: String(data?.alias_name || data?.name || prev.outlet || "").trim(),
    });
}

/** Media card follows the booking that changed last; a finished booking hands over to another active one. */
function refreshMediaFocus(preferredId) {
    if (preferredId && bookings.has(preferredId) && !INACTIVE_STATUSES.has(bookings.get(preferredId).status)) {
        focusBookingId = preferredId;
    } else if (!focusBookingId || !bookings.has(focusBookingId) || INACTIVE_STATUSES.has(bookings.get(focusBookingId).status)) {
        focusBookingId = null;
        for (const [id, info] of bookings) {
            if (!INACTIVE_STATUSES.has(info.status)) focusBookingId = id; // last active wins
        }
    }
    const info = focusBookingId ? bookings.get(focusBookingId) : null;
    if (info) {
        const stateText = MEDIA_STATE_TEXT[info.status] || "live booking";
        mediaTitle = info.bookingNo ? `Booking ${info.bookingNo} – ${stateText}` : "Tracking booking";
        if (info.outlet) mediaArtist = info.outlet;
    } else {
        mediaTitle = MONITORING_TITLE; // no active booking right now: monitoring continues
    }
    if (monitoring && !pageAway && !playingAlert && !userPaused) setMediaSession(mediaTitle, mediaArtist);
}

// TEMP device diagnostics → existing /api/dine_flash_client_diag/ (logging only).
function diag(step, fields = {}) {
    try {
        fetch(DIAG_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            keepalive: true,
            body: JSON.stringify({
                step,
                source: "bg_audio",
                project: "dine_flash",
                page: "home",
                timestamp: Date.now(),
                ...fields,
            }),
        }).catch(() => {});
    } catch (_) {}
}

function stateSummary() {
    return [
        `vis=${document.visibilityState}`,
        `ka=${keepAliveAudio ? (keepAliveAudio.paused ? "paused" : "playing") : "none"}`,
        `ctx=${audioCtx ? audioCtx.state : "none"}`,
        `wanted=${monitoring ? 1 : 0}`,
        `user_paused=${userPaused ? 1 : 0}`,
        diagMediaSummary(),
        `ka_src=${diagKeepAliveSrc()}`,
    ].join("|");
}

// TEMP diag only: read-only, never throws (Media Session may be missing in some environments).
function diagMediaSummary() {
    let ms = "na";
    let md = "na";
    try {
        if ("mediaSession" in navigator) {
            ms = navigator.mediaSession.playbackState || "none";
            md = navigator.mediaSession.metadata ? 1 : 0;
        }
    } catch (_) {}
    return `ms=${ms}|md=${md}|pip_h=${diagPipHandlerSet ? 1 : 0}`;
}

function diagKeepAliveSrc() {
    try {
        if (!keepAliveAudio) return "none";
        const src = String(keepAliveAudio.src || "");
        if (!src) return "none";
        if (isToneSrc(src)) return "tone";
        if (src.includes("dine-voice-audio") || src.startsWith("blob:")) return "voice";
        return "other";
    } catch (_) {
        return "na";
    }
}

function diagSafeSummary() {
    try {
        return stateSummary();
    } catch (_) {
        return "summary_failed";
    }
}

function diagFocusBooking() {
    try {
        const info = focusBookingId ? bookings.get(focusBookingId) : null;
        return { booking_id: focusBookingId || "", booking_no: info?.bookingNo || "" };
    } catch (_) {
        return {};
    }
}

function vibrate() {
    try {
        if (typeof VibrationManager !== "undefined" && typeof VibrationManager.start === "function") {
            VibrationManager.start("alert_strong", 3);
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

function preloadBellBuffer() {
    if (bellBuffer || bellBufferPromise) return bellBufferPromise;
    const ctx = getAudioCtx();
    if (!ctx || typeof fetch !== "function") return null;
    bellBufferPromise = fetch(BELL_SRC)
        .then((resp) => (resp && resp.ok ? resp.arrayBuffer() : null))
        .then((buf) => (buf ? new Promise((resolve, reject) => {
            const p = ctx.decodeAudioData(buf, resolve, reject);
            if (p && typeof p.then === "function") p.then(resolve, reject);
        }) : null))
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

// ── Recorded voice announcement (Food Flash buildVoiceAlertUrl / preloadAudioUrl adapted) ──
const voiceBlobUrls = new Map();   // voice URL -> in-memory blob: URL (plays with the screen locked)
const voicePromises = new Map();
const voiceBuffers = new Map();    // voice URL -> decoded AudioBuffer (Web Audio fallback)
const preloadScheduled = new Set();    // booking refs with a preload timer pending

/** Push → announcement kind (manager_booking_update payloads); null = bell only. */
function announcementKind(payload) {
    const type = normalize(payload?.type);
    const status = normalize(payload?.status);
    if (type === "thankyou" || (type === "dinestatus" && status === "operation_closed")) return "closed";
    if (type === "dinestatus") {
        if (status === "allocated" || status === "utility_transfer") return "table_ready";
        if (status === "booking_cancelled") return "cancelled";
        if (status === "occupied") return "occupied";
        return null; // any other status: bell only
    }
    if (type === "dine_manager" || type === "manager") return "manager_message";
    return null;
}

/**
 * `data` (the update or tracked booking) names the outlet: the server then applies its
 * Voice Calling Settings (gap, voice on/off, restaurant name); `v` changes with them.
 */
function voiceUrlFor(bookingNo, kind, data = null) {
    const ref = String(bookingNo ?? "").trim();
    if (!ref || !kind) return null;
    const { tailMs } = getAnnouncementPolicy(data);
    const params = new URLSearchParams({ booking_no: ref, kind, tail_ms: String(tailMs ?? VOICE_TAIL_MS) });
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

function refOfVoiceUrl(url) {
    try {
        return new URL(url, "http://local").searchParams.get("booking_no") || "";
    } catch (_) {
        return "";
    }
}

function isActiveRef(ref) {
    for (const info of bookings.values()) {
        if (info.bookingNo === ref && !INACTIVE_STATUSES.has(info.status)) return true;
    }
    return false;
}

/** Over the limit: drop finished bookings' announcements first, then the oldest. */
function evictVoices(keepUrl) {
    while (voiceBlobUrls.size > VOICE_CACHE_LIMIT) {
        const keys = [...voiceBlobUrls.keys()].filter((k) => k !== keepUrl);
        const victim = keys.find((k) => !isActiveRef(refOfVoiceUrl(k))) || keys[0];
        if (!victim) return;
        try { URL.revokeObjectURL(voiceBlobUrls.get(victim)); } catch (_) {}
        voiceBlobUrls.delete(victim);
        voiceBuffers.delete(victim);
    }
}

/** Download every announcement for this booking now, so alerts work with the screen locked. */
function preloadBookingVoices(bookingNo, data = null) {
    const ref = String(bookingNo ?? "").trim();
    if (!ref || preloadScheduled.has(ref)) return;
    // Re-download whatever is missing (first visit, or evicted from the memory cache).
    const urls = VOICE_KINDS.map((kind) => voiceUrlFor(ref, kind, data));
    if (urls.every((u) => voiceBlobUrls.has(u) || voicePromises.has(u))) return;
    preloadScheduled.add(ref);
    setTimeout(() => {
        preloadScheduled.delete(ref);
        // Built again now: the outlet's settings (URL version) usually arrived meanwhile.
        VOICE_KINDS.map((kind) => voiceUrlFor(ref, kind, data)).forEach((u) => { void preloadVoice(u); });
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
        const decoded = await new Promise((resolve, reject) => {
            const p = ctx.decodeAudioData(buf, resolve, reject);
            if (p && typeof p.then === "function") p.then(resolve, reject);
        });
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
    const url = voiceUrlFor(pushData?.booking_no, announcementKind(pushData), pushData);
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
            artist: artist || window.PROJECT_DISPLAY_NAME || "Dine Flash",
            album: "Dine Flash Live Booking",
            artwork: [{ src: MEDIA_ARTWORK, sizes: "192x192", type: "image/webp" }],
        });
        navigator.mediaSession.playbackState = userPaused ? "paused" : "playing";
        // Pause silences every source (element, Web Audio, speech) and holds announcements
        // until Play — unlike Food Flash, nothing keeps speaking and nothing gets stuck.
        navigator.mediaSession.setActionHandler("pause", () => pauseAnnouncements("media_pause"));
        navigator.mediaSession.setActionHandler("play", () => resumeAnnouncements("media_play"));
        navigator.mediaSession.setActionHandler("stop", () => pauseAnnouncements("media_stop"));
        try {
            // Chrome's automatic picture-in-picture → open the floating Mini View (miniViewService).
            navigator.mediaSession.setActionHandler("enterpictureinpicture", () => {
                window.dispatchEvent(new CustomEvent("df:auto-pip-request"));
            });
            diagPipHandlerSet = true;
        } catch (_) {}
    } catch (_) {}
}

function clearMediaSession() {
    if (!("mediaSession" in navigator)) return;
    // TEMP diag: state before the card is cleared (only while monitoring / page away).
    const diagBefore = monitoring || pageAway ? diagSafeSummary() : null;
    try {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = "none";
        ["pause", "play", "stop", "enterpictureinpicture"].forEach((action) => {
            try { navigator.mediaSession.setActionHandler(action, null); } catch (_) {}
        });
        diagPipHandlerSet = false;
    } catch (_) {}
    if (diagBefore !== null) {
        try {
            diag("BG_AUDIO_MEDIA_CLEARED", {
                ...diagFocusBooking(),
                branch: diagBefore,
                reason: `mon=${monitoring ? 1 : 0}|away=${pageAway ? 1 : 0}|alert=${playingAlert ? 1 : 0}|idle_td=${teardownWhenIdle ? 1 : 0}|q=${alertQueue.length}`,
            });
        } catch (_) {}
    }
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
function onKeepAlivePause() {
    // Android / another app paused the keep-alive between alerts: log it (alerts then use Web Audio).
    if (!monitoring || pageAway || userPaused || playingAlert || restoringKeepAlive) return;
    const now = Date.now();
    if (now - lastKeepAlivePauseDiagAt < 30000) return;
    lastKeepAlivePauseDiagAt = now;
    diag("BG_AUDIO_KEEPALIVE_PAUSED", { reason: "system_pause", branch: stateSummary() });
}

function playKeepAliveTone(reason) {
    if (!keepAliveAudio) {
        keepAliveAudio = new Audio(staticSrc(KEEPALIVE_SRC));
        keepAliveAudio.preload = "auto";
        keepAliveAudio.playsInline = true;
        keepAliveAudio.addEventListener("pause", onKeepAlivePause);
    } else if (!isToneSrc(keepAliveAudio.src)) {
        keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);
    }
    keepAliveAudio.loop = true;
    keepAliveAudio.volume = 1.0;
    if (!keepAliveAudio.paused) return;
    const p = keepAliveAudio.play();
    if (p && typeof p.then === "function") {
        p.then(() => {
            if (reason) diag("BG_AUDIO_KEEPALIVE_STARTED", { reason, outcome: "ok", branch: stateSummary() });
        }).catch((err) => {
            // Usually NotAllowedError: no tap on this page yet (e.g. opened by the QR redirect).
            const now = Date.now();
            if (now - lastStartDiagAt > 30000) {
                lastStartDiagAt = now;
                diag("BG_AUDIO_KEEPALIVE_BLOCKED", { reason, outcome: "blocked", error: err?.name || "play_failed", branch: stateSummary() });
            }
            window.dispatchEvent(new CustomEvent("df:keepalive-blocked"));
        });
    }
}

/** Start (or refresh) monitoring: tone, Media Session and wake lock, whatever the booking count. */
function startKeepAlive(reason) {
    if (!isDineFlashTableBookingPage()) return;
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
            keepAliveAudio.removeEventListener("pause", onKeepAlivePause);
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
    for (const id of [...awaitingAck.keys()]) clearAwaitingAck(id);
    if (userPaused && currentJob?.paused) {
        // Nothing will resume it: drop the held announcements.
        dropAllJobs();
    }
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
        el.loop = false; // alerts loop until finishAlert(): a standalone player must not keep going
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
    if (job && !job.cancelled) scheduleRepeat(job.bookingId);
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
        // Monitoring started while this alert played (e.g. the booking-entry announcement
        // after a page load), so startKeepAlive skipped the tone: create it now and bring
        // back the media card and its handlers. Blocked autoplay → the next tap retries.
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
    window.dispatchEvent(new CustomEvent("df:alert-idle"));
}

/** Back to the inaudible tone without pausing, so Chrome keeps media focus; failures are logged. */
function restoreKeepAliveTone() {
    if (!keepAliveAudio) return;
    refreshMediaFocus();
    setMediaSession(mediaTitle, mediaArtist);
    if (isToneSrc(keepAliveAudio.src) && !keepAliveAudio.paused) return; // already on the tone
    restoringKeepAlive = true;
    keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);
    keepAliveAudio.loop = true;
    keepAliveAudio.volume = 1.0;
    const p = keepAliveAudio.play();
    const done = () => { restoringKeepAlive = false; };
    if (p && typeof p.then === "function") {
        p.then(() => {
            done();
            try { diag("BG_AUDIO_KEEPALIVE_RESTORED", { outcome: "ok", branch: diagSafeSummary() }); } catch (_) {}
        }).catch((err) => {
            done();
            // The Web Audio tone keeps running; the next tap / visibility change retries.
            diag("BG_AUDIO_KEEPALIVE_RESTORE_FAILED", { error: err?.name || "play_failed", branch: stateSummary() });
            window.dispatchEvent(new CustomEvent("df:keepalive-blocked"));
        });
    } else {
        done();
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
 * Web Audio alert (Food Flash playReadyVoiceViaWebAudio adapted): mixes over other apps.
 * Plays the job's remaining calls of the decoded announcement WAV or, failing that, the bell.
 * Every source is kept so Pause / OK / handover can stop it.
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

/** Calling Settings: false when the outlet turned spoken announcements off (unknown → true). */
function voiceEnabledFor(pushData) {
    try {
        return CallingSettings.isVoiceEnabled(pushData) !== false;
    } catch (_) {
        return true;
    }
}

/** Existing foreground wording (utils.notifyOrderReady, Dine branches). Never when voice is off. */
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
 * calls) and counting loops via `timeupdate` (Food Flash attachLockedLoopCounter adapted).
 * Sources are tried in order: announcement WAV (bell + voice + gap), then bell, then legacy
 * bell. Resolves true once playback started. If the system pauses it before the last call,
 * the remaining calls continue through Web Audio; our own pauses (Pause, handover, OK)
 * detach first or bump the epoch, so they never trigger that.
 */
function playAlertOnElement(audioEl, epoch, sources, job) {
    return new Promise((resolve) => {
        let sourceIdx = 0;
        let lastT = 0;
        let started = false;
        let resolved = false;
        let activeAttempt = null;
        const finishPromise = (ok) => {
            if (resolved) return;
            resolved = true;
            resolve(ok);
        };
        const diagMeta = (attempt, extra = {}) => ({
            branch: attempt?.source?.label || current?.label || "unknown",
            booking_id: job.pushData?.booking_id,
            type: job.pushData?.type,
            message_id: job.pushData?.message_id,
            ...extra,
        });
        const cleanupAttempt = (attempt) => {
            if (!attempt) return;
            if (attempt.timer) {
                clearTimeout(attempt.timer);
                attempt.timer = null;
            }
            audioEl.removeEventListener?.("playing", attempt.onPlaying);
            audioEl.removeEventListener?.("stalled", attempt.onStalled);
            if (audioEl.onerror === attempt.onError) audioEl.onerror = null;
        };
        const resetTimedOutElement = () => {
            if (audioEl === keepAliveAudio) {
                if (sourceIdx >= sources.length) {
                    try {
                        audioEl.src = staticSrc(KEEPALIVE_SRC);
                        audioEl.loop = true;
                    } catch (_) {}
                }
                return;
            }
            try {
                audioEl.loop = false;
                audioEl.pause();
                audioEl.removeAttribute("src");
                audioEl.load();
            } catch (_) {}
        };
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
            // Paused by the system (e.g. another app took the media sound).
            diag("BG_AUDIO_ALERT_INTERRUPTED", { reason: `rings_done=${job.ringsDone}|src=${lastAlertSource}`, branch: stateSummary() });
            // The rest goes through Web Audio: stop watching this player and drop it if borrowed/standalone.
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
        const markStarted = (attempt, trigger) => {
            if (attempt !== activeAttempt || attempt.settled || started) {
                diag("BG_AUDIO_LATE_PLAY_IGNORED", diagMeta(attempt, {
                    reason: `trigger=${trigger}|epoch_ok=${epoch === alertEpoch ? 1 : 0}|started=${started ? 1 : 0}|settled=${attempt?.settled ? 1 : 0}`,
                }));
                if (epoch !== alertEpoch && audioEl !== keepAliveAudio) {
                    try { audioEl.pause(); } catch (_) {}
                }
                return;
            }
            if (epoch !== alertEpoch) { // paused / cancelled / handed over while starting
                attempt.settled = true;
                cleanupAttempt(attempt);
                diag("BG_AUDIO_LATE_PLAY_IGNORED", diagMeta(attempt, {
                    reason: `trigger=${trigger}|epoch_changed`,
                }));
                if (audioEl !== keepAliveAudio) {
                    try { audioEl.pause(); } catch (_) {}
                }
                finishPromise(false);
                return;
            }
            attempt.settled = true;
            cleanupAttempt(attempt);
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
            finishPromise(true);
        };
        detachAlertListeners = () => {
            if (activeAttempt) {
                activeAttempt.settled = true;
                cleanupAttempt(activeAttempt);
                activeAttempt = null;
            }
            audioEl.removeEventListener("timeupdate", onTimeUpdate);
            audioEl.removeEventListener("pause", onPause);
            finishPromise(false);
        };
        const failAttempt = (attempt, reason, err) => {
            if (attempt !== activeAttempt || attempt.settled || started) return;
            attempt.settled = true;
            cleanupAttempt(attempt);
            if (reason === "timeout") {
                diag("BG_AUDIO_SOURCE_TIMEOUT", diagMeta(attempt, {
                    reason: `timeout_ms=${PLAYBACK_START_TIMEOUT_MS}`,
                }));
                resetTimedOutElement();
            } else if (reason === "rejected") {
                diag("BG_AUDIO_SOURCE_PLAY_REJECTED", diagMeta(attempt, {
                    error: err?.name || "play_rejected",
                    reason: err?.message ? String(err.message).slice(0, 80) : "rejected",
                }));
            } else if (reason === "error") {
                diag("BG_AUDIO_SOURCE_PLAY_REJECTED", diagMeta(attempt, {
                    error: "media_error",
                    reason: "onerror",
                }));
            }
            tryNextSource(attempt.source?.label);
        };
        const tryNextSource = (prevLabel = null) => {
            if (started || resolved) return;
            if (epoch !== alertEpoch || sourceIdx >= sources.length) {
                if (activeAttempt) {
                    activeAttempt.settled = true;
                    cleanupAttempt(activeAttempt);
                    activeAttempt = null;
                }
                finishPromise(false);
                return;
            }
            current = sources[sourceIdx++];
            if (prevLabel) {
                diag("BG_AUDIO_FALLBACK_SELECTED", diagMeta(null, {
                    branch: current.label,
                    reason: `from=${prevLabel}`,
                }));
            }
            lastT = 0;
            const attempt = {
                source: current,
                settled: false,
                timer: null,
                onPlaying: () => {
                    diag("BG_AUDIO_SOURCE_PLAYING", diagMeta(attempt));
                    markStarted(attempt, "playing");
                },
                onStalled: () => {
                    if (attempt !== activeAttempt || attempt.settled || started) return;
                    diag("BG_AUDIO_SOURCE_STALLED", diagMeta(attempt));
                },
                onError: () => failAttempt(attempt, "error"),
            };
            activeAttempt = attempt;
            attempt.timer = setTimeout(() => failAttempt(attempt, "timeout"), PLAYBACK_START_TIMEOUT_MS);
            audioEl.addEventListener?.("playing", attempt.onPlaying);
            audioEl.addEventListener?.("stalled", attempt.onStalled);
            audioEl.onerror = attempt.onError;
            audioEl.onended = () => { if (epoch === alertEpoch) finishAlert(); };
            diag("BG_AUDIO_SOURCE_ATTEMPT", diagMeta(attempt, {
                reason: `idx=${sourceIdx - 1}/${sources.length}|fg=${audioEl === foregroundEl ? 1 : 0}`,
            }));
            // Swap .src directly WITHOUT pausing first so Chrome keeps the media focus.
            audioEl.src = current.src;
            audioEl.loop = true; // finishAlert() swaps back to the tone; the player never reaches `ended`
            audioEl.volume = 1.0;
            let p;
            try {
                p = audioEl.play();
            } catch (err) {
                failAttempt(attempt, "rejected", err);
                return;
            }
            if (p && typeof p.then === "function") {
                p.then(() => {
                    diag("BG_AUDIO_SOURCE_PLAY_RESOLVED", diagMeta(attempt));
                    markStarted(attempt, "play_resolved");
                }).catch((err) => {
                    failAttempt(attempt, "rejected", err);
                });
            } else {
                markStarted(attempt, "play_sync");
            }
        };
        tryNextSource();
    });
}

/**
 * One cycle (or its remainder) of a job. Foreground: recording on the borrowed foreground
 * player (background player back on the tone first), else the existing chain; speech only
 * after the recording failed. Background: recording on the keep-alive stream, else bells,
 * Web Audio. Resolves true/false once started or failed, null when superseded meanwhile.
 */
async function playJob(job) {
    alertEpoch += 1;
    const epoch = alertEpoch;
    detachAlert();
    stopWebAudioSources();
    releaseStandaloneAlertAudio();
    playingAlert = true;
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
    if (!foreground && !job.vibrated) vibrate(); // on screen the (silent) popup vibrates
    job.vibrated = true;
    if (pushData?.title) {
        const ref = String(pushData.booking_no || "").trim();
        setMediaSession(ref ? `🔔 ${pushData.title} – Booking ${ref}` : `🔔 ${pushData.title}`, mediaArtist);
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
    if (epoch !== alertEpoch) {
        if (job.cancelled) {
            diag("BG_AUDIO_ALERT_CANCELLED", {
                branch: mode,
                reason: job.cancelReason || "cancelled",
                booking_id: pushData?.booking_id,
                type: pushData?.type,
                message_id: pushData?.message_id,
            });
        }
        return null; // paused, acknowledged or handed over while starting
    }
    diag(played ? "BG_AUDIO_ALERT_STARTED" : "BG_AUDIO_ALERT_FAILED", {
        branch: mode,
        reason: `${stateSummary()}|fg=${foreground ? 1 : 0}|src=${lastAlertSource}`,
        booking_id: pushData?.booking_id,
        type: pushData?.type,
        message_id: pushData?.message_id,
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
    if (!isDineFlashTableBookingPage()) return;
    userPaused = true;
    holdCurrentJob();
    try { keepAliveAudio?.pause(); } catch (_) {}
    try { navigator.mediaSession.playbackState = "paused"; } catch (_) {}
    diag("BG_AUDIO_USER_PAUSED", { reason, branch: stateSummary() });
}

/** Play: tone back, then the held announcement (from the start of its interrupted call), then the queue. */
function resumeAnnouncements(reason) {
    if (!isDineFlashTableBookingPage()) return;
    userPaused = false;
    try { navigator.mediaSession.playbackState = "playing"; } catch (_) {}
    if (pageAway) return;
    resumeHeldAnnouncements();
    if (reason) diag("BG_AUDIO_USER_RESUMED", { reason, branch: stateSummary() });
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
    job.ringsDone = 0; // Food Flash: on screen the announcement restarts from the beginning
    job.handover = true;
    diag("BG_AUDIO_HANDOVER", { reason: "to_foreground", booking_id: job.pushData?.booking_id, branch: stateSummary() });
    startJob(job);
}

/** Page hidden during a foreground announcement: stop it, continue on the background player. */
function handToBackground(job) {
    alertEpoch += 1;
    stopJobOutput(job); // pauses the foreground player and restores its chime
    job.handover = true; // count continues; the interrupted call restarts (Food Flash _loopContinue)
    diag("BG_AUDIO_HANDOVER", { reason: "to_background", booking_id: job.pushData?.booking_id, branch: stateSummary() });
    startJob(job);
}

function onVisibilityChange() {
    if (pageAway) return;
    const visible = document.visibilityState === "visible";
    const job = playingAlert ? currentJob : null;
    if (monitoring) {
        // TEMP diag: state at the visibility change, before any handover below.
        try {
            diag("BG_AUDIO_VISIBILITY", {
                ...diagFocusBooking(),
                branch: diagSafeSummary(),
                reason: `job=${job ? job.player || "starting" : "none"}|q=${alertQueue.length}`,
            });
        } catch (_) {}
    }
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
function diagPersisted(ev) {
    try {
        return ev?.persisted ? 1 : 0;
    } catch (_) {
        return "na";
    }
}

function onPageHide(ev) {
    if (!monitoring || pageAway) return;
    // TEMP diag: state before the audio is released.
    try {
        diag("BG_AUDIO_PAGEHIDE", {
            ...diagFocusBooking(),
            branch: diagSafeSummary(),
            reason: `persisted=${diagPersisted(ev)}|alert=${playingAlert ? 1 : 0}|q=${alertQueue.length}`,
        });
    } catch (_) {}
    pageAway = true;
    holdCurrentJob();
    teardownAudio();
}

function onPageShow(ev) {
    if (!pageAway) return;
    pageAway = false;
    if (!monitoring) return;
    startKeepAlive("pageshow");
    setMediaSession(mediaTitle, mediaArtist); // card + Pause/Play handlers back (also mid-announcement)
    if (!userPaused) resumeHeldAnnouncements();
    // TEMP diag: state after the restore attempt.
    try {
        diag("BG_AUDIO_PAGESHOW", {
            ...diagFocusBooking(),
            branch: diagSafeSummary(),
            reason: `persisted=${diagPersisted(ev)}|alert=${playingAlert ? 1 : 0}|q=${alertQueue.length}`,
        });
    } catch (_) {}
}

// ── Acknowledgement (in-page OK / Snooze) ──

function bookingHasJob(id) {
    return Boolean(
        (currentJob && playingAlert && currentJob.bookingId === id) ||
        alertQueue.some((j) => j.bookingId === id)
    );
}

function clearAwaitingAck(id) {
    const entry = awaitingAck.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    awaitingAck.delete(id);
}

/**
 * Next cycle for a booking still waiting for OK / Snooze, once nothing of it is playing.
 * A policy `maxCycles` (limited mode) caps the cycles of one update, the first included.
 * Each repeat re-arms the acknowledgement with the same pushData object (alert UI
 * remind → presentAlert → awaitAcknowledgement), so the count is kept per update object:
 * a new push starts again at one, and OK / Snooze clears it.
 */
function scheduleRepeat(id) {
    const entry = id ? awaitingAck.get(id) : null;
    if (!entry || entry.timer || !monitoring || bookingHasJob(id)) return;
    const { repeatIntervalMs, maxCycles } = getAnnouncementPolicy(entry.pushData);
    const repeatsDone = repeatCycles.get(entry.pushData) || 0;
    if (Number.isFinite(maxCycles) && repeatsDone + 1 >= maxCycles) {
        diag("BG_AUDIO_REPEAT_LIMIT", { booking_id: entry.pushData?.booking_id, reason: `cycles=${repeatsDone + 1}/${maxCycles}` });
        return;
    }
    entry.timer = setTimeout(() => {
        entry.timer = null;
        if (awaitingAck.get(id) !== entry || !monitoring) return;
        repeatCycles.set(entry.pushData, repeatsDone + 1);
        diag("BG_AUDIO_REPEAT", { booking_id: entry.pushData?.booking_id, type: entry.pushData?.type, branch: stateSummary() });
        if (repeatHandler) repeatHandler(entry.pushData);
        else announce(entry.pushData);
    }, repeatIntervalMs);
}

/**
 * The in-page popup for this update is showing (or waits for the page): repeat its
 * announcement in cycles until OK / Snooze. Only updates with a recorded announcement.
 */
function awaitAcknowledgement(pushData) {
    if (!isDineFlashTableBookingPage() || !pushData) return;
    const id = normalize(pushData.booking_id);
    if (!id || !announcementKind(pushData)) return;
    clearAwaitingAck(id);
    awaitingAck.set(id, { pushData, timer: null });
    scheduleRepeat(id);
}

/** Popup could not be shown (e.g. already acknowledged): no more cycles, audio untouched. */
function dropAcknowledgement(bookingId) {
    clearAwaitingAck(normalize(bookingId));
}

/**
 * OK / Snooze for one booking: stop its current announcement, drop its queued ones and
 * its next cycle. Other bookings, the queue order and monitoring are untouched. Idempotent.
 */
function acknowledgeBooking(bookingId, reason = "ok") {
    if (!isDineFlashTableBookingPage()) return false;
    const id = normalize(bookingId);
    if (!id) return false;
    const acked = awaitingAck.get(id);
    if (acked) repeatCycles.delete(acked.pushData); // a later Snooze reminder starts a fresh count
    clearAwaitingAck(id);
    let stopped = false;
    for (let i = alertQueue.length - 1; i >= 0; i--) {
        const job = alertQueue[i];
        if (job.bookingId !== id) continue;
        alertQueue.splice(i, 1);
        job.cancelled = true;
        settleJob(job, true, true); // handled: no fallback sound / speech replay for it
        stopped = true;
    }
    const job = currentJob;
    if (job && playingAlert && job.bookingId === id) {
        job.cancelled = true;
        job.cancelReason = reason;
        settleJob(job, true, true);
        alertEpoch += 1;
        stopJobOutput(job);
        job.paused = false;
        finishAlert(); // next booking's announcement, or back to the tone
        stopped = true;
    }
    diag("BG_AUDIO_BOOKING_ACK", { reason, booking_id: bookingId, outcome: stopped ? "stopped" : "idle", branch: stateSummary() });
    return stopped;
}

// ── Public API ──

/** Called after Dine Flash starts tracking a booking (status fetch + push subscribe). */
function onBookingTracked(data, bookingId) {
    if (!isDineFlashTableBookingPage()) return;
    const id = normalize(bookingId || data?.booking_id);
    if (!id) return;
    rememberBooking(id, data, statusOf(data));
    refreshMediaFocus(id);
    startKeepAlive("booking_tracked"); // the page now monitors bookings (any number of them)
    const bookingNo = bookings.get(id).bookingNo;
    if (bookingNo && !isInactivePayload(data)) preloadBookingVoices(bookingNo, data);
}

/** Called from a user tap (readiness bar, Mini View chip): start audio while Chrome allows it. */
function startFromGesture() {
    if (!isDineFlashTableBookingPage() || !(monitoring || hasActiveBooking())) return false;
    startKeepAlive("user_tap");
    if (userPaused) resumeAnnouncements("user_tap");
    return true;
}

/**
 * Called from the existing PUSH_STATUS_UPDATE handler (after its filters pass).
 * Plays the alert through the coordinated queue (foreground/background chosen at play
 * time). Synchronously publishes `window.__dineFlashLockedAlert = { at, started, spoken }`:
 * `started` resolves once the alert is audible (false = failed → regular sound instead),
 * `spoken` once it is known whether the recorded announcement (not just a bell) was played.
 * Returns that record (or null when no page-side alert was attempted).
 */
function onPushStatusUpdate(pushData) {
    if (!isDineFlashTableBookingPage() || !pushData) return null;
    const type = normalize(pushData.type);
    const id = normalize(pushData.booking_id);
    if (id && (type === "dinestatus" || type === "thankyou")) {
        rememberBooking(id, pushData, statusOf(pushData));
        if (!playingAlert) refreshMediaFocus(id);
        if (!isInactivePayload(pushData)) preloadBookingVoices(pushData.booking_no, pushData);
    }

    let record = null;
    // Visible and hidden pushes share one queue/player (foreground mode is chosen at play time).
    if (ALERT_TYPES.has(type)) {
        const key = `${pushData.message_id || ""}:${id}:${normalize(pushData.status)}:${type}`;
        const now = Date.now();
        if (!(key === lastAlertKey && now - lastAlertAt < ALERT_DEDUPE_MS)) {
            lastAlertKey = key;
            lastAlertAt = now;
            record = enqueueAlert(pushData);
            window.__dineFlashLockedAlert = record;
        }
    }
    // A final status no longer ends monitoring: the page keeps watching for its bookings.
    return record;
}

function jobKey(data) {
    return `${normalize(data?.booking_id)}:${normalize(data?.type)}:${normalize(data?.status)}`;
}

/** Same booking update already playing or waiting in the queue. */
function isPendingFor(data) {
    const key = jobKey(data);
    return (currentJob && jobKey(currentJob.pushData) === key) || alertQueue.some((j) => jobKey(j.pushData) === key);
}

/**
 * Coordinated announcement for updates that do not come from a push: Snooze reminders,
 * repeat cycles, restored reminders after reload, booking entry (`usercheck`). Same queue
 * and player as pushes. `speechOnly`: say it with speech synthesis (popup replay after a
 * bell-only background alert) — skipped when the outlet's voice is off.
 */
function announce(pushData, opts = {}) {
    if (!isDineFlashTableBookingPage() || !pushData) return null;
    if (opts.speechOnly && !voiceEnabledFor(pushData)) return null;
    if (isPendingFor(pushData)) return null; // e.g. reminder + status check for the same update
    const record = enqueueAlert(pushData, { ...opts, replay: true }); // replay: diagnostics only
    window.__dineFlashLockedAlert = record;
    return record;
}

/** One alert at a time: a new alert waits for the current announcement instead of cutting it. */
function enqueueAlert(pushData, opts = {}) {
    let resolveStarted;
    let resolveSpoken;
    const record = {
        at: Date.now(),
        started: new Promise((r) => { resolveStarted = r; }),
        spoken: new Promise((r) => { resolveSpoken = r; }),
    };
    const job = {
        id: ++jobSeq,
        bookingId: normalize(pushData?.booking_id),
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
    if (initialized || !isDineFlashTableBookingPage()) return;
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

const DineFlashBackgroundAudioService = {
    init,
    onBookingTracked,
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
    acknowledgeBooking,
    isAwaitingAcknowledgement: (bookingId) => awaitingAck.has(normalize(bookingId)),
    setRepeatHandler: (fn) => { repeatHandler = typeof fn === "function" ? fn : null; },
    isBookingClosed,
    /** Status this page knows for the booking ("" when unknown); final statuses read "operation_closed". */
    getBookingStatus: (bookingId) => bookings.get(normalize(bookingId))?.status || "",
    getAnnouncementPolicy,
    hasActiveBooking,
    hasWaitingBooking: hasActiveBooking, // name used by backgroundAlertUiService
};

export default DineFlashBackgroundAudioService;
