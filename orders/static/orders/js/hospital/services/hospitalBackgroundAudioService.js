// Hospital Flash ONLY — background audio keep-alive, server-made announcements and handover.
//
// The Hospital port of the Buffet service (buffet/services/buffetBackgroundAudioService.js),
// itself the Buffet port of the Dine Flash service (dineflash/services/backgroundAudioKeepAliveService.js,
// adapted from Food Flash utils.js startOrderKeepAlive / playLockedBackgroundAlertSound).
// While the page tracks a patient's department visits, an inaudible looping tone (plus a 20 Hz
// Web Audio tone) keeps Chrome treating the page as playing media, so it is not frozen when
// the PWA is backgrounded or the screen is locked.
//
// Two players, as in Dine Flash / Buffet:
//   • keepAliveAudio — the tone, and background announcements (its .src is swapped to the
//     recording without pausing, so the player never loses the media focus);
//   • utils' unlockedNotificationAudio (borrowed through AppUtils.acquireNotificationPlayer)
//     — foreground announcements.
// Page shown during a background announcement → the background player goes back to the tone
// and the announcement restarts on the foreground player. Page hidden during a foreground
// announcement → it continues on the background player. One announcement plays at a time
// (queue). If Android has paused our <audio> player (another app took the media sound) the
// announcement is played through Web Audio instead.
//
// Hospital adaptations (everything else follows Buffet):
//   • an alert belongs to one department visit: vendor_id + booking_id + department
//     (never token_no);
//   • announcements come from api/hospital-voice-audio/ — the server speaks the exact sentence
//     of utils.js buildHospitalFlashSpokenMessage (configured templates included) — and
//     policies from the Hospital Voice Calling Settings (hospitalCallingSettingsAdapter.js);
//   • only "called" repeats: a cycle of `plays` calls every `repeatIntervalMs` until OK /
//     Snooze. Every other update (waiting, almost your turn, completed, cancelled, staff
//     message) is announced once, as the page did before;
//   • registration snapshots (hospitalstatus with departments[]) never alert (card only);
//   • a repeated push for an update already announced (same visit, type, status) stays silent,
//     also across reloads (persistent duplicate suppression);
//   • Mini View (hospitalAlertUiService.js): the media card's `enterpictureinpicture` action
//     (Chrome automatic picture-in-picture) is passed on as `hospital:auto-pip-request`.
//
// Every entry point returns early unless the page is the Hospital Flash surface
// ('/hospital_flash/'), so every other flavour is untouched.

import CallingSettings from "./hospitalCallingSettingsAdapter.js?v=20261225_1";
import { hospitalFlashClientDiag } from "../hospitalFlashDiag.js";

const BASE = (typeof window !== "undefined" && window.BASE) || "/hospital_flash/";
// Flavour-neutral tones shipped with Dine Flash (served from this deployment's static root).
const KEEPALIVE_SRC = `${BASE}static/orders/audio/dine_flash/keepalive_tone.wav`;
const BELL_SRC = `${BASE}static/orders/audio/dine_flash/bell_loud.wav`;
const LEGACY_BELL_SRC = `${BASE}static/orders/audio/0112.mp3`;
// Tone and bell are played from in-memory blob: copies once downloaded (Food Flash
// preloadedAudioBlobUrls), so going back to the tone after an announcement never needs the
// network (Android restricts it while the phone dozes). Until then the URL is used; the
// service worker serves these files cache-first.
const STATIC_AUDIO_SRCS = [KEEPALIVE_SRC, BELL_SRC];

// Announcement policy (Dine Flash ANNOUNCEMENT_POLICY): the policy of outlets without Voice
// Calling Settings; configured outlets get theirs from the settings adapter. Applies to
// "called"; every other kind plays one call and never repeats.
const ANNOUNCEMENT_POLICY = Object.freeze({
    plays: 3,                 // calls per cycle: bell + announcement (+ gap), or bell only
    tailMs: 900,              // gap after each call, built into the recording (tail_ms)
    repeatIntervalMs: 60000,  // next cycle until OK / Snooze
    // maxCycles (settings only): cycles per update incl. the first; absent = until OK / Snooze
});
const SINGLE_CALL_POLICY = Object.freeze({ plays: 1, tailMs: ANNOUNCEMENT_POLICY.tailMs, repeatIntervalMs: 60000, maxCycles: 1 });
const REPEATING_KINDS = new Set(["called"]);

function getAnnouncementPolicy(pushData) {
    let policy = ANNOUNCEMENT_POLICY;
    try {
        policy = CallingSettings.policyFor(pushData, ANNOUNCEMENT_POLICY) || ANNOUNCEMENT_POLICY;
    } catch (_) {}
    if (REPEATING_KINDS.has(announcementKind(pushData))) return policy;
    return Object.freeze({ ...SINGLE_CALL_POLICY, tailMs: policy.tailMs });
}

