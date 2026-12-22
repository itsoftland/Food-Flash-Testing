// Dine Flash ONLY — page-side alert UI around the background audio keep-alive.
//
// Adapted from Food Flash scripts.js:
//   • "Keep sound & screen ON for alerts • Tap to test" readiness bar
//     (updateLockScreenReadinessBanner) — its tap also starts the background audio,
//     which Chrome only allows after a tap on this page.
//   • Mini View lifecycle (getMiniViewSeed / ff:auto-pip-request / visibilitychange /
//     reopen-on-tap / Mini View chip).
//   • Hidden page → alert sound only; voice + popup replayed when the page is visible
//     again (deliverAlertWithWakeRecovery / pendingUnlockAlert / flushPendingUnlockAlert).
//
// Every entry point returns early unless the page is the Dine Flash table-booking surface.

import { DineFlashMiniViewService as MiniView } from "./miniViewService.js?v=20261221_3";

// Final booking states only (occupied is followed by operation_closed).
const INACTIVE_STATUSES = new Set(["booking_cancelled", "operation_closed"]);

let initialized = false;
let audio = null;            // DineFlashBackgroundAudioService (passed in, same module instance as scripts.js)
let showPopup = null;        // async (data, source) => notification popup, silent (vibration only)
let playFallbackSound = null; // (data) => existing notification sound
let onPermissionGranted = null;
// Popups waiting their turn, one per booking (oldest first): booking_id -> { data, source, lockedAlert }.
// A popup never replaces another booking's popup, so OK always acknowledges the booking it shows.
const pendingPopups = new Map();
const unkeyedPopupKeys = new WeakMap();
let unkeyedPopupSeq = 0;
let popupBookingOnScreen = null; // popup key of the popup on screen (null = none)
let popupFlushTimer = null;
let popupShowingCount = 0;       // in-flight showPopup calls (modal may not be open yet)
let popupShowSeq = 0;
let miniReopenArmed = false;
let miniCloseTimer = null;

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

function isInactive(data) {
    return normalize(data?.type) === "thankyou" || INACTIVE_STATUSES.has(normalize(data?.status));
}

function isTracking() {
    return Boolean(audio?.hasWaitingBooking?.());
}

// TEMP device diagnostics → existing /api/dine_flash_client_diag/ (logging only, fire-and-forget).
// Only backend-allowlisted keys; extra detail is packed into `branch` / `reason`.
const DIAG_URL = `${(typeof window !== "undefined" && window.BASE) || "/dine_flash/"}api/dine_flash_client_diag/`;
function diag(step, fields = {}) {
    try {
        fetch(DIAG_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            keepalive: true,
            body: JSON.stringify({
                step,
                source: "alert_ui",
                project: "dine_flash",
                page: "home",
                timestamp: Date.now(),
                ...fields,
            }),
        }).catch(() => {});
    } catch (_) {}
}

/** Read-only Mini View capability check for diagnostics (never creates DOM elements). */
function diagMiniViewSupported() {
    try {
        if (typeof document === "undefined") return false;
        const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
        const isIOS = /iPad|iPhone|iPod/i.test(ua);
        const standalone = Boolean(
            (typeof window !== "undefined" &&
                window.matchMedia &&
                window.matchMedia("(display-mode: standalone)").matches) ||
            (typeof window !== "undefined" && window.navigator?.standalone === true)
        );
        if (isIOS && standalone) return false;
        if (
            typeof HTMLCanvasElement === "undefined" ||
            typeof HTMLCanvasElement.prototype?.captureStream !== "function"
        ) {
            return false;
        }
        if (typeof HTMLVideoElement === "undefined") return false;
        const standardPip =
            typeof HTMLVideoElement.prototype?.requestPictureInPicture === "function" &&
            document.pictureInPictureEnabled !== false;
        const webkitPip =
            typeof HTMLVideoElement.prototype?.webkitSetPresentationMode === "function";
        return standardPip || webkitPip;
    } catch (_) {
        return false;
    }
}

