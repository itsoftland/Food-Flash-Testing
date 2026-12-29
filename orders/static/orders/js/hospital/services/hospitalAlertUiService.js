// Hospital Flash ONLY — page-side alert UI around the Hospital background audio.
//
// Adapted from the Buffet alert UI (buffet/services/buffetAlertUiService.js):
//   • "Tap here to turn on sound alerts" readiness bar — its tap also starts the
//     background audio, which Chrome only allows after a tap on this page.
//   • Hidden page → the server-made announcement (or bell) plays now; popup when the page is
//     visible again (one popup per department visit, oldest first, so each OK acknowledges
//     the visit it shows), spoken only if the background alert did not say it.
//   • One coordinated sound per update: the popup only shows text and vibrates.
//   • In-page OK / Snooze stop that visit's announcements and its repeat cycles; a Snooze
//     reminder is never played for a visit that has ended.
//   • Mini View: the shared Mini View (dineflash/services/miniViewService.js) with Hospital
//     wording. After the token is registered the in-page card is shown; the floating window
//     (Android picture-in-picture) opens only from a tap — on the card, the first tap after
//     returning to the page — or from Chrome's automatic picture-in-picture action. It shows
//     the visit whose status changed last, but a called visit is never replaced by one that
//     is not called, and a visit that has ended never takes over. When the visit shown ends,
//     another active visit (called first) takes over at once; with none left, the final status
//     stays for 5 s before the Mini View closes. Status always comes from the audio service's
//     visit state, never from a payload.
//
// Every entry point returns early unless the page is the Hospital Flash surface.

import { createMiniViewService } from "../../dineflash/services/miniViewService.js?v=20261222_1";
import { hospitalFlashClientDiag } from "../hospitalFlashDiag.js";

// Hospital department visit statuses (hospitalBackgroundAudioService STATUS_KINDS). There is
// deliberately no "almost your turn" state: a pre-announcement leaves the visit "waiting".
export const HOSPITAL_MINI_VIEW_PROFILE = Object.freeze({
    brand: "HOSPITAL FLASH",
    defaultName: "Hospital Flash",
    initialStatus: "waiting",
    waitingStatuses: new Set(["registered", "waiting"]),
    readyStatuses: new Set(["called"]),
    statusText: {
        registered: "📝 TOKEN REGISTERED",
        waiting: "⏳ PLEASE WAIT",
        called: "🔔 PLEASE PROCEED NOW",
        completed: "✅ VISIT COMPLETED",
        cancelled: "VISIT CANCELLED",
    },
    waitingPill: (status, tick) => (status === "registered"
        ? (tick % 2 === 0 ? "📝 TOKEN REGISTERED..." : "⏳ TOKEN REGISTERED...")
        : (tick % 2 === 0 ? "⏳ PLEASE WAIT..." : "🏥 PLEASE WAIT...")),
    readyHead: "NOW CALLING",
    liveHead: "LIVE TOKEN",
    numberLabel: "Token",
    idleTitle: "Ready for Token",
    idleLine: "Enter your token number — live updates appear here",
    inlineId: "hf-mini-bar",
    anchorBarId: "hf-push-readiness-bar",
    logTag: "[hospital_flash]",
});

const MiniView = createMiniViewService(HOSPITAL_MINI_VIEW_PROFILE);
// Updates that carry no visit status: they refresh the visit already shown, never switch to theirs.
const MESSAGE_TYPES = new Set(["hospital_manager", "hospital_pre_announcement"]);
const MINI_CLOSE_DELAY_MS = 5000;

let initialized = false;
let audio = null;             // HospitalBackgroundAudioService (passed in)
let showPopup = null;         // async (data, source) => notification popup, silent (vibration only)
let playFallbackSound = null; // (data) => existing notification sound
let onPermissionGranted = null;
// Popups waiting their turn, one per visit (oldest first): alertKey -> { data, source, lockedAlert }.
const pendingPopups = new Map();
const unkeyedPopupKeys = new WeakMap();
let unkeyedPopupSeq = 0;
let popupVisitOnScreen = null;   // popup key of the popup on screen (null = none)
let popupFlushTimer = null;
let popupShowingCount = 0;       // in-flight showPopup calls (modal may not be open yet)
let popupShowSeq = 0;
let miniVisitKey = null;          // visit on the Mini View
const miniLastStatus = new Map(); // alertKey -> last status seen by the Mini View
const miniLastSeen = new Map();   // alertKey -> update sequence (handover: called first, then most recent)
let miniSeenSeq = 0;
let miniReopenArmed = false;
let miniCloseTimer = null;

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

