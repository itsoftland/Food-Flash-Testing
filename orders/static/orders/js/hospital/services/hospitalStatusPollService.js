// Hospital Flash ONLY — background department-status polling (supplements web push).
//
// Adapted from Food Flash scripts.js startLiveOrderSync / pollLiveOrderStatusOnce: while the
// patient page monitors its department visits it reads api/hospital-live-status/ (read-only:
// no DB writes, no manager notification), so a status change still reaches the page — and is
// announced over the background keep-alive — when Android holds the push while the phone
// dozes. Web push stays the primary path; this is a best-effort supplement.
//
// Rules:
//   • only the statuses a manager's update pushes (called / completed / cancelled) are
//     announced; any other change is only remembered;
//   • a visit is first seen silently (the page already showed that status); only a later
//     change observed by this poll can announce;
//   • a change the page already knows (the push arrived first) is skipped;
//   • only a FRESH change (server says it happened ≤ FRESH_CHANGE_SECONDS ago) is announced.
//     Android Doze may defer or batch timers; when a delayed poll finally runs it never
//     replays an old update (no wake recovery, no replay);
//   • announcements go through the page's own push handler (deliver), so the chat card, the
//     popup, the coordinated audio queue and its persistent duplicate suppression are exactly
//     those of the push: whichever of push / poll comes second is dropped as a duplicate.
//
// Every entry point returns early unless the page is the Hospital Flash surface.

import { hospitalFlashClientDiag } from "../hospitalFlashDiag.js";

const BASE = (typeof window !== "undefined" && window.BASE) || "/hospital_flash/";
const LIVE_STATUS_URL = `${BASE}api/hospital-live-status/`;
const HIDDEN_INTERVAL_MS = 5000;        // Food Flash background poll interval
const VISIBLE_INTERVAL_MS = 15000;      // on screen the push (and the SW message) is reliable
const MAX_BACKOFF_MS = 60000;           // network errors back off up to this
const REQUEST_TIMEOUT_MS = 8000;
const FRESH_CHANGE_SECONDS = 120;
const MAX_TARGETS = 4;
// manager/hospital_views.py HOSPITAL_STATUS_ACTIONS: the statuses that are pushed.
const ANNOUNCED_STATUSES = new Set(["called", "completed", "cancelled"]);
const FINAL_STATUSES = new Set(["completed", "cancelled"]);

let deliver = null;                     // (payload) => void: the page's PUSH_STATUS_UPDATE handler
let pageStatusOf = null;                // (payload) => status the page knows for that visit, or ""
const targets = new Map();              // targetKey -> { vendorId, batchId, bookingId }
const lastSeen = new Map();             // visitKey -> last status observed (page or poll)
let timer = null;
let inFlight = false;
let failures = 0;

function isHospitalPage() {
    return typeof window !== "undefined" && typeof window.BASE === "string" && window.BASE.includes("/hospital_flash/");
}

function normalize(value) {
    return value === null || value === undefined ? "" : String(value).trim().toLowerCase();
}

function digits(value) {
    const text = String(value ?? "").trim();
    return /^\d{1,12}$/.test(text) ? text : "";
}

function visitKey(vendorId, bookingId) {
    return `${vendorId}:${bookingId}`;
}

function diag(step, fields = {}) {
    try {
        hospitalFlashClientDiag(step, {
            source: "hospital_poll",
            project: "hospital_flash",
            visibility_state: typeof document !== "undefined" ? document.visibilityState : "",
            ...fields,
        });
    } catch (_) {}
}

function hasActiveVisit() {
    for (const status of lastSeen.values()) {
        if (!FINAL_STATUSES.has(status)) return true;
    }
    return false;
}

function schedule() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!targets.size || !hasActiveVisit()) return; // every visit ended: polling stops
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
        for (const target of [...targets.values()]) {
            ok = (await pollTarget(target)) && ok;
        }
        failures = ok ? 0 : failures + 1;
    } finally {
        inFlight = false;
        schedule();
    }
}

