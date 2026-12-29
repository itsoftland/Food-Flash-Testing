// Dine Flash Buffet ONLY — background order-status polling (supplements web push).
//
// Adapted from Food Flash scripts.js startLiveOrderSync / pollLiveOrderStatusOnce and Hospital
// Flash hospitalStatusPollService.js: while the page monitors its orders it reads
// api/buffet-live-status/ (read-only: unlike the status-check endpoint it never notifies the
// managers), so a status change still reaches the page — and is announced over the background
// keep-alive — when Android holds the push while the phone dozes. Web push stays the primary
// path; this is a best-effort supplement.
//
// The endpoint returns the order's status-change events, each recorded when its status push
// was sent (item_<status> per item, the manager's order update, booking delivered), with that
// exact push payload. Manager messages, the Call button, station summaries and
// pre-announcements are never events, so the poll never announces them.
//
// Rules:
//   • the first observation of an order is silent: changes the page already showed when it
//     started tracking the order are only remembered;
//   • a change already heard by push is skipped (notePushStatus);
//   • only a FRESH change (server says it happened ≤ FRESH_CHANGE_SECONDS ago) is announced.
//     Android Doze may defer or batch timers; when a delayed poll finally runs it never
//     replays an old update. Nothing polls on page wake-up events (no wake recovery);
//   • each change goes through the page's own push handler (deliver), so the chat card, the
//     popup, station coalescing (several items of one order ring once), Snooze / OK and the
//     audio queue are exactly those of the push; item changes stay separate. When the push
//     for a change the poll already delivered arrives later, the page drops it
//     (consumePollDelivery), so the customer hears it once.
//
// Every entry point returns early unless the page is the Dine Flash Buffet surface
// ('/dine_flash_buffet/'), so Dine Flash and other flavours are untouched.

const BASE = (typeof window !== "undefined" && window.BASE) || "/dine_flash_buffet/";
const LIVE_STATUS_URL = `${BASE}api/buffet-live-status/`;
const DIAG_URL = `${BASE}api/dine_flash_client_diag/`;
const HIDDEN_INTERVAL_MS = 5000;        // Food Flash background poll interval
const VISIBLE_INTERVAL_MS = 15000;      // on screen the push (and the SW message) is reliable
const MAX_BACKOFF_MS = 60000;           // network errors back off up to this
const REQUEST_TIMEOUT_MS = 8000;
const FRESH_CHANGE_SECONDS = 120;
const FIRST_SIGHT_SLACK_SECONDS = 2;    // a change this close to tracking counts as already shown
const MAX_TARGETS = 4;                  // multi-order: a handful of orders per browser
const DELIVERY_TTL_MS = 30 * 60 * 1000; // a held push may arrive up to its TTL later
// orders/buffet/status_events.STATUS_EVENT_PUSH_TYPES: the pushes that carry a status change.
const STATUS_PUSH_TYPES = new Set([
    "item_preparing", "item_ready", "item_cancelled", "item_delivered", "item_operation_closed",
    "buffet_item_ready", "buffet_item_preparing", "order_delivered",
]);

let deliver = null;                     // (payload) => void: the page's PUSH_STATUS_UPDATE handler
const targets = new Map();              // bookingId -> { vendorId, bookingId, trackedAt, watermark, final }
const pushNoted = new Map();            // change key -> heard by push at (ms)
const pollDelivered = new Map();        // change key -> delivered by this poll at (ms)
let timer = null;
let inFlight = false;
let failures = 0;

function isBuffetPage() {
    return typeof window !== "undefined" && typeof window.BASE === "string" && window.BASE.includes("/dine_flash_buffet/");
}

function normalize(value) {
    return value === null || value === undefined ? "" : String(value).trim().toLowerCase();
}

function digits(value) {
    const text = String(value ?? "").trim();
    return /^\d{1,12}$/.test(text) ? text : "";
}

/** One status change: order + item (item pushes) + push type + status. */
function changeKey(data) {
    return `${digits(data?.booking_id)}:${digits(data?.item_id)}:${normalize(data?.type)}:${normalize(data?.status)}`;
}

/** Take (once) a fresh entry for this key. */
function takeFresh(map, key) {
    const at = map.get(key);
    if (at === undefined) return false;
    map.delete(key);
    return Date.now() - at <= DELIVERY_TTL_MS;
}

function prune(map) {
    const cutoff = Date.now() - DELIVERY_TTL_MS;
    for (const [key, at] of map) if (at < cutoff) map.delete(key);
}

// Diagnostics → existing /api/dine_flash_client_diag/ (logging only, never throws).
function diag(step, fields = {}) {
    try {
        fetch(DIAG_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            keepalive: true,
            body: JSON.stringify({
                step,
                source: "buffet_poll",
                project: "dine_flash_buffet",
                visibility_state: typeof document !== "undefined" ? document.visibilityState : "",
                timestamp: Date.now(),
                ...fields,
            }),
        }).catch(() => {});
    } catch (_) {}
}

function activeTargets() {
    return [...targets.values()].filter((t) => !t.final);
}

function schedule() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!activeTargets().length) return; // every order ended: polling stops
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const interval = hidden ? HIDDEN_INTERVAL_MS : VISIBLE_INTERVAL_MS;
    const delay = failures ? Math.min(MAX_BACKOFF_MS, interval * 2 ** Math.min(failures, 4)) : interval;
    timer = setTimeout(() => { void tick(); }, delay);
}

