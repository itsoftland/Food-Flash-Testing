// Dine Flash ONLY — background audio keep-alive + locked-screen alert.
//
// Adapted from the Food Flash implementation (utils.js startOrderKeepAlive /
// playLockedBackgroundAlertSound / playReadyVoiceViaWebAudio). While a booking is
// waiting for the manager, an inaudible looping tone (plus a Web Audio tone) keeps
// Chrome treating the page as playing media, so it is not frozen when the PWA is
// backgrounded or the screen is locked. When a push arrives and the page is hidden,
// the alert bell is played through that same media stream (looping natively, so the
// player never stops between rings). If Android has paused our <audio> player (another
// app took the media sound) the bell is played through Web Audio instead.
//
// Every entry point returns early unless the page is the Dine Flash table-booking
// surface ('/dine_flash/'), so Dine Flash Buffet and other flavours are untouched.

const BASE = (typeof window !== "undefined" && window.BASE) || "/dine_flash/";
const KEEPALIVE_SRC = `${BASE}static/orders/audio/dine_flash/keepalive_tone.wav`;
const BELL_SRC = `${BASE}static/orders/audio/dine_flash/bell_loud.wav`;
const LEGACY_BELL_SRC = `${BASE}static/orders/audio/0112.mp3`;
const ALERT_PLAYS = 3;                 // three calls: bell + announcement (+ gap), or bell only
const ALERT_SAFETY_TIMEOUT_MS = 10000; // restore keep-alive even if `ended` never fires
const VOICE_SAFETY_TIMEOUT_MS = 60000; // until the voice WAV's real length is known
// Recorded announcement (orders/dine_flash/voice_announcement.py): one call = lead-in,
// bell, announcement, then VOICE_TAIL_MS gap; looped natively for ALERT_PLAYS calls.
const VOICE_URL = `${BASE}api/dine-voice-audio/`;
const VOICE_TAIL_MS = 900;
const VOICE_KINDS = ["table_ready", "manager_message", "cancelled", "closed"];
const VOICE_CACHE_LIMIT = 12;
const VOICE_PRELOAD_DELAY_MS = 1500;   // after the status fetch / card, as Food Flash defers voice preload
const ALERT_DEDUPE_MS = 3000;
const MEDIA_ARTWORK = `${BASE}static/utils/Images/dineflash-mini-logo.webp`;
const DIAG_URL = `${BASE}api/dine_flash_client_diag/`;

// Booking is no longer waiting on the manager → no need to keep the page awake.
const INACTIVE_STATUSES = new Set(["occupied", "booking_cancelled", "operation_closed"]);
const ALERT_TYPES = new Set(["dinestatus", "dine_manager", "manager", "thankyou"]);

let initialized = false;
let keepAliveAudio = null;
let keepAliveWanted = false;
let userPaused = false;
let playingAlert = false;
let alertSafetyTimer = null;
let alertEpoch = 0;
let screenWakeLock = null;
let audioCtx = null;
let webAudioKeepAlive = null;
let bellBuffer = null;
let bellBufferPromise = null;
let lastAlertKey = null;
let lastAlertAt = 0;
let lastStartDiagAt = 0;
let lastAlertSource = "none";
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
        `wanted=${keepAliveWanted ? 1 : 0}`,
        `user_paused=${userPaused ? 1 : 0}`,
    ].join("|");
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

// ── Recorded voice announcement (Food Flash buildVoiceAlertUrl / preloadAudioUrl adapted) ──
const voiceBlobUrls = new Map();   // voice URL -> in-memory blob: URL (plays with the screen locked)
const voicePromises = new Map();
const voiceBuffers = new Map();    // voice URL -> decoded AudioBuffer (Web Audio fallback)
const preloadedBookings = new Set();

/** Push → announcement kind (manager_booking_update payloads); null = bell only. */
function announcementKind(payload) {
    const type = normalize(payload?.type);
    const status = normalize(payload?.status);
    if (type === "thankyou" || (type === "dinestatus" && status === "operation_closed")) return "closed";
    if (type === "dinestatus") {
        if (status === "allocated" || status === "utility_transfer") return "table_ready";
        if (status === "booking_cancelled") return "cancelled";
        return null; // e.g. occupied: no announcement wording → bell only
    }
    if (type === "dine_manager" || type === "manager") return "manager_message";
    return null;
}

