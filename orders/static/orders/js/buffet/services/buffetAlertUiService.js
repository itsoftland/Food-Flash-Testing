// Dine Flash Buffet ONLY — page-side alert UI around the Buffet background audio.
//
// Adapted from the Dine Flash alert UI (dineflash/services/backgroundAlertUiService.js):
//   • "Tap here to turn on sound alerts" readiness bar — its tap also starts the
//     background audio, which Chrome only allows after a tap on this page.
//   • Hidden page → the recorded announcement (or bell) plays now; popup when the page is
//     visible again (one popup per order, oldest first, so each OK acknowledges the order it
//     shows), spoken only if the background alert did not say it.
//   • One coordinated sound per update: the popup only shows text and vibrates.
//   • In-page OK / Snooze stop that order's announcements and its repeat cycles; a Snooze
//     reminder is never played for an order that has ended (Dine Flash rule).
//   • Mini View: the shared Mini View (dineflash/services/miniViewService.js) with Buffet
//     wording, opened and reopened as on Dine Flash (tracked order, page hidden, Chrome
//     auto-PiP, return to the page, "📌 Mini View" chip on the readiness bar). It shows the
//     order whose status changed last; when that order ends, an order still active takes over.
//
// Every entry point returns early unless the page is the Dine Flash Buffet surface.

import { createMiniViewService } from "../../dineflash/services/miniViewService.js?v=20261222_1";

// Buffet order statuses (core/config/status_choices.py "dine_flash_buffet"; the audio
// service's default for an order it has not seen a status for is "pending").
export const BUFFET_MINI_VIEW_PROFILE = Object.freeze({
    brand: "DINE FLASH BUFFET",
    defaultName: "Dine Flash Buffet",
    initialStatus: "pending",
    waitingStatuses: new Set(["created", "pending", "preparing"]),
    readyStatuses: new Set(["ready"]),
    statusText: {
        created: "🧾 ORDER PLACED",
        pending: "🧾 ORDER PLACED",
        preparing: "🍳 BEING PREPARED",
        ready: "🔔 READY TO COLLECT!",
        delivered: "✅ ORDER DELIVERED",
        cancelled: "ORDER CANCELLED",
        operation_closed: "THANK YOU",
    },
    waitingPill: (status, tick) => (status === "preparing"
        ? (tick % 2 === 0 ? "🍳 BEING PREPARED..." : "🍽 BEING PREPARED...")
        : (tick % 2 === 0 ? "🧾 ORDER PLACED..." : "⏳ ORDER PLACED...")),
    readyHead: "READY TO COLLECT",
    liveHead: "LIVE ORDER",
    numberLabel: "Order",
    idleTitle: "Ready for Orders",
    idleLine: "Enter your token number — live updates appear here",
    inlineId: "bf-mini-bar",
    anchorBarId: "bf-push-readiness-bar",
    logTag: "[buffet]",
});

const MiniView = createMiniViewService(BUFFET_MINI_VIEW_PROFILE);
// Updates that carry no order status: they refresh the order already shown, never switch to theirs.
const MESSAGE_TYPES = new Set(["buffet_manager", "buffet_pre_announcement"]);
const MINI_CLOSE_DELAY_MS = 5000;

let initialized = false;
let audio = null;             // BuffetBackgroundAudioService (passed in)
let showPopup = null;         // async (data, source) => notification popup, silent (vibration only)
let playFallbackSound = null; // (data) => existing notification sound
let onPermissionGranted = null;
// Popups waiting their turn, one per order (oldest first): orderKey -> { data, source, lockedAlert }.
const pendingPopups = new Map();
const unkeyedPopupKeys = new WeakMap();
let unkeyedPopupSeq = 0;
let popupOrderOnScreen = null;   // popup key of the popup on screen (null = none)
let popupFlushTimer = null;
let popupShowingCount = 0;       // in-flight showPopup calls (modal may not be open yet)
let popupShowSeq = 0;
let miniOrderKey = null;         // order on the Mini View
const miniLastStatus = new Map(); // orderKey -> last status seen by the Mini View
const miniLastSeen = new Map();   // orderKey -> update sequence (latest active order takes over)
let miniSeenSeq = 0;
let miniReopenArmed = false;
let miniCloseTimer = null;

