// Dine Flash ONLY — Voice Calling Settings → announcement policy of the background audio service.
//
// The audio service asks `policyFor(pushData, legacyPolicy)` for { plays, tailMs,
// repeatIntervalMs, maxCycles } and `voiceQueryFor(pushData)` for the extra voice URL
// parameters. Settings come, in this order, from the update itself (Dine pushes and the
// check_status response carry calling_settings / _source / _version / _audio_version), from the per-outlet
// cache, or from api/dine-calling-settings/ (fetched in the background). Until they are
// known — and for outlets nobody configured ("builtin") — the legacy policy is returned
// unchanged, so announcements behave exactly as before.
//
// Mapping:
//   limited    → plays = voice_repeat_count; maxCycles = locked_repeat_enabled ? locked_repeat_max : 1
//   continuous → plays = legacy plays (3); cycles repeat until OK / Snooze (never an endless loop)
//   both       → tailMs = voice_interval_sec, repeatIntervalMs = locked_repeat_interval_sec
// Voice on/off and the restaurant name are applied by the server (vendor_id in the voice URL);
// `isVoiceEnabled` lets the service skip its speech-synthesis fallbacks when voice is off.

const BASE = (typeof window !== "undefined" && window.BASE) || "/dine_flash/";
const SETTINGS_URL = `${BASE}api/dine-calling-settings/`;
const REFRESH_MS = 5 * 60 * 1000;
const RETRY_MS = 30 * 1000;

const cache = new Map();     // vendorId -> { source, version, audioVersion, settings, at }
const inflight = new Map();  // vendorId -> Promise
const failedAt = new Map();  // vendorId -> time of the last failed fetch

function clampInt(value, lo, hi, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, Math.round(n)));
}

function digits(value) {
    const text = String(value ?? "").trim();
    return /^\d{1,12}$/.test(text) ? text : "";
}

/** Outlet of an update: the payload's vendor_id, else the outlet this page was opened for. */
function vendorIdOf(data) {
    const fromData = digits(data?.vendor_id);
    if (fromData) return fromData;
    const boot = typeof window !== "undefined" ? window.DINE_FLASH_TRACKING_BOOTSTRAP : null;
    const fromBoot = digits(boot?.vendor_id);
    if (fromBoot) return fromBoot;
    try {
        const project = String((typeof window !== "undefined" && window.PROJECT_NAME) || "dine_flash").toLowerCase().trim();
        return digits(localStorage.getItem(`${project}:activeVendor`));
    } catch (_) {
        return "";
    }
}

function store(vendorId, data) {
    const settings = data?.calling_settings;
    if (!settings || typeof settings !== "object") return null;
    const entry = {
        source: String(data.source || "builtin"),
        version: String(data.version || ""),
        audioVersion: typeof data.audio_version === "string" ? data.audio_version : "",
        settings,
        at: Date.now(),
    };
    cache.set(vendorId, entry);
    return entry;
}

/** Fetch (or refresh) one outlet's settings. Never throws; resolves to the entry or null. */
function prefetch(vendorIdOrData) {
    const vid = typeof vendorIdOrData === "object" ? vendorIdOf(vendorIdOrData) : digits(vendorIdOrData);
    if (!vid || typeof fetch !== "function") return Promise.resolve(null);
    if (inflight.has(vid)) return inflight.get(vid);
    const p = fetch(`${SETTINGS_URL}?vendor_id=${encodeURIComponent(vid)}`, { cache: "no-store" })
        .then((r) => (r && r.ok ? r.json() : null))
        .then((data) => {
            const entry = data ? store(vid, data) : null;
            if (entry) failedAt.delete(vid);
            else failedAt.set(vid, Date.now());
            return entry;
        })
        .catch(() => {
            failedAt.set(vid, Date.now());
            return null;
        })
        .finally(() => inflight.delete(vid));
    inflight.set(vid, p);
    return p;
}

