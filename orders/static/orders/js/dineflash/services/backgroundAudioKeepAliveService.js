// Dine Flash ONLY — background audio keep-alive + locked-screen alert.
//
// Adapted from the Food Flash implementation (utils.js startOrderKeepAlive /
// playLockedBackgroundAlertSound). While a booking is waiting for the manager,
// an inaudible looping tone (plus a Web Audio tone) keeps Chrome treating the
// page as playing media, so it is not frozen when the PWA is backgrounded or the
// screen is locked. When a push arrives and the page is hidden, the alert bell
// is played through that same media stream.
//
// Every entry point returns early unless the page is the Dine Flash table-booking
// surface ('/dine_flash/'), so Dine Flash Buffet and other flavours are untouched.

const BASE = (typeof window !== "undefined" && window.BASE) || "/dine_flash/";
const KEEPALIVE_SRC = `${BASE}static/orders/audio/dine_flash/keepalive_tone.wav`;
const ALERT_SOURCES = [
    `${BASE}static/orders/audio/dine_flash/bell_loud.wav`,
    `${BASE}static/orders/audio/0112.mp3`,
];
const ALERT_PLAYS = 3;                 // bell is ~0.8s; ring it a few times
const ALERT_SAFETY_TIMEOUT_MS = 10000; // restore keep-alive even if `ended` never fires
const ALERT_DEDUPE_MS = 3000;
const MEDIA_ARTWORK = `${BASE}static/utils/Images/dineflash-mini-logo.webp`;

// Booking is no longer waiting on the manager → no need to keep the page awake.
const INACTIVE_STATUSES = new Set(["occupied", "booking_cancelled", "operation_closed"]);
const ALERT_TYPES = new Set(["dinestatus", "dine_manager", "manager", "thankyou"]);

let initialized = false;
let keepAliveAudio = null;
let keepAliveWanted = false;
let userPaused = false;
let playingAlert = false;
let alertSafetyTimer = null;
let screenWakeLock = null;
let audioCtx = null;
let webAudioKeepAlive = null;
let lastAlertKey = null;
let lastAlertAt = 0;
let mediaTitle = "Tracking booking";
let mediaArtist = "";
const bookingStatuses = new Map(); // booking_id -> last known status (this page load)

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

function hasWaitingBooking() {
    for (const status of bookingStatuses.values()) {
        if (!INACTIVE_STATUSES.has(status)) return true;
    }
    return false;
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

// ── Media Session ──
function setMediaSession(title, artist) {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title,
            artist: artist || window.PROJECT_DISPLAY_NAME || "Dine Flash",
            album: "Dine Flash",
            artwork: [{ src: MEDIA_ARTWORK, sizes: "192x192", type: "image/webp" }],
        });
        navigator.mediaSession.playbackState = "playing";
        navigator.mediaSession.setActionHandler("pause", () => {
            userPaused = true;
            try { keepAliveAudio?.pause(); } catch (_) {}
            try { navigator.mediaSession.playbackState = "paused"; } catch (_) {}
        });
        navigator.mediaSession.setActionHandler("play", () => {
            userPaused = false;
            if (keepAliveWanted && !playingAlert) {
                keepAliveAudio?.play().catch(() => {});
                try { navigator.mediaSession.playbackState = "playing"; } catch (_) {}
            }
        });
        navigator.mediaSession.setActionHandler("stop", () => {
            userPaused = true;
            try { keepAliveAudio?.pause(); } catch (_) {}
        });
    } catch (_) {}
}

function clearMediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = "none";
        ["pause", "play", "stop"].forEach((action) => {
            try { navigator.mediaSession.setActionHandler(action, null); } catch (_) {}
        });
    } catch (_) {}
}

// ── Wake Lock (optional; never required for audio) ──
function requestWakeLock() {
    if (!("wakeLock" in navigator) || screenWakeLock || document.visibilityState !== "visible") return;
    navigator.wakeLock.request("screen").then((lock) => {
        screenWakeLock = lock;
        lock.addEventListener?.("release", () => { screenWakeLock = null; });
    }).catch(() => {});
}