function isBuffetPage() {
    return (
        typeof window !== "undefined" &&
        typeof window.BASE === "string" &&
        window.BASE.includes("/dine_flash_buffet/")
    );
}

function normalize(value) {
    return value === null || value === undefined ? "" : String(value).trim().toLowerCase();
}

function isTracking() {
    return Boolean(audio?.hasActiveOrder?.() || audio?.isActive?.());
}

/** Popup source of a reminder: manager messages keep their "new message" popup. */
function sourceOf(data) {
    return normalize(data?.type) === "buffet_manager" ? "notification" : "push";
}

// ── Readiness bar ────────────────────────────────────────────────────────────
function ensureStyles() {
    if (document.getElementById("bf-alert-ui-style")) return;
    const st = document.createElement("style");
    st.id = "bf-alert-ui-style";
    st.textContent = `
      .bf-push-readiness-bar{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:5px 10px;font-size:.74rem;font-weight:600;
        line-height:1.25;cursor:pointer;border-bottom:1px solid rgba(0,0,0,.06);user-select:none;-webkit-tap-highlight-color:transparent}
      .bf-push-readiness-bar[hidden]{display:none}
      .bf-push-readiness-bar .bf-push-readiness-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
      .bf-push-readiness-bar.bf-bar-action{background:#fff7ed;color:#c2410c;border-bottom-color:#fed7aa}
      .bf-push-readiness-bar.bf-bar-warn{background:#fef2f2;color:#b91c1c;border-bottom-color:#fecaca}
      .bf-push-readiness-bar.bf-bar-ok{background:#ecfdf5;color:#047857;border-bottom-color:#a7f3d0}
      .bf-mini-view-chip{flex:0 0 auto;border:1px solid #0284c7;background:linear-gradient(135deg,#f0f9ff 0%,#e0f2fe 100%);color:#075985;
        border-radius:999px;padding:2px 9px;font-size:.72rem;font-weight:700;cursor:pointer;box-shadow:0 2px 6px rgba(2,132,199,.16)}
      .bf-mini-view-chip[hidden]{display:none}
      .bf-mini-view-chip:active{transform:scale(.96)}
    `;
    document.head.appendChild(st);
}

function ensureBar() {
    let bar = document.getElementById("bf-push-readiness-bar");
    if (bar) return bar;
    const chat = document.getElementById("chat-container");
    if (!chat || !chat.parentNode) return null;
    bar = document.createElement("div");
    bar.id = "bf-push-readiness-bar";
    bar.className = "bf-push-readiness-bar";
    bar.setAttribute("role", "button");
    bar.setAttribute("tabindex", "0");
    bar.hidden = true;
    bar.innerHTML =
        '<span id="bf-push-readiness-text" class="bf-push-readiness-text"></span>' +
        '<button type="button" id="bf-mini-view-chip" class="bf-mini-view-chip" title="Show mini order tracker" hidden>📌 Mini View</button>';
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
    const textEl = document.getElementById("bf-push-readiness-text");
    bar.classList.remove("bf-bar-warn", "bf-bar-action", "bf-bar-ok");
    if (!isTracking()) {
        bar.hidden = true;
        return;
    }
    const chip = document.getElementById("bf-mini-view-chip");
    if (chip) chip.hidden = !MiniView.hasBooking();
    const perm = permissionState();
    if (perm === "denied") {
        bar.classList.add("bf-bar-warn");
        textEl.textContent = "🔕 Notifications blocked — Keep screen & sound ON (Tap to allow)";
    } else if (perm === "default") {
        bar.classList.add("bf-bar-action");
        textEl.textContent = "🔔 Tap to allow alerts & keep phone volume ON";
    } else if (audio?.isAlertPlaying?.()) {
        bar.classList.add("bf-bar-action");
        textEl.textContent = "🔇 Announcement playing — Tap to stop";
    } else if (!audio?.isPlaying?.()) {
        // Chrome has not let the page start its background audio yet (no tap on this page).
        bar.classList.add("bf-bar-action");
        textEl.textContent = "🔊 Tap here to turn on sound alerts for your order";
    } else {
        bar.classList.add("bf-bar-ok");
        textEl.textContent = "🔊 Keep sound & screen ON for alerts • Tap to test";
    }
    bar.hidden = false;
    reanchorInline();
}

