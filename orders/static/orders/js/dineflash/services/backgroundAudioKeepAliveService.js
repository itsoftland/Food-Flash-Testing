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
const VOICE_KINDS = ["table_ready", "manager_message", "cancelled", "closed", "occupied"];
const VOICE_CACHE_LIMIT = 15;          // 5 announcements × 3 bookings
const VOICE_PRELOAD_DELAY_MS = 1500;   // after the status fetch / card, as Food Flash defers voice preload
const ALERT_DEDUPE_MS = 3000;
const ALERT_QUEUE_LIMIT = 4;           // alerts arriving while one plays wait their turn
const FINISH_MARGIN_S = 0.12;          // end the last call inside its trailing silence (never `ended`)
const MEDIA_ARTWORK = `${BASE}static/utils/Images/dineflash-mini-logo.webp`;
const DIAG_URL = `${BASE}api/dine_flash_client_diag/`;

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
let lastKeepAlivePauseDiagAt = 0;
let restoringKeepAlive = false;
let mediaTitle = "Tracking booking";
let mediaArtist = "";
let focusBookingId = null;              // booking shown on the media card
const bookings = new Map();             // booking_id -> { status, bookingNo, outlet } (this page load)
const alertQueue = [];                  // [{ pushData, opts, resolveStarted, resolveSpoken }]
let currentJob = null;                  // alert job playing now (null when idle)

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
    if (!info) return;
    const stateText = MEDIA_STATE_TEXT[info.status] || "live booking";
    mediaTitle = info.bookingNo ? `Booking ${info.bookingNo} – ${stateText}` : "Tracking booking";
    if (info.outlet) mediaArtist = info.outlet;
    if (keepAliveWanted && !playingAlert && !userPaused) setMediaSession(mediaTitle, mediaArtist);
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
function preloadBookingVoices(bookingNo) {
    const ref = String(bookingNo ?? "").trim();
    if (!ref || preloadScheduled.has(ref)) return;
    // Re-download whatever is missing (first visit, or evicted from the memory cache).
    const urls = VOICE_KINDS.map((kind) => voiceUrlFor(ref, kind));
    if (urls.every((u) => voiceBlobUrls.has(u) || voicePromises.has(u))) return;
    preloadScheduled.add(ref);
    setTimeout(() => {
        preloadScheduled.delete(ref);
        urls.forEach((u) => { void preloadVoice(u); });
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
    const url = voiceUrlFor(pushData?.booking_no, announcementKind(pushData));
    if (url) {
        const cached = voiceBlobUrls.get(url);
        if (cached) sources.push({ src: cached, label: "voice_cached", voice: true });
        sources.push({ src: url, label: "voice_live", voice: true });
    }
    if (!voiceOnly) {
        sources.push({ src: BELL_SRC, label: "bell" }, { src: LEGACY_BELL_SRC, label: "legacy_bell" });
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
function onKeepAlivePause() {
    // Android / another app paused the keep-alive between alerts: log it (alerts then use Web Audio).
    if (!keepAliveWanted || userPaused || playingAlert || restoringKeepAlive) return;
    const now = Date.now();
    if (now - lastKeepAlivePauseDiagAt < 30000) return;
    lastKeepAlivePauseDiagAt = now;
    diag("BG_AUDIO_KEEPALIVE_PAUSED", { reason: "system_pause", branch: stateSummary() });
}

function playKeepAliveTone(reason) {
    if (!keepAliveAudio) {
        keepAliveAudio = new Audio(KEEPALIVE_SRC);
        keepAliveAudio.preload = "auto";
        keepAliveAudio.playsInline = true;
        keepAliveAudio.addEventListener("pause", onKeepAlivePause);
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
    // Final announcement(s) first: finishAlert() calls stopKeepAlive again once the queue is empty.
    if (playingAlert || alertQueue.length) return;
    releaseStandaloneAlertAudio();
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

function refreshKeepAliveState(reason) {
    if (hasActiveBooking()) {
        startKeepAlive(reason);
    } else if (keepAliveWanted) {
        stopKeepAlive();
    }
}

// ── Locked-screen alert ──
let detachAlertListeners = null;
let standaloneAlertAudio = null; // player created for an alert when no keep-alive player exists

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

function finishAlert() {
    if (alertSafetyTimer) {
        clearTimeout(alertSafetyTimer);
        alertSafetyTimer = null;
    }
    if (detachAlertListeners) {
        detachAlertListeners();
        detachAlertListeners = null;
    }
    releaseStandaloneAlertAudio();
    if (!playingAlert) return;
    playingAlert = false;
    if (keepAliveAudio) {
        keepAliveAudio.onended = null;
        keepAliveAudio.onerror = null;
    }
    // Next queued alert plays straight away on the same player (no stop in between).
    if (alertQueue.length) {
        runAlert(alertQueue.shift());
        return;
    }
    currentJob = null;
    if (!keepAliveWanted) {
        stopKeepAlive(); // booking finished: cleanup only after its final announcement
    } else if (keepAliveAudio && !userPaused) {
        restoreKeepAliveTone();
    }
    window.dispatchEvent(new CustomEvent("df:alert-idle"));
}

/** Back to the inaudible tone without pausing, so Chrome keeps media focus; failures are logged. */
function restoreKeepAliveTone() {
    restoringKeepAlive = true;
    keepAliveAudio.src = KEEPALIVE_SRC;
    keepAliveAudio.loop = true;
    keepAliveAudio.volume = 1.0;
    refreshMediaFocus();
    setMediaSession(mediaTitle, mediaArtist);
    const p = keepAliveAudio.play();
    const done = () => { restoringKeepAlive = false; };
    if (p && typeof p.then === "function") {
        p.then(done).catch((err) => {
            done();
            // The Web Audio tone keeps running; the next tap / visibility change retries.
            diag("BG_AUDIO_KEEPALIVE_RESTORE_FAILED", { error: err?.name || "play_failed", branch: stateSummary() });
            window.dispatchEvent(new CustomEvent("df:keepalive-blocked"));
        });
    } else {
        done();
    }
}

/**
 * Web Audio alert (Food Flash playReadyVoiceViaWebAudio adapted): mixes over other apps.
 * Plays the decoded announcement WAV (each copy = one full call) or, failing that, the bell.
 */
async function playAlertViaWebAudio(plays, epoch, voiceUrl, { voiceOnly = false } = {}) {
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

/** Existing foreground wording (utils.notifyOrderReady, Dine branches). */
function speakFallback(pushData) {
    try {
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
            if (!playingAlert || epoch !== alertEpoch) return;
            const t = audioEl.currentTime || 0;
            if (t + 0.3 < lastT) {
                ringsDone += 1; // wrapped around → next call started
                if (ringsDone >= ALERT_PLAYS) {
                    // Inside the next call's silent lead-in: back to the tone, player never stops.
                    finishAlert();
                    return;
                }
            } else if (ringsDone >= ALERT_PLAYS - 1) {
                const d = Number(audioEl.duration);
                if (Number.isFinite(d) && d > 0 && t >= d - FINISH_MARGIN_S) {
                    finishAlert(); // last call reached its trailing silence
                    return;
                }
            }
            lastT = t;
        };
        const onPause = () => {
            if (!playingAlert || epoch !== alertEpoch || audioEl.ended) return;
            // Paused by the system (e.g. another app took the media sound).
            const remaining = Math.max(1, ALERT_PLAYS - ringsDone);
            diag("BG_AUDIO_ALERT_INTERRUPTED", { reason: `rings_done=${ringsDone}|src=${lastAlertSource}`, branch: stateSummary() });
            // The rest goes through Web Audio: stop watching this player and drop it if standalone.
            if (detachAlertListeners) {
                detachAlertListeners();
                detachAlertListeners = null;
            }
            if (audioEl === standaloneAlertAudio) releaseStandaloneAlertAudio();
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

async function playLockedAlert(pushData, opts = {}) {
    alertEpoch += 1;
    const epoch = alertEpoch;
    if (detachAlertListeners) {
        detachAlertListeners();
        detachAlertListeners = null;
    }
    playingAlert = true;
    lastAlertSource = "none";
    // Decided when the alert actually starts (a queued alert may wait across a visibility change).
    // Foreground: recording, else speech — never a bell/chime. Background: recording, else bells.
    const foreground = document.visibilityState === "visible";
    const { sources, voiceUrl } = opts.speechOnly
        ? { sources: [], voiceUrl: null }
        : alertSources(pushData, { voiceOnly: foreground });
    scheduleSafety(voiceUrl ? VOICE_SAFETY_TIMEOUT_MS : ALERT_SAFETY_TIMEOUT_MS);
    if (!foreground) vibrate(); // on screen the (silent) popup vibrates
    if (pushData?.title) {
        const ref = String(pushData.booking_no || "").trim();
        setMediaSession(ref ? `🔔 ${pushData.title} – Booking ${ref}` : `🔔 ${pushData.title}`, mediaArtist);
    }

    // Android paused our keep-alive player (music/video app holds the media sound):
    // play through Web Audio, which is mixed instead of competing for that focus.
    const mediaFocusLost = Boolean(keepAliveWanted && keepAliveAudio && keepAliveAudio.paused && !userPaused);
    let mode = "none";
    let played = false;
    if (mediaFocusLost && sources.length) {
        played = await playAlertViaWebAudio(ALERT_PLAYS, epoch, voiceUrl, { voiceOnly: foreground });
        if (played) mode = "web_audio_focus_lost";
    }
    if (!played && sources.length) {
        // Prefer the live keep-alive element (already holds media focus while hidden).
        const standalone = !keepAliveAudio;
        const audioEl = keepAliveAudio || new Audio();
        audioEl.playsInline = true;
        if (standalone) standaloneAlertAudio = audioEl;
        played = await playAlertOnElement(audioEl, epoch, sources, voiceUrl);
        if (played) {
            mode = standalone ? "standalone_element" : "keepalive_element";
        } else if (standalone) {
            releaseStandaloneAlertAudio(); // every source failed: nothing left on it
        }
    }
    if (!played && (voiceUrl || !foreground) && !opts.speechOnly) {
        played = await playAlertViaWebAudio(ALERT_PLAYS, epoch, voiceUrl, { voiceOnly: foreground });
        if (played) mode = "web_audio_fallback";
    }
    if (!played && foreground && epoch === alertEpoch) {
        // Recording unavailable or failed for sure: speak it, and hold the queue until speech ends.
        if (speakFallback(pushData)) {
            played = true;
            mode = "tts_fallback";
            lastAlertSource = "tts";
            scheduleSafety(TTS_MAX_MS + 2000);
            void waitForSpeechEnd().then(() => {
                if (epoch === alertEpoch && playingAlert) finishAlert();
            });
        }
    }
    diag(played ? "BG_AUDIO_ALERT_STARTED" : "BG_AUDIO_ALERT_FAILED", {
        branch: mode,
        reason: `${stateSummary()}|fg=${foreground ? 1 : 0}|src=${lastAlertSource}`,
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
    rememberBooking(id, data, statusOf(data));
    refreshMediaFocus(id);
    refreshKeepAliveState("booking_tracked");
    const bookingNo = bookings.get(id).bookingNo;
    if (bookingNo && !isInactivePayload(data)) preloadBookingVoices(bookingNo);
}

/** Called from a user tap (readiness bar, Mini View chip): start audio while Chrome allows it. */
function startFromGesture() {
    if (!isDineFlashTableBookingPage() || !hasActiveBooking()) return false;
    userPaused = false;
    startKeepAlive("user_tap");
    return true;
}

/**
 * Called from the existing PUSH_STATUS_UPDATE handler (after its filters pass).
 * Plays the alert through the keep-alive stream when the page is hidden (queued behind
 * an alert that is still playing). Synchronously publishes
 * `window.__dineFlashLockedAlert = { at, started, spoken }`: `started` resolves once the
 * alert is audible (false = failed → regular sound instead), `spoken` once it is known
 * whether the recorded announcement (not just a bell) was played.
 * Returns that record (or null when no page-side alert was attempted).
 */
function onPushStatusUpdate(pushData) {
    if (!isDineFlashTableBookingPage() || !pushData) return null;
    const type = normalize(pushData.type);
    const id = normalize(pushData.booking_id);
    if (id && (type === "dinestatus" || type === "thankyou")) {
        rememberBooking(id, pushData, statusOf(pushData));
        if (!playingAlert) refreshMediaFocus(id);
        if (!isInactivePayload(pushData)) preloadBookingVoices(pushData.booking_no);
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

    if (!hasActiveBooking() && keepAliveWanted) {
        stopKeepAlive(); // deferred until the final announcement (and any queued one) has played
    }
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
 * restored reminders after reload, booking entry (`usercheck`). Same queue and player as pushes.
 * `speechOnly`: say it with speech synthesis (popup replay after a bell-only background alert).
 */
function announce(pushData, opts = {}) {
    if (!isDineFlashTableBookingPage() || !pushData) return null;
    if (isPendingFor(pushData)) return null; // e.g. reminder + status check for the same update
    const record = enqueueAlert(pushData, opts);
    window.__dineFlashLockedAlert = record;
    return record;
}

function runAlert(job) {
    currentJob = job;
    playLockedAlert(job.pushData, job.opts)
        .then((played) => {
            // `spoken`: the update was said aloud (recording or speech), not just a bell.
            job.resolveSpoken(Boolean(played && (VOICE_SOURCE_LABELS.has(lastAlertSource) || lastAlertSource === "tts")));
            job.resolveStarted(Boolean(played));
        })
        .catch(() => {
            job.resolveSpoken(false);
            job.resolveStarted(false);
        });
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
    const job = { pushData, opts, resolveStarted, resolveSpoken };
    if (playingAlert) {
        if (alertQueue.length >= ALERT_QUEUE_LIMIT) {
            // Oldest waiting alert is superseded: no extra fallback sound for it.
            const dropped = alertQueue.shift();
            dropped.resolveSpoken(false);
            dropped.resolveStarted(true);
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

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible" && playingAlert && lastAlertSource === "tts") {
            cancelSpeech(); // speech is foreground-only; the next queued alert plays as a recording
            finishAlert();
        }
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
    isAlertPlaying: () => playingAlert || alertQueue.length > 0,
    announce,
    hasActiveBooking,
    hasWaitingBooking: hasActiveBooking, // name used by backgroundAlertUiService
};

export default DineFlashBackgroundAudioService;