const ALERT_SAFETY_TIMEOUT_MS = 10000; // restore keep-alive even if `ended` never fires
const VOICE_SAFETY_TIMEOUT_MS = 60000; // until the voice WAV's real length is known
const PLAYBACK_START_TIMEOUT_MS = 3500; // per-source play() start timeout before the next source (Dine Flash)
// Server-made announcement (orders/hospital/voice_announcement.py): one call = lead-in, bell,
// sentence, then tail gap; looped natively for the cycle's calls.
const VOICE_URL = `${BASE}api/hospital-voice-audio/`;
const VOICE_TAIL_MS = ANNOUNCEMENT_POLICY.tailMs;
// Every announcement a visit can still get is downloaded while the page runs (the server
// synthesizes each once), as Dine Flash / Buffet preload all their kinds: a hidden page must
// never fetch a recording live. Production 2026-12-28: "cancelled" was fetched live after the
// push, missed the 3.5 s start timeout and the patient heard the bell instead of the voice.
const PRELOAD_KINDS = ["called", "pre_announcement", "completed", "cancelled", "manager_message"];
const VOICE_CACHE_LIMIT = 40;          // 5 kinds × 8 department visits
const VOICE_PRELOAD_DELAY_MS = 1500;   // after the status fetch, as Dine Flash defers voice preload
const ALERT_DEDUPE_MS = 3000;
const ALERT_QUEUE_LIMIT = 4;           // alerts arriving while one plays wait their turn
const FINISH_MARGIN_S = 0.12;          // end the last call inside its trailing silence
const FOREGROUND_OWNER = "hospital_announcement";
const MONITORING_TITLE = "Monitoring your tokens";
// Persistent duplicate suppression (pushes already announced on this device).
const HANDLED_STORAGE_KEY = "hospital_flash:announcedAlerts:v1";
const HANDLED_TTL_MS = 12 * 60 * 60 * 1000;
const HANDLED_LIMIT = 200;

// Push types (and the check_status response) that alert the patient on Hospital Flash.
const STATUS_TYPE = "hospitalstatus";
const MANAGER_TYPE = "hospital_manager";
const PRE_ANNOUNCEMENT_TYPE = "hospital_pre_announcement";
const ALERT_TYPES = new Set([STATUS_TYPE, MANAGER_TYPE, PRE_ANNOUNCEMENT_TYPE]);
// Final visit states (the department visit ends here).
const INACTIVE_STATUSES = new Set(["completed", "cancelled"]);
const STATUS_KINDS = {
    registered: "waiting",
    waiting: "waiting",
    called: "called",
    completed: "completed",
    cancelled: "cancelled",
};
const MEDIA_STATE_TEXT = {
    registered: "waiting",
    waiting: "waiting",
    called: "now being called",
};
const VOICE_SOURCE_LABELS = new Set(["voice_cached", "voice_live", "web_audio_voice"]);
// Foreground speech-synthesis fallback (only after the recording failed or does not exist).
const TTS_START_WAIT_MS = 1500;
const TTS_MAX_MS = 30000;
const TTS_POLL_MS = 250;

let initialized = false;
let keepAliveAudio = null;
let monitoring = false;                 // page is monitoring visits (any number, including none)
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
let mediaArtwork = "";
let focusAlertKey = null;               // visit shown on the media card
const visits = new Map();               // alertKey -> { status, bookingId, bookingNo, department, outlet, vendorId }
const alertQueue = [];                  // jobs waiting their turn
let currentJob = null;                  // job playing now (null when idle)
let jobSeq = 0;
let foregroundEl = null;                // unlockedNotificationAudio while borrowed
const webAudioSources = new Set();      // AudioBufferSourceNodes of the current Web Audio alert
let webAudioRun = null;                 // { job, t0, duration, base } for counting finished calls
const awaitingAck = new Map();          // alertKey -> { pushData, timer } until OK / Snooze
const repeatCycles = new WeakMap();     // pushData -> repeat cycles already started (Voice Calling Settings)
let repeatHandler = null;               // (pushData) => re-present popup + announce (alert UI)

function isHospitalPage() {
    return (
        typeof window !== "undefined" &&
        typeof window.BASE === "string" &&
        window.BASE.includes("/hospital_flash/")
    );
}

function normalize(value) {
    return value === null || value === undefined ? "" : String(value).trim().toLowerCase();
}

function digits(value) {
    const text = String(value ?? "").trim();
    return /^\d{1,12}$/.test(text) ? text : "";
}

/** utils.js hospitalSpeechValue: "" for undefined / null / placeholder values. */
function speechValue(value) {
    if (value === null || value === undefined) return "";
    const text = String(value).trim();
    const lower = text.toLowerCase();
    if (!text || lower === "undefined" || lower === "null" || lower === "n/a" || text === "-" || text === "--") return "";
    return text;
}

function departmentOf(data) {
    return speechValue(data?.department_name) || speechValue(data?.utility_name);
}

function vendorIdOf(data) {
    let vendor = digits(data?.vendor_id);
    if (!vendor) {
        try { vendor = digits(CallingSettings.vendorIdOf(data)); } catch (_) {}
    }
    return vendor;
}

/** Registration snapshot (all departments of a batch): card only, never an alert. */
function isBatchPayload(data) {
    return Array.isArray(data?.departments) && data.departments.length > 0;
}

/**
 * Alert identity: outlet + booking_id (one department visit) + department ("" when the update
 * names no single visit, e.g. a registration snapshot). Never the token number.
 */
function alertKeyOf(data) {
    if (!data || typeof data !== "object" || isBatchPayload(data)) return "";
    const bookingId = digits(data.booking_id);
    if (!bookingId) return "";
    return `${vendorIdOf(data)}:${bookingId}:${normalize(departmentOf(data))}`;
}

function hasActiveVisit() {
    for (const info of visits.values()) {
        if (!INACTIVE_STATUSES.has(info.status)) return true;
    }
    return false;
}

/** Keys of the visits on this page that have not ended (oldest first; read-only). */
function activeVisitKeys() {
    const keys = [];
    for (const [key, info] of visits) {
        if (!INACTIVE_STATUSES.has(info.status)) keys.push(key);
    }
    return keys;
}

/** Read-only copy of a visit known on this page, or null. */
function getVisitState(dataOrKey) {
    const key = typeof dataOrKey === "string" ? dataOrKey : alertKeyOf(dataOrKey);
    const info = key ? visits.get(key) : null;
    return info ? { key, ...info, active: !INACTIVE_STATUSES.has(info.status) } : null;
}

/** Visit known on this page and ended. Unknown visits are not "closed". */
function isVisitClosed(dataOrKey) {
    const key = typeof dataOrKey === "string" ? dataOrKey : alertKeyOf(dataOrKey);
    const info = visits.get(key);
    return Boolean(info && INACTIVE_STATUSES.has(info.status));
}