function releaseWakeLock() {
    if (!screenWakeLock) return;
    try { screenWakeLock.release(); } catch (_) {}
    screenWakeLock = null;
}

// ── Keep-alive element ──
function playKeepAliveTone() {
    if (!keepAliveAudio) {
        keepAliveAudio = new Audio(KEEPALIVE_SRC);
        keepAliveAudio.preload = "auto";
        keepAliveAudio.playsInline = true;
    } else if (!keepAliveAudio.src.includes("keepalive_tone.wav")) {
        keepAliveAudio.src = KEEPALIVE_SRC;
    }
    keepAliveAudio.loop = true;
    keepAliveAudio.volume = 1.0;
    if (keepAliveAudio.paused) keepAliveAudio.play().catch(() => {});
}

function startKeepAlive() {
    if (!isDineFlashTableBookingPage()) return;
    keepAliveWanted = true;
    startWebAudioKeepAlive();
    if (!userPaused && !playingAlert) {
        try { playKeepAliveTone(); } catch (_) {}
        setMediaSession(mediaTitle, mediaArtist);
    }
    requestWakeLock();
}

function stopKeepAlive() {
    keepAliveWanted = false;
    userPaused = false;
    if (playingAlert) return; // finishAlert() calls stopKeepAlive again once the bell ends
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

function refreshKeepAliveState() {
    if (hasWaitingBooking()) {
        startKeepAlive();
    } else if (keepAliveWanted) {
        stopKeepAlive();
    }
}

// ── Locked-screen alert ──
function finishAlert() {
    if (alertSafetyTimer) {
        clearTimeout(alertSafetyTimer);
        alertSafetyTimer = null;
    }
    if (!playingAlert) return;
    playingAlert = false;
    if (!keepAliveAudio) return;
    keepAliveAudio.onended = null;
    keepAliveAudio.onerror = null;
    if (!keepAliveWanted) {
        stopKeepAlive();
        return;
    }
    if (!userPaused) {
        // Back to the inaudible tone without pausing, so Chrome keeps media focus.
        keepAliveAudio.src = KEEPALIVE_SRC;
        keepAliveAudio.loop = true;
        keepAliveAudio.volume = 1.0;
        keepAliveAudio.play().catch(() => {});
        setMediaSession(mediaTitle, mediaArtist);
    }
}

function playAlertOnElement(audioEl) {
    return new Promise((resolve) => {
        let sourceIdx = 0;
        let playsLeft = ALERT_PLAYS;
        const tryNextSource = () => {
            if (sourceIdx >= ALERT_SOURCES.length) {
                resolve(false);
                return;
            }
            const src = ALERT_SOURCES[sourceIdx++];
            audioEl.onerror = tryNextSource;
            audioEl.onended = () => {
                playsLeft -= 1;
                if (playsLeft > 0) {
                    try { audioEl.currentTime = 0; } catch (_) {}
                    audioEl.play().catch(() => finishAlert());
                } else {
                    finishAlert();
                }
            };
            // Swap .src directly WITHOUT pausing first so Chrome keeps the media focus.
            audioEl.src = src;
            audioEl.loop = false;
            audioEl.volume = 1.0;
            const p = audioEl.play();
            if (p && typeof p.then === "function") {
                p.then(() => resolve(true)).catch(tryNextSource);
            } else {
                resolve(true);
            }
        };
        tryNextSource();
    });
}

async function playLockedAlert(pushData) {
    playingAlert = true;
    if (alertSafetyTimer) clearTimeout(alertSafetyTimer);
    alertSafetyTimer = setTimeout(finishAlert, ALERT_SAFETY_TIMEOUT_MS);
    if (pushData?.title) {
        setMediaSession(`🔔 ${pushData.title}`, mediaArtist);
    }
    // Prefer the live keep-alive element (already holds media focus while hidden).
    const usingKeepAlive = Boolean(keepAliveAudio);
    const audioEl = keepAliveAudio || new Audio();
    audioEl.playsInline = true;
    const played = await playAlertOnElement(audioEl);
    if (!played) {
        if (!usingKeepAlive) playingAlert = false;
        finishAlert();
    }
    return played;
}

// ── Public API ──

/** Called after Dine Flash starts tracking a booking (status fetch + push subscribe). */
function onBookingTracked(data, bookingId) {
    if (!isDineFlashTableBookingPage()) return;
    const id = normalize(bookingId || data?.booking_id);
    if (!id) return;
    bookingStatuses.set(id, isInactivePayload(data) ? "operation_closed" : normalize(data?.status) || "waiting");
    const bookingNo = data?.booking_no || data?.table_booking_no || "";
    mediaTitle = bookingNo ? `Booking ${bookingNo} — waiting for table` : "Tracking booking";
    mediaArtist = String(data?.alias_name || data?.name || "").trim();
    refreshKeepAliveState();
}

/**
 * Called from the existing PUSH_STATUS_UPDATE handler (after its filters pass).
 * Plays the alert through the keep-alive stream when the page is hidden.
 * Synchronously publishes `window.__dineFlashLockedAlert = { at, started }` so the
 * regular playNotificationSound() skips its sound only once this alert has started.
 */
function onPushStatusUpdate(pushData) {
    if (!isDineFlashTableBookingPage() || !pushData) return;
    const type = normalize(pushData.type);
    const id = normalize(pushData.booking_id);
    if (id && (type === "dinestatus" || type === "thankyou")) {
        bookingStatuses.set(id, isInactivePayload(pushData) ? "operation_closed" : normalize(pushData.status) || "waiting");
    }

    const hidden = document.visibilityState !== "visible";
    if (hidden && ALERT_TYPES.has(type)) {
        const key = `${pushData.message_id || ""}:${id}:${normalize(pushData.status)}:${type}`;
        const now = Date.now();
        if (!(key === lastAlertKey && now - lastAlertAt < ALERT_DEDUPE_MS)) {
            lastAlertKey = key;
            lastAlertAt = now;
            // playNotificationSound() waits on `started` and plays the regular sound
            // only if this alert failed to start.
            window.__dineFlashLockedAlert = {
                at: now,
                started: playLockedAlert(pushData).catch(() => false),
            };
        }
    }

    if (!hasWaitingBooking() && keepAliveWanted) {
        stopKeepAlive(); // deferred until the alert finishes if one is playing
    }
}

function init() {
    if (initialized || !isDineFlashTableBookingPage()) return;
    initialized = true;

    document.addEventListener("visibilitychange", () => {
        if (!keepAliveWanted) return;
        if (document.visibilityState === "visible") {
            startKeepAlive(); // re-request wake lock (released on hide) and resume tone
        } else if (!userPaused && !playingAlert && keepAliveAudio && keepAliveAudio.paused) {
            keepAliveAudio.play().catch(() => {});
        }
    });

    // Autoplay needs a user gesture; if the first start was blocked (e.g. page opened
    // from a QR redirect), retry on the next tap.
    const retryOnGesture = () => {
        if (keepAliveWanted && !userPaused && !playingAlert && (!keepAliveAudio || keepAliveAudio.paused)) {
            startKeepAlive();
        }
    };
    document.addEventListener("pointerdown", retryOnGesture, { capture: true, passive: true });
    document.addEventListener("keydown", retryOnGesture, { capture: true, passive: true });
}

const DineFlashBackgroundAudioService = {
    init,
    onBookingTracked,
    onPushStatusUpdate,
    stop: stopKeepAlive,
    isActive: () => keepAliveWanted,
};

export default DineFlashBackgroundAudioService;