function isTracking() {
    return Boolean(audio?.hasActiveVisit?.() || audio?.isActive?.());
}

/** Popup source of a reminder: staff messages keep their "new message" popup. */
function sourceOf(data) {
    return normalize(data?.type) === "hospital_manager" ? "notification" : "push";
}

// ── Readiness bar ────────────────────────────────────────────────────────────
function ensureStyles() {
    if (document.getElementById("hf-alert-ui-style")) return;
    const st = document.createElement("style");
    st.id = "hf-alert-ui-style";
    st.textContent = `
      .hf-push-readiness-bar{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:5px 10px;font-size:.74rem;font-weight:600;
        line-height:1.25;cursor:pointer;border-bottom:1px solid rgba(0,0,0,.06);user-select:none;-webkit-tap-highlight-color:transparent}
      .hf-push-readiness-bar[hidden]{display:none}
      .hf-push-readiness-bar .hf-push-readiness-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
      .hf-push-readiness-bar.hf-bar-action{background:#fff7ed;color:#c2410c;border-bottom-color:#fed7aa}
      .hf-push-readiness-bar.hf-bar-warn{background:#fef2f2;color:#b91c1c;border-bottom-color:#fecaca}
      .hf-push-readiness-bar.hf-bar-ok{background:#ecfdf5;color:#047857;border-bottom-color:#a7f3d0}
      .hf-mini-view-chip{flex:0 0 auto;border:1px solid #0284c7;background:linear-gradient(135deg,#f0f9ff 0%,#e0f2fe 100%);color:#075985;
        border-radius:999px;padding:2px 9px;font-size:.72rem;font-weight:700;cursor:pointer;box-shadow:0 2px 6px rgba(2,132,199,.16)}
      .hf-mini-view-chip[hidden]{display:none}
      .hf-mini-view-chip:active{transform:scale(.96)}
    `;
    document.head.appendChild(st);
}

function ensureBar() {
    let bar = document.getElementById("hf-push-readiness-bar");
    if (bar) return bar;
    const chat = document.getElementById("chat-container");
    if (!chat || !chat.parentNode) return null;
    bar = document.createElement("div");
    bar.id = "hf-push-readiness-bar";
    bar.className = "hf-push-readiness-bar";
    bar.setAttribute("role", "button");
    bar.setAttribute("tabindex", "0");
    bar.hidden = true;
    bar.innerHTML =
        '<span id="hf-push-readiness-text" class="hf-push-readiness-text"></span>' +
        '<button type="button" id="hf-mini-view-chip" class="hf-mini-view-chip" title="Show mini token tracker" hidden>📌 Mini View</button>';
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
    const textEl = document.getElementById("hf-push-readiness-text");
    bar.classList.remove("hf-bar-warn", "hf-bar-action", "hf-bar-ok");
    if (!isTracking()) {
        bar.hidden = true;
        return;
    }
    const chip = document.getElementById("hf-mini-view-chip");
    if (chip) chip.hidden = !MiniView.hasBooking();
    const perm = permissionState();
    if (perm === "denied") {
        bar.classList.add("hf-bar-warn");
        textEl.textContent = "🔕 Notifications blocked — Keep screen & sound ON (Tap to allow)";
    } else if (perm === "default") {
        bar.classList.add("hf-bar-action");
        textEl.textContent = "🔔 Tap to allow alerts & keep phone volume ON";
    } else if (audio?.isAlertPlaying?.()) {
        bar.classList.add("hf-bar-action");
        textEl.textContent = "🔇 Announcement playing — Tap to stop";
    } else if (!audio?.isPlaying?.()) {
        // Chrome has not let the page start its background audio yet (no tap on this page).
        bar.classList.add("hf-bar-action");
        textEl.textContent = "🔊 Tap here to turn on sound alerts for your token";
    } else {
        bar.classList.add("hf-bar-ok");
        textEl.textContent = "🔊 Keep sound & screen ON for alerts • Tap to test";
    }
    bar.hidden = false;
    reanchorInline();
}