/** The update ends its department visit (completed / cancelled status). */
function isFinalPayload(data) {
    return normalize(data?.type) === STATUS_TYPE && !isBatchPayload(data) && INACTIVE_STATUSES.has(normalize(data?.status));
}

function rememberVisit(key, data, statusOverride) {
    const prev = visits.get(key) || {};
    let status = prev.status || "waiting";
    const type = normalize(data?.type);
    const incoming = normalize(statusOverride ?? data?.status);
    // Only status updates (and the status check) change the visit status; a pre-announcement
    // carries "waiting", a staff message carries chat text in `status`.
    if ((type === STATUS_TYPE || statusOverride !== undefined) && STATUS_KINDS[incoming]) status = incoming;
    visits.set(key, {
        status,
        bookingId: digits(data?.booking_id) || prev.bookingId || "",
        bookingNo: speechValue(data?.booking_no) || prev.bookingNo || speechValue(data?.token_no) || "",
        department: departmentOf(data) || prev.department || "",
        outlet: String(data?.alias_name || data?.name || prev.outlet || "").trim(),
        vendorId: vendorIdOf(data) || prev.vendorId || "",
    });
    if (!mediaArtwork && typeof data?.logo_url === "string" && data.logo_url) mediaArtwork = data.logo_url.replace(/ /g, "%20");
}

/** Media card follows the visit that changed last; an ended visit hands over to another active one. */
function refreshMediaFocus(preferredKey) {
    const active = (key) => key && visits.has(key) && !INACTIVE_STATUSES.has(visits.get(key).status);
    if (active(preferredKey)) {
        focusAlertKey = preferredKey;
    } else if (!active(focusAlertKey)) {
        focusAlertKey = null;
        for (const key of visits.keys()) {
            if (active(key)) focusAlertKey = key; // last active wins
        }
    }
    const info = focusAlertKey ? visits.get(focusAlertKey) : null;
    if (info) {
        const stateText = MEDIA_STATE_TEXT[info.status] || "live token";
        const dept = info.department ? ` (${info.department})` : "";
        mediaTitle = info.bookingNo ? `Token ${info.bookingNo}${dept} – ${stateText}` : "Tracking your token";
        if (info.outlet) mediaArtist = info.outlet;
    } else {
        mediaTitle = MONITORING_TITLE; // no active visit right now: monitoring continues
    }
    if (monitoring && !pageAway && !playingAlert && !userPaused) setMediaSession(mediaTitle, mediaArtist);
}