/** Mini View flags as seen by this module (read-only, never throws). */
function miniDiagFields(supported = diagMiniViewSupported()) {
    try {
        const s = MiniView.getState();
        return {
            booking_id: s.bookingId || "",
            booking_no: s.bookingNo || "",
            branch: [
                `vis=${document.visibilityState}`,
                `st=${s.status}`,
                `has=${MiniView.hasBooking() ? 1 : 0}`,
                `wait=${MiniView.isWaiting() ? 1 : 0}`,
                `sup=${supported ? 1 : 0}`,
                `act=${MiniView.isActive() ? 1 : 0}`,
                `dismissed=${MiniView.wasDismissed() ? 1 : 0}`,
            ].join("|"),
        };
    } catch (_) {
        return { branch: "summary_failed" };
    }
}

function miniDiag(step, outcome, reason, supported = diagMiniViewSupported()) {
    try {
        diag(step, { ...miniDiagFields(supported), outcome, reason });
    } catch (_) {}
}

/** First guard of the auto-PiP listener that failed (re-read after the decision; diag only). */
function autoPipSkipGuard(supported) {
    try {
        if (!MiniView.hasBooking()) return "no_booking";
        if (!supported) return "unsupported";
        if (MiniView.isActive()) return "already_active";
        if (MiniView.wasDismissed()) return "dismissed";
        return "unknown";
    } catch (_) {
        return "guard_read_failed";
    }
}

// ── Readiness bar ────────────────────────────────────────────────────────────
function ensureStyles() {
    if (document.getElementById("df-alert-ui-style")) return;
    const st = document.createElement("style");
    st.id = "df-alert-ui-style";
    st.textContent = `
      .df-push-readiness-bar{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:5px 10px;font-size:.74rem;font-weight:600;
        line-height:1.25;cursor:pointer;border-bottom:1px solid rgba(0,0,0,.06);user-select:none;-webkit-tap-highlight-color:transparent}
      .df-push-readiness-bar[hidden]{display:none}
      .df-push-readiness-bar .df-push-readiness-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
      .df-push-readiness-bar.df-bar-action{background:#fff7ed;color:#c2410c;border-bottom-color:#fed7aa}
      .df-push-readiness-bar.df-bar-warn{background:#fef2f2;color:#b91c1c;border-bottom-color:#fecaca}
      .df-push-readiness-bar.df-bar-ok{background:#ecfdf5;color:#047857;border-bottom-color:#a7f3d0}
      .df-waiting-hint-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-top:8px}
      .df-waiting-hint-text{font-size:.74rem;font-weight:600;color:#92400e}
      .df-mini-view-chip{border:1px solid #0284c7;background:linear-gradient(135deg,#f0f9ff 0%,#e0f2fe 100%);color:#075985;
        border-radius:999px;padding:4px 10px;font-size:.74rem;font-weight:700;cursor:pointer;box-shadow:0 2px 6px rgba(2,132,199,.16)}
      .df-mini-view-chip:active{transform:scale(.96)}
    `;
    document.head.appendChild(st);
}

function ensureBar() {
    let bar = document.getElementById("df-push-readiness-bar");
    if (bar) return bar;
    const chat = document.getElementById("chat-container");
    if (!chat || !chat.parentNode) return null;
    bar = document.createElement("div");
    bar.id = "df-push-readiness-bar";
    bar.className = "df-push-readiness-bar";
    bar.setAttribute("role", "button");
    bar.setAttribute("tabindex", "0");
    bar.hidden = true;
    bar.innerHTML = '<span id="df-push-readiness-text" class="df-push-readiness-text"></span>';
    chat.parentNode.insertBefore(bar, chat);
    bar.addEventListener("click", onBarTap);
    return bar;
}

function permissionState() {
    if (typeof Notification === "undefined") return "unsupported";
    return Notification.permission;
}

function updateBar() {
    const bar = ensureBar();
    if (!bar) return;
    const textEl = document.getElementById("df-push-readiness-text");
    bar.classList.remove("df-bar-warn", "df-bar-action", "df-bar-ok");
    if (!isTracking()) {
        bar.hidden = true;
        return;
    }
    const perm = permissionState();
    if (perm === "denied") {
        bar.classList.add("df-bar-warn");
        textEl.textContent = "🔕 Notifications blocked — Keep screen & sound ON (Tap to allow)";
    } else if (perm === "default") {
        bar.classList.add("df-bar-action");
        textEl.textContent = "🔔 Tap to allow alerts & keep phone volume ON";
    } else if (!audio?.isPlaying?.()) {
        // Chrome has not let the page start its background audio yet (no tap on this page).
        bar.classList.add("df-bar-action");
        textEl.textContent = "🔊 Tap here to turn on sound alerts for your booking";
    } else {
        bar.classList.add("df-bar-ok");
        textEl.textContent = "🔊 Keep sound & screen ON for alerts • Tap to test";
    }
    bar.hidden = false;
    reanchorInline();
}