async function fetchTarget(target) {
    const params = new URLSearchParams({ vendor_id: target.vendorId });
    if (target.batchId) params.set("registration_batch_id", target.batchId);
    else params.set("booking_id", target.bookingId);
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

/** One target (registration batch or single visit). Returns false on a network / server error. */
async function pollTarget(target) {
    let data;
    try {
        data = await fetchTarget(target);
    } catch (_) {
        data = null;
    }
    if (!data) {
        if (failures === 0) diag("HOSPITAL_POLL_FAILED", { reason: "network_or_server" });
        return false;
    }
    for (const row of Array.isArray(data.departments) ? data.departments : []) {
        handleRow(target, row);
    }
    return true;
}

function handleRow(target, row) {
    const bookingId = digits(row?.booking_id);
    const status = normalize(row?.status);
    const payload = row?.payload;
    if (!bookingId || !status || !payload || typeof payload !== "object") return;
    const key = visitKey(target.vendorId, bookingId);
    const previous = lastSeen.get(key);
    lastSeen.set(key, status);
    if (previous === undefined || previous === status) return; // first sight / unchanged
    let pageStatus = "";
    try { pageStatus = normalize(pageStatusOf?.(payload)); } catch (_) {}
    if (pageStatus === status) return; // the push already delivered it
    if (!ANNOUNCED_STATUSES.has(status)) return;
    const rawAge = row.status_age_seconds;
    const age = rawAge === null || rawAge === undefined || rawAge === "" ? NaN : Number(rawAge);
    if (!Number.isFinite(age) || age > FRESH_CHANGE_SECONDS) { // unknown age counts as stale
        diag("HOSPITAL_POLL_STALE_SKIPPED", { booking_id: bookingId, status, reason: `age=${row.status_age_seconds}` });
        return;
    }
    diag("HOSPITAL_POLL_STATUS_CHANGE", { booking_id: bookingId, status, reason: `from=${previous}|age=${age}` });
    try {
        deliver?.({ ...payload, delivery_source: "poll" });
    } catch (e) {
        console.warn("[hospital_flash] poll delivery failed:", e);
    }
}

/**
 * Called whenever the page (re)tracks visits (status fetch with the patient's registration /
 * booking). Remembers each visit's current status as seen by the page and starts polling.
 */
function track(data) {
    if (!isHospitalPage() || !deliver || !data || typeof data !== "object") return;
    const vendorId = digits(data.vendor_id);
    if (!vendorId) return;
    const batchId = typeof data.registration_batch_id === "string" ? data.registration_batch_id.trim() : "";
    const rows = Array.isArray(data.departments) && data.departments.length ? data.departments : [data];
    let firstBookingId = "";
    for (const row of rows) {
        const bookingId = digits(row?.booking_id);
        const status = normalize(row?.status);
        if (!bookingId || !status) continue;
        firstBookingId ||= bookingId;
        lastSeen.set(visitKey(vendorId, bookingId), status);
    }
    if (!batchId && !firstBookingId) return;
    const targetKey = batchId ? `${vendorId}:batch:${batchId}` : `${vendorId}:booking:${firstBookingId}`;
    if (!targets.has(targetKey)) {
        if (targets.size >= MAX_TARGETS) targets.delete(targets.keys().next().value);
        targets.set(targetKey, { vendorId, batchId, bookingId: firstBookingId });
    }
    if (!timer && !inFlight) schedule();
}

/** A push reached the page: its status is now known, so the poll will not announce it again. */
function notePushStatus(pushData) {
    if (!isHospitalPage() || normalize(pushData?.type) !== "hospitalstatus") return;
    if (Array.isArray(pushData?.departments) && pushData.departments.length) return;
    const vendorId = digits(pushData?.vendor_id);
    const bookingId = digits(pushData?.booking_id);
    const status = normalize(pushData?.status);
    if (vendorId && bookingId && status) lastSeen.set(visitKey(vendorId, bookingId), status);
}

function init({ deliver: deliverFn, pageStatusOf: statusFn } = {}) {
    deliver = typeof deliverFn === "function" ? deliverFn : null;
    pageStatusOf = typeof statusFn === "function" ? statusFn : null;
}

function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
    targets.clear();
    lastSeen.clear();
    failures = 0;
}

const HospitalStatusPollService = {
    init,
    track,
    notePushStatus,
    stop,
    isPolling: () => Boolean(timer || inFlight),
    FRESH_CHANGE_SECONDS,
};

export default HospitalStatusPollService;