/** Stop control: silence the announcement playing now; its popup (if any) is acknowledged too. */
function stopAlert() {
    if (!isBuffetPage()) return false;
    const stopped = Boolean(audio?.stopCurrentAlert?.("user_stop"));
    return stopped;
}

async function onBarTap(event) {
    if (event?.target?.closest?.(".bf-mini-view-chip")) {
        onMiniViewChipTap();
        return;
    }
    if (permissionState() === "granted" && audio?.isAlertPlaying?.() && stopAlert()) {
        try { window.AppUtils?.showToast?.("Announcement stopped"); } catch (_) {}
        setTimeout(updateBar, 100);
        return;
    }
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
        // An alert is playing: no test chime on top of it.
        window.AppUtils?.showToast?.("Sound alerts are on — an alert is playing");
    } else if (wasPlaying) {
        // "Tap to test": the alert sound the customer will hear.
        try { window.AppUtils?.playNotificationSound?.("alert_strong", 1); } catch (_) {}
    } else {
        window.AppUtils?.showToast?.("Sound alerts are on — keep the volume up");
    }
    setTimeout(updateBar, 400);
}

// ── Mini View (Dine Flash lifecycle, Buffet orders) ─────────────────────────
function noteOrderSeen(key) {
    miniLastSeen.set(key, ++miniSeenSeq);
}

/** Put an order known to the audio service on the Mini View (status as the audio service holds it). */
function showOrderOnMiniView(key) {
    const info = key ? audio?.getOrderState?.(key) : null;
    if (!info || !info.tokenNo) return false;
    miniOrderKey = key;
    miniLastStatus.set(key, info.status);
    MiniView.updateState({
        booking_id: key,
        booking_no: info.tokenNo,
        status: info.status,
        alias_name: info.outlet || undefined,
    });
    return true;
}

/** Active order updated most recently (null = none). */
function latestActiveOrderKey() {
    let best = null;
    for (const key of audio?.activeOrderKeys?.() || []) {
        if (!best || (miniLastSeen.get(key) || 0) >= (miniLastSeen.get(best) || 0)) best = key;
    }
    return best;
}

function isShownOrderActive() {
    return Boolean(miniOrderKey && audio?.getOrderState?.(miniOrderKey)?.active);
}

function reanchorInline() {
    if (MiniView.isInlineVisible()) MiniView.showInline(null, { force: true });
}

function openMiniViewOrCard() {
    if (!MiniView.hasBooking()) return;
    void MiniView.open(null, { silent: true }).then((ok) => {
        if (!ok) MiniView.showInline(null, { force: true });
    });
}

/**
 * The order on the Mini View ended: after 5 s an order still active takes over; with none
 * left, the window and card close (page close — not a customer dismissal).
 */
function closeMiniViewLater() {
    if (miniCloseTimer) clearTimeout(miniCloseTimer);
    miniCloseTimer = setTimeout(() => {
        miniCloseTimer = null;
        if (isShownOrderActive()) return;
        const next = latestActiveOrderKey();
        if (next) {
            showOrderOnMiniView(next);
            updateBar();
            return;
        }
        MiniView.hideInline();
        void MiniView.close();
    }, MINI_CLOSE_DELAY_MS);
}

function isMiniViewAutoEligible() {
    return MiniView.hasBooking() && MiniView.isSupported() && !MiniView.isActive() && !MiniView.wasDismissed();
}