async function onBarTap() {
    const wasPlaying = Boolean(audio?.isPlaying?.());
    try { window.AppUtils?.unlockNotificationSound?.(); } catch (_) {}
    try { audio?.startFromGesture?.(); } catch (_) {}
    try { MiniView.prepare(); } catch (_) {}
    const perm = permissionState();
    if (perm === "default") {
        try {
            const result = await Notification.requestPermission();
            if (result === "granted") {
                try { await onPermissionGranted?.(); } catch (_) {}
                window.AppUtils?.showToast?.("Lock-screen alerts enabled!");
            }
        } catch (_) {}
    } else if (perm === "denied") {
        window.AppUtils?.showToast?.("Allow notifications for this site in Chrome settings");
    } else if (wasPlaying && audio?.isAlertPlaying?.()) {
        // An announcement is playing: no test chime on top of it.
        window.AppUtils?.showToast?.("Sound alerts are on — an announcement is playing");
    } else if (wasPlaying) {
        // "Tap to test": the alert sound the customer will hear.
        try { window.AppUtils?.playNotificationSound?.("alert_strong", 1); } catch (_) {}
    } else {
        window.AppUtils?.showToast?.("Sound alerts are on — keep the volume up");
    }
    setTimeout(updateBar, 400);
}

// ── Mini View ────────────────────────────────────────────────────────────────
function reanchorInline() {
    if (MiniView.isInlineVisible()) MiniView.showInline(null, { force: true });
}

function openMiniViewOrCard() {
    if (!MiniView.hasBooking()) return;
    void MiniView.open(null, { silent: true }).then((ok) => {
        if (!ok) MiniView.showInline(null, { force: true });
    });
}

function closeMiniViewLater() {
    if (miniCloseTimer) clearTimeout(miniCloseTimer);
    miniCloseTimer = setTimeout(() => {
        miniCloseTimer = null;
        if (isTracking()) return;
        MiniView.hideInline();
        void MiniView.close();
    }, 5000);
}

function reopenMiniViewOnTap(ev) {
    miniReopenArmed = false;
    if (ev?.target?.closest?.(".df-mini-view-chip, #df-mini-bar")) return; // these open it themselves
    if (!MiniView.hasBooking() || !MiniView.isSupported() || MiniView.isActive() || MiniView.wasDismissed()) return;
    void MiniView.open(null, { silent: true }).then((ok) => {
        if (ok) { try { MiniView.hideInline(); } catch (_) {} }
    });
}

function onVisibilityChange() {
    if (document.visibilityState === "hidden") {
        // Leaving the browser: open the floating mini view for the tracked booking (any status),
        // unless the customer explicitly dismissed it for this booking/status.
        if (MiniView.hasBooking() && MiniView.isSupported() && !MiniView.isActive() && !MiniView.wasDismissed()) {
            void MiniView.open(null, { silent: true });
            miniDiag("MINI_VIEW_HIDDEN_VIS", "open_requested", "eligible");
        } else {
            let hasBooking = false;
            let dismissed = false;
            try {
                hasBooking = MiniView.hasBooking();
                dismissed = MiniView.wasDismissed();
            } catch (_) {}
            if (hasBooking) miniDiag("MINI_VIEW_HIDDEN_VIS", "skipped", dismissed ? "dismissed" : "not_eligible");
        }
        return;
    }
    void flushPendingUnlockAlert();
    updateBar();
    if (!MiniView.hasBooking() || !MiniView.isSupported() || MiniView.isActive() || MiniView.wasDismissed()) return;
    // Back on screen with the floating window closed: show the card now; the first tap floats it.
    try { MiniView.showInline(null, { force: true }); } catch (_) {}
    if (!miniReopenArmed) {
        miniReopenArmed = true;
        document.addEventListener("pointerdown", reopenMiniViewOnTap, { once: true, passive: true });
    }
}

