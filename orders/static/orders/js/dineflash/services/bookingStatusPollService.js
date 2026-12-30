// Dine Flash ONLY — background booking-status polling (supplements web push).
//
// Adapted from Food Flash scripts.js startLiveOrderSync / pollLiveOrderStatusOnce and Hospital
// Flash hospitalStatusPollService.js: while the page monitors its table bookings it reads
// api/dine-live-status/ (read-only: no created → waiting transition, no chat row, no manager
// notification), so a status change still reaches the page — and is announced over the
// background keep-alive — when Android holds the push while the phone dozes. Web push stays
// the primary path; this is a best-effort supplement.
//
// Rules:
//   • only the statuses a manager action pushes (allocated / occupied / booking_cancelled /
//     operation_closed) are announced; any other change is only remembered. A table transfer
//     keeps the booking's status, so it stays push-only;
//   • a booking is first seen silently (the page already showed that status); only a later
//     change observed by this poll can announce;
//   • a change the page already knows (its push arrived first) is skipped;
//   • only a FRESH change (server says it happened ≤ FRESH_CHANGE_SECONDS ago) is announced.
//     Android Doze may defer or batch timers; when a delayed poll finally runs it never
//     replays an old update. Nothing polls on page wake-up events (no wake recovery);
//   • announcements go through the page's own push handler (deliver), so the chat card, the
//     popup, the OK / Snooze queue and the audio queue are exactly those of the push. When the
//     push for an update the poll already delivered arrives later, the page drops it
//     (consumePollDelivery), so the customer hears it once.
//
// Every entry point returns early unless the page is the Dine Flash table-booking surface
// ('/dine_flash/'), so Dine Flash Buffet and other flavours are untouched.

const BASE = (typeof window !== "undefined" && window.BASE) || "/dine_flash/";
const LIVE_STATUS_URL = `${BASE}api/dine-live-status/`;
const DIAG_URL = `${BASE}api/dine_flash_client_diag/`;
const HIDDEN_INTERVAL_MS = 5000;        // Food Flash background poll interval
const VISIBLE_INTERVAL_MS = 15000;      // on screen the push (and the SW message) is reliable
const MAX_BACKOFF_MS = 60000;           // network errors back off up to this
const REQUEST_TIMEOUT_MS = 8000;
const FRESH_CHANGE_SECONDS = 120;
const MAX_TARGETS = 4;                  // multi-booking: a handful of bookings per browser
const POLL_DELIVERY_TTL_MS = 30 * 60 * 1000; // a held push may arrive up to its TTL later
// orders/dine_flash/booking_status_payload.ANNOUNCED_STATUSES: the statuses that are pushed.
const ANNOUNCED_STATUSES = new Set(["allocated", "occupied", "booking_cancelled", "operation_closed"]);
const FINAL_STATUSES = new Set(["booking_cancelled", "operation_closed"]);

let deliver = null;                     // (payload) => void: the page's PUSH_STATUS_UPDATE handler
let pageStatusOf = null;                // (bookingId) => status the page knows, or ""
const targets = new Map();              // bookingId -> { vendorId, bookingId }
const lastSeen = new Map();             // bookingId -> last status observed (page, push or poll)
const pollDelivered = new Map();        // "booking:type:status" -> delivered at (ms)
let timer = null;
let inFlight = false;
let failures = 0;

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

function digits(value) {
    const text = String(value ?? "").trim();
    return /^\d{1,12}$/.test(text) ? text : "";
}

/** Both final statuses read the same (the audio service records either as "operation_closed"). */
function sameStatus(a, b) {
    if (!a || !b) return false;
    return a === b || (FINAL_STATUSES.has(a) && FINAL_STATUSES.has(b));
}

function deliveryKey(bookingId, type, status) {
    return `${bookingId}:${normalize(type)}:${normalize(status)}`;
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
                source: "dine_poll",
                project: "dine_flash",
                visibility_state: typeof document !== "undefined" ? document.visibilityState : "",
                timestamp: Date.now(),
                ...fields,
            }),
        }).catch(() => {});
    } catch (_) {}
}

// A final status does not end polling: a manager may still move a cancelled / closed booking on
// (e.g. booking_cancelled → allocated), and that change must reach the page.
function activeTargets() {
    return [...targets.values()];
}

function schedule() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!activeTargets().length) return; // nothing tracked (stop()): polling stops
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