// Settings carried by the update itself (push payload / check_status response).
const INLINE_FIELDS = {
    voice_enabled: (v) => typeof v === "boolean",
    voice_call_mode: (v) => v === "continuous" || v === "limited",
    voice_repeat_count: Number.isInteger,
    voice_interval_sec: Number.isInteger,
    locked_repeat_enabled: (v) => typeof v === "boolean",
    locked_repeat_interval_sec: Number.isInteger,
    locked_repeat_max: Number.isInteger,
};
const INLINE_SOURCES = new Set(["builtin", "company", "outlet"]);

/** Complete, valid inline settings as a cache entry; anything incomplete → null (never mixed). */
function inlineEntry(data) {
    let raw = data?.calling_settings;
    if (typeof raw === "string") {
        try { raw = JSON.parse(raw); } catch (_) { return null; }
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const source = data.calling_settings_source;
    const version = data.calling_settings_version;
    if (!INLINE_SOURCES.has(source) || typeof version !== "string") return null;
    const settings = {};
    for (const [field, valid] of Object.entries(INLINE_FIELDS)) {
        if (!valid(raw[field])) return null;
        settings[field] = raw[field];
    }
    // Optional (older servers / cached pages omit it): voice URLs then use `version`.
    const audioVersion = typeof data.calling_settings_audio_version === "string" ? data.calling_settings_audio_version : "";
    return { source, version, audioVersion, settings, at: Date.now() };
}

/**
 * Settings for one update: complete inline settings (they also refresh the outlet's
 * cache) → the cached settings of its outlet → null (legacy policy). Never waits.
 */
function entryFor(data) {
    const vid = vendorIdOf(data);
    const inline = inlineEntry(data);
    if (inline) {
        if (vid) cache.set(vid, inline);
        return { vid, entry: inline };
    }
    if (!vid) return { vid, entry: null };
    const entry = cache.get(vid) || null;
    const stale = !entry || Date.now() - entry.at > REFRESH_MS;
    const recentlyFailed = Date.now() - (failedAt.get(vid) || 0) < RETRY_MS;
    if (stale && !recentlyFailed) void prefetch(vid); // next announcement / cycle uses it
    return { vid, entry };
}

/** Announcement policy for this update; the legacy policy object itself when not configured. */
function policyFor(data, legacy) {
    const { entry } = entryFor(data);
    if (!entry || entry.source === "builtin") return legacy;
    const s = entry.settings;
    const limited = s.voice_call_mode === "limited";
    return Object.freeze({
        plays: limited ? clampInt(s.voice_repeat_count, 1, 10, legacy.plays) : legacy.plays,
        tailMs: clampInt(s.voice_interval_sec, 0, 10, legacy.tailMs / 1000) * 1000,
        repeatIntervalMs: clampInt(s.locked_repeat_interval_sec, 15, 300, legacy.repeatIntervalMs / 1000) * 1000,
        maxCycles: limited ? (s.locked_repeat_enabled === false ? 1 : clampInt(s.locked_repeat_max, 1, 30, 1)) : Infinity,
    });
}

/**
 * False only when the outlet's loaded settings turn spoken announcements off: then nothing
 * may be spoken (no speech synthesis fallback), only the bell. Unknown → true (as before).
 */
function isVoiceEnabled(data) {
    const { entry } = entryFor(data);
    if (!entry || entry.source === "builtin") return true;
    return entry.settings.voice_enabled !== false;
}

/**
 * Extra voice URL parameters: the outlet (server applies its settings) and a cache-buster.
 * The buster is the audio version (changes only when the recording itself changes, so other
 * settings keep the downloaded copies), else the settings version as before.
 */
function voiceQueryFor(data) {
    const { vid, entry } = entryFor(data);
    if (!vid) return null;
    const query = { vendor_id: vid };
    const v = entry ? entry.audioVersion || entry.version : "";
    if (v) query.v = v;
    return query;
}

const DineFlashCallingSettingsAdapter = {
    vendorIdOf,
    prefetch,
    policyFor,
    isVoiceEnabled,
    voiceQueryFor,
    _cache: cache, // tests
};

export default DineFlashCallingSettingsAdapter;