function reopenMiniViewOnTap(ev) {
    miniReopenArmed = false;
    if (ev?.target?.closest?.(".bf-mini-view-chip, #bf-mini-bar")) return; // these open it themselves
    if (!isMiniViewAutoEligible()) return;
    void MiniView.open(null, { silent: true }).then((ok) => {
        if (ok) { try { MiniView.hideInline(); } catch (_) {} }
    });
}

/** "📌 Mini View" chip: in-page card (tap it to float), or close what is open. */
function onMiniViewChipTap() {
    try { window.AppUtils?.unlockNotificationSound?.(); } catch (_) {}
    try { audio?.startFromGesture?.(); } catch (_) {}
    void MiniView.toggle();
    setTimeout(updateBar, 400);
}

function onAutoPipRequest() {
    if (!isMiniViewAutoEligible()) return;
    void MiniView.open(null, { silent: true });
}

// ── One popup per order, one coordinated alert per update ───────────────────

/** Non-empty queue/screen key: the order (outlet + token), or a stable per-payload fallback. */
function popupKeyOf(data) {
    const key = audio?.orderKeyOf?.(data) || "";
    if (key) return key;
    if (data && typeof data === "object") {
        let k = unkeyedPopupKeys.get(data);
        if (!k) {
            k = `__unkeyed_${++unkeyedPopupSeq}`;
            unkeyedPopupKeys.set(data, k);
        }
        return k;
    }
    return `__unkeyed_${++unkeyedPopupSeq}`;
}

/** Queue a popup behind the one on screen; a newer update of the same order replaces its entry. */
function queuePopup(pushData, source, lockedAlert) {
    const key = popupKeyOf(pushData);
    const prev = pendingPopups.get(key);
    pendingPopups.set(key, { data: pushData, source, lockedAlert: lockedAlert || prev?.lockedAlert || null });
}

/** Show a popup now and mark its order as the one on screen. Resolves true if it was shown. */
async function showPopupFor(pushData, source) {
    const key = popupKeyOf(pushData);
    const seq = ++popupShowSeq;
    popupOrderOnScreen = key; // reserved before the await so a concurrent update queues behind it
    popupShowingCount += 1;
    let shown = false;
    try {
        shown = (await showPopup?.(pushData, source)) !== false;
    } catch (e) {
        console.warn("[buffet] popup failed:", e);
    } finally {
        popupShowingCount = Math.max(0, popupShowingCount - 1);
    }
    if (!shown && popupOrderOnScreen === key && popupShowSeq === seq) popupOrderOnScreen = null;
    return shown;
}

/** Popup closed (OK, Snooze or dismissed): show the next order's popup once the modal has gone. */
function onPopupClosed() {
    popupOrderOnScreen = null;
    if (popupFlushTimer) clearTimeout(popupFlushTimer);
    // Bootstrap ignores show() while the modal is still hiding: wait for `hidden.bs.modal`
    // (bound in init), with this timer as the fallback when that event never comes.
    popupFlushTimer = setTimeout(() => {
        popupFlushTimer = null;
        void flushPendingAlerts();
    }, 800);
}

/** Notification modal state (Bootstrap 5.3 internals, `show` class as fallback). null = no modal. */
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

function isModalStillShowing() {
    return Boolean(modalState()?.busy);
}

/** Order whose popup is on screen; forgotten if the modal has been closed some other way. */
function orderOnScreen() {
    const state = modalState();
    if (popupOrderOnScreen && state && !state.open && popupShowingCount === 0) popupOrderOnScreen = null;
    return popupOrderOnScreen;
}

/** Hidden page: popup waits until the customer is back; failed background alert → existing sound. */
function deferPopup(pushData, source, lockedAlert) {
    queuePopup(pushData, source, lockedAlert);
    audio?.awaitAcknowledgement?.(pushData); // cycles continue until OK / Snooze on that popup
    if (lockedAlert && lockedAlert.started) {
        // The background alert could not start at all: play the existing notification sound.
        Promise.resolve(lockedAlert.started)
            .then((started) => { if (!started) playFallbackSound?.(pushData); })
            .catch(() => playFallbackSound?.(pushData));
    }
}