// ── One coordinated sound per update (Food Flash parity) ────────────────────
// The audio service plays the update (recording; foreground speech fallback) through its
// single queue/player. The popup only shows text and vibrates — it never adds a chime.

function bookingIdOf(data) {
    return normalize(data?.booking_id);
}

/** Non-empty queue/screen key: uses booking_id when present, or a stable per-payload fallback. */
function popupKeyOf(data) {
    const id = bookingIdOf(data);
    if (id) return id;
    if (data && typeof data === "object") {
        let key = unkeyedPopupKeys.get(data);
        if (!key) {
            key = `__unkeyed_${++unkeyedPopupSeq}`;
            unkeyedPopupKeys.set(data, key);
        }
        return key;
    }
    return `__unkeyed_${++unkeyedPopupSeq}`;
}

/** Queue a popup behind the one on screen; a newer update of the same booking replaces its entry. */
function queuePopup(pushData, source, lockedAlert) {
    const key = popupKeyOf(pushData);
    const prev = pendingPopups.get(key);
    pendingPopups.set(key, { data: pushData, source, lockedAlert: lockedAlert || prev?.lockedAlert || null });
}

/** Show a popup now and mark its booking as the one on screen. Resolves true if it was shown. */
async function showPopupFor(pushData, source) {
    const key = popupKeyOf(pushData);
    const seq = ++popupShowSeq;
    popupBookingOnScreen = key; // reserved before the await so a concurrent update queues behind it
    popupShowingCount += 1;
    let shown = false;
    try {
        shown = (await showPopup?.(pushData, source)) !== false;
    } catch (e) {
        console.warn("[dine_flash] popup failed:", e);
    } finally {
        popupShowingCount = Math.max(0, popupShowingCount - 1);
    }
    if (!shown && popupBookingOnScreen === key && popupShowSeq === seq) popupBookingOnScreen = null;
    return shown;
}

/** Popup closed (OK, Snooze or dismissed): show the next booking's popup once the modal has gone. */
function onPopupClosed() {
    popupBookingOnScreen = null;
    if (popupFlushTimer) clearTimeout(popupFlushTimer);
    // Bootstrap ignores show() while the modal is still hiding: wait for `hidden.bs.modal`
    // (bound in init), with this timer as the fallback when that event never comes.
    popupFlushTimer = setTimeout(() => {
        popupFlushTimer = null;
        void flushPendingUnlockAlert();
    }, 800);
}

/**
 * Notification modal state (Bootstrap 5.3: `_isShown` flips synchronously in show()/hide(),
 * `_isTransitioning` while it animates; the `show` class is the fallback). null = no modal.
 */
function modalState() {
    try {
        const el = document.getElementById("notificationModal");
        if (!el) return null;
        const inst = window.bootstrap?.Modal?.getInstance?.(el);
        if (inst && typeof inst._isShown === "boolean") {
            return { open: inst._isShown, busy: inst._isShown || Boolean(inst._isTransitioning) };
        }
        const open = Boolean(el.classList?.contains("show"));
        return { open, busy: open };
    } catch (_) {
        return null;
    }
}

/** Modal still open or still closing: show() would be ignored, `hidden.bs.modal` flushes later. */
function isModalStillShowing() {
    return Boolean(modalState()?.busy);
}

/** Booking whose popup is on screen; forgotten if the modal has been closed some other way. */
function bookingOnScreen() {
    const state = modalState();
    if (popupBookingOnScreen && state && !state.open && popupShowingCount === 0) popupBookingOnScreen = null;
    return popupBookingOnScreen;
}

/** Hidden page: popup waits until the customer is back; failed background alert → existing sound. */
function deferPopup(pushData, source, lockedAlert) {
    queuePopup(pushData, source, lockedAlert);
    audio?.awaitAcknowledgement?.(pushData); // cycles continue until OK / Snooze on that popup
    // No record = duplicate of an alert that already rang: stay silent.
    if (lockedAlert && lockedAlert.started) {
        // The background alert could not start at all: play the existing notification sound.
        Promise.resolve(lockedAlert.started)
            .then((started) => { if (!started) playFallbackSound?.(pushData); })
            .catch(() => playFallbackSound?.(pushData));
    }
}