/** One booking. Returns false on a network / server error. */
async function pollTarget(target) {
    let data;
    try {
        data = await fetchTarget(target);
    } catch (_) {
        data = null;
    }
    if (!data) {
        if (failures === 0) diag("DINE_POLL_FAILED", { booking_id: target.bookingId, reason: "network_or_server" });
        return false;
    }
    for (const row of Array.isArray(data.bookings) ? data.bookings : []) {
        if (digits(row?.booking_id) === target.bookingId) handleRow(row);
    }
    return true;
}

function handleRow(row) {
    const bookingId = digits(row?.booking_id);
    const status = normalize(row?.status);
    if (!bookingId || !status) return;
    const previous = lastSeen.get(bookingId);
    lastSeen.set(bookingId, status);
    if (previous === undefined || sameStatus(previous, status)) return; // first sight / unchanged
    let pageStatus = "";
    try { pageStatus = normalize(pageStatusOf?.(bookingId)); } catch (_) {}
    if (sameStatus(pageStatus, status)) return; // the push already delivered it
    if (!ANNOUNCED_STATUSES.has(status)) return;
    const payload = row?.payload;
    if (!payload || typeof payload !== "object") return;
    const rawAge = row.status_age_seconds;
    const age = rawAge === null || rawAge === undefined || rawAge === "" ? NaN : Number(rawAge);
    if (!Number.isFinite(age) || age > FRESH_CHANGE_SECONDS) { // unknown age counts as stale
        diag("DINE_POLL_STALE_SKIPPED", { booking_id: bookingId, push_status: status, reason: `age=${rawAge}` });
        return;
    }
    diag("DINE_POLL_STATUS_CHANGE", { booking_id: bookingId, push_status: status, reason: `from=${previous}|age=${age}` });
    pollDelivered.set(deliveryKey(bookingId, payload.type, payload.status), Date.now());
    try {
        deliver?.({ ...payload, delivery_source: "poll" });
    } catch (e) {
        console.warn("[dine_flash] poll delivery failed:", e);
    }
}

/**
 * Called whenever the page (re)tracks a booking (status fetch). Remembers the booking's
 * current status as seen by the page and starts polling it.
 */
function track(data, bookingIdArg) {
    if (!isDineFlashTableBookingPage() || !deliver || !data || typeof data !== "object") return;
    const vendorId = digits(data.vendor_id);
    const bookingId = digits(bookingIdArg) || digits(data.booking_id);
    const status = normalize(data.status);
    if (!vendorId || !bookingId) return;
    if (status) lastSeen.set(bookingId, status);
    if (!targets.has(bookingId)) {
        if (targets.size >= MAX_TARGETS) {
            const oldest = targets.keys().next().value;
            targets.delete(oldest);
            lastSeen.delete(oldest);
        }
        targets.set(bookingId, { vendorId, bookingId });
    }
    if (!timer && !inFlight) schedule();
}

/** A push reached the page: its status is now known, so the poll will not announce it again. */
function notePushStatus(pushData) {
    if (!isDineFlashTableBookingPage() || !pushData || pushData.delivery_source === "poll") return;
    const type = normalize(pushData.type);
    if (type !== "dinestatus" && type !== "thankyou") return;
    const bookingId = digits(pushData.booking_id);
    const status = type === "thankyou" ? "operation_closed" : normalize(pushData.status);
    // A table transfer is not a status (the booking keeps allocated / occupied).
    if (!bookingId || !status || status === "utility_transfer") return;
    if (targets.has(bookingId) || lastSeen.has(bookingId)) lastSeen.set(bookingId, status);
}

/**
 * The push for an update this poll already delivered: true (once) when the page should drop
 * it, so the customer hears that update once whichever path came first.
 */
function consumePollDelivery(pushData) {
    if (!isDineFlashTableBookingPage() || !pushData || pushData.delivery_source === "poll") return false;
    const bookingId = digits(pushData.booking_id);
    if (!bookingId) return false;
    const key = deliveryKey(bookingId, pushData.type, pushData.status);
    const at = pollDelivered.get(key);
    if (at === undefined) return false;
    pollDelivered.delete(key);
    return Date.now() - at <= POLL_DELIVERY_TTL_MS;
}

function init({ deliver: deliverFn, pageStatusOf: statusFn } = {}) {
    if (!isDineFlashTableBookingPage()) return;
    deliver = typeof deliverFn === "function" ? deliverFn : null;
    pageStatusOf = typeof statusFn === "function" ? statusFn : null;
}

function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
    targets.clear();
    lastSeen.clear();
    pollDelivered.clear();
    failures = 0;
}

const DineBookingStatusPollService = {
    init,
    track,
    notePushStatus,
    consumePollDelivery,
    stop,
    isPolling: () => Boolean(timer || inFlight),
    FRESH_CHANGE_SECONDS,
};

export default DineBookingStatusPollService;