/**
 * Popup for an update whose sound is (or was) handled by the audio service.
 * Visible: silent popup now. Hidden: popup on return.
 * Returns false outside Buffet (callers then use their existing path).
 */
async function presentAlert(pushData, source, lockedAlert) {
    if (!isBuffetPage() || !pushData) return false;
    if (document.visibilityState !== "visible") {
        deferPopup(pushData, source, lockedAlert);
        return true;
    }
    const key = popupKeyOf(pushData);
    const onScreen = orderOnScreen();
    if (onScreen && onScreen !== key) {
        // Another order's popup is on screen: this one waits for its OK instead of replacing it
        // (its message was already spoken, so no replay when it is shown).
        queuePopup(pushData, source, null);
        audio?.awaitAcknowledgement?.(pushData);
        return true;
    }
    const shown = await showPopupFor(pushData, source);
    // Popup on screen → its alert repeats in cycles until OK / Snooze.
    if (shown) audio?.awaitAcknowledgement?.(pushData);
    else audio?.dropAcknowledgement?.(pushData);
    return true;
}

/** Updates that do not arrive as a push (Snooze, repeat cycles, order entry `usercheck`). */
async function remind(data, source = "push") {
    if (!isBuffetPage() || !data) return false;
    const record = audio?.announce?.(data) || null;
    return presentAlert(data, source, record);
}

/**
 * Back on the page (or the previous popup closed): show the oldest waiting popup — one at a
 * time, so each OK acknowledges the order it shows; speak it if the background alert did not.
 */
async function flushPendingAlerts() {
    while (document.visibilityState === "visible" && pendingPopups.size) {
        let key;
        const onScreen = orderOnScreen();
        if (onScreen) {
            // A newer update of the order on screen replaces its popup; other orders wait.
            if (!pendingPopups.has(onScreen)) return;
            key = onScreen;
        } else {
            if (isModalStillShowing()) return; // still hiding: `hidden.bs.modal` flushes again
            key = pendingPopups.keys().next().value;
        }
        const pending = pendingPopups.get(key);
        pendingPopups.delete(key);
        const shown = await showPopupFor(pending.data, pending.source);
        if (!shown) audio?.dropAcknowledgement?.(pending.data);
        let spoken = false;
        try {
            spoken = Boolean(pending.lockedAlert?.spoken && (await pending.lockedAlert.spoken));
        } catch (_) {}
        // Background bell / failed alert: say it now, queued behind anything playing.
        if (!spoken && pending.lockedAlert) audio?.announce?.(pending.data, { speechOnly: true });
        if (shown) return; // the next one follows this popup's OK / Snooze
    }
}

/**
 * In-page OK / Snooze (notificationService onBuffetAcknowledge): stop that order's current
 * and queued alerts and its next cycle. Snooze's own reminder is scheduled by
 * notificationService. Opening the page from the Android notification never comes here.
 */
function onAcknowledge(data, action) {
    if (!isBuffetPage() || !data) return false;
    const key = popupKeyOf(data);
    pendingPopups.delete(key);
    if (!key.startsWith("__unkeyed_")) audio?.acknowledgeOrder?.(key, action === "snooze" ? "snooze" : "ok");
    if (popupOrderOnScreen === key) onPopupClosed(); // next order's popup, if any
    return true;
}

/** Snooze reminder (also restored after reload): never for an order that has since ended. */
async function remindAfterSnooze(data) {
    if (!isBuffetPage() || !data) return false;
    if (audio?.isFinalPayload?.(data) || audio?.isOrderClosed?.(data)) return false;
    return remind(data, sourceOf(data));
}

// ── Hooks called from scripts.js (after the audio service has taken the update) ──
/** Order entry / reload (status check response): that order goes on the Mini View. */
function onOrderTracked(data) {
    if (!isBuffetPage()) return;
    const key = data ? audio?.orderKeyOf?.(data) : "";
    if (key && showOrderOnMiniView(key)) {
        noteOrderSeen(key);
        if (!isShownOrderActive()) closeMiniViewLater();
        else if (!MiniView.isActive()) openMiniViewOrCard();
    }
    updateBar();
}