async function tick() {
    timer = null;
    if (inFlight) return schedule();
    inFlight = true;
    try {
        let ok = true;
        for (const target of activeTargets()) {
            ok = (await pollTarget(target)) && ok;
        }
        failures = ok ? 0 : failures + 1;
        prune(pushNoted);
        prune(pollDelivered);
    } finally {
        inFlight = false;
        schedule();
    }
}

async function fetchTarget(target) {
    const params = new URLSearchParams({ vendor_id: target.vendorId, booking_id: target.bookingId });
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const abortTimer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    try {
        const resp = await fetch(`${LIVE_STATUS_URL}?${params.toString()}`, {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller ? controller.signal : undefined,
        });
        if (!resp.ok) return null;
        return await resp.json();
    } finally {
        if (abortTimer) clearTimeout(abortTimer);
    }
}

/** One order. Returns false on a network / server error. */
async function pollTarget(target) {
    let data;
    try {
        data = await fetchTarget(target);
    } catch (_) {
        data = null;
    }
    if (!data) {
        if (failures === 0) diag("BUFFET_POLL_FAILED", { booking_id: target.bookingId, reason: "network_or_server" });
        return false;
    }
    handleEvents(target, Array.isArray(data.events) ? data.events : []);
    if (data.found === false || data.final === true) target.final = true; // nothing more to announce
    return true;
}

function ageOf(event) {
    const raw = event?.age_seconds;
    return raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
}

function handleEvents(target, events) {
    const rows = events
        .filter((e) => Number.isFinite(Number(e?.event_id)))
        .sort((a, b) => Number(a.event_id) - Number(b.event_id));
    if (target.watermark === null) {
        // First observation: what existed when the page started tracking is silent; only a
        // change made after that (its push possibly held) is handled below.
        const elapsed = (Date.now() - target.trackedAt) / 1000;
        let watermark = 0;
        for (const e of rows) {
            const age = ageOf(e);
            if (!Number.isFinite(age) || age >= elapsed - FIRST_SIGHT_SLACK_SECONDS) watermark = Number(e.event_id);
        }
        target.watermark = watermark;
    }
    for (const e of rows) {
        const id = Number(e.event_id);
        if (id <= target.watermark) continue;
        target.watermark = id;
        handleEvent(target, e);
    }
}

function handleEvent(target, event) {
    const payload = event?.payload;
    if (!payload || typeof payload !== "object" || !STATUS_PUSH_TYPES.has(normalize(payload.type))) return;
    const key = changeKey(payload);
    const fields = { booking_id: target.bookingId, item_id: payload.item_id, type: payload.type, push_status: payload.status };
    if (takeFresh(pushNoted, key)) return; // the push already delivered it
    const age = ageOf(event);
    if (!Number.isFinite(age) || age > FRESH_CHANGE_SECONDS) { // unknown age counts as stale
        diag("BUFFET_POLL_STALE_SKIPPED", { ...fields, reason: `age=${event?.age_seconds}` });
        return;
    }
    diag("BUFFET_POLL_STATUS_CHANGE", { ...fields, reason: `event=${event.event_id}|age=${age}` });
    pollDelivered.set(key, Date.now());
    try {
        deliver?.({ ...payload, delivery_source: "poll" });
    } catch (e) {
        console.warn("[buffet] poll delivery failed:", e);
    }
}

/** Called whenever the page (re)tracks an order (status fetch): starts polling it. */
function track(data) {
    if (!isBuffetPage() || !deliver || !data || typeof data !== "object") return;
    const vendorId = digits(data.vendor_id);
    const bookingId = digits(data.booking_id);
    if (!vendorId || !bookingId) return;
    if (!targets.has(bookingId)) {
        if (targets.size >= MAX_TARGETS) targets.delete(targets.keys().next().value);
        targets.set(bookingId, { vendorId, bookingId, trackedAt: Date.now(), watermark: null, final: false });
    }
    if (!timer && !inFlight) schedule();
}

/** A status push reached the page: the poll will not announce that change again. */
function notePushStatus(pushData) {
    if (!isBuffetPage() || !pushData || pushData.delivery_source === "poll") return;
    if (!STATUS_PUSH_TYPES.has(normalize(pushData.type)) || !digits(pushData.booking_id)) return;
    pushNoted.set(changeKey(pushData), Date.now());
}

/**
 * The push for a change this poll already delivered: true (once) when the page should drop
 * it, so the customer hears that change once whichever path came first.
 */
function consumePollDelivery(pushData) {
    if (!isBuffetPage() || !pushData || pushData.delivery_source === "poll") return false;
    if (!STATUS_PUSH_TYPES.has(normalize(pushData.type))) return false;
    return takeFresh(pollDelivered, changeKey(pushData));
}

function init({ deliver: deliverFn } = {}) {
    if (!isBuffetPage()) return;
    deliver = typeof deliverFn === "function" ? deliverFn : null;
}

function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
    targets.clear();
    pushNoted.clear();
    pollDelivered.clear();
    failures = 0;
}

const BuffetOrderStatusPollService = {
    init,
    track,
    notePushStatus,
    consumePollDelivery,
    stop,
    isPolling: () => Boolean(timer || inFlight),
    FRESH_CHANGE_SECONDS,
};

export default BuffetOrderStatusPollService;