/** Stop control: silence the announcement playing now (that visit is acknowledged, like OK). */
function stopAlert() {
    if (!isHospitalPage()) return false;
    return Boolean(audio?.stopCurrentAlert?.("user_stop"));
}

async function onBarTap(event) {
    if (event?.target?.closest?.(".hf-mini-view-chip")) {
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
        // "Tap to test": the alert sound the patient will hear.
        try { window.AppUtils?.playNotificationSound?.("alert_strong", 1); } catch (_) {}
    } else {
        window.AppUtils?.showToast?.("Sound alerts are on — keep the volume up");
    }
    setTimeout(updateBar, 400);
}

// ── Mini View (Buffet lifecycle, Hospital department visits) ────────────────
function miniDiag(step, outcome, source) {
    try {
        hospitalFlashClientDiag(step, {
            outcome,
            reason: `src=${source}|vis=${document.visibilityState}|pip_el=${document.pictureInPictureElement ? 1 : 0}`,
            booking_id: MiniView.getState().bookingId,
        });
    } catch (_) {}
}

function noteVisitSeen(key) {
    miniLastSeen.set(key, ++miniSeenSeq);
}

/**
 * Put a visit known to the audio service on the Mini View. Status, token, department and
 * hospital name come from the audio service's visit state only (a staff message carries
 * chat text in `status`; the audio service never takes it as a visit status).
 */
function showVisitOnMiniView(key) {
    const info = key ? audio?.getVisitState?.(key) : null;
    if (!info || !info.bookingNo) return false;
    if (info.active && miniCloseTimer) {
        // An active visit is on the Mini View: the end-of-visit close no longer applies.
        clearTimeout(miniCloseTimer);
        miniCloseTimer = null;
    }
    miniVisitKey = key;
    miniLastStatus.set(key, info.status);
    MiniView.updateState({
        booking_id: key,
        booking_no: info.bookingNo,
        status: info.status,
        alias_name: info.outlet || undefined,
        // The department is shown only while the visit is called (Mini View place line).
        utility_name: info.status === "called" && info.department ? info.department : undefined,
    });
    return true;
}

function isCalled(info) {
    return Boolean(info?.active && info.status === "called");
}

/** Next visit for the Mini View: a called visit first, then the one updated most recently (null = none). */
function latestActiveVisitKey() {
    let best = null;
    let bestCalled = false;
    for (const key of audio?.activeVisitKeys?.() || []) {
        const called = isCalled(audio?.getVisitState?.(key));
        const newer = (miniLastSeen.get(key) || 0) >= (miniLastSeen.get(best) || 0);
        if (!best || (called && !bestCalled) || (called === bestCalled && newer)) {
            best = key;
            bestCalled = called;
        }
    }
    return best;
}

/**
 * May this visit replace the one on the Mini View? Never a visit that has ended, and never a
 * visit that is not called while the visit shown is being called.
 */
function canTakeOver(key, info) {
    if (!info?.active) return false;
    if (key === miniVisitKey) return true;
    const shown = miniVisitKey ? audio?.getVisitState?.(miniVisitKey) : null;
    return !(isCalled(shown) && !isCalled(info));
}

function isShownVisitActive() {
    return Boolean(miniVisitKey && audio?.getVisitState?.(miniVisitKey)?.active);
}

function reanchorInline() {
    if (MiniView.isInlineVisible()) MiniView.showInline(null, { force: true });
}

/** In-page card (automatic): never opens the floating window, which needs the patient's tap. */
function showMiniCard() {
    if (!MiniView.hasBooking() || MiniView.isActive()) return false;
    try {
        return MiniView.showInline(null, { force: true, auto: true });
    } catch (_) {
        return false;
    }
}

/** Another active visit goes on the Mini View; on screen, its card is shown (unless the window is open). */
function handOverTo(key) {
    if (!showVisitOnMiniView(key)) return false;
    if (document.visibilityState === "visible" && !MiniView.wasDismissed()) showMiniCard();
    return true;
}

/**
 * The visit on the Mini View ended: another active visit (called first) takes over at once;
 * with none left, the final status stays for 5 s, then the window and card close (page
 * close — not a patient dismissal).
 */