/**
 * Popup for an update whose sound is (or was) handled by the audio service.
 * Visible: silent popup now. Hidden: popup on return. Returns false outside Dine Flash.
 */
async function presentAlert(pushData, source, lockedAlert) {
    if (!isDineFlashTableBookingPage() || !pushData) return false;
    if (document.visibilityState !== "visible") {
        deferPopup(pushData, source, lockedAlert);
        return true;
    }
    const key = popupKeyOf(pushData);
    const onScreen = bookingOnScreen();
    if (onScreen && onScreen !== key) {
        // Another booking's popup is on screen: this one waits for its OK instead of replacing it
        // (its announcement already played, so no replay when it is shown).
        queuePopup(pushData, source, null);
        audio?.awaitAcknowledgement?.(pushData);
        return true;
    }
    const shown = await showPopupFor(pushData, source);
    // Popup on screen → its announcement repeats in cycles until OK / Snooze.
    if (shown) audio?.awaitAcknowledgement?.(pushData);
    else audio?.dropAcknowledgement?.(bookingIdOf(pushData));
    return true;
}

/**
 * Updates that do not arrive as a push (Snooze reminder, restored reminder after reload,
 * booking entry `usercheck`): announce through the same queue, then present the popup.
 */
async function remind(data, source = "push") {
    if (!isDineFlashTableBookingPage() || !data) return false;
    const record = audio?.announce?.(data) || null;
    return presentAlert(data, source, record);
}

/**
 * Back on the page (or the previous popup closed): show the oldest waiting popup — one at a
 * time, so each OK acknowledges the booking it shows; speak only if the background alert did not.
 */
async function flushPendingUnlockAlert() {
    while (document.visibilityState === "visible" && pendingPopups.size) {
        let key;
        const onScreen = bookingOnScreen();
        if (onScreen) {
            // A newer update of the booking on screen replaces its popup; other bookings wait.
            if (!pendingPopups.has(onScreen)) return;
            key = onScreen;
        } else {
            if (isModalStillShowing()) return; // still hiding: `hidden.bs.modal` flushes again
            key = pendingPopups.keys().next().value;
        }
        const pending = pendingPopups.get(key);
        pendingPopups.delete(key);
        const shown = await showPopupFor(pending.data, pending.source);
        const id = bookingIdOf(pending.data);
        if (!shown && id) audio?.dropAcknowledgement?.(id);
        // Recording/speech already said it (or is about to, if still queued) → nothing more.
        let spoken = false;
        try {
            spoken = Boolean(pending.lockedAlert?.spoken && (await pending.lockedAlert.spoken));
        } catch (_) {}
        // Bell-only / failed background alert: say it now, queued behind anything playing.
        if (!spoken && pending.lockedAlert) audio?.announce?.(pending.data, { speechOnly: true });
        if (shown) return; // the next one follows this popup's OK / Snooze
    }
}

/**
 * In-page OK / Snooze (notificationService onAcknowledge): stop that booking's current and
 * queued announcements and its next cycle. Snooze's own reminder is scheduled by
 * notificationService. Opening the page from the Android notification never comes here.
 */
function onAcknowledge(data, action) {
    if (!isDineFlashTableBookingPage() || !data) return false;
    const id = bookingIdOf(data);
    if (id) {
        pendingPopups.delete(id);
        audio?.acknowledgeBooking?.(id, action === "snooze" ? "snooze" : "ok");
        if (popupBookingOnScreen === id) onPopupClosed(); // next booking's popup, if any
        return true;
    }
    const key = popupKeyOf(data);
    pendingPopups.delete(key);
    if (popupBookingOnScreen === key) {
        onPopupClosed();
        return true;
    }
    return false;
}

/** Snooze reminder (also restored after reload): never for a booking that has since ended. */
async function remindAfterSnooze(data) {
    if (!isDineFlashTableBookingPage() || !data) return false;
    if (isInactive(data) || audio?.isBookingClosed?.(data.booking_id)) return false;
    return remind(data, "push");
}