/**
 * A change of order status moves the Mini View to that order; other updates (item changes
 * without an order-status change, manager messages) only refresh the order already shown.
 */
function onPushStatusUpdate(pushData) {
    if (!isBuffetPage()) return;
    const key = pushData ? audio?.orderKeyOf?.(pushData) : "";
    const info = key ? audio?.getOrderState?.(key) : null;
    if (info) {
        noteOrderSeen(key);
        // A first update of an order not seen before counts as a change (a new order).
        const statusChanged = miniLastStatus.get(key) !== info.status;
        const isMessage = MESSAGE_TYPES.has(normalize(pushData.type));
        if (key === miniOrderKey || !miniOrderKey || (!isMessage && (statusChanged || !isShownOrderActive()))) {
            showOrderOnMiniView(key);
        } else {
            miniLastStatus.set(key, info.status);
        }
        if (key === miniOrderKey && !info.active) closeMiniViewLater();
    }
    updateBar();
}

function onVisibilityChange() {
    if (document.visibilityState === "hidden") {
        // Leaving the browser: floating Mini View for the order shown (any status), unless the
        // customer dismissed it for this order / status.
        if (isMiniViewAutoEligible()) void MiniView.open(null, { silent: true });
        return;
    }
    if (document.visibilityState !== "visible") return;
    void flushPendingAlerts();
    updateBar();
    if (!isMiniViewAutoEligible()) return;
    // Back on screen with the floating window closed: show the card now; the first tap floats it.
    try { MiniView.showInline(null, { force: true }); } catch (_) {}
    if (!miniReopenArmed) {
        miniReopenArmed = true;
        document.addEventListener("pointerdown", reopenMiniViewOnTap, { once: true, passive: true });
    }
}

function init(options = {}) {
    if (initialized || !isBuffetPage()) return;
    initialized = true;
    audio = options.audio || null;
    showPopup = options.showPopup || null;
    playFallbackSound = options.playFallbackSound || null;
    onPermissionGranted = options.onPermissionGranted || null;
    // Next cycle of an unacknowledged alert: popup again + spoken message / bell.
    audio?.setRepeatHandler?.((data) => { void remind(data, sourceOf(data)); });

    ensureStyles();
    ensureBar();
    if (MiniView.isSupported()) MiniView.prepare();

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("buffet:auto-pip-request", onAutoPipRequest);
    // Popup gone (OK / Snooze / dismissed): the next order's waiting popup, if any.
    document.getElementById("notificationModal")?.addEventListener?.("hidden.bs.modal", () => {
        if (popupFlushTimer) { clearTimeout(popupFlushTimer); popupFlushTimer = null; }
        popupOrderOnScreen = null;
        void flushPendingAlerts();
    });
    window.addEventListener("buffet:keepalive-blocked", updateBar);
    // Background alert finished: replay a deferred popup if the page is on screen.
    window.addEventListener("buffet:alert-active", updateBar);
    window.addEventListener("buffet:alert-idle", () => { void flushPendingAlerts(); updateBar(); });
    // First tap anywhere: prepare the floating window (sound is unlocked by the bar / chip).
    const firstTap = () => {
        try { if (MiniView.isSupported()) MiniView.prepare(); } catch (_) {}
        setTimeout(updateBar, 400);
    };
    document.addEventListener("touchend", firstTap, { once: true, passive: true });
    document.addEventListener("click", firstTap, { once: true, passive: true });
}

const BuffetAlertUi = {
    init,
    onOrderTracked,
    onPushStatusUpdate,
    presentAlert,
    remind,
    stopAlert,
    remindAfterSnooze,
    onAcknowledge,
    flushPendingAlerts,
    updateBar,
    miniView: MiniView,
};

export default BuffetAlertUi;