function voiceUrlFor(bookingNo, kind) {
    const ref = String(bookingNo ?? "").trim();
    if (!ref || !kind) return null;
    const params = new URLSearchParams({ booking_no: ref, kind, tail_ms: String(VOICE_TAIL_MS) });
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
            if (voiceBlobUrls.size > VOICE_CACHE_LIMIT) {
                const oldest = voiceBlobUrls.keys().next().value;
                if (oldest && oldest !== url) {
                    try { URL.revokeObjectURL(voiceBlobUrls.get(oldest)); } catch (_) {}
                    voiceBlobUrls.delete(oldest);
                    voiceBuffers.delete(oldest);
                }
            }
            return objUrl;
        })
        .catch(() => null)
        .finally(() => voicePromises.delete(url));
    voicePromises.set(url, p);
    return p;
}

/** Download every announcement for this booking now, so alerts work with the screen locked. */
function preloadBookingVoices(bookingNo) {
    const ref = String(bookingNo ?? "").trim();
    if (!ref || preloadedBookings.has(ref)) return;
    preloadedBookings.add(ref);
    setTimeout(() => {
        VOICE_KINDS.forEach((kind) => { void preloadVoice(voiceUrlFor(ref, kind)); });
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

/** Element sources in order: announcement (memory copy, then server), bell, legacy bell. */
function alertSources(pushData) {
    const sources = [];
    const url = voiceUrlFor(pushData?.booking_no, announcementKind(pushData));
    if (url) {
        const cached = voiceBlobUrls.get(url);
        if (cached) sources.push({ src: cached, label: "voice_cached", voice: true });
        sources.push({ src: url, label: "voice_live", voice: true });
    }
    sources.push({ src: BELL_SRC, label: "bell" }, { src: LEGACY_BELL_SRC, label: "legacy_bell" });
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
        try {
            // Chrome's automatic picture-in-picture → open the floating Mini View (miniViewService).
            navigator.mediaSession.setActionHandler("enterpictureinpicture", () => {
                window.dispatchEvent(new CustomEvent("df:auto-pip-request"));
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
function playKeepAliveTone(reason) {
    if (!keepAliveAudio) {
        keepAliveAudio = new Audio(KEEPALIVE_SRC);
        keepAliveAudio.preload = "auto";
        keepAliveAudio.playsInline = true;
    } else if (!keepAliveAudio.src.includes("keepalive_tone.wav")) {
        keepAliveAudio.src = KEEPALIVE_SRC;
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

function startKeepAlive(reason) {
    if (!isDineFlashTableBookingPage()) return;
    keepAliveWanted = true;
    startWebAudioKeepAlive();
    void preloadBellBuffer();
    if (!userPaused && !playingAlert) {
        try { playKeepAliveTone(reason); } catch (_) {}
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

function refreshKeepAliveState(reason) {
    if (hasWaitingBooking()) {
        startKeepAlive(reason);
    } else if (keepAliveWanted) {
        stopKeepAlive();
    }
}

// ── Locked-screen alert ──
let detachAlertListeners = null;

function finishAlert() {
    if (alertSafetyTimer) {
        clearTimeout(alertSafetyTimer);
        alertSafetyTimer = null;
    }
    if (detachAlertListeners) {
        detachAlertListeners();
        detachAlertListeners = null;
    }
    if (!playingAlert) return;
    playingAlert = false;
    if (!keepAliveAudio) {
        if (!keepAliveWanted) stopKeepAlive();
        return;
    }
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

/**
 * Web Audio alert (Food Flash playReadyVoiceViaWebAudio adapted): mixes over other apps.
 * Plays the decoded announcement WAV (each copy = one full call) or, failing that, the bell.
 */
async function playAlertViaWebAudio(plays, epoch, voiceUrl) {
    const ctx = getAudioCtx();
    if (!ctx) return false;
    if (ctx.state !== "running") {
        try { await ctx.resume(); } catch (_) {}
    }
    if (ctx.state !== "running") return false;
    const voiceBuffer = voiceUrl ? await decodeVoiceBuffer(voiceUrl) : null;
    const buffer = voiceBuffer || bellBuffer || (await preloadBellBuffer());
    if (!buffer || epoch !== alertEpoch) return false;
    lastAlertSource = voiceBuffer ? "web_audio_voice" : "web_audio_bell";
    try {
        const t0 = ctx.currentTime + 0.05;
        for (let i = 0; i < plays; i++) {
            const src = ctx.createBufferSource();
            src.buffer = buffer;
            src.connect(ctx.destination);
            src.start(t0 + i * buffer.duration);
        }
        const totalMs = Math.ceil(plays * buffer.duration * 1000) + 200;
        if (alertSafetyTimer) clearTimeout(alertSafetyTimer);
        alertSafetyTimer = setTimeout(finishAlert, totalMs);
        return true;
    } catch (_) {
        return false;
    }
}

function scheduleSafety(ms) {
    if (alertSafetyTimer) clearTimeout(alertSafetyTimer);
    alertSafetyTimer = setTimeout(finishAlert, ms);
}

/**
 * Plays the alert on an <audio> element, looping natively (no stop between calls) and
 * counting loops via `timeupdate` (Food Flash attachLockedLoopCounter adapted). Sources
 * are tried in order: announcement WAV (bell + voice + gap), then bell, then legacy bell.
 * Resolves true once playback started. If the system pauses it before the last call,
 * the remaining calls continue through Web Audio.
 */
function playAlertOnElement(audioEl, epoch, sources, voiceUrl) {
    return new Promise((resolve) => {
        let sourceIdx = 0;
        let ringsDone = 0;
        let lastT = 0;
        let started = false;
        const onTimeUpdate = () => {
            const t = audioEl.currentTime || 0;
            if (t + 0.3 < lastT) {
                ringsDone += 1; // wrapped around → next ring started
                if (ringsDone >= ALERT_PLAYS - 1) audioEl.loop = false; // let the last ring end
            }
            lastT = t;
        };
        const onPause = () => {
            if (!playingAlert || epoch !== alertEpoch || audioEl.ended) return;
            // Paused by the system (e.g. another app took the media sound).
            const remaining = Math.max(1, ALERT_PLAYS - ringsDone);
            diag("BG_AUDIO_ALERT_INTERRUPTED", { reason: `rings_done=${ringsDone}|src=${lastAlertSource}`, branch: stateSummary() });
            void playAlertViaWebAudio(remaining, epoch, voiceUrl).then((ok) => {
                if (!ok) finishAlert();
            });
        };
        audioEl.addEventListener("timeupdate", onTimeUpdate);
        // `pause` is only watched once the alert is playing: swapping .src fires its own events.
        let current = null;
        const markStarted = () => {
            started = true;
            lastAlertSource = current?.label || "unknown";
            // Restore the keep-alive even if `ended` never fires: all calls + a margin.
            const duration = Number(audioEl.duration);
            if (Number.isFinite(duration) && duration > 0) {
                scheduleSafety(Math.ceil(duration * ALERT_PLAYS * 1000) + 3000);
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
            if (sourceIdx >= sources.length) {
                resolve(false);
                return;
            }
            current = sources[sourceIdx++];
            lastT = 0;
            ringsDone = 0;
            audioEl.onerror = tryNextSource;
            audioEl.onended = finishAlert;
            // Swap .src directly WITHOUT pausing first so Chrome keeps the media focus.
            audioEl.src = current.src;
            audioEl.loop = ALERT_PLAYS > 1;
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

async function playLockedAlert(pushData) {
    alertEpoch += 1;
    const epoch = alertEpoch;
    if (detachAlertListeners) {
        detachAlertListeners();
        detachAlertListeners = null;
    }
    playingAlert = true;
    lastAlertSource = "none";
    const { sources, voiceUrl } = alertSources(pushData);
    scheduleSafety(voiceUrl ? VOICE_SAFETY_TIMEOUT_MS : ALERT_SAFETY_TIMEOUT_MS);
    vibrate();
    if (pushData?.title) {
        setMediaSession(`🔔 ${pushData.title}`, mediaArtist);
    }

    // Android paused our keep-alive player (music/video app holds the media sound):
    // play through Web Audio, which is mixed instead of competing for that focus.
    const mediaFocusLost = Boolean(keepAliveWanted && keepAliveAudio && keepAliveAudio.paused && !userPaused);
    let mode = "none";
    let played = false;
    if (mediaFocusLost) {
        played = await playAlertViaWebAudio(ALERT_PLAYS, epoch, voiceUrl);
        if (played) mode = "web_audio_focus_lost";
    }
    if (!played) {
        // Prefer the live keep-alive element (already holds media focus while hidden).
        const audioEl = keepAliveAudio || new Audio();
        audioEl.playsInline = true;
        played = await playAlertOnElement(audioEl, epoch, sources, voiceUrl);
        if (played) mode = keepAliveAudio ? "keepalive_element" : "standalone_element";
    }
    if (!played) {
        played = await playAlertViaWebAudio(ALERT_PLAYS, epoch, voiceUrl);
        if (played) mode = "web_audio_fallback";
    }
    diag(played ? "BG_AUDIO_ALERT_STARTED" : "BG_AUDIO_ALERT_FAILED", {
        branch: mode,
        reason: `${stateSummary()}|src=${lastAlertSource}`,
        booking_id: pushData?.booking_id,
        type: pushData?.type,
        message_id: pushData?.message_id,
    });
    if (!played) finishAlert();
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
    refreshKeepAliveState("booking_tracked");
    if (bookingNo && !isInactivePayload(data)) preloadBookingVoices(bookingNo);
}

/** Called from a user tap (readiness bar, Mini View chip): start audio while Chrome allows it. */
function startFromGesture() {
    if (!isDineFlashTableBookingPage() || !hasWaitingBooking()) return false;
    userPaused = false;
    startKeepAlive("user_tap");
    return true;
}

/**
 * Called from the existing PUSH_STATUS_UPDATE handler (after its filters pass).
 * Plays the alert through the keep-alive stream when the page is hidden.
 * Synchronously publishes `window.__dineFlashLockedAlert = { at, started }` so the
 * regular playNotificationSound() skips its sound only once this alert has started.
 * Returns that record (or null when no page-side alert was attempted).
 */
function onPushStatusUpdate(pushData) {
    if (!isDineFlashTableBookingPage() || !pushData) return null;
    const type = normalize(pushData.type);
    const id = normalize(pushData.booking_id);
    if (id && (type === "dinestatus" || type === "thankyou")) {
        bookingStatuses.set(id, isInactivePayload(pushData) ? "operation_closed" : normalize(pushData.status) || "waiting");
    }

    let record = null;
    const hidden = document.visibilityState !== "visible";
    if (hidden && ALERT_TYPES.has(type)) {
        const key = `${pushData.message_id || ""}:${id}:${normalize(pushData.status)}:${type}`;
        const now = Date.now();
        if (!(key === lastAlertKey && now - lastAlertAt < ALERT_DEDUPE_MS)) {
            lastAlertKey = key;
            lastAlertAt = now;
            // playNotificationSound() waits on `started` and plays the regular sound
            // only if this alert failed to start.
            record = {
                at: now,
                started: playLockedAlert(pushData).catch(() => false),
            };
            window.__dineFlashLockedAlert = record;
        }
    }

    if (!hasWaitingBooking() && keepAliveWanted) {
        stopKeepAlive(); // deferred until the alert finishes if one is playing
    }
    return record;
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
        if (keepAliveWanted && !userPaused && !playingAlert && (!keepAliveAudio || keepAliveAudio.paused || audioCtx?.state !== "running")) {
            startKeepAlive("tap_retry");
        }
    };
    document.addEventListener("pointerdown", retryOnGesture, { capture: true, passive: true });
    document.addEventListener("keydown", retryOnGesture, { capture: true, passive: true });
}

const DineFlashBackgroundAudioService = {
    init,
    onBookingTracked,
    onPushStatusUpdate,
    startFromGesture,
    stop: stopKeepAlive,
    isActive: () => keepAliveWanted,
    isPlaying: () => Boolean(keepAliveAudio && !keepAliveAudio.paused),
    hasWaitingBooking,
};

export default DineFlashBackgroundAudioService;