// ── Hooks called from scripts.js ─────────────────────────────────────────────
function onBookingTracked(data, bookingId) {
    if (!isDineFlashTableBookingPage() || !data) return;
    MiniView.updateState({ ...data, booking_id: bookingId || data.booking_id, type: "dinestatus" });
    if (isInactive(data)) {
        closeMiniViewLater();
    } else if (!MiniView.isActive()) {
        openMiniViewOrCard();
    }
    updateBar();
}

function onPushStatusUpdate(pushData) {
    if (!isDineFlashTableBookingPage() || !pushData) return;
    const type = normalize(pushData.type);
    const current = MiniView.getState();
    const sameBooking = !current.bookingId || String(pushData.booking_id ?? "") === current.bookingId;
    if (type === "dinestatus" || type === "thankyou" || sameBooking) {
        // Status updates move the Mini View to that booking; messages only refresh their own booking.
        if (type === "dinestatus" || type === "thankyou") MiniView.updateState(pushData);
        else if (sameBooking) MiniView.updateState({ ...pushData, status: undefined });
    }
    if (isInactive(pushData)) closeMiniViewLater();
    updateBar();
}

function init(options = {}) {
    if (initialized || !isDineFlashTableBookingPage()) return;
    initialized = true;
    audio = options.audio || null;
    showPopup = options.showPopup || null;
    playFallbackSound = options.playFallbackSound || null;
    onPermissionGranted = options.onPermissionGranted || null;
    // Next cycle of an unacknowledged announcement: popup again (silent) + announcement.
    audio?.setRepeatHandler?.((data) => { void remind(data, "push"); });

    ensureStyles();
    ensureBar();
    if (MiniView.isSupported()) MiniView.prepare();

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("df:auto-pip-request", () => {
        if (!MiniView.hasBooking() || !MiniView.isSupported() || MiniView.isActive() || MiniView.wasDismissed()) {
            const sup = diagMiniViewSupported();
            miniDiag("MINI_VIEW_AUTO_PIP_EVENT", "skipped", autoPipSkipGuard(sup), sup);
            return;
        }
        void MiniView.open(null, { silent: true });
        miniDiag("MINI_VIEW_AUTO_PIP_EVENT", "open_requested", "eligible");
    });
    // Popup gone (OK / Snooze / dismissed): the next booking's waiting popup, if any.
    document.getElementById("notificationModal")?.addEventListener?.("hidden.bs.modal", () => {
        if (popupFlushTimer) { clearTimeout(popupFlushTimer); popupFlushTimer = null; }
        popupBookingOnScreen = null;
        void flushPendingUnlockAlert();
    });
    window.addEventListener("df:keepalive-blocked", updateBar);
    // Background announcement finished: replay a deferred popup if the page is on screen.
    window.addEventListener("df:alert-idle", () => { void flushPendingUnlockAlert(); updateBar(); });

    // First tap anywhere: prepare the floating window (Food Flash autoUnlockOnReturnTap).
    // Sound is unlocked by the permission popup, readiness bar and Mini View chip — not here:
    // a second unlockNotificationSound() call replaces the popup's pending voices-loaded
    // handler on Android and leaves "I'll Do It" stuck.
    const firstTap = () => {
        try { if (MiniView.isSupported()) MiniView.prepare(); } catch (_) {}
        setTimeout(updateBar, 400);
    };
    document.addEventListener("touchend", firstTap, { once: true, passive: true });
    document.addEventListener("click", firstTap, { once: true, passive: true });

    // Mini View chip inside the Dine Flash booking card.
    document.getElementById("chat-container")?.addEventListener("click", (event) => {
        const chip = event.target.closest(".df-mini-view-chip");
        if (!chip) return;
        try { window.AppUtils?.unlockNotificationSound?.(); } catch (_) {}
        try { audio?.startFromGesture?.(); } catch (_) {}
        void MiniView.toggle();
        setTimeout(updateBar, 400);
    });
}

const DineFlashBackgroundAlertUi = {
    init,
    onBookingTracked,
    onPushStatusUpdate,
    presentAlert,
    remind,
    remindAfterSnooze,
    onAcknowledge,
    flushPendingUnlockAlert,
    updateBar,
};

export default DineFlashBackgroundAlertUi;