// Device diagnostics → existing /api/hospital_flash_client_diag/ (logging only, fire-and-forget).
function diag(step, fields = {}) {
    try {
        hospitalFlashClientDiag(step, {
            source: "hospital_audio",
            project: "hospital_flash",
            visibility_state: typeof document !== "undefined" ? document.visibilityState : "",
            ...fields,
        });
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

/** Vendor's vibration pattern when the update carries it, else the strong alert. */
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

// ── Persistent duplicate suppression ──
function handledKeyOf(data, key) {
    const type = normalize(data?.type);
    if (!key) return "";
    if (type === MANAGER_TYPE) {
        const mid = String(data?.message_id ?? "").trim();
        return mid ? `${key}|${type}|${mid}` : ""; // without a message id only the short window applies
    }
    if (type === PRE_ANNOUNCEMENT_TYPE) return `${key}|${type}|${String(data?.distance_from_called ?? "")}`;
    if (type === STATUS_TYPE) return `${key}|${type}|${normalize(data?.status)}`;
    return "";
}

function readHandled() {
    try {
        const raw = localStorage.getItem(HANDLED_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
        return {};
    }
}

function wasHandled(handledKey) {
    if (!handledKey) return false;
    const at = Number(readHandled()[handledKey] || 0);
    return at > 0 && Date.now() - at < HANDLED_TTL_MS;
}

function markHandled(handledKey) {
    if (!handledKey) return;
    try {
        const now = Date.now();
        const entries = Object.entries(readHandled()).filter(([, at]) => now - Number(at || 0) < HANDLED_TTL_MS);
        entries.push([handledKey, now]);
        entries.sort((a, b) => Number(a[1]) - Number(b[1]));
        localStorage.setItem(HANDLED_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries.slice(-HANDLED_LIMIT))));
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

// ── Server-made voice announcement ──
const voiceBlobUrls = new Map();   // voice URL -> in-memory blob: URL (plays with the screen locked)
const voicePromises = new Map();
const voiceBuffers = new Map();    // voice URL -> decoded AudioBuffer (Web Audio fallback)
const preloadScheduled = new Set();    // alert keys with a preload timer pending

/**
 * Update → announcement kind; null = no alert (registration snapshot, unknown status).
 * Matches the sentence kinds of orders/hospital/voice_announcement.py.
 */
function announcementKind(payload) {
    const type = normalize(payload?.type);
    if (!ALERT_TYPES.has(type)) return null;
    if (type === MANAGER_TYPE) return "manager_message";
    if (type === PRE_ANNOUNCEMENT_TYPE) return "pre_announcement";
    if (isBatchPayload(payload)) return null;
    return STATUS_KINDS[normalize(payload?.status)] || null;
}

/** The server reads the visit itself: booking_id + booking_no + vendor_id must all match. */
function voiceUrlFor(data, kind) {
    const bookingId = digits(data?.booking_id);
    const bookingNo = String(data?.booking_no ?? "").trim();
    const vendorId = vendorIdOf(data);
    if (!bookingId || !bookingNo || !vendorId || !kind) return null;
    const { tailMs } = getAnnouncementPolicy(data);
    const params = new URLSearchParams({
        booking_id: bookingId,
        booking_no: bookingNo,
        vendor_id: vendorId,
        kind,
        tail_ms: String(tailMs ?? VOICE_TAIL_MS),
    });
    let extra = null;
    try { extra = CallingSettings.voiceQueryFor(data); } catch (_) {}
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

function alertKeyOfVoiceUrl(url) {
    try {
        const q = new URL(url, "http://local").searchParams;
        const prefix = `${q.get("vendor_id") || ""}:${q.get("booking_id") || ""}:`;
        for (const key of visits.keys()) {
            if (key.startsWith(prefix)) return key;
        }
        return "";
    } catch (_) {
        return "";
    }
}

/** Announcement kinds a visit in this status can still receive (none once it has ended). */
function upcomingKinds(status) {
    const kind = STATUS_KINDS[normalize(status)];
    if (kind === "waiting") return PRELOAD_KINDS;
    if (kind === "called") return PRELOAD_KINDS.filter((k) => k !== "pre_announcement");
    return [];
}

/** The recording can still be announced for its visit (visit known, active, kind upcoming). */
function isUpcomingVoiceUrl(url) {
    const key = alertKeyOfVoiceUrl(url);
    const info = key ? visits.get(key) : null;
    if (!info) return false;
    let kind = "";
    try { kind = new URL(url, "http://local").searchParams.get("kind") || ""; } catch (_) {}
    return upcomingKinds(info.status).includes(kind);
}

/** Recordings the current and queued announcements play (never evicted). */
function inUseVoiceUrls() {
    const urls = new Set();
    for (const job of [currentJob, ...alertQueue]) {
        if (!job) continue;
        if (job.voiceUrl) urls.add(job.voiceUrl);
        const url = voiceUrlFor(job.pushData, announcementKind(job.pushData));
        if (url) urls.add(url);
    }
    return urls;
}

/**
 * Over the limit: drop recordings no visit can still get first (ended or unknown visits, kinds
 * already past such as "almost your turn" after the call), then the oldest. Recordings of the
 * current / queued announcements are never dropped.
 */
function evictVoices(keepUrl) {
    const inUse = inUseVoiceUrls();
    while (voiceBlobUrls.size > VOICE_CACHE_LIMIT) {
        const keys = [...voiceBlobUrls.keys()].filter((k) => k !== keepUrl && !inUse.has(k));
        const victim = keys.find((k) => !isUpcomingVoiceUrl(k)) || keys[0];
        if (!victim) return;
        try { URL.revokeObjectURL(voiceBlobUrls.get(victim)); } catch (_) {}
        voiceBlobUrls.delete(victim);
        voiceBuffers.delete(victim);
    }
}

/**
 * Download every announcement this visit can still get (waiting, or already called), so it
 * plays from memory with the screen locked. Recordings already in memory or downloading are
 * reused; an ended visit downloads nothing.
 */
function preloadVisitVoices(key, data) {
    if (!key || preloadScheduled.has(key)) return;
    const info = visits.get(key);
    const kinds = info ? upcomingKinds(info.status) : [];
    const urls = kinds.map((kind) => voiceUrlFor(data, kind)).filter(Boolean);
    // The page still follows this visit: its recordings become the most recent (evicted last).
    for (const u of urls) {
        if (!voiceBlobUrls.has(u)) continue;
        const blobUrl = voiceBlobUrls.get(u);
        voiceBlobUrls.delete(u);
        voiceBlobUrls.set(u, blobUrl);
    }
    if (!urls.length || urls.every((u) => voiceBlobUrls.has(u) || voicePromises.has(u))) return;
    preloadScheduled.add(key);
    setTimeout(() => {
        preloadScheduled.delete(key);
        // Built again now: the outlet's settings (URL version) usually arrived meanwhile, and
        // the visit's status may have moved on.
        const latest = visits.get(key);
        (latest ? upcomingKinds(latest.status) : [])
            .map((kind) => voiceUrlFor(data, kind))
            .filter(Boolean)
            .forEach((u) => { void preloadVoice(u); });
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
    const url = voiceUrlFor(pushData, announcementKind(pushData));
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
        const meta = {
            title,
            artist: artist || window.PROJECT_DISPLAY_NAME || "Hospital Flash",
            album: "Hospital Flash Live Token",
        };
        if (mediaArtwork) meta.artwork = [{ src: mediaArtwork, sizes: "192x192" }];
        navigator.mediaSession.metadata = new MediaMetadata(meta);
        navigator.mediaSession.playbackState = userPaused ? "paused" : "playing";
        // Pause silences every source (element, Web Audio, speech) and holds announcements until Play.
        navigator.mediaSession.setActionHandler("pause", () => pauseAnnouncements("media_pause"));
        navigator.mediaSession.setActionHandler("play", () => resumeAnnouncements("media_play"));
        navigator.mediaSession.setActionHandler("stop", () => pauseAnnouncements("media_stop"));
        try {
            // Chrome's automatic picture-in-picture → open the floating Mini View (hospitalAlertUiService).
            navigator.mediaSession.setActionHandler("enterpictureinpicture", () => {
                window.dispatchEvent(new CustomEvent("hospital:auto-pip-request"));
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

// ── Keep-alive pause diagnostics (logging only: playback is never changed here) ──
// Production 2026-12-28: 3 of 11 hidden "called" announcements were paused right after they
// started (HOSPITAL_AUDIO_ALERT_INTERRUPTED, ka=paused), cause unknown. Every pause of the
// keep-alive player is logged with whether this code caused it, so the cause can be found.
const PAUSE_DIAG_UNEXPECTED_GAP_MS = 2000;   // at most one unexpected-pause breadcrumb per 2 s
const PAUSE_DIAG_EXPECTED_GAP_MS = 30000;    // expected pauses: one per 30 s
const PAUSE_EXPECTED_WINDOW_MS = 1500;       // a pause this soon after our own action is ours
const PAGES_CHANNEL_NAME = "hospital_flash_pages";
const PAGES_REPLY_WAIT_MS = 400;
const PAGE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
let expectedPauseReason = "";
let expectedPauseAt = 0;
let keepAliveSrcChangedAt = 0;
let lastUnexpectedPauseDiagAt = 0;
let lastExpectedPauseDiagAt = 0;
let pagesChannel = null;
let pagesPingSeq = 0;
const pagesPings = new Map();                 // ping id -> Set of replying page ids

/** This code is about to pause / reload the keep-alive player itself. */
function expectKeepAlivePause(reason) {
    expectedPauseReason = reason;
    expectedPauseAt = Date.now();
}

/** Other Hospital pages of this browser answer a ping (frozen pages cannot: "responding"). */
function openPagesChannel() {
    if (pagesChannel || typeof BroadcastChannel !== "function") return;
    try {
        pagesChannel = new BroadcastChannel(PAGES_CHANNEL_NAME);
        pagesChannel.onmessage = (ev) => {
            const m = ev?.data || {};
            if (m.type === "ping" && m.from !== PAGE_ID) {
                pagesChannel.postMessage({ type: "pong", id: m.id, to: m.from, from: PAGE_ID });
            } else if (m.type === "pong" && m.to === PAGE_ID && pagesPings.has(m.id)) {
                pagesPings.get(m.id).add(m.from);
            }
        };
    } catch (_) {
        pagesChannel = null;
    }
}

/** Hospital pages open and running in this browser, this one included ("na" if unknown). */
function countRespondingPages() {
    if (!pagesChannel) return Promise.resolve("na");
    const id = ++pagesPingSeq;
    pagesPings.set(id, new Set());
    try {
        pagesChannel.postMessage({ type: "ping", id, from: PAGE_ID });
    } catch (_) {
        pagesPings.delete(id);
        return Promise.resolve("na");
    }
    return new Promise((resolve) => {
        setTimeout(() => {
            const replies = pagesPings.get(id);
            pagesPings.delete(id);
            resolve(1 + (replies ? replies.size : 0));
        }, PAGES_REPLY_WAIT_MS);
    });
}

function keepAliveSourceLabel(el) {
    if (!el) return "none";
    if (isToneSrc(el.src)) return "tone";
    return playingAlert ? lastAlertSource : "other";
}

/** Why the player paused: "expected:<reason>" when this code caused it, else "unexpected". */
function classifyKeepAlivePause() {
    const now = Date.now();
    if (userPaused) return "expected:user_paused";
    if (pageAway) return "expected:page_away";
    if (expectedPauseReason && now - expectedPauseAt < PAUSE_EXPECTED_WINDOW_MS) return `expected:${expectedPauseReason}`;
    if (now - keepAliveSrcChangedAt < PAUSE_EXPECTED_WINDOW_MS) return "expected:src_change";
    return "unexpected";
}

function onKeepAlivePause(event) {
    const el = event?.target || keepAliveAudio;
    const verdict = classifyKeepAlivePause();
    const now = Date.now();
    const unexpected = verdict === "unexpected";
    if (unexpected) {
        if (now - lastUnexpectedPauseDiagAt < PAUSE_DIAG_UNEXPECTED_GAP_MS) return;
        lastUnexpectedPauseDiagAt = now;
    } else {
        if (now - lastExpectedPauseDiagAt < PAUSE_DIAG_EXPECTED_GAP_MS) return;
        lastExpectedPauseDiagAt = now;
    }
    // Snapshot now; the page count arrives a moment later.
    const fields = {
        paused_at: now,
        visibility_state: typeof document !== "undefined" ? document.visibilityState : "",
        expected: unexpected ? 0 : 1,
        booking_id: playingAlert ? currentJob?.pushData?.booking_id : undefined,
        reason: [
            verdict,
            `src=${keepAliveSourceLabel(el)}`,
            `alert=${playingAlert ? 1 : 0}`,
            `rings_done=${playingAlert && currentJob ? currentJob.ringsDone : "-"}`,
            `ctx=${audioCtx ? audioCtx.state : "none"}`,
            `ms=${(() => { try { return navigator.mediaSession?.playbackState || "na"; } catch (_) { return "na"; } })()}`,
        ].join("|"),
    };
    void countRespondingPages().then((pages) => {
        diag("HOSPITAL_AUDIO_KEEPALIVE_PAUSED", { ...fields, reason: `${fields.reason}|pages=${pages}` });
    });
}

function watchKeepAlive(el) {
    el.addEventListener("pause", onKeepAlivePause);
    el.addEventListener("loadstart", () => { keepAliveSrcChangedAt = Date.now(); });
}

// ── Keep-alive element ──
function playKeepAliveTone(reason) {
    if (!keepAliveAudio) {
        keepAliveAudio = new Audio(staticSrc(KEEPALIVE_SRC));
        keepAliveAudio.preload = "auto";
        keepAliveAudio.playsInline = true;
        watchKeepAlive(keepAliveAudio);
    } else if (!isToneSrc(keepAliveAudio.src)) {
        keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);
    }
    keepAliveAudio.loop = true;
    keepAliveAudio.volume = 1.0;
    if (!keepAliveAudio.paused) return;
    const p = keepAliveAudio.play();
    if (p && typeof p.then === "function") {
        p.catch((err) => {
            // Usually NotAllowedError: no tap on this page yet (e.g. opened by the registration redirect).
            const now = Date.now();
            if (now - lastStartDiagAt > 30000) {
                lastStartDiagAt = now;
                diag("HOSPITAL_AUDIO_KEEPALIVE_BLOCKED", { reason: `${reason || ""}|${err?.name || "play_failed"}|${stateSummary()}` });
            }
            window.dispatchEvent(new CustomEvent("hospital:keepalive-blocked"));
        });
    }
}

/** Start (or refresh) monitoring: tone, Media Session and wake lock, whatever the visit count. */
function startKeepAlive(reason) {
    if (!isHospitalPage()) return;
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
            expectKeepAlivePause("teardown");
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
    if (job && !job.cancelled) scheduleRepeat(job.alertKey);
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
        // Monitoring started while this alert played: create the tone now. Blocked autoplay → the next tap retries.
        try { playKeepAliveTone("after_alert"); } catch (_) {}
        refreshMediaFocus();
    } else if (keepAliveAudio) {
        // Paused from the media card: back on the tone but silent (never left looping a recording).
        try {
            expectKeepAlivePause("paused_tone");
            keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);
            keepAliveAudio.loop = true;
            keepAliveAudio.pause();
        } catch (_) {}
    }
    window.dispatchEvent(new CustomEvent("hospital:alert-idle"));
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
            diag("HOSPITAL_AUDIO_KEEPALIVE_RESTORE_FAILED", { reason: `${err?.name || "play_failed"}|${stateSummary()}` });
            window.dispatchEvent(new CustomEvent("hospital:keepalive-blocked"));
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

/** Hospital Voice Calling Settings: false when the outlet turned spoken announcements off (unknown → true). */
function voiceEnabledFor(pushData) {
    try {
        return CallingSettings.isVoiceEnabled(pushData) !== false;
    } catch (_) {
        return true;
    }
}

/** Existing Hospital foreground wording (utils.notifyOrderReady). Never when voice is off. */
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
 * (bell + voice + gap), then bell, then legacy bell; a source that has not started within
 * PLAYBACK_START_TIMEOUT_MS is skipped (Dine Flash). Resolves true once playback started.
 * If the system pauses it before the last call, the remaining calls continue through Web
 * Audio; our own pauses (Pause, handover, OK) detach first or bump the epoch.
 */
function playAlertOnElement(audioEl, epoch, sources, job) {
    return new Promise((resolve) => {
        let sourceIdx = 0;
        let lastT = 0;
        let started = false;
        let startTimer = null;
        let attemptSeq = 0;
        const clearStartTimer = () => {
            if (startTimer) {
                clearTimeout(startTimer);
                startTimer = null;
            }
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
            // Paused by the system (e.g. another app took the media sound): the rest via Web Audio.
            diag("HOSPITAL_AUDIO_ALERT_INTERRUPTED", { reason: `rings_done=${job.ringsDone}|src=${lastAlertSource}|${stateSummary()}` });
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
        const markStarted = (seq) => {
            if (started || seq !== attemptSeq) return;
            clearStartTimer();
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
            clearStartTimer();
            audioEl.removeEventListener("timeupdate", onTimeUpdate);
            audioEl.removeEventListener("pause", onPause);
        };
        const tryNextSource = (seq) => {
            if (started || (seq !== undefined && seq !== attemptSeq)) return;
            clearStartTimer();
            if (epoch !== alertEpoch || sourceIdx >= sources.length) {
                resolve(false);
                return;
            }
            current = sources[sourceIdx++];
            const mySeq = ++attemptSeq;
            lastT = 0;
            audioEl.onerror = () => tryNextSource(mySeq);
            audioEl.onended = () => { if (epoch === alertEpoch) finishAlert(); };
            startTimer = setTimeout(() => {
                startTimer = null;
                diag("HOSPITAL_AUDIO_SOURCE_TIMEOUT", { reason: `src=${current?.label}|timeout_ms=${PLAYBACK_START_TIMEOUT_MS}` });
                tryNextSource(mySeq);
            }, PLAYBACK_START_TIMEOUT_MS);
            // Swap .src directly WITHOUT pausing first so Chrome keeps the media focus.
            audioEl.src = current.src;
            audioEl.loop = true; // finishAlert() swaps back to the tone; the player never reaches `ended`
            audioEl.volume = 1.0;
            let p;
            try {
                p = audioEl.play();
            } catch (_) {
                tryNextSource(mySeq);
                return;
            }
            if (p && typeof p.then === "function") {
                p.then(() => markStarted(mySeq)).catch(() => tryNextSource(mySeq));
            } else {
                markStarted(mySeq);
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
    window.dispatchEvent(new CustomEvent("hospital:alert-active")); // bar shows the stop control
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
    const bookingNo = speechValue(pushData?.booking_no) || speechValue(pushData?.token_no);
    if (bookingNo) {
        setMediaSession(`🔔 ${pushData.title || "Token update"} – Token ${bookingNo}`, mediaArtist);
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
        // Recording unavailable or failed for sure: speak it (existing Hospital wording), and
        // hold the queue until speech ends.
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
    diag(played ? "AUDIO_PLAY_STARTED" : "AUDIO_PLAY_FAILED", {
        reason: `${mode}|${stateSummary()}|fg=${foreground ? 1 : 0}|src=${lastAlertSource}`,
        booking_id: pushData?.booking_id,
        token_no: bookingNo,
        vendor_id: pushData?.vendor_id,
        type: pushData?.type,
        status: announcementKind(pushData) || "",
        message_id: pushData?.message_id,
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
    if (!isHospitalPage()) return;
    userPaused = true;
    holdCurrentJob();
    expectKeepAlivePause("user_paused");
    try { keepAliveAudio?.pause(); } catch (_) {}
    try { navigator.mediaSession.playbackState = "paused"; } catch (_) {}
    diag("HOSPITAL_AUDIO_USER_PAUSED", { reason: `${reason}|${stateSummary()}` });
}

/** Play: tone back, then the held announcement (from the start of its interrupted call), then the queue. */
function resumeAnnouncements(reason) {
    if (!isHospitalPage()) return;
    userPaused = false;
    try { navigator.mediaSession.playbackState = "playing"; } catch (_) {}
    if (pageAway) return;
    resumeHeldAnnouncements();
    if (reason) diag("HOSPITAL_AUDIO_USER_RESUMED", { reason: `${reason}|${stateSummary()}` });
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
    diag("HOSPITAL_AUDIO_HANDOVER", { reason: `to_foreground|${stateSummary()}`, booking_id: job.pushData?.booking_id });
    startJob(job);
}

/** Page hidden during a foreground announcement: stop it, continue on the background player. */
function handToBackground(job) {
    alertEpoch += 1;
    stopJobOutput(job); // pauses the foreground player and restores its chime
    job.handover = true; // count continues; the interrupted call restarts
    diag("HOSPITAL_AUDIO_HANDOVER", { reason: `to_background|${stateSummary()}`, booking_id: job.pushData?.booking_id });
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

/** Back from a frozen state (Chrome page lifecycle `resume`): restart what the freeze stopped. */
function onResume() {
    if (pageAway || !monitoring) return;
    startKeepAlive("resume");
}

// ── Acknowledgement (in-page OK / Snooze) ──

function visitHasJob(key) {
    return Boolean(
        (currentJob && playingAlert && currentJob.alertKey === key) ||
        alertQueue.some((j) => j.alertKey === key)
    );
}

function clearAwaitingAck(key) {
    const entry = awaitingAck.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    awaitingAck.delete(key);
}

/**
 * Next cycle for a visit still waiting for OK / Snooze, once nothing of it is playing.
 * A policy `maxCycles` (limited mode) caps the cycles of one update, the first included.
 * The count is kept per update object: a new push starts again at one, OK / Snooze clears it.
 */
function scheduleRepeat(key) {
    const entry = key ? awaitingAck.get(key) : null;
    if (!entry || entry.timer || !monitoring || visitHasJob(key)) return;
    const { repeatIntervalMs, maxCycles } = getAnnouncementPolicy(entry.pushData);
    const repeatsDone = repeatCycles.get(entry.pushData) || 0;
    if (Number.isFinite(maxCycles) && repeatsDone + 1 >= maxCycles) {
        diag("HOSPITAL_AUDIO_REPEAT_LIMIT", { booking_id: entry.pushData?.booking_id, reason: `cycles=${repeatsDone + 1}/${maxCycles}` });
        return;
    }
    entry.timer = setTimeout(() => {
        entry.timer = null;
        if (awaitingAck.get(key) !== entry || !monitoring) return;
        // The visit moved on meanwhile (e.g. completed): no more "called" reminders.
        if (isVisitClosed(key) || (visits.get(key)?.status && visits.get(key).status !== normalize(entry.pushData?.status))) {
            clearAwaitingAck(key);
            return;
        }
        repeatCycles.set(entry.pushData, repeatsDone + 1);
        diag("HOSPITAL_AUDIO_REPEAT", { booking_id: entry.pushData?.booking_id, type: entry.pushData?.type, reason: stateSummary() });
        if (repeatHandler) repeatHandler(entry.pushData);
        else announce(entry.pushData);
    }, repeatIntervalMs);
}

/**
 * The in-page popup for this update is showing (or waits for the page): repeat its
 * announcement in cycles until OK / Snooze. Only "called".
 */
function awaitAcknowledgement(pushData) {
    if (!isHospitalPage() || !pushData) return;
    const key = alertKeyOf(pushData);
    if (!key || !REPEATING_KINDS.has(announcementKind(pushData))) return;
    clearAwaitingAck(key);
    awaitingAck.set(key, { pushData, timer: null });
    scheduleRepeat(key);
}

/** Popup could not be shown (e.g. already acknowledged): no more cycles, audio untouched. */
function dropAcknowledgement(dataOrKey) {
    clearAwaitingAck(typeof dataOrKey === "string" ? dataOrKey : alertKeyOf(dataOrKey));
}

/**
 * OK / Snooze for one visit: stop its current announcement, drop its queued ones and its
 * next cycle. Other visits, the queue order and monitoring are untouched. Idempotent.
 */
function acknowledgeVisit(dataOrKey, reason = "ok") {
    if (!isHospitalPage()) return false;
    const key = typeof dataOrKey === "string" ? dataOrKey : alertKeyOf(dataOrKey);
    if (!key) return false;
    const acked = awaitingAck.get(key);
    if (acked) repeatCycles.delete(acked.pushData); // a later Snooze reminder starts a fresh count
    clearAwaitingAck(key);
    let stopped = false;
    for (let i = alertQueue.length - 1; i >= 0; i--) {
        const job = alertQueue[i];
        if (job.alertKey !== key) continue;
        alertQueue.splice(i, 1);
        job.cancelled = true;
        settleJob(job, true, true); // handled: no fallback sound / speech replay for it
        stopped = true;
    }
    const job = currentJob;
    if (job && playingAlert && job.alertKey === key) {
        job.cancelled = true;
        settleJob(job, true, true);
        alertEpoch += 1;
        stopJobOutput(job);
        job.paused = false;
        finishAlert(); // next visit's announcement, or back to the tone
        stopped = true;
    }
    diag("HOSPITAL_AUDIO_VISIT_ACK", { reason: `${reason}|${stopped ? "stopped" : "idle"}|${stateSummary()}`, booking_id: key.split(":")[1] });
    return stopped;
}

/**
 * Patient's stop control: silence the announcement playing now (and that visit's queued
 * ones and next cycle) like OK. Other visits' queued announcements are untouched.
 */
function stopCurrentAlert(reason = "user_stop") {
    if (!isHospitalPage() || !currentJob || !playingAlert || !currentJob.alertKey) return false;
    return acknowledgeVisit(currentJob.alertKey, reason);
}

// ── Public API ──

/**
 * Called after the page tracks the patient's visits (status check response): a registration
 * snapshot (departments[]) or a single department. Starts monitoring and downloads the
 * "called" announcement of each waiting visit. Never announces anything itself.
 */
function onVisitsTracked(data) {
    if (!isHospitalPage() || !data) return;
    const rows = isBatchPayload(data)
        ? data.departments.map((row) => ({
            ...row,
            type: STATUS_TYPE,
            vendor_id: row?.vendor_id ?? data.vendor_id,
            alias_name: data.alias_name,
            name: data.name,
            logo_url: data.logo_url,
            calling_settings: data.calling_settings,
            calling_settings_source: data.calling_settings_source,
            calling_settings_version: data.calling_settings_version,
        }))
        : [data];
    let lastKey = "";
    for (const row of rows) {
        const key = alertKeyOf(row);
        if (!key) continue;
        rememberVisit(key, row, row?.status ?? "");
        preloadVisitVoices(key, row);
        lastKey = key;
    }
    if (!lastKey) return;
    refreshMediaFocus(lastKey);
    startKeepAlive("visits_tracked"); // the page now monitors visits (any number of them)
}

/** Called from a user tap (readiness bar): start audio while Chrome allows it. */
function startFromGesture() {
    if (!isHospitalPage() || !(monitoring || hasActiveVisit())) return false;
    startKeepAlive("user_tap");
    if (userPaused) resumeAnnouncements("user_tap");
    return true;
}

/**
 * Called from the PUSH_STATUS_UPDATE handler (after its filters pass). Plays the alert
 * through the coordinated queue (foreground/background chosen at play time) and returns
 * `{ at, started, spoken }`: `started` resolves once the alert is audible (false = failed →
 * existing sound instead), `spoken` once it is known whether the recorded announcement (or
 * speech, not just a bell) was played. `{ duplicate: true }` = this update was already
 * announced (the caller drops it). null = not an alert (other flavours, registration snapshot).
 */
function onPushStatusUpdate(pushData) {
    if (!isHospitalPage() || !pushData) return null;
    const type = normalize(pushData.type);
    if (!ALERT_TYPES.has(type) || isBatchPayload(pushData)) return null;
    const key = alertKeyOf(pushData);
    if (!key || !announcementKind(pushData)) return null;
    // Visible and hidden pushes share one queue/player (foreground mode is chosen at play time).
    const dedupeKey = [pushData.message_id || "", key, type, normalize(pushData.status), pushData.distance_from_called ?? ""].join(":");
    const handledKey = handledKeyOf(pushData, key);
    const now = Date.now();
    if ((dedupeKey === lastAlertKey && now - lastAlertAt < ALERT_DEDUPE_MS) || wasHandled(handledKey)) {
        diag("HOSPITAL_AUDIO_DUPLICATE_SKIPPED", { booking_id: pushData.booking_id, type, status: normalize(pushData.status), message_id: pushData.message_id });
        return { duplicate: true };
    }
    lastAlertKey = dedupeKey;
    lastAlertAt = now;
    markHandled(handledKey);
    rememberVisit(key, pushData);
    if (!playingAlert) refreshMediaFocus(key);
    // A push for a visit on this page (e.g. after a reload) starts monitoring too.
    if (!monitoring && hasActiveVisit()) startKeepAlive("push");
    preloadVisitVoices(key, pushData);
    // A later status of this visit ends the "called" reminders of the earlier one.
    const pending = awaitingAck.get(key);
    if (pending && type === STATUS_TYPE && normalize(pending.pushData?.status) !== normalize(pushData.status)) clearAwaitingAck(key);
    return enqueueAlert(pushData);
}

/** Same visit + same announcement already playing or waiting: it plays once (newest payload). */
function jobKey(data, opts = {}) {
    const kind = announcementKind(data) || `bell:${normalize(data?.type)}`;
    return `${alertKeyOf(data)}:${kind}:${opts.speechOnly ? "speech" : "alert"}`;
}

/**
 * Coordinated announcement for updates that do not come from a push: Snooze reminders,
 * repeat cycles, the patient's own token entry. Same queue and player as pushes.
 * `speechOnly`: say it with speech synthesis (popup replay after a bell-only background
 * alert) — skipped when the outlet's voice is off.
 */
function announce(pushData, opts = {}) {
    if (!isHospitalPage() || !pushData || !alertKeyOf(pushData) || !announcementKind(pushData)) return null;
    if (opts.speechOnly && !voiceEnabledFor(pushData)) return null;
    return enqueueAlert(pushData, opts);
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
        alertKey: alertKeyOf(pushData),
        jobKey: key,
        pushData,
        opts,
        plays: opts.speechOnly ? 1 : getAnnouncementPolicy(pushData).plays,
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
    if (initialized || !isHospitalPage()) return;
    initialized = true;
    openPagesChannel(); // page count for the keep-alive pause breadcrumb

    // The only audio handover trigger (the alert UI's listener only replays the popup).
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("resume", onResume);

    // Autoplay needs a user gesture; if the first start was blocked (e.g. page opened
    // from the registration redirect), retry on the next tap.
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

const HospitalBackgroundAudioService = {
    init,
    onVisitsTracked,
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
    acknowledgeVisit,
    stopCurrentAlert,
    isAwaitingAcknowledgement: (dataOrKey) => awaitingAck.has(typeof dataOrKey === "string" ? dataOrKey : alertKeyOf(dataOrKey)),
    setRepeatHandler: (fn) => { repeatHandler = typeof fn === "function" ? fn : null; },
    isVisitClosed,
    isFinalPayload,
    hasActiveVisit,
    activeVisitKeys,
    getVisitState,
    alertKeyOf,
    announcementKind,
    getAnnouncementPolicy,
    voiceUrlFor,
};

export default HospitalBackgroundAudioService;