function onShownVisitEnded() {
    const next = latestActiveVisitKey();
    if (next && handOverTo(next)) return;
    closeMiniViewLater();
}

function closeMiniViewLater() {
    if (miniCloseTimer) clearTimeout(miniCloseTimer);
    miniCloseTimer = setTimeout(() => {
        miniCloseTimer = null;
        if (isShownVisitActive()) return;
        // A visit that became active without passing through a push (e.g. a status fetch).
        const next = latestActiveVisitKey();
        if (next && handOverTo(next)) {
            updateBar();
            return;
        }
        MiniView.hideInline();
        void MiniView.close();
    }, MINI_CLOSE_DELAY_MS);
}

/** Automatic card: a visit is shown and active, nothing open, not closed by the patient (✕). */
function isMiniCardEligible() {
    return MiniView.hasBooking() && isShownVisitActive() && !MiniView.isActive() && !MiniView.wasDismissed();
}

/** Floating window from a tap / Chrome's automatic picture-in-picture. */
function isMiniViewAutoEligible() {
    return isMiniCardEligible() && MiniView.isSupported();
}

function openMiniView(source) {
    void MiniView.open(null, { silent: true }).then((ok) => {
        if (ok) { try { MiniView.hideInline(); } catch (_) {} }
        miniDiag("HOSPITAL_MINI_VIEW_OPEN", ok ? "ok" : "failed", source);
    });
}

/**
 * First tap after returning to the page floats the card. `click` (not `pointerdown`): on
 * Android a touch pointerdown is not yet a user activation, so picture-in-picture is refused.
 */
function reopenMiniViewOnTap(ev) {
    miniReopenArmed = false;
    if (ev?.target?.closest?.(".hf-mini-view-chip, #hf-mini-bar")) return; // these open it themselves
    if (!isMiniViewAutoEligible()) return;
    openMiniView("return_tap");
}

function armReopenOnTap() {
    if (miniReopenArmed || !isMiniViewAutoEligible()) return;
    miniReopenArmed = true;
    document.addEventListener("click", reopenMiniViewOnTap, { once: true, passive: true });
}

/** "📌 Mini View" chip: in-page card (tap it to float), or close what is open. */
function onMiniViewChipTap() {
    try { window.AppUtils?.unlockNotificationSound?.(); } catch (_) {}
    try { audio?.startFromGesture?.(); } catch (_) {}
    try { MiniView.prepare(); } catch (_) {}
    void MiniView.toggle();
    setTimeout(updateBar, 400);
}

function onAutoPipRequest() {
    if (!isMiniViewAutoEligible()) return;
    openMiniView("auto_pip");
}

// ── One popup per visit, one coordinated alert per update ───────────────────

/** Non-empty queue/screen key: the visit (outlet + booking_id + department), or a per-payload fallback. */
function popupKeyOf(data) {
    const key = audio?.alertKeyOf?.(data) || "";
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

/** Queue a popup behind the one on screen; a newer update of the same visit replaces its entry. */
function queuePopup(pushData, source, lockedAlert) {
    const key = popupKeyOf(pushData);
    const prev = pendingPopups.get(key);
    pendingPopups.set(key, { data: pushData, source, lockedAlert: lockedAlert || prev?.lockedAlert || null });
}

/** Show a popup now and mark its visit as the one on screen. Resolves true if it was shown. */
async function showPopupFor(pushData, source) {
    const key = popupKeyOf(pushData);
    const seq = ++popupShowSeq;
    popupVisitOnScreen = key; // reserved before the await so a concurrent update queues behind it
    popupShowingCount += 1;
    let shown = false;
    try {
        shown = (await showPopup?.(pushData, source)) !== false;
    } catch (e) {
        console.warn("[hospital_flash] popup failed:", e);
    } finally {
        popupShowingCount = Math.max(0, popupShowingCount - 1);
    }
    if (!shown && popupVisitOnScreen === key && popupShowSeq === seq) popupVisitOnScreen = null;
    return shown;
}

/** Popup closed (OK, Snooze or dismissed): show the next visit's popup once the modal has gone. */
function onPopupClosed() {
    popupVisitOnScreen = null;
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

/** Visit whose popup is on screen; forgotten if the modal has been closed some other way. */
function visitOnScreen() {
    const state = modalState();
    if (popupVisitOnScreen && state && !state.open && popupShowingCount === 0) popupVisitOnScreen = null;
    return popupVisitOnScreen;
}

/** Hidden page: popup waits until the patient is back; failed background alert → existing sound. */
function deferPopup(pushData, source, lockedAlert) {
    queuePopup(pushData, source, lockedAlert);
    audio?.awaitAcknowledgement?.(pushData); // "called" cycles continue until OK / Snooze on that popup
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
 * Returns false outside Hospital Flash (callers then use their existing path).
 */
async function presentAlert(pushData, source, lockedAlert) {
    if (!isHospitalPage() || !pushData) return false;
    if (document.visibilityState !== "visible") {
        deferPopup(pushData, source, lockedAlert);
        return true;
    }
    const key = popupKeyOf(pushData);
    const onScreen = visitOnScreen();
    if (onScreen && onScreen !== key) {
        // Another visit's popup is on screen: this one waits for its OK instead of replacing it
        // (its message was already spoken, so no replay when it is shown).
        queuePopup(pushData, source, null);
        audio?.awaitAcknowledgement?.(pushData);
        return true;
    }
    const shown = await showPopupFor(pushData, source);
    // Popup on screen → a "called" alert repeats in cycles until OK / Snooze.
    if (shown) audio?.awaitAcknowledgement?.(pushData);
    else audio?.dropAcknowledgement?.(pushData);
    return true;
}

/** Updates that do not arrive as a push (Snooze, repeat cycles, the patient's own token entry). */
async function remind(data, source = "push") {
    if (!isHospitalPage() || !data) return false;
    const record = audio?.announce?.(data) || null;
    return presentAlert(data, source, record);
}

/**
 * Back on the page (or the previous popup closed): show the oldest waiting popup — one at a
 * time, so each OK acknowledges the visit it shows; speak it if the background alert did not.
 */
async function flushPendingAlerts() {
    while (document.visibilityState === "visible" && pendingPopups.size) {
        let key;
        const onScreen = visitOnScreen();
        if (onScreen) {
            // A newer update of the visit on screen replaces its popup; other visits wait.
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
 * In-page OK / Snooze (notificationService onHospitalAcknowledge): stop that visit's current
 * and queued alerts and its next cycle. Snooze's own reminder is scheduled by
 * notificationService. Opening the page from the Android notification never comes here.
 */
function onAcknowledge(data, action) {
    if (!isHospitalPage() || !data) return false;
    const key = popupKeyOf(data);
    pendingPopups.delete(key);
    if (!key.startsWith("__unkeyed_")) audio?.acknowledgeVisit?.(key, action === "snooze" ? "snooze" : "ok");
    if (popupVisitOnScreen === key) onPopupClosed(); // next visit's popup, if any
    return true;
}

/** Snooze reminder (also restored after reload): never for a visit that has since ended. */
async function remindAfterSnooze(data) {
    if (!isHospitalPage() || !data) return false;
    if (audio?.isFinalPayload?.(data) || audio?.isVisitClosed?.(data)) return false;
    return remind(data, sourceOf(data));
}

// ── Hooks called from scripts.js (after the audio service has taken the update) ──
/**
 * Token registration / reload (status check response): a single visit goes on the Mini View;
 * a registration snapshot (departments[]) keeps the visit shown if still active (unless a
 * called visit should replace it), else the next active one. Each tracked visit's status is
 * recorded, so a later push with the same status is not a change. The in-page card is shown;
 * the floating window waits for a tap.
 */
function onVisitsTracked(data) {
    if (!isHospitalPage()) return;
    const single = data && !Array.isArray(data.departments) ? audio?.alertKeyOf?.(data) : "";
    const tracked = single ? [single] : (audio?.activeVisitKeys?.() || []);
    for (const key of tracked) {
        noteVisitSeen(key);
        const info = audio?.getVisitState?.(key);
        if (info) miniLastStatus.set(key, info.status);
    }
    if (single && single === miniVisitKey) {
        // The visit already shown: refresh it (it may have ended meanwhile).
        showVisitOnMiniView(single);
        if (!isShownVisitActive()) onShownVisitEnded();
        else if (!MiniView.wasDismissed()) showMiniCard();
        updateBar();
        return;
    }
    let key = null;
    if (single) {
        if (canTakeOver(single, audio?.getVisitState?.(single))) key = single;
    } else {
        // The visit shown stays unless it is not called and a called visit exists.
        const next = latestActiveVisitKey();
        const shown = isShownVisitActive() ? audio?.getVisitState?.(miniVisitKey) : null;
        key = shown && (isCalled(shown) || !isCalled(audio?.getVisitState?.(next))) ? miniVisitKey : next;
    }
    if (key && showVisitOnMiniView(key) && !MiniView.wasDismissed()) showMiniCard();
    updateBar();
}

/**
 * A change of visit status moves the Mini View to that visit (see canTakeOver); other updates
 * (staff messages, pre-announcements, repeated pushes) only refresh the visit already shown.
 */
function onPushStatusUpdate(pushData) {
    if (!isHospitalPage()) return;
    const key = pushData ? audio?.alertKeyOf?.(pushData) : "";
    const info = key ? audio?.getVisitState?.(key) : null;
    if (info) {
        noteVisitSeen(key);
        // A first update of a visit not seen before counts as a change (a new visit).
        const statusChanged = miniLastStatus.get(key) !== info.status;
        const isMessage = MESSAGE_TYPES.has(normalize(pushData.type));
        if (key === miniVisitKey) {
            showVisitOnMiniView(key);
            if (!info.active) {
                onShownVisitEnded();
            } else if (statusChanged && document.visibilityState === "visible" && !MiniView.wasDismissed()) {
                showMiniCard(); // card closed with ✕ comes back when the visit is called
            }
        } else if (canTakeOver(key, info) && (!miniVisitKey || (!isMessage && (statusChanged || !isShownVisitActive())))) {
            showVisitOnMiniView(key);
            if (statusChanged && document.visibilityState === "visible" && !MiniView.wasDismissed()) showMiniCard();
        } else {
            miniLastStatus.set(key, info.status);
        }
    }
    updateBar();
}

function onVisibilityChange() {
    // Hidden: nothing here — picture-in-picture needs a tap (or Chrome's automatic action).
    if (document.visibilityState !== "visible") return;
    void flushPendingAlerts();
    updateBar();
    if (!isMiniCardEligible()) return;
    // Back on screen with the floating window closed: show the card now; the first tap floats it.
    showMiniCard();
    armReopenOnTap();
}

function init(options = {}) {
    if (initialized || !isHospitalPage()) return;
    initialized = true;
    audio = options.audio || null;
    showPopup = options.showPopup || null;
    playFallbackSound = options.playFallbackSound || null;
    onPermissionGranted = options.onPermissionGranted || null;
    // Next cycle of an unacknowledged "called" alert: popup again + spoken message / bell.
    audio?.setRepeatHandler?.((data) => { void remind(data, sourceOf(data)); });

    ensureStyles();
    ensureBar();
    if (MiniView.isSupported()) MiniView.prepare();

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("hospital:auto-pip-request", onAutoPipRequest);
    // Popup gone (OK / Snooze / dismissed): the next visit's waiting popup, if any.
    document.getElementById("notificationModal")?.addEventListener?.("hidden.bs.modal", () => {
        if (popupFlushTimer) { clearTimeout(popupFlushTimer); popupFlushTimer = null; }
        popupVisitOnScreen = null;
        void flushPendingAlerts();
    });
    window.addEventListener("hospital:keepalive-blocked", updateBar);
    window.addEventListener("hospital:alert-active", updateBar);
    // Background alert finished: replay a deferred popup if the page is on screen.
    window.addEventListener("hospital:alert-idle", () => { void flushPendingAlerts(); updateBar(); });
    // First tap anywhere: prepare the floating window (sound is unlocked by the bar / chip).
    const firstTap = () => {
        try { if (MiniView.isSupported()) MiniView.prepare(); } catch (_) {}
        setTimeout(updateBar, 400);
    };
    document.addEventListener("touchend", firstTap, { once: true, passive: true });
    document.addEventListener("click", firstTap, { once: true, passive: true });
}

const HospitalAlertUi = {
    init,
    onVisitsTracked,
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

export default HospitalAlertUi;
