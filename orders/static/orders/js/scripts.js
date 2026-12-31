import { IosPwaInstallService } from './services/iosPwaInstallService.js';
import { AddOutletService } from "./services/addOutletService.js?v=20261027_1";
import { MenuModalService } from './services/menuModalService.js';
import { FeedbackService } from "./services/feedBackService.js?v=20261221_1";
import { PermissionService } from "./services/permissionService.js?v=20261231_1";
import { VendorUIService } from "./services/vendorUIService.js?v=20261223_1";
import { updateChatOnPush, appendMessage, clearReplyMode, saveChat } from "./services/chatService.js?v=20261221_1";
import { PushSubscriptionService } from "./services/pushSubscriptionService.js?v=20261231_1";
import { PushHealthMonitorService } from "./services/pushHealthMonitorService.js?v=20261231_1";
import { ChatRestoreService } from "./services/chatRestoreService.js?v=20261223_1";
import { ChatSyncService } from "./services/chatSyncService.js?v=20261223_1";
import { hydrateServerLogoElement } from "./services/welcomeMessageService.js";
import { ChatTemplateService } from "./services/chatTemplateService.js?v=20261221_1";
import { maskSequenceCode } from "./services/clipBoardService.js"
import { savePassengerInfo, getPassengerName } from './services/passengerInfoService.js';
import BookingMappingService from "./dineflash/services/bookingMappingService.js?v=20261027_1";
import DineFlashBackgroundAudioService from "./dineflash/services/backgroundAudioKeepAliveService.js?v=20261229_1";
import DineFlashBackgroundAlertUi from "./dineflash/services/backgroundAlertUiService.js?v=20261221_5";
import {
    getStoredBatchId,
    getStoredBookingId,
    saveBatchId,
    saveBookingId,
    clearHospitalTrackingIds,
    normalizeRegistrationBatchId,
    normalizeHospitalBookingId,
    isHospitalBatchPayload,
    HOSPITAL_MANAGER_PUSH_TYPE,
} from "./hospital/hospitalCommon.js?v=20261030_1";
import { hospitalFlashClientDiag } from "./hospital/hospitalFlashDiag.js?v=20260910_1";


window.maskSequenceCode = maskSequenceCode

function onDOMReady(callback) {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', callback);
    } else {
        callback();
    }
}
onDOMReady(async function () {
    const normalizeProjectName = (value) =>
        String(value || '').toLowerCase().replace(/[_-]/g, '').trim();

    const lockDineFlashHomeOnBack = () => {
        const path = (window.location?.pathname || "").toLowerCase();
        const isDineFlashHome = path.includes("/dine_flash/home/");
        const isDineFlashBuffetHome = path.includes("/dine_flash_buffet/home/");
        if (!isDineFlashHome && !isDineFlashBuffetHome) return;

        // Keep users on Dine Flash home when browser Back is pressed.
        // Build a small same-URL history buffer and refill it on popstate.
        const pushLockState = () => {
            window.history.pushState({ stayOnDineFlashHome: Date.now() }, "", window.location.href);
        };

        for (let i = 0; i < 12; i += 1) {
            pushLockState();
        }

        window.addEventListener("popstate", () => {
            pushLockState();
            pushLockState();
        });
    };

    lockDineFlashHomeOnBack();
    const isDineFlashHomePage = (window.location?.pathname || "").toLowerCase().includes("/dine_flash/home/");
    const isDineFlashBuffetHomePage = (window.location?.pathname || "").toLowerCase().includes("/dine_flash_buffet/home/");
    const isHospitalFlashHomePage = (window.location?.pathname || "").toLowerCase().includes("/hospital_flash/home/");
    const isDineFlashBuffetSurface =
        (typeof window.PROJECT_NAME === "string" &&
            window.PROJECT_NAME.trim().toLowerCase() === "dine_flash_buffet") ||
        (window.location?.pathname || "").toLowerCase().includes("/dine_flash_buffet");
    const isHospitalFlashSurface =
        (typeof window.PROJECT_NAME === "string" &&
            window.PROJECT_NAME.trim().toLowerCase() === "hospital_flash") ||
        (window.location?.pathname || "").toLowerCase().includes("/hospital_flash");
    const isDineFlashTableBookingSurface =
        (window.BASE && window.BASE.includes("/dine_flash/")) && !isDineFlashBuffetSurface;
    if (isDineFlashTableBookingSurface) {
        DineFlashBackgroundAudioService.init();
    }
    // Dine Flash table booking only: background booking-status poll (supplements web push;
    // wired to the service-worker message handler below). A failed load never affects audio.
    let DineBookingStatusPoll = null;
    if (isDineFlashTableBookingSurface) {
        try {
            DineBookingStatusPoll = (await import("./dineflash/services/bookingStatusPollService.js?v=20261230_1")).default;
        } catch (e) {
            console.warn("[dine_flash] status poll unavailable:", e);
            DineBookingStatusPoll = null;
        }
    }
    // Dine Flash Buffet only: background audio keep-alive + coordinated order alerts
    // (loaded on Buffet only; null everywhere else, so every Buffet hook below is inert).
    let BuffetBackgroundAudio = null;
    let BuffetAlertUi = null;
    if (isDineFlashBuffetSurface) {
        try {
            const [audioMod, alertUiMod] = await Promise.all([
                import("./buffet/services/buffetBackgroundAudioService.js?v=20261229_1"),
                import("./buffet/services/buffetAlertUiService.js?v=20261223_1"),
            ]);
            BuffetBackgroundAudio = audioMod.default;
            BuffetAlertUi = alertUiMod.default;
            BuffetBackgroundAudio.init();
        } catch (e) {
            console.warn("[buffet] background audio unavailable:", e);
            BuffetBackgroundAudio = null;
            BuffetAlertUi = null;
        }
    }
    // Dine Flash Buffet only: background order-status poll (supplements web push; wired to the
    // service-worker message handler below). A failed load never affects audio.
    let BuffetOrderStatusPoll = null;
    if (BuffetBackgroundAudio) {
        try {
            BuffetOrderStatusPoll = (await import("./buffet/services/orderStatusPollService.js?v=20261229_1")).default;
        } catch (e) {
            console.warn("[buffet] status poll unavailable:", e);
            BuffetOrderStatusPoll = null;
        }
    }
    // The surface's background status poll (at most one of them is loaded on a page).
    const BackgroundStatusPoll = DineBookingStatusPoll || BuffetOrderStatusPoll;
    // Hospital Flash only: background audio keep-alive + coordinated patient alerts
    // (loaded on Hospital only; null everywhere else, so every Hospital hook below is inert and
    // a failed load keeps the existing speech + chime path).
    let HospitalBackgroundAudio = null;
    let HospitalAlertUi = null;
    if (isHospitalFlashSurface && window.BASE && window.BASE.includes("/hospital_flash/")) {
        try {
            const [audioMod, alertUiMod] = await Promise.all([
                import("./hospital/services/hospitalBackgroundAudioService.js?v=20261229_2"),
                import("./hospital/services/hospitalAlertUiService.js?v=20261229_1"),
            ]);
            HospitalBackgroundAudio = audioMod.default;
            HospitalAlertUi = alertUiMod.default;
            HospitalBackgroundAudio.init();
        } catch (e) {
            console.warn("[hospital_flash] background audio unavailable:", e);
            HospitalBackgroundAudio = null;
            HospitalAlertUi = null;
        }
    }
    // Hospital Flash only: background status poll (supplements web push; wired to the
    // service-worker message handler below). Loaded separately so a failure never affects audio.
    let HospitalStatusPoll = null;
    if (HospitalBackgroundAudio) {
        try {
            HospitalStatusPoll = (await import("./hospital/services/hospitalStatusPollService.js?v=20261228_1")).default;
        } catch (e) {
            console.warn("[hospital_flash] status poll unavailable:", e);
            HospitalStatusPoll = null;
        }
    }

    /**
     * Phase 8: Multi-Order push compatibility for terminal buffet statuses.
     * Preserves Selected Order; reuses Phase 7 restore + selector refresh.
     * Fire-and-forget — never blocks chat/modal handling.
     */
    function handleBuffetActiveOrderLifecyclePush(pushData, messageType) {
        if (!isDineFlashBuffetSurface) return;
        import("./buffet/services/multiOrderPushCompatibilityService.js?v=20260824_2")
            .then((mod) => {
                if (typeof mod.handleMultiOrderTerminalPush !== "function") return;
                return mod.handleMultiOrderTerminalPush(pushData, messageType);
            })
            .catch((e) => {
                console.warn("[buffet] multi-order push lifecycle handler failed:", e);
            });
    }

    /**
     * Phase 8: skip Home vendor/outlet context switch when a push belongs to
     * a different active order under Multi-Order Mode. Single-order unchanged.
     */
    async function shouldApplyBuffetPushHomeContext(pushData) {
        if (!isDineFlashBuffetSurface) return true;
        try {
            const mod = await import("./buffet/services/multiOrderPushCompatibilityService.js?v=20260824_2");
            if (typeof mod.shouldApplyPushHomeContext === "function") {
                return Boolean(mod.shouldApplyPushHomeContext(pushData));
            }
        } catch (e) {
            console.warn("[buffet] multi-order push home-context gate failed:", e);
        }
        return true;
    }

    /**
     * Phase 9: whether a buffet push may paint into the visible conversation.
     * Non-Selected orders still notify/sync; only append is gated.
     * Single-order / other flavours always paint.
     */
    async function shouldPaintBuffetPushMessage(pushData) {
        if (!isDineFlashBuffetSurface) return true;
        try {
            const mod = await import(
                "./buffet/services/selectedOrderConversationService.js?v=20260824_1"
            );
            if (typeof mod.shouldPaintPushMessage === "function") {
                return Boolean(mod.shouldPaintPushMessage(pushData));
            }
        } catch (e) {
            console.warn("[buffet] multi-order conversation paint gate failed:", e);
        }
        return true;
    }

    async function shouldPaintDineFlashPushMessage(pushData) {
        if (!isDineFlashTableBookingSurface) return true;
        try {
            const mod = await import(
                "./dineflash/services/selectedBookingConversationService.js?v=20261223_1"
            );
            if (typeof mod.shouldPaintPushMessage === "function") {
                return Boolean(mod.shouldPaintPushMessage(pushData));
            }
        } catch (e) {
            console.warn("[dine_flash] multi-booking conversation paint gate failed:", e);
        }
        return true;
    }

    async function shouldApplyDineFlashPushHomeContext(pushData) {
        if (!isDineFlashTableBookingSurface) return true;
        try {
            const mod = await import(
                "./dineflash/services/multiBookingPushCompatibilityService.js?v=20261223_1"
            );
            if (typeof mod.shouldApplyPushHomeContext === "function") {
                return Boolean(mod.shouldApplyPushHomeContext(pushData));
            }
        } catch (e) {
            console.warn("[dine_flash] multi-booking push home-context gate failed:", e);
        }
        return true;
    }

    function handleDineFlashActiveBookingLifecyclePush(pushData, messageType) {
        if (!isDineFlashTableBookingSurface) return;
        import("./dineflash/services/multiBookingPushCompatibilityService.js?v=20261223_1")
            .then((mod) => {
                if (typeof mod.handleDineFlashActiveBookingLifecyclePush === "function") {
                    return mod.handleDineFlashActiveBookingLifecyclePush(
                        pushData,
                        messageType
                    );
                }
            })
            .catch((e) => {
                console.warn("[dine_flash] lifecycle push handler failed:", e);
            });
    }
    const inferProjectFromPath = () => {
        const path = (window.location?.pathname || '').toLowerCase();
        if (path.includes('/airline_flash') || path.includes('/airlineflash')) return 'airline_flash';
        if (path.includes('/dine_flash_buffet') || path.includes('/dineflashbuffet')) return 'dine_flash_buffet';
        if (path.includes('/dine_flash') || path.includes('/dineflash')) return 'dine_flash';
        if (path.includes('/hospital_flash') || path.includes('/hospitalflash')) return 'hospital_flash';
        if (path.includes('/food_flash') || path.includes('/foodflash')) return 'food_flash';
        const parts = path.split('/').filter(Boolean);
        return parts[0] || null;
    };

    const currentProject = () => window.PROJECT_NAME || inferProjectFromPath();
    const projectsMatch = (expected, incoming) => {
        const e = normalizeProjectName(expected);
        const i = normalizeProjectName(incoming);
        if (!e || !i) return false;
        return e === i || e.startsWith(i) || i.startsWith(e);
    };
    /** Buffet flavour only — `projectsMatch(x, "dine_flash")` is true for buffet because names share a prefix. */
    const isDineFlashBuffetProject = () =>
        normalizeProjectName(currentProject()) === "dineflashbuffet";

    // ⚠️ TEMP DIAGNOSTIC (iOS chat-card loss). Structured timeline logging only —
    // no business logic. Enabled for Dine Flash AND Dine Flash Buffet (excludes
    // Food Flash, Airline Flash, and other flavours, because `projectsMatch(x,
    // "dine_flash")` is true only for the dine_flash* family). Each log is prefixed
    // with the active project. Remove all `[diag]` logs once root cause is found.
    const dineFlashDiagEnabled = projectsMatch(currentProject(), "dine_flash");
    const diagProjectLabel = currentProject();
    const dineFlashDiag = (label, data) => {
        if (!dineFlashDiagEnabled) return;
        console.info(`[diag][${diagProjectLabel}] ${label}`, {
            ts: new Date().toISOString(),
            ...(data || {}),
        });
    };

    // ⚠️ TEMP DIAGNOSTIC (iOS push-delivery chain). Mirrors dineFlashDiag to the
    // console AND POSTs the breadcrumb to /api/dine_flash_client_diag/ so a push
    // can be traced end-to-end in the server logs without Safari Web Inspector.
    // Fire-and-forget, never throws, never blocks the UI. Remove with the other
    // `[diag]` logs once root cause is found.
    const dineFlashClientDiag = (step, fields) => {
        if (!dineFlashDiagEnabled) return;
        const data = fields || {};
        dineFlashDiag(step, data);
        try {
            const browserId =
                (typeof AppUtils !== "undefined" && AppUtils.getCurrentBrowserId?.()) || null;
            const url = `${AppUtils.getStartUrl()}api/dine_flash_client_diag/`;
            fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-CSRFToken":
                        (typeof AppUtils !== "undefined" && AppUtils.getCSRFToken?.()) || "",
                },
                credentials: "same-origin",
                keepalive: true,
                body: JSON.stringify({
                    step,
                    source: "page",
                    browser_id: browserId,
                    timestamp: Date.now(),
                    ...data,
                }),
            }).catch(() => { });
        } catch (e) {
            // Diagnostics must never break the page.
        }
    };

    console.info("REACHED LINE 92");
    dineFlashDiag("page init START", {
        url: window.location?.href,
        from_push: new URLSearchParams(window.location.search).get("from_push"),
        controller_present:
            typeof navigator !== "undefined" &&
            "serviceWorker" in navigator &&
            Boolean(navigator.serviceWorker.controller),
        browser_id_present: Boolean(
            (typeof AppUtils !== "undefined" && AppUtils.storageGet("browser_id")) || null
        ),
    });

    const ACTIVE_DINE_BOOKING_KEY = "activeDineBookingId";
    const normalizeBookingId = (value) => {
        if (value === null || value === undefined) return null;
        const trimmed = String(value).trim();
        return trimmed || null;
    };
    const setActiveDineBookingId = (bookingValue) => {
        if (!projectsMatch(currentProject(), "dine_flash")) return;
        if (isDineFlashBuffetProject()) return;
        const normalized = normalizeBookingId(bookingValue);
        if (!normalized) return;
        AppUtils.storageSet(ACTIVE_DINE_BOOKING_KEY, normalized);
    };
    const getActiveDineBookingId = () => {
        if (!projectsMatch(currentProject(), "dine_flash")) return null;
        if (isDineFlashBuffetProject()) return null;
        return normalizeBookingId(AppUtils.storageGet(ACTIVE_DINE_BOOKING_KEY));
    };

    // -------------------------------------------------------------------------
    // 🛡️ Helper: Re-establish connection on visibility change
    // -------------------------------------------------------------------------

    // console.log("✅ DOM ready — initialization...");

    let apiEndpoints;
    const base = window.BASE || '/caller_on/';
    const appVersion =
        (typeof window.APP_VERSION === "string" && window.APP_VERSION.trim() !== "")
            ? window.APP_VERSION.trim()
            : "";

    const notificationCacheBust = "20261225_1";
    const notificationQuery = appVersion
        ? `?v=${encodeURIComponent(appVersion)}&cb=${notificationCacheBust}`
        : `?cb=${notificationCacheBust}`;

    // ✅ Import notification service with cache-busting (ensures latest modal logic is used)
    const notificationModule = await import(
        `${base}static/orders/js/services/notificationService.js${notificationQuery}`
    );
    const { initNotificationModal, showNotificationModal } = notificationModule;

    // Dine Flash only: readiness bar, Mini View and hidden-page alert replay
    // (background audio rings now; voice + popup when the page is visible again).
    if (isDineFlashTableBookingSurface) {
        DineFlashBackgroundAlertUi.init({
            audio: DineFlashBackgroundAudioService,
            // Popup text + vibration only: the coordinated announcement plays the sound.
            showPopup: (data, source) => showNotificationModal(data, source, { silent: true }),
            playFallbackSound: (data) => {
                AppUtils.playNotificationSound(data?.vibration_pattern, data?.vibration_duration);
            },
            onPermissionGranted: async () => {
                const bookingId = getActiveDineBookingId();
                const vendorId = await AppUtils.getActiveVendor();
                if (bookingId && vendorId) {
                    await PushSubscriptionService.subscribe(bookingId, vendorId);
                }
            },
        });
    }
    // Dine Flash: one coordinated sound per update (no speech + chime side by side).
    const presentDineFlashAlert = async (data, source, lockedAlert) =>
        isDineFlashTableBookingSurface &&
        (await DineFlashBackgroundAlertUi.presentAlert(data, source, lockedAlert));

    // Dine Flash Buffet only: recorded announcement (foreground and hidden/locked), popup on
    // return. Popup text + vibration only: the coordinated announcement plays the sound.
    if (BuffetAlertUi) {
        BuffetAlertUi.init({
            audio: BuffetBackgroundAudio,
            showPopup: (data, source) => showNotificationModal(data, source, { buffetSilent: true }),
            playFallbackSound: (data) => {
                AppUtils.playNotificationSound(data?.vibration_pattern, data?.vibration_duration);
            },
            onPermissionGranted: async () => {
                const token = await AppUtils.getToken();
                const vendorId = await AppUtils.getActiveVendor();
                if (token && vendorId) {
                    await PushSubscriptionService.subscribe(token, vendorId);
                }
            },
        });
    }
    // Buffet: one coordinated alert per update (falls back to the existing path elsewhere).
    const presentBuffetAlert = async (data, source, lockedAlert) =>
        Boolean(BuffetAlertUi) &&
        (await BuffetAlertUi.presentAlert(data, source, lockedAlert));

    // Hospital Flash only: server-made announcement (foreground and hidden/locked), popup on
    // return. Popup text + vibration only: the coordinated announcement plays the sound.
    if (HospitalAlertUi) {
        HospitalAlertUi.init({
            audio: HospitalBackgroundAudio,
            showPopup: (data, source) => showNotificationModal(data, source, { hospitalSilent: true }),
            playFallbackSound: (data) => {
                AppUtils.playNotificationSound(data?.vibration_pattern, data?.vibration_duration);
            },
            onPermissionGranted: async () => {
                const bookingId = getStoredBookingId();
                const vendorId = await AppUtils.getActiveVendor();
                if (bookingId && vendorId) {
                    await PushSubscriptionService.subscribe(bookingId, vendorId);
                }
            },
        });
    }
    // Hospital: one coordinated alert per update (falls back to the existing path when the
    // update has no single department visit, or the services did not load).
    const presentHospitalAlert = async (data, source, lockedAlert) =>
        Boolean(HospitalAlertUi && lockedAlert && !lockedAlert.duplicate) &&
        (await HospitalAlertUi.presentAlert(data, source, lockedAlert));
    // Hospital Flash: true the first time a registration (or single visit) is shown on this
    // device, and for the patient's own token entry; false on reloads / restores.
    const HOSPITAL_ENTRY_ANNOUNCED_KEY = "hospital_flash:entryAnnounced:v1";
    const claimHospitalEntryAnnouncement = (data, options = {}) => {
        if (options.manualEntry === true) return true;
        const trackingId =
            String(data?.registration_batch_id || "").trim() ||
            String(data?.booking_id ?? "").trim();
        if (!trackingId) return true;
        try {
            const raw = localStorage.getItem(HOSPITAL_ENTRY_ANNOUNCED_KEY);
            const seen = raw ? JSON.parse(raw) : {};
            const map = seen && typeof seen === "object" && !Array.isArray(seen) ? seen : {};
            if (map[trackingId]) return false;
            const now = Date.now();
            const kept = Object.entries(map)
                .filter(([, at]) => now - Number(at || 0) < 24 * 60 * 60 * 1000)
                .slice(-50);
            kept.push([trackingId, now]);
            localStorage.setItem(HOSPITAL_ENTRY_ANNOUNCED_KEY, JSON.stringify(Object.fromEntries(kept)));
        } catch (_) {}
        return true;
    };

    // ✅ Import endpoints dynamically
    const endpointsModule = await import(
        `${base}static/utils/js/apiEndpoints.js${appVersion ? `?v=${encodeURIComponent(appVersion)}` : ""}`
    );
    apiEndpoints = endpointsModule.API_ENDPOINTS;

    // ✅ Your entire existing logic continues here ↓↓↓
    IosPwaInstallService.init();
    AppUtils.initPaddingAdjustmentListeners();
    const notificationModal = new bootstrap.Modal(document.getElementById('notificationModal'), {
        backdrop: 'static',
        keyboard: false
    });
    const chatInput = document.getElementById('chat-input');
    const sendButton = document.getElementById('send-button');
    const urlParams = new URLSearchParams(window.location.search);
    const dineFlashBootstrap =
        window.DINE_FLASH_TRACKING_BOOTSTRAP &&
            typeof window.DINE_FLASH_TRACKING_BOOTSTRAP === "object"
            ? window.DINE_FLASH_TRACKING_BOOTSTRAP
            : null;
    const buffetTrackingBootstrap =
        isDineFlashBuffetSurface &&
            window.BUFFET_TRACKING_BOOTSTRAP &&
            typeof window.BUFFET_TRACKING_BOOTSTRAP === "object"
            ? window.BUFFET_TRACKING_BOOTSTRAP
            : null;
    let locationId = dineFlashBootstrap?.location_id ?? urlParams.get("location_id");
    const vendorFromQR =
        dineFlashBootstrap?.vendor_id
        ?? buffetTrackingBootstrap?.vendor_id
        ?? urlParams.get('vendor_id');
    const tokenFromQR =
        dineFlashBootstrap?.booking_no
        ?? buffetTrackingBootstrap?.token_no
        ?? urlParams.get('token_no')
        ?? urlParams.get('sequence_code')
        ?? urlParams.get('booking_no');
    const bookingIdfromQR = dineFlashBootstrap?.booking_id ?? urlParams.get('booking_id');
    const registrationBatchIdFromQR = urlParams.get('registration_batch_id');
    const passengerName = urlParams.get('passenger_name');
    const toggleBtn = document.getElementById("toggleArrowBtn");
    const pageWrapper = document.querySelector(".page-wrapper");
    const isOpenedFromPush = urlParams.get('from_push');

    // console.log("Sequence code:",tokenFromQR);
    // console.log("Passenger Name :",passengerName)
    let isAdVisible = true;
    let storedName = null;
    let bookingId = null;
    let bookingNo = null;
    let check_status = null;

    // HANDOFF: /home page init snapshot (sync reads only — no new awaits).
    {
        const standalone = Boolean(window.navigator.standalone);
        const storedToken = AppUtils.storageGet("token");
        const storedVendor = AppUtils.storageGet("activeVendor");
        const storedLocation = AppUtils.storageGet("activeLocation");
        const launchMode = isOpenedFromPush
            ? "resume_from_push"
            : standalone
                ? "cold_or_homescreen_pwa"
                : "browser";
        AppUtils.handoffDiag("HANDOFF_HOME_INIT", {
            page: "home",
            standalone,
            from_push: isOpenedFromPush || "",
            launch_mode: launchMode,
            token_no: tokenFromQR != null ? String(tokenFromQR) : "",
            vendor_id: vendorFromQR != null ? String(vendorFromQR) : "",
            location_id: locationId != null ? String(locationId) : "",
            has_token: Boolean(tokenFromQR || storedToken),
            has_vendor: Boolean(vendorFromQR || storedVendor),
            has_location: Boolean(locationId || storedLocation),
            branch: tokenFromQR
                ? "url_token_present"
                : storedToken
                    ? "stored_token_only"
                    : "no_token",
        });
        AppUtils.handoffDiag("HANDOFF_HOME_STORED", {
            page: "home",
            token_no: storedToken != null ? String(storedToken) : "",
            vendor_id: storedVendor != null ? String(storedVendor) : "",
            location_id: storedLocation != null ? String(storedLocation) : "",
            launch_mode: launchMode,
        });
        AppUtils.handoffDiag("HANDOFF_HOME_URL_PARAMS", {
            page: "home",
            token_no: tokenFromQR != null ? String(tokenFromQR) : "",
            vendor_id: vendorFromQR != null ? String(vendorFromQR) : "",
            location_id: locationId != null ? String(locationId) : "",
            from_push: isOpenedFromPush || "",
            standalone,
            launch_mode: launchMode,
        });
    }

    // 1️⃣ Check URL param first
    if (locationId) {
        AppUtils.handoffDiag("HANDOFF_HOME_BRANCH", {
            page: "home",
            branch: "set_location_from_url_or_bootstrap",
            location_id: String(locationId),
        });
        AppUtils.set(locationId); // Store it
    } else {
        // 2️⃣ Fallback to localStorage
        locationId = AppUtils.get();

        if (!locationId) {
            // For Dine Flash / Dine Flash Buffet home, do not force-redirect on missing location.
            // Requirement: stay on .../home/ when navigating back (same-origin kiosk browsers).
            if (!isDineFlashHomePage && !isDineFlashBuffetHomePage && !isHospitalFlashHomePage) {
                // 3️⃣ Ask for it / show error / redirect
                AppUtils.handoffDiag("HANDOFF_HOME_BRANCH", {
                    page: "home",
                    branch: "missing_location_redirect_to_base",
                });
                AppUtils.showToast("No location ID found");
                // Optionally redirect to a location selection page
                window.location.href = base;
                throw new Error("Missing location ID");
            }
            AppUtils.handoffDiag("HANDOFF_HOME_BRANCH", {
                page: "home",
                branch: "missing_location_stay_on_home",
                reason: "dine_or_hospital_home_bypass",
            });
        } else {
            AppUtils.handoffDiag("HANDOFF_HOME_BRANCH", {
                page: "home",
                branch: "location_fallback_get_invoked",
            });
        }
    }
    if (vendorFromQR) {
        AppUtils.handoffDiag("HANDOFF_HOME_BRANCH", {
            page: "home",
            branch: "set_vendor_from_qr",
            vendor_id: String(vendorFromQR),
        });
        await AppUtils.setCurrentVendors(vendorFromQR);
        // Optional: Clean the URL
        const newUrl = window.location.origin + window.location.pathname;
        history.replaceState(null, "", newUrl);
    } else {
        AppUtils.handoffDiag("HANDOFF_HOME_BRANCH", {
            page: "home",
            branch: "add_outlet_service_init",
        });
        AddOutletService.init();
    }
    // Buffet only: bind Home "+" immediately (including vendorFromQR / post-Order 1)
    // so Bootstrap Add Outlet cannot open before VendorUIService recreates the button.
    // Safe to call again after logo render — AddOutletService guards duplicate binds.
    if (isDineFlashBuffetSurface) {
        AddOutletService.init();
    }
    if (tokenFromQR) {
        AppUtils.handoffDiag("HANDOFF_HOME_BRANCH", {
            page: "home",
            branch: "set_token_from_qr",
            token_no: String(tokenFromQR),
        });
        await AppUtils.setToken(tokenFromQR);
    }
    // Safari post-order/booking handoff for the installed PWA.
    // Surface gate (!standalone) lives inside writePendingHandoff.
    // Dine Flash, Dine Flash Buffet, and Hospital Flash (batch id required).
    {
        const hospitalHandoffEligible =
            isHospitalFlashSurface &&
            tokenFromQR &&
            vendorFromQR &&
            registrationBatchIdFromQR &&
            !isOpenedFromPush;
        const willWrite =
            (isDineFlashBuffetSurface || isDineFlashTableBookingSurface || hospitalHandoffEligible) &&
            tokenFromQR &&
            !isOpenedFromPush;
        AppUtils.handoffDiag("HANDOFF_WRITE_CALLER", {
            page: "home",
            reason: !(isDineFlashBuffetSurface || isDineFlashTableBookingSurface)
                ? hospitalHandoffEligible
                    ? "hospital_will_write"
                    : isHospitalFlashSurface
                        ? "hospital_missing_batch_or_vendor"
                        : "not_buffet_or_dine_flash_surface"
                : !tokenFromQR
                    ? "no_token_from_qr"
                    : isOpenedFromPush
                        ? "from_push"
                        : "will_write",
            token_no: tokenFromQR != null ? String(tokenFromQR) : "",
            vendor_id: vendorFromQR != null ? String(vendorFromQR) : "",
            location_id: locationId != null ? String(locationId) : "",
            from_push: isOpenedFromPush || "",
            standalone: Boolean(window.navigator.standalone),
        });
        if (willWrite) {
            if (isDineFlashTableBookingSurface) {
                AppUtils.handoffDiag("DINE_FLASH_BOOKING_LOOKUP_HANDOFF_WRITE", {
                    page: "home",
                    token_no: tokenFromQR != null ? String(tokenFromQR) : "",
                    vendor_id: vendorFromQR != null ? String(vendorFromQR) : "",
                    location_id: locationId != null ? String(locationId) : "",
                    order_lookup_id:
                        typeof AppUtils.getOrderLookupId === "function"
                            ? String(AppUtils.getOrderLookupId() || "")
                            : "",
                    has_order_lookup_id: Boolean(
                        typeof AppUtils.getOrderLookupId === "function" &&
                        AppUtils.getOrderLookupId()
                    ),
                    standalone: Boolean(window.navigator.standalone),
                });
            }
            const handoffOptions = {};
            if (hospitalHandoffEligible) {
                handoffOptions.registration_batch_id = registrationBatchIdFromQR;
                handoffOptions.booking_id = bookingIdfromQR;
                handoffOptions.includeOrderLookupId = false;
                hospitalFlashClientDiag("HANDOFF_WRITE_CALLER", {
                    page: "home",
                    token_no: String(tokenFromQR),
                    vendor_id: String(vendorFromQR),
                    registration_batch_id: String(registrationBatchIdFromQR),
                    booking_id: bookingIdfromQR != null ? String(bookingIdfromQR) : "",
                });
            }
            AppUtils.writePendingHandoff(
                tokenFromQR,
                vendorFromQR,
                locationId,
                Object.keys(handoffOptions).length ? handoffOptions : undefined
            );
        }
    }
    if (registrationBatchIdFromQR && isHospitalFlashSurface) {
        saveBatchId(registrationBatchIdFromQR);
    }
    if (bookingIdfromQR && isHospitalFlashSurface) {
        saveBookingId(bookingIdfromQR);
    }
    if (tokenFromQR && passengerName) {
        await savePassengerInfo(tokenFromQR, passengerName);
    }
    if (window.BASE && window.BASE.includes('/dine_flash/')) {
        // console.log("Initializing Booking Mapping Service for Dine Flash...");
        BookingMappingService.processBookingFromQR(tokenFromQR, bookingIdfromQR);
        setActiveDineBookingId(bookingIdfromQR);
    }

    // Initialize the ad slider visibility 
    toggleBtn.addEventListener("click", function () {
        const sliderWrapper = document.getElementById('ad-slider-wrapper');

        if (isAdVisible) {
            sliderWrapper.classList.add("slide-up");
            pageWrapper.style.top = "119px";
            pageWrapper.style.borderTop = "1px solid #fdbf50";
            toggleBtn.classList.add("rotated");
        } else {
            sliderWrapper.classList.remove("slide-up");
            pageWrapper.style.top = "270px";
            pageWrapper.style.borderTop = "none";
            toggleBtn.classList.remove("rotated");
        }
        isAdVisible = !isAdVisible;
        AppUtils.adjustChatResponsePadding();
    });

    MenuModalService.init();
    FeedbackService.init();
    // Dine Flash Buffet: same fast permission UX as table_booking — keeps the native
    // notification prompt in the user-gesture chain (helps mobile / strict browsers).
    if (isDineFlashTableBookingSurface && tokenFromQR && bookingIdfromQR) {
        console.info("[dine_flash] page init booking available", {
            booking_id: bookingIdfromQR,
            booking_no: tokenFromQR,
            vendor_id: vendorFromQR,
            browser_id: AppUtils.storageGet("browser_id") || null,
            url: window.location?.href,
        });
    }
    // Set before VendorUIService.init so restore does not race with post-booking status fetch.
    if (isDineFlashTableBookingSurface && tokenFromQR && !isOpenedFromPush) {
        window.dineFlashBookingFromRedirect = true;
    }
    if (isDineFlashBuffetSurface) {
        PermissionService.init({ dineFlashFastPermissionUX: true });
    } else {
        PermissionService.init();
    }
    PermissionService.showModal();

    async function resumePushSubscriptionIfNeeded() {
        const activeVendor = await AppUtils.getActiveVendor();
        if (!activeVendor) {
            if (isDineFlashTableBookingSurface) {
                console.info("[dine_flash] resumePushSubscriptionIfNeeded early return", {
                    reason: "missing active vendor",
                });
            }
            return;
        }
        // Buffet post-order redirect links push in fetchOrderStatusOnce — avoid old saved token.
        if (tokenFromQR && isDineFlashBuffetSurface && !isOpenedFromPush) {
            AppUtils.handoffDiag("HANDOFF_HOME_BRANCH", {
                page: "home",
                branch: "resume_push_skip_buffet_qr",
                reason: "buffet_post_order_qr_defers_push_to_status_fetch",
                token_no: String(tokenFromQR),
            });
            return;
        }
        // Dine Flash table booking: save-subscription links by the numeric booking id (Order.id).
        // tokenFromQR / the stored token is the booking number ("VIP-1"), which it cannot resolve,
        // so resume only with the booking id; without one, fetchOrderStatusOnce subscribes later.
        const dineFlashResumeBookingId = isDineFlashTableBookingSurface && bookingIdfromQR != null
            ? String(bookingIdfromQR).trim()
            : "";
        const token = isDineFlashTableBookingSurface
            ? (/^\d+$/.test(dineFlashResumeBookingId) ? dineFlashResumeBookingId : "")
            : tokenFromQR
                ? String(tokenFromQR).trim()
                : (await AppUtils.getToken());
        if (!token) {
            if (isDineFlashTableBookingSurface) {
                console.info("[dine_flash] resumePushSubscriptionIfNeeded early return", {
                    reason: "missing booking id",
                });
            }
            return;
        }
        try {
            if (isDineFlashTableBookingSurface) {
                console.info("[dine_flash] resumePushSubscriptionIfNeeded calling subscribe", {
                    token,
                    vendor_id: activeVendor,
                    notification_permission: Notification.permission,
                });
            }
            await PushSubscriptionService.subscribe(token, activeVendor);
        } catch (err) {
            console.error("❌ Subscription resume failed:", err);
        }
    }
    await resumePushSubscriptionIfNeeded();

    // Register Service Worker early so push subscription can bind sooner on cold starts.
    if ("serviceWorker" in navigator) {
        navigator.serviceWorker.register(`${base}service-worker.js`, { scope: base })
            .then((registration) => {
                if (registration.active) {
                    registration.active.postMessage({
                        type: "SET_BASE_URL",
                        baseUrl: window.location.origin + base,
                    });

                    registration.active.postMessage({
                        type: "UPDATE_LAST_PAGE",
                        url: window.location.href,
                    });
                }
            })
            .catch((error) => {
                console.error("Service Worker Registration Failed:", error);
            });
    }

    // Example usage: Get the last active vendor ID

    const vendorIdsString = AppUtils.storageGet("selectedVendors");
    if (vendorIdsString) {
        const vendorIdsArray = JSON.parse(vendorIdsString);

        const vendorIds = vendorIdsArray
            .map(id => parseInt(id))
            .filter(id => Number.isInteger(id) && !isNaN(id));
        await VendorUIService.init(vendorIds);
        ChatSyncService.init();
    }

    // Buffet iOS standalone only: warm-resume order_lookup refresh when returning
    // from Recents. Requires a real hidden→visible transition (not initial /home/ load).
    // Dynamic import keeps other flavours from loading buffet resume code.
    if (isDineFlashBuffetSurface) {
        import("./buffet/services/orderLookupResumeService.js?v=20260824_2")
            .then((mod) => {
                if (mod && typeof mod.init === "function") {
                    mod.init();
                }
            })
            .catch((e) => {
                console.warn("[buffet] order_lookup resume init failed:", e);
            });

        // Phase 5/6: Active Order Selector + Multi-Order Selected Order restore.
        // Fetches once on Home load; click stores Selected Order and reloads
        // Home status + visible conversation for that token (Phase 9).
        // Failures hide the panel; never blocks Home or touches
        // BuffetOrderLookup / Registry writes.
        //
        // fetchOrderStatusOnce is hoisted in this scope — bind the Home reload
        // hook before selector init so clicks never race a late assignment.
        // Phase 9: rebuild visible conversation for Selected token, then
        // refresh buffet status (manualEntry). Single-order path unchanged
        // because rebuildVisibleConversation no-ops outside Multi-Order Mode.
        window.__buffetApplySelectedOrderHomeView = async function (tokenNumber) {
            const token =
                tokenNumber !== null && tokenNumber !== undefined
                    ? String(tokenNumber).trim()
                    : "";
            if (!token) return null;
            try {
                const convMod = await import(
                    "./buffet/services/selectedOrderConversationService.js?v=20260824_1"
                );
                if (typeof convMod.rebuildVisibleConversation === "function") {
                    await convMod.rebuildVisibleConversation(token);
                }
            } catch (e) {
                console.warn("[buffet] selected_order conversation rebuild failed:", e);
            }
            // Chat navigation (select / switch / refresh / restore): the status check still
            // refreshes the card, but never replays an announcement for an existing status,
            // and the previous order's audio does not carry on over the new chat.
            try {
                BuffetBackgroundAudio?.silenceOtherOrders?.(token, "chat_open");
            } catch (e) {
                console.warn("[buffet] silence other orders failed:", e);
            }
            return fetchOrderStatusOnce(token, null, null, { manualEntry: true, silentOpen: true });
        };

        // Phase 6: refresh / soft-load Selected Order restore (Multi-Order Mode only).
        // Skipped when URL carries token_no (QR / post-order / resume redirect) so
        // those loads keep their explicit token. Single-order users never enter.
        if (!tokenFromQR) {
            const multiOrderFlag =
                typeof AppUtils.storageGet === "function"
                    ? AppUtils.storageGet("multi_order_mode")
                    : null;
            const inMultiOrderMode =
                multiOrderFlag === "1" || multiOrderFlag === "true";

            if (inMultiOrderMode) {
                import("./buffet/services/selectedOrderRestoreService.js?v=20260824_2")
                    .then(async (restoreMod) => {
                        const lookupMod = await import(
                            "./buffet/services/orderLookupService.js?v=20260824_2"
                        );
                        if (
                            !restoreMod ||
                            typeof restoreMod.tryRestoreSelectedOrder !== "function"
                        ) {
                            return;
                        }

                        const restoreResult = await restoreMod.tryRestoreSelectedOrder();
                        if (restoreResult && restoreResult.outcome === "restored") {
                            const token = String(
                                restoreResult.order.token_number || ""
                            ).trim();
                            if (
                                token &&
                                typeof window.__buffetApplySelectedOrderHomeView === "function"
                            ) {
                                try {
                                    await window.__buffetApplySelectedOrderHomeView(token);
                                } catch (e) {
                                    console.warn(
                                        "[buffet] selected_order home refresh failed:",
                                        e
                                    );
                                }
                            }
                            return;
                        }

                        if (!restoreResult || restoreResult.outcome !== "fallback") return;

                        const orderLookupId =
                            typeof AppUtils.getOrderLookupId === "function"
                                ? AppUtils.getOrderLookupId()
                                : null;
                        if (
                            !orderLookupId ||
                            typeof lookupMod.resolveOrderLookupForRelaunch !== "function"
                        ) {
                            return;
                        }
                        const lookupResult = await lookupMod.resolveOrderLookupForRelaunch({
                            order_lookup_id: orderLookupId,
                        });
                        if (lookupResult.outcome !== "found" || !lookupResult.order) return;

                        if (typeof restoreMod.applyLatestOrderIdentity === "function") {
                            await restoreMod.applyLatestOrderIdentity(lookupResult.order);
                        }
                        const latestToken = String(lookupResult.order.token_no || "").trim();
                        if (
                            latestToken &&
                            typeof window.__buffetApplySelectedOrderHomeView === "function"
                        ) {
                            try {
                                await window.__buffetApplySelectedOrderHomeView(latestToken);
                            } catch (e) {
                                console.warn(
                                    "[buffet] latest fallback home refresh failed:",
                                    e
                                );
                            }
                        }
                    })
                    .catch((e) => {
                        console.warn("[buffet] selected_order refresh restore failed:", e);
                    });
            }
        }

        import("./buffet/services/activeOrderSelectorService.js?v=20261111_1")
            .then((mod) => {
                if (mod && typeof mod.initActiveOrderSelector === "function") {
                    return mod.initActiveOrderSelector();
                }
            })
            .catch((e) => {
                console.warn("[buffet] active order selector init failed:", e);
            });
    }

    // Dine Flash iOS standalone only: warm-resume booking_lookup refresh.
    // Independent from Buffet resume; same hidden→visible rules.
    if (isDineFlashTableBookingSurface) {
        AppUtils.handoffDiag("DINE_FLASH_BOOKING_LOOKUP_SURFACE", {
            page: "home",
            branch: "dine_flash_table_booking_detected",
            standalone: Boolean(window.navigator.standalone),
            project: currentProject(),
        });
        AppUtils.handoffDiag("DINE_FLASH_BOOKING_LOOKUP_IMPORT", {
            page: "home",
            reason: "dynamic_import_resume_service",
            standalone: Boolean(window.navigator.standalone),
        });
        import("./dineflash/services/bookingLookupResumeService.js?v=20261222_1")
            .then((mod) => {
                if (mod && typeof mod.init === "function") {
                    mod.init();
                    AppUtils.handoffDiag("DINE_FLASH_BOOKING_LOOKUP_INIT_DONE", {
                        page: "home",
                        reason: "resume_service_init_completed",
                        standalone: Boolean(window.navigator.standalone),
                    });
                }
            })
            .catch((e) => {
                AppUtils.handoffDiag("DINE_FLASH_BOOKING_LOOKUP_IMPORT_FAIL", {
                    page: "home",
                    reason: "dynamic_import_failed",
                    error: e && e.message ? String(e.message) : String(e),
                });
            });

        // `conversationOnly`: an ended booking kept as the current chat — repaint its
        // history only (no status fetch / announcement / push re-link).
        window.__dineFlashApplySelectedBookingHomeView = async function (
            bookingId,
            bookingNo,
            { conversationOnly = false } = {}
        ) {
            const id =
                bookingId !== null && bookingId !== undefined
                    ? String(bookingId).trim()
                    : "";
            if (!id) return null;
            try {
                const convMod = await import(
                    "./dineflash/services/selectedBookingConversationService.js?v=20261223_1"
                );
                if (typeof convMod.rebuildVisibleConversation === "function") {
                    await convMod.rebuildVisibleConversation(id);
                }
            } catch (e) {
                console.warn("[dine_flash] selected_booking conversation rebuild failed:", e);
            }
            if (conversationOnly) return null;
            const token =
                bookingNo !== null && bookingNo !== undefined
                    ? String(bookingNo).trim()
                    : "";
            return fetchOrderStatusOnce(token || null, null, id, { manualEntry: true });
        };

        const skipMultiBookingRestore =
            bookingIdfromQR != null && String(bookingIdfromQR).trim() !== "";
        if (!skipMultiBookingRestore) {
            import("./dineflash/services/selectedBookingRestoreService.js?v=20261222_1")
                .then(async (restoreMod) => {
                    if (
                        !restoreMod ||
                        typeof restoreMod.resetRestoreSettledCycle !== "function" ||
                        typeof restoreMod.tryRestoreSelectedBooking !== "function"
                    ) {
                        return;
                    }
                    restoreMod.resetRestoreSettledCycle();
                    const multiFlag =
                        typeof AppUtils.storageGet === "function"
                            ? AppUtils.storageGet("multi_booking_mode")
                            : null;
                    const inMultiBookingMode =
                        multiFlag === "1" || multiFlag === "true";
                    if (!inMultiBookingMode) {
                        restoreMod.markRestoreSettled();
                        return;
                    }

                    const restoreResult = await restoreMod.tryRestoreSelectedBooking();
                    if (restoreResult && restoreResult.outcome === "restored") {
                        const order = restoreResult.order || {};
                        const id = String(order.booking_id || "").trim();
                        const no = String(order.booking_no || "").trim();
                        if (
                            id &&
                            typeof window.__dineFlashApplySelectedBookingHomeView ===
                            "function"
                        ) {
                            try {
                                await window.__dineFlashApplySelectedBookingHomeView(id, no);
                            } catch (e) {
                                console.warn(
                                    "[dine_flash] selected_booking home refresh failed:",
                                    e
                                );
                            }
                        }
                        restoreMod.markRestoreSettled();
                        return;
                    }

                    if (
                        !restoreResult ||
                        restoreResult.outcome !== "fallback" ||
                        restoreResult.reason !== "selected_not_active"
                    ) {
                        restoreMod.markRestoreSettled();
                        return;
                    }

                    // Selected booking has ended: it stays the current chat (history only).
                    // Never fall back to DineFlashBookingLookup here — "+" bookings do not
                    // move it, so it can name an older, already-ended booking.
                    const endedOrder = restoreResult.order || {};
                    const endedId = String(endedOrder.booking_id || "").trim();
                    const endedNo = String(endedOrder.booking_no || "").trim();
                    if (
                        endedId &&
                        typeof window.__dineFlashApplySelectedBookingHomeView === "function"
                    ) {
                        try {
                            await window.__dineFlashApplySelectedBookingHomeView(
                                endedId,
                                endedNo,
                                { conversationOnly: true }
                            );
                        } catch (e) {
                            console.warn(
                                "[dine_flash] ended selected booking home refresh failed:",
                                e
                            );
                        }
                    }
                    restoreMod.markRestoreSettled();
                })
                .catch((e) => {
                    console.warn("[dine_flash] selected_booking refresh restore failed:", e);
                });
        } else {
            import("./dineflash/services/selectedBookingRestoreService.js?v=20261222_1")
                .then((restoreMod) => {
                    if (restoreMod && typeof restoreMod.markRestoreSettled === "function") {
                        restoreMod.markRestoreSettled();
                    }
                })
                .catch(() => { });
        }

        import("./dineflash/services/activeBookingSelectorService.js?v=20261222_1")
            .then((mod) => {
                if (mod && typeof mod.initActiveBookingSelector === "function") {
                    return mod.initActiveBookingSelector();
                }
            })
            .catch((e) => {
                console.warn("[dine_flash] active booking selector init failed:", e);
            });
    }

    const isAndroid = /Android/i.test(navigator.userAgent);
    // Adjust viewport for mobile devices
    function setDynamicVH() {
        let vh = window.innerHeight * 0.01;
        document.documentElement.style.setProperty('--vh', `${vh}px`);
    }
    window.addEventListener('resize', setDynamicVH);
    setDynamicVH();

    // 1) Try the official Brave check
    let braveDetected = false;
    if (navigator.brave && typeof navigator.brave.isBrave === 'function') {
        braveDetected = await navigator.brave.isBrave();
    }

    // 2) If that fails, try user agent or UA-CH fallback
    if (!braveDetected) {
        if (navigator.userAgent.includes("Brave")) {
            braveDetected = true;
        } else if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
            const data = await navigator.userAgentData.getHighEntropyValues(["brands"]);
            if (data.brands.some(b => b.brand.includes("Brave"))) {
                braveDetected = true;
            }
        }
    }

    // 3) If Brave is detected, show instructions
    if (braveDetected) {
        AppUtils.showToast("It looks like you're using Brave. Please ensure:\n\n1. Brave Settings > Privacy and Security > Site and Shields Settings > Notifications > 'Sites can ask to send notifications' is ON.\n2. Enable 'Use Google Services for Push Messaging' if shown.\n\nOtherwise, push notifications may fail");
    }
    const activeTokenForNotifications =
        tokenFromQR != null && String(tokenFromQR).trim() !== ""
            ? String(tokenFromQR).trim()
            : null;
    initNotificationModal(notificationModal, {
        activeToken: activeTokenForNotifications,
        // Dine Flash: Snooze / restored reminders use the coordinated announcement
        // (never for a booking that has ended since).
        onReminder: isDineFlashTableBookingSurface
            ? (data) => { void DineFlashBackgroundAlertUi.remindAfterSnooze(data); }
            : undefined,
        // Dine Flash: in-page OK / Snooze stop only that booking's announcements.
        onAcknowledge: isDineFlashTableBookingSurface
            ? (data, action) => { DineFlashBackgroundAlertUi.onAcknowledge(data, action); }
            : undefined,
        // Dine Flash Buffet: Snooze / restored reminders and OK / Snooze use its coordinated alert.
        onBuffetReminder: BuffetAlertUi
            ? (data) => { void BuffetAlertUi.remindAfterSnooze(data); }
            : undefined,
        onBuffetAcknowledge: BuffetAlertUi
            ? (data, action) => { BuffetAlertUi.onAcknowledge(data, action); }
            : undefined,
        // Hospital Flash: Snooze reminders and OK / Snooze use its coordinated alert
        // (popup state per department visit: booking_id + department).
        onHospitalReminder: HospitalAlertUi
            ? (data) => { void HospitalAlertUi.remindAfterSnooze(data); }
            : undefined,
        onHospitalAcknowledge: HospitalAlertUi
            ? (data, action) => { HospitalAlertUi.onAcknowledge(data, action); }
            : undefined,
    });
    // 2. If there's no controller, optionally reload once to let the SW take control
    if (!navigator.serviceWorker.controller) {
        console.warn("Service worker not controlling page. Deferring message until SW ready.");
    }

    if (navigator.serviceWorker) {
        // update the service worker with the current page URL if needed
        navigator.serviceWorker.ready.then((registration) => {
            if (registration.active) {
                registration.active.postMessage({
                    type: "UPDATE_LAST_PAGE",
                    url: window.location.href,
                });
            }
        });

        // Optionally, you can listen for navigation events (if using a SPA or similar)
        window.addEventListener("popstate", () => {
            navigator.serviceWorker.ready.then((registration) => {
                if (registration.active) {
                    registration.active.postMessage({
                        type: "UPDATE_LAST_PAGE",
                        url: window.location.href,
                    });
                }
            });
        });

        dineFlashDiag("SW message listener REGISTERED", {
            controller_present: Boolean(navigator.serviceWorker.controller),
        });
        if (isHospitalFlashSurface) {
            hospitalFlashClientDiag("PAGE_LISTENER_READY", {
                type: "serviceWorker.message",
                controller_present: Boolean(navigator.serviceWorker.controller),
                visibility_state: document.visibilityState,
                document_hidden: document.hidden,
            });
        }
        const handleServiceWorkerMessage = async (event) => {
            const diagPayload = event.data?.payload || {};
            dineFlashClientDiag("PAGE_MESSAGE_RECEIVED", {
                type: event.data?.type,
                message_id: diagPayload.message_id,
                booking_id: diagPayload.booking_id,
                token_no: diagPayload.token_no,
                browser_id: diagPayload.browser_id,
                project: currentProject(),
                delivery_source: diagPayload.delivery_source || "push",
            });
            if (
                isHospitalFlashSurface &&
                event.data?.type === "PUSH_STATUS_UPDATE" &&
                ["hospitalstatus", "hospital_manager", "hospital_pre_announcement"].includes(diagPayload?.type)
            ) {
                hospitalFlashClientDiag("PAGE_MESSAGE_RECEIVED", {
                    message_id: diagPayload.message_id,
                    booking_id: diagPayload.booking_id,
                    token_no: diagPayload.token_no,
                    type: diagPayload.type,
                    status: diagPayload.type === "hospital_manager" ? "" : diagPayload.status,
                    delivery_source: diagPayload.delivery_source || "push",
                });
            }
            dineFlashDiag("SW message RECEIVED by page", {
                type: event.data?.type,
                has_payload: Boolean(event.data?.payload),
            });
            if (event.data && event.data.type === "OPEN_CHAT") {
                const payloadProject = event.data?.payload?.project;
                dineFlashDiag("OPEN_CHAT received", {
                    payload_project: payloadProject,
                    booking_id: event.data?.payload?.booking_id,
                    project_match: projectsMatch(currentProject(), payloadProject),
                });
                if (!projectsMatch(currentProject(), payloadProject)) {
                    dineFlashDiag("OPEN_CHAT REJECTED: project mismatch", {
                        expected: currentProject(),
                        incoming: payloadProject,
                    });
                    return;
                }
                // Call a function to display or refresh the chat view
                await showChatWindow(event.data.payload);
            }
            if (event.data?.type === 'PUSH_RECEIVED') {
                PushHealthMonitorService.recordPushReceived();
            }
            if (event.data?.type === 'PUSH_STATUS_UPDATE') {
                const pushData = event.data.payload;
                // console.log("Payload Recieved:",pushData)
                dineFlashDiag("PUSH_STATUS_UPDATE received", {
                    type: pushData?.type,
                    project: pushData?.project,
                    booking_id: pushData?.booking_id,
                    token_no: pushData?.token_no,
                    vendor_id: pushData?.vendor_id,
                    status: pushData?.status,
                    message_id: pushData?.message_id,
                });
                // Ignore cross-flavour messages (fixes food_flash -> airline_flash leakage).
                const expectedProject = currentProject();

                const incomingProject =
                    pushData?.project != null ? String(pushData.project).toLowerCase().trim() : null;

                // If project identity doesn't match (or is missing), discard to avoid
                // cross-flavour card updates.
                if (!projectsMatch(expectedProject, incomingProject)) {
                    dineFlashClientDiag("FILTER_REJECTED", {
                        reason: "project_mismatch",
                        message_id: pushData?.message_id,
                        booking_id: pushData?.booking_id,
                        token_no: pushData?.token_no,
                        browser_id: pushData?.browser_id,
                        type: pushData?.type,
                        project: currentProject(),
                    });
                    dineFlashDiag("PUSH_STATUS_UPDATE REJECTED: project mismatch", {
                        expected: expectedProject,
                        incoming: incomingProject,
                    });
                    return;
                }
                if (
                    isDineFlashBuffetSurface &&
                    window.buffetQrTokenFromRedirect &&
                    pushData?.token_no != null
                ) {
                    const expected = String(window.buffetQrTokenFromRedirect).trim();
                    const incoming = String(pushData.token_no).trim();
                    if (expected && incoming && expected !== incoming) {
                        dineFlashClientDiag("FILTER_REJECTED", {
                            reason: "token_mismatch",
                            message_id: pushData?.message_id,
                            booking_id: pushData?.booking_id,
                            token_no: pushData?.token_no,
                            browser_id: pushData?.browser_id,
                            type: pushData?.type,
                            project: currentProject(),
                        });
                        dineFlashDiag("PUSH_STATUS_UPDATE REJECTED: buffet token mismatch (QR redirect window)", {
                            expected_token: expected,
                            incoming_token: incoming,
                        });
                        return;
                    }
                }
                // Table-booking Dine Flash only: buffet shares the "dine_flash" prefix in
                // `projectsMatch`, so exclude buffet or utility-ready pushes get dropped.
                if (
                    projectsMatch(expectedProject, "dine_flash") &&
                    normalizeProjectName(expectedProject) !== "dineflashbuffet"
                ) {
                    const incomingBookingId = normalizeBookingId(pushData?.booking_id);
                    const knownBookingIds = BookingMappingService.getAllBookingIds();
                    // Accept the push when its booking_id belongs to this browser's
                    // known Dine Flash bookings (BOOKING_ID_MAP membership) — NOT only
                    // the currently active booking. This lets every visible Dine Flash
                    // booking receive its own notifications. Active-booking selection is
                    // reserved for outbound actions and never suppresses inbound pushes.
                    if (
                        incomingBookingId &&
                        knownBookingIds.length > 0 &&
                        !knownBookingIds.includes(incomingBookingId)
                    ) {
                        dineFlashClientDiag("FILTER_REJECTED", {
                            reason: "booking_mismatch",
                            message_id: pushData?.message_id,
                            booking_id: pushData?.booking_id,
                            token_no: pushData?.token_no,
                            browser_id: pushData?.browser_id,
                            type: pushData?.type,
                            project: currentProject(),
                        });
                        dineFlashDiag("PUSH_STATUS_UPDATE REJECTED: booking_id not in BOOKING_ID_MAP", {
                            incoming_booking_id: incomingBookingId,
                            known_booking_ids: knownBookingIds,
                        });
                        return;
                    }
                }

                // Extra safety: Airline UI expects `sequence_code`.
                if (expectedProject === "airline_flash") {
                    const seq = pushData?.sequence_code != null ? String(pushData.sequence_code).trim() : "";
                    if (!seq) return;
                }
                // ✅ Send ACK back to Service Worker confirming receipt
                if (navigator.serviceWorker.controller) {
                    navigator.serviceWorker.controller.postMessage({
                        type: "PUSH_STATUS_ACK",
                        token_no: pushData.token_no,
                    });
                }
                let selectedVendors = AppUtils.getStoredVendors() || [];
                // Check if the vendor is already in the list
                if (!selectedVendors.includes(pushData.vendor_id)) {
                    await AppUtils.appendVendorIfNotExists(pushData.vendor_id);
                    const vendorIds = AppUtils.getStoredVendors();
                    VendorUIService.init(vendorIds);
                }
                dineFlashClientDiag("FILTERS_PASSED", {
                    message_id: pushData?.message_id,
                    booking_id: pushData?.booking_id,
                    token_no: pushData?.token_no,
                    browser_id: pushData?.browser_id,
                    type: pushData?.type,
                    project: currentProject(),
                });
                dineFlashDiag("PUSH_STATUS_UPDATE filters PASSED -> updating chat", {
                    booking_id: pushData?.booking_id,
                    type: pushData?.type || (window.BASE?.includes('/airline_flash/') ? 'flightstatus' : 'foodstatus'),
                });
                // Dine Flash table booking / Dine Flash Buffet only: the push for an update the
                // background poll already delivered is dropped (heard once, whichever came
                // first); otherwise the page now knows it, so the poll will not announce it again.
                if (BackgroundStatusPoll) {
                    let deliveredByPoll = false;
                    try { deliveredByPoll = BackgroundStatusPoll.consumePollDelivery(pushData); } catch (_) {}
                    if (deliveredByPoll) {
                        dineFlashClientDiag("PAGE_PUSH_DUPLICATE_SKIPPED", {
                            message_id: pushData?.message_id,
                            booking_id: pushData?.booking_id,
                            token_no: pushData?.token_no,
                            item_id: pushData?.item_id,
                            type: pushData?.type,
                            project: currentProject(),
                            reason: "delivered_by_poll",
                        });
                        return;
                    }
                    try { BackgroundStatusPoll.notePushStatus(pushData); } catch (_) {}
                }
                if (ChatSyncService.isAlreadyHandled(pushData)) {
                    dineFlashClientDiag("ALREADY_HANDLED_SKIP", {
                        message_id: pushData?.message_id,
                        booking_id: pushData?.booking_id,
                        token_no: pushData?.token_no,
                        browser_id: pushData?.browser_id,
                        type: pushData?.type,
                        project: currentProject(),
                        already_handled: true,
                    });
                    return;
                }
                // Dine Flash only: page hidden/locked → ring the alert through the
                // background audio keep-alive (regular playNotificationSound then skips).
                let dineFlashLockedAlert = null;
                if (isDineFlashTableBookingSurface) {
                    try {
                        dineFlashLockedAlert = DineFlashBackgroundAudioService.onPushStatusUpdate(pushData);
                        DineFlashBackgroundAlertUi.onPushStatusUpdate(pushData);
                    } catch (e) {
                        console.warn("[dine_flash] background audio push handling failed:", e);
                    }
                }
                // Dine Flash Buffet only: recorded announcement through the coordinated queue
                // (hidden/locked → keep-alive player; visible → foreground player).
                let buffetLockedAlert = null;
                if (BuffetBackgroundAudio) {
                    try {
                        buffetLockedAlert = BuffetBackgroundAudio.onPushStatusUpdate(pushData);
                        BuffetAlertUi.onPushStatusUpdate(pushData);
                    } catch (e) {
                        console.warn("[buffet] background audio push handling failed:", e);
                    }
                }
                // Hospital Flash only: server-made announcement through the coordinated queue
                // (hidden/locked → keep-alive player; visible → foreground player). An update
                // already announced on this device (same visit, type and status) is dropped.
                let hospitalLockedAlert = null;
                if (HospitalBackgroundAudio) {
                    try {
                        hospitalLockedAlert = HospitalBackgroundAudio.onPushStatusUpdate(pushData);
                        HospitalAlertUi.onPushStatusUpdate(pushData);
                    } catch (e) {
                        console.warn("[hospital_flash] background audio push handling failed:", e);
                        hospitalLockedAlert = null;
                    }
                    if (hospitalLockedAlert?.duplicate) {
                        hospitalFlashClientDiag("PAGE_PUSH_DUPLICATE_SKIPPED", {
                            message_id: pushData?.message_id,
                            booking_id: pushData?.booking_id,
                            token_no: pushData?.token_no,
                            type: pushData?.type,
                            status: pushData?.status,
                        });
                        return;
                    }
                    // The page now knows this status: the background poll will not announce it again.
                    try { HospitalStatusPoll?.notePushStatus(pushData); } catch (_) {}
                }
                // Phase 8: do not steal Home vendor context for a non-Selected order.
                let applyPushHomeContext = await shouldApplyBuffetPushHomeContext(pushData);
                if (applyPushHomeContext && isDineFlashTableBookingSurface) {
                    applyPushHomeContext = await shouldApplyDineFlashPushHomeContext(
                        pushData
                    );
                }
                if (applyPushHomeContext) {
                    updateChatOnPush(pushData.vendor_id, pushData.logo_url, pushData.name);
                }
                let type = window.BASE?.includes('/airline_flash/') ? 'flightstatus' : 'foodstatus';
                const messageType = pushData.type || type;
                console.log("Received push message:", messageType, pushData);

                const messageHTML = ChatTemplateService.build({
                    type: messageType,
                    text: pushData
                });
                if (isHospitalFlashSurface && messageType === "hospitalstatus") {
                    hospitalFlashClientDiag("CALLED_CARD_BUILT", {
                        message_id: pushData?.message_id,
                        booking_id: pushData?.booking_id,
                        token_no: pushData?.token_no,
                        type: messageType,
                        status: pushData?.status,
                    });
                }

                // Phase 9: buffet Multi-Order may skip painting non-Selected
                // pushes while still notifying / syncing / lifecycle below.
                const paintBuffetPush = await shouldPaintBuffetPushMessage(pushData);

                // Buffet Multi-Order: non-Selected updates get an order-level
                // unseen indicator on the Active Order Selector. Fire-and-forget
                // so notify/modal/TTS in the switch below are not delayed.
                if (isDineFlashBuffetSurface && !paintBuffetPush) {
                    const tokenNo = pushData?.token_no;
                    import("./buffet/services/orderUnseenUpdateService.js?v=20260824_1")
                        .then((unseenMod) => {
                            if (typeof unseenMod.markUnseen === "function") {
                                unseenMod.markUnseen(tokenNo);
                            }
                            return import(
                                "./buffet/services/activeOrderSelectorService.js?v=20261111_1"
                            );
                        })
                        .then((selectorMod) => {
                            if (typeof selectorMod.repaintActiveOrderSelector === "function") {
                                return selectorMod.repaintActiveOrderSelector();
                            }
                        })
                        .catch((e) => {
                            console.warn("[buffet] push unseen mark failed:", e);
                        });
                }

                // Handle different message types
                try {
                    switch (messageType) {
                        case 'offers':
                            AppUtils.playNotificationSound(pushData.vibration_pattern, pushData.vibration_duration);
                            appendMessage(messageHTML, 'server', null, 'offers', '', pushData.message_id);
                            break;

                        case 'manager':
                            AppUtils.notifyOrderReady(pushData);
                            await showNotificationModal(pushData, 'notification');
                            appendMessage(messageHTML, 'server', null, 'manager', pushData.token_no, pushData.message_id);
                            break;
                        case 'airline_manager':
                            AppUtils.notifyOrderReady(pushData);
                            await showNotificationModal(pushData, 'notification');
                            appendMessage(messageHTML, 'server', null, 'manager', pushData.sequence_code, pushData.message_id);
                            break;
                        case 'dine_manager':
                            if (!(await presentDineFlashAlert(pushData, 'notification', dineFlashLockedAlert))) {
                                AppUtils.notifyOrderReady(pushData);
                                await showNotificationModal(pushData, 'notification');
                            }
                            appendMessage(messageHTML, 'server', null, 'manager', pushData.booking_id, pushData.message_id);
                            break;
                        case HOSPITAL_MANAGER_PUSH_TYPE:
                            if (isHospitalFlashSurface) {
                                if (!(await presentHospitalAlert(pushData, 'notification', hospitalLockedAlert))) {
                                    AppUtils.notifyOrderReady(pushData);
                                    await showNotificationModal(pushData, 'notification');
                                }
                                appendMessage(
                                    messageHTML,
                                    'server',
                                    null,
                                    HOSPITAL_MANAGER_PUSH_TYPE,
                                    pushData.booking_id,
                                    pushData.message_id
                                );
                                tagLatestHospitalServerBubble({
                                    utilityName: pushData.utility_name,
                                });
                                await saveChat(
                                    pushData,
                                    'server',
                                    HOSPITAL_MANAGER_PUSH_TYPE,
                                    pushData.booking_id
                                );
                                break;
                            }
                            console.warn(`Ignoring ${HOSPITAL_MANAGER_PUSH_TYPE} on non-hospital surface`);
                            break;
                        case 'buffet_manager':
                            if (!(await presentBuffetAlert(pushData, 'notification', buffetLockedAlert))) {
                                AppUtils.notifyOrderReady(pushData);
                                await showNotificationModal(pushData, 'notification');
                            }
                            dineFlashDiag("PUSH buffet_manager APPENDING card", {
                                token_no: pushData.token_no,
                                message_id: pushData.message_id,
                                chat_children_before: document.getElementById('chat-container')?.childElementCount,
                                is_restoring_history: Boolean(window.isRestoringHistory),
                                paint_selected: paintBuffetPush,
                            });
                            if (paintBuffetPush) {
                                appendMessage(messageHTML, 'server', null, 'buffet_manager', pushData.token_no, pushData.message_id);
                            }
                            dineFlashDiag("PUSH buffet_manager APPENDED card", {
                                token_no: pushData.token_no,
                                chat_children_after: document.getElementById('chat-container')?.childElementCount,
                                painted: paintBuffetPush,
                            });
                            break;
                        case 'item_preparing':
                        case 'item_ready':
                        case 'item_cancelled':
                        case 'item_delivered':
                        case 'item_operation_closed':
                        case 'buffet_item_preparing':
                        case 'buffet_item_ready':
                        case 'buffet_item_cancelled':
                        case 'buffet_item_delivered':
                        case 'buffet_utilities_status':
                        case 'buffet_utilities_ready':
                        case 'buffet_pre_announcement':
                            if (!(await presentBuffetAlert(pushData, 'push', buffetLockedAlert))) {
                                AppUtils.notifyOrderReady(pushData);
                                await showNotificationModal(pushData, 'push');
                            }
                            dineFlashDiag("PUSH buffet item/status APPENDING card", {
                                type: messageType,
                                token_no: pushData.token_no,
                                message_id: pushData.message_id,
                                chat_children_before: document.getElementById('chat-container')?.childElementCount,
                                is_restoring_history: Boolean(window.isRestoringHistory),
                                paint_selected: paintBuffetPush,
                            });
                            if (paintBuffetPush) {
                                appendMessage(messageHTML, 'server', null, messageType, pushData.token_no, pushData.message_id);
                            }
                            dineFlashDiag("PUSH buffet item/status APPENDED card", {
                                type: messageType,
                                token_no: pushData.token_no,
                                chat_children_after: document.getElementById('chat-container')?.childElementCount,
                                painted: paintBuffetPush,
                            });
                            // Pre-announcement is informational only — do not drive
                            // active-order lifecycle the way terminal item statuses do.
                            if (messageType !== 'buffet_pre_announcement') {
                                handleBuffetActiveOrderLifecyclePush(pushData, messageType);
                            }
                            break;
                        case 'order_delivered':
                            if (!(await presentBuffetAlert(pushData, 'push', buffetLockedAlert))) {
                                AppUtils.notifyOrderReady(pushData);
                                await showNotificationModal(pushData, 'push');
                            }
                            if (paintBuffetPush) {
                                appendMessage(messageHTML, 'server', null, messageType, pushData.token_no, pushData.message_id);
                            }
                            handleBuffetActiveOrderLifecyclePush(pushData, messageType);
                            break;
                        case 'foodstatus':
                            AppUtils.notifyOrderReady(pushData);
                            await showNotificationModal(pushData, 'push');
                            appendMessage(messageHTML, 'server', null, messageType, pushData.token_no, pushData.message_id);
                            break;
                        case 'flightstatus':
                            AppUtils.notifyOrderReady(pushData);
                            await showNotificationModal(pushData, 'push');
                            appendMessage(messageHTML, 'server', null, messageType, pushData.sequence_code, pushData.message_id);
                            break;
                        case 'dinestatus':
                            if (
                                window.BASE?.includes('/dine_flash/') &&
                                !window.BASE?.includes('/dine_flash_buffet/')
                            ) {
                                console.info("[dine_flash] PUSH_STATUS_UPDATE dinestatus", {
                                    booking_id: pushData.booking_id,
                                    status: pushData.status,
                                    utility_name: pushData.utility_name,
                                });
                            }
                            if (!(await presentDineFlashAlert(pushData, 'push', dineFlashLockedAlert))) {
                                AppUtils.notifyOrderReady(pushData);
                                await showNotificationModal(pushData, 'push');
                            }
                            handleDineFlashActiveBookingLifecyclePush(pushData, messageType);
                            {
                                const paintDine = await shouldPaintDineFlashPushMessage(pushData);
                                if (!paintDine) {
                                    try {
                                        const unseenMod = await import(
                                            "./dineflash/services/bookingUnseenUpdateService.js?v=20261027_1"
                                        );
                                        if (typeof unseenMod.markUnseen === "function") {
                                            unseenMod.markUnseen(pushData.booking_id);
                                        }
                                        const selectorMod = await import(
                                            "./dineflash/services/activeBookingSelectorService.js?v=20261222_1"
                                        );
                                        if (
                                            typeof selectorMod.repaintActiveBookingSelector ===
                                            "function"
                                        ) {
                                            await selectorMod.repaintActiveBookingSelector();
                                        }
                                    } catch (e) {
                                        console.warn("[dine_flash] push unseen mark failed:", e);
                                    }
                                    break;
                                }
                            }
                            dineFlashDiag("PUSH dinestatus APPENDING card", {
                                booking_id: pushData.booking_id,
                                message_id: pushData.message_id,
                                chat_children_before: document.getElementById('chat-container')?.childElementCount,
                                is_restoring_history: Boolean(window.isRestoringHistory),
                            });
                            appendMessage(messageHTML, 'server', null, messageType, pushData.booking_id, pushData.message_id);
                            dineFlashDiag("PUSH dinestatus APPENDED card", {
                                booking_id: pushData.booking_id,
                                chat_children_after: document.getElementById('chat-container')?.childElementCount,
                            });
                            break;

                        case 'thankyou':
                            if (!(await presentDineFlashAlert(pushData, 'push', dineFlashLockedAlert))) {
                                AppUtils.notifyOrderReady(pushData);
                                await showNotificationModal(pushData, 'push');
                            }
                            handleDineFlashActiveBookingLifecyclePush(pushData, messageType);
                            if (await shouldPaintDineFlashPushMessage(pushData)) {
                                appendMessage(messageHTML, 'server', null, messageType, pushData.booking_id, pushData.message_id);
                            }
                            break;

                        case 'hospitalstatus':
                            if (isHospitalFlashSurface) {
                                hospitalFlashClientDiag("HOSPITALSTATUS_HANDLER_REACHED", {
                                    message_id: pushData?.message_id,
                                    booking_id: pushData?.booking_id,
                                    token_no: pushData?.token_no,
                                    type: messageType,
                                    status: pushData?.status,
                                });
                                const hasBatchDepartments =
                                    Array.isArray(pushData?.departments) && pushData.departments.length > 0;
                                if (hasBatchDepartments) {
                                    await renderHospitalStatusCard(pushData);
                                    break;
                                }
                                if (!(await presentHospitalAlert(pushData, 'push', hospitalLockedAlert))) {
                                    AppUtils.notifyOrderReady(pushData);
                                    await showNotificationModal(pushData, 'push');
                                }
                                appendMessage(
                                    messageHTML,
                                    'server',
                                    null,
                                    messageType,
                                    pushData.booking_id,
                                    pushData.message_id
                                );
                                tagLatestHospitalServerBubble({
                                    utilityName: pushData.utility_name,
                                });
                                await saveChat(pushData, 'server', 'hospitalstatus', pushData.booking_id);
                                break;
                            }
                            AppUtils.notifyOrderReady(pushData);
                            await showNotificationModal(pushData, 'push');
                            appendMessage(messageHTML, 'server', null, messageType, pushData.booking_id, pushData.message_id);
                            break;

                        case 'hospital_pre_announcement':
                            if (isHospitalFlashSurface) {
                                if (!(await presentHospitalAlert(pushData, 'push', hospitalLockedAlert))) {
                                    AppUtils.notifyOrderReady(pushData);
                                    await showNotificationModal(pushData, 'push');
                                }
                                appendMessage(
                                    messageHTML,
                                    'server',
                                    null,
                                    messageType,
                                    pushData.booking_id,
                                    pushData.message_id
                                );
                                await saveChat(
                                    pushData,
                                    'server',
                                    'hospital_pre_announcement',
                                    pushData.booking_id
                                );
                                break;
                            }
                            console.warn("Ignoring hospital_pre_announcement on non-hospital surface");
                            break;

                        default:
                            console.warn("Unhandled push message type:", messageType);
                    }
                    dineFlashClientDiag("UI_APPENDED", {
                        message_id: pushData?.message_id,
                        booking_id: pushData?.booking_id,
                        token_no: pushData?.token_no,
                        browser_id: pushData?.browser_id,
                        type: messageType,
                        project: currentProject(),
                    });
                    ChatSyncService.registerPushDelivered(pushData);
                } catch (uiErr) {
                    dineFlashClientDiag("UI_APPEND_FAILED", {
                        message_id: pushData?.message_id,
                        booking_id: pushData?.booking_id,
                        token_no: pushData?.token_no,
                        browser_id: pushData?.browser_id,
                        type: messageType,
                        project: currentProject(),
                        error: (uiErr && (uiErr.message || String(uiErr))) || "unknown",
                    });
                    throw uiErr; // preserve original error propagation
                }
            }
        };
        navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);
        // Dine Flash table booking / Dine Flash Buffet only: a fresh status change found by the
        // background poll is handled exactly like its push (same filters, card, popup,
        // OK / Snooze, station coalescing and audio queue).
        if (BackgroundStatusPoll) {
            BackgroundStatusPoll.init({
                deliver: (payload) => {
                    void handleServiceWorkerMessage({ data: { type: "PUSH_STATUS_UPDATE", payload } }).catch((e) => {
                        console.warn(`[${currentProject()}] poll update handling failed:`, e);
                    });
                },
                pageStatusOf: (bookingId) => DineFlashBackgroundAudioService.getBookingStatus(bookingId), // Dine Flash only
            });
        }
        // Hospital Flash only: a fresh status change found by the background poll is handled
        // exactly like its push (same filters, card, popup, audio queue and duplicate suppression).
        if (HospitalStatusPoll) {
            HospitalStatusPoll.init({
                deliver: (payload) => {
                    void handleServiceWorkerMessage({ data: { type: "PUSH_STATUS_UPDATE", payload } }).catch((e) => {
                        console.warn("[hospital_flash] poll update handling failed:", e);
                    });
                },
                pageStatusOf: (payload) => HospitalBackgroundAudio?.getVisitState(payload)?.status || "",
            });
        }
    }

    document.addEventListener('click', async (e) => {
        const btn = e.target.closest('.secure-copy-btn');
        if (!btn) return;

        const encoded = btn.getAttribute('data-code');
        if (!encoded) return;

        // Decode the real sequence code (kept hidden from UI)
        const realCode = atob(encoded);
        const inputBox = document.getElementById("chat-input");

        if (!inputBox) return;

        // Insert masked code visually
        inputBox.value = maskSequenceCode(realCode);

        // Store the actual sequence code internally (for use on send)
        inputBox.dataset.actualSequence = realCode;

        // Show confirmation toast
        if (window.AppUtils && typeof AppUtils.showToast === 'function') {
            AppUtils.showToast("Sequence code added securely!");
        } else {
            alert("Sequence code added securely!");
        }
    });

    chatInput.addEventListener("keydown", function (event) {
        if (AppUtils.isReplyMode) {
            if (event.key === "Enter") {
                event.preventDefault();
                sendButton.click();
            }
            return;  // Allow all text if replying
        }

        const allowedKeys = ["Backspace", "Delete", "ArrowLeft", "ArrowRight", "Tab", "Enter"];

        if (
            (event.key >= "0" && event.key <= "9") ||
            allowedKeys.includes(event.key)
        ) {
            if (
                !isDineFlashBuffetSurface &&
                !isHospitalFlashSurface &&
                chatInput.value.length >= 4 &&
                event.key >= "0" &&
                event.key <= "9"
            ) {
                event.preventDefault();  // Only limit when NOT replying
            }

            if (event.key === "Enter") {
                event.preventDefault();
                sendButton.click();
            }
        } else if (isDineFlashBuffetSurface) {
            event.preventDefault();
            appendMessage("Please enter a valid token or bill number (digits only).", "server", null);
        } else if (base === "/food_flash/") {
            event.preventDefault();
            appendMessage("Please enter a valid 4-digit Order No.", "server", null);
        }
    });


    // Sanitize input on any indirect changes (e.g. autocomplete)
    chatInput.addEventListener("input", function (event) {
        if (AppUtils.isReplyMode || base === '/airline_flash/') return;

        if (isDineFlashBuffetSurface) {
            const cleanValue = chatInput.value.replace(/[^0-9]/g, "");
            if (chatInput.value !== cleanValue) {
                appendMessage("Only digits (0-9) are allowed for token or bill number.", "server", null);
            }
            chatInput.value = cleanValue;
            return;
        }

        if (isHospitalFlashSurface) {
            return;
        }

        let cleanValue = chatInput.value.replace(/[^0-9]/g, "").substring(0, 4);
        if (chatInput.value !== cleanValue) {
            appendMessage("Only digits (0-9) are allowed.", "server", null);
        }
        chatInput.value = cleanValue;
    });


    chatInput.addEventListener("focus", function () {
        const selectedMessage = document.querySelector(".message-bubble.server.selected");

        if (selectedMessage) {
            chatInput.type = "text";
            chatInput.placeholder = "Type your message...";
        } else {
            chatInput.type = "tel";
            // console.log(base)
            if (base == '/airline_flash/') {
                chatInput.placeholder = "Enter your Sequence Code...";
            }
            else if (base == '/dine_flash/') {
                chatInput.placeholder = "Enter your Booking No...";
            }
            else if (isDineFlashBuffetSurface) {
                chatInput.placeholder = "Enter your token or bill number...";
            }
            else if (isHospitalFlashSurface) {
                chatInput.placeholder = "Enter your department token...";
            }
            else {
                chatInput.placeholder = "Enter your Order No...";
            }
        }
    });

    if (tokenFromQR && !isOpenedFromPush) {

        const vendorId = await AppUtils.getActiveVendor();

        AppUtils.handoffDiag("HANDOFF_HOME_RESTORE_ENTER", {
            page: "home",
            token_no: String(tokenFromQR),
            vendor_id: vendorId != null ? String(vendorId) : "",
            from_push: "",
            branch: isDineFlashBuffetSurface
                ? "buffet_qr_restore"
                : isDineFlashTableBookingSurface
                    ? "table_booking_qr_restore"
                    : isHospitalFlashSurface
                        ? "hospital_qr_restore"
                        : "generic_qr_restore",
        });

        // Dine Flash / Buffet: load booking + status immediately after redirect
        // (do not wait for permission modal, SW controller, or push subscription).
        let buffetUserTokenShown = false;
        let buffetStatusFetchPromise = null;
        let dineFlashUserBookingShown = false;
        let dineFlashStatusFetchPromise = null;
        let hospitalUserTokenShown = false;
        let hospitalStatusFetchPromise = null;
        if (isDineFlashTableBookingSurface) {
            dineFlashUserBookingShown = true;
            dineFlashStatusFetchPromise = (async () => {
                try {
                    await showChatWindow({});
                    appendMessage(tokenFromQR, "user", "", "chat", bookingIdfromQR);
                    try {
                        await saveChat(tokenFromQR, "user", "chat", bookingIdfromQR);
                    } catch (chatErr) {
                        console.warn("Dine Flash early chat save:", chatErr);
                    }
                    return await fetchOrderStatusOnce(tokenFromQR, null, bookingIdfromQR);
                } catch (err) {
                    console.warn("Dine Flash early chat bootstrap failed:", err);
                    dineFlashStatusFetchPromise = null;
                    dineFlashUserBookingShown = false;
                    return null;
                }
            })();
        }
        const hospitalRestoreBatchId =
            registrationBatchIdFromQR || getStoredBatchId();
        if (
            isHospitalFlashSurface &&
            tokenFromQR &&
            hospitalRestoreBatchId
        ) {
            hospitalUserTokenShown = true;
            const hospitalRestoreBookingId =
                bookingIdfromQR || getStoredBookingId();
            hospitalStatusFetchPromise = (async () => {
                try {
                    await showChatWindow({});
                    appendMessage(
                        tokenFromQR,
                        "user",
                        "",
                        "chat",
                        hospitalRestoreBookingId || hospitalRestoreBatchId
                    );
                    try {
                        await saveChat(
                            tokenFromQR,
                            "user",
                            "chat",
                            hospitalRestoreBookingId || hospitalRestoreBatchId
                        );
                    } catch (chatErr) {
                        console.warn("Hospital early chat save:", chatErr);
                    }
                    return await fetchOrderStatusOnce(
                        tokenFromQR,
                        null,
                        hospitalRestoreBookingId,
                        {
                            registrationBatchId: hospitalRestoreBatchId,
                        }
                    );
                } catch (err) {
                    console.warn("Hospital early chat bootstrap failed:", err);
                    hospitalStatusFetchPromise = null;
                    hospitalUserTokenShown = false;
                    return null;
                }
            })();
        }
        if (isDineFlashBuffetSurface) {
            window.buffetQrTokenFromRedirect = String(tokenFromQR);
            AppUtils.handoffDiag("HANDOFF_HOME_RESTORE_BUFFET", {
                page: "home",
                token_no: String(tokenFromQR),
                vendor_id: vendorId != null ? String(vendorId) : "",
                branch: "early_buffet_status_fetch",
            });
            // Claim before async work so permission-modal handleToken cannot append again.
            buffetUserTokenShown = true;
            buffetStatusFetchPromise = (async () => {
                try {
                    await showChatWindow({});
                    ChatRestoreService.ensureBuffetQrTokenVisible(String(tokenFromQR));
                    return await fetchOrderStatusOnce(tokenFromQR);
                } catch (err) {
                    console.warn('Buffet early chat bootstrap failed:', err);
                    buffetStatusFetchPromise = null;
                    buffetUserTokenShown = false;
                    return null;
                }
            })();
        }

        // console.log("🔍 QR Scan Detected:", { tokenFromQR, vendorId, permissionStatus });

        // 🔧 Define core flow to handle token setup
        const handleToken = async () => {
            try {
                let displayToken = tokenFromQR;
                const skipBuffetChatDuplicate = isDineFlashBuffetSurface && buffetUserTokenShown;
                const skipDineFlashChatDuplicate = isDineFlashTableBookingSurface && dineFlashUserBookingShown;
                const skipHospitalChatDuplicate = isHospitalFlashSurface && hospitalUserTokenShown;
                // Apply masking only for airline_flash
                if (!skipBuffetChatDuplicate && !skipDineFlashChatDuplicate && !skipHospitalChatDuplicate) {
                    if (window.BASE && window.BASE.includes('/airline_flash/')) {
                        storedName = await getPassengerName(tokenFromQR);
                        // console.log("Passenger:", storedName);
                        // Append masked token in chat for Airline Flash
                        displayToken = maskSequenceCode(displayToken);
                        appendMessage(displayToken, 'user', "", 'chat', "", storedName);
                    } else if (isDineFlashBuffetSurface) {
                        ChatRestoreService.ensureBuffetQrTokenVisible(String(tokenFromQR));
                    } else {
                        appendMessage(displayToken, 'user', "", 'chat');
                    }
                }

                // appendMessage(tokenFromQR, 'user', "", 'chat');
                // console.log("💬 Token appended to chat:", tokenFromQR);

                // ✅ Step 1: Ensure Service Worker is ready
                try {
                    if (!navigator.serviceWorker.controller) {
                        // console.log("⏳ Waiting for Service Worker to become active...");
                        if (isDineFlashTableBookingSurface || isDineFlashBuffetSurface) {
                            // Dine Flash / Buffet: wait at most 10 s. `ready` never settles when the
                            // registration failed; subscribe() below then retries the registration
                            // within its own 5 s readiness timeout.
                            let swReadyTimer = null;
                            const swReady = await Promise.race([
                                navigator.serviceWorker.ready.then(() => true),
                                new Promise((resolve) => {
                                    swReadyTimer = setTimeout(() => resolve(false), 10000);
                                }),
                            ]);
                            clearTimeout(swReadyTimer);
                            if (!swReady) {
                                console.warn("⚠️ Service Worker not ready after 10 s; continuing to subscribe.");
                            }
                        } else {
                            await navigator.serviceWorker.ready;
                        }
                    }
                    console.log("🟢 Service Worker ready");
                } catch (swErr) {
                    console.error("❌ Service Worker initialization failed:", swErr);
                    appendMessage(
                        "⚠️ Unable to start background service. You may still continue, but live updates might not appear automatically. Please try again manually if needed.",
                        'server', null, 'error'
                    );
                }

                // ✅ Step 2: Subscribe for push notifications
                try {
                    if (isDineFlashBuffetSurface) {
                        // dine_flash_buffet: guaranteed post-permission subscribe. handleToken runs from
                        // the permission-deferred callback, so permission is granted here (unlike the early
                        // buffetStatusFetchPromise). fetchOrderStatusOnce still links canonical token_no as fallback.
                        await PushSubscriptionService.subscribe(tokenFromQR, vendorId);
                    } else if (window.BASE && window.BASE.includes('/dine_flash/')) {
                        // bookingId = BookingMappingService.getBookingId(tokenFromQR.split("-")[1]);
                        console.info("[dine_flash] handleToken calling subscribe", {
                            booking_id: bookingIdfromQR,
                            booking_no: tokenFromQR,
                            vendor_id: vendorId,
                            notification_permission: Notification.permission,
                            url: window.location?.href,
                        });
                        await PushSubscriptionService.subscribe(bookingIdfromQR, vendorId);
                        // await PushSubscriptionService.subscribe(bookingId, vendorId);
                    } else if (isHospitalFlashSurface && (bookingIdfromQR || getStoredBookingId())) {
                        const hospitalSubscribeBookingId =
                            bookingIdfromQR || getStoredBookingId();
                        // hospital_flash: post-permission subscribe with booking_id (order PK).
                        // Server expands to all orders sharing registration_batch_id.
                        console.info("[hospital_flash] handleToken calling subscribe", {
                            booking_id: hospitalSubscribeBookingId,
                            booking_no: tokenFromQR,
                            vendor_id: vendorId,
                            notification_permission: Notification.permission,
                            url: window.location?.href,
                        });
                        await PushSubscriptionService.subscribe(
                            hospitalSubscribeBookingId,
                            vendorId
                        );
                    } else if (!isHospitalFlashSurface) {
                        await PushSubscriptionService.subscribe(tokenFromQR, vendorId);
                    }
                    // console.log("✅ Push subscription successful");
                } catch (subErr) {
                    console.error("❌ Push subscription failed:", subErr);
                    appendMessage(
                        "⚠️ Couldn’t enable live notifications right now. You can still view updates manually if required.",
                        'server', null, 'error'
                    );
                }

                if (isDineFlashBuffetSurface && "serviceWorker" in navigator) {
                    // Non-blocking: chat/status already started; do not delay push setup.
                    void Promise.race([
                        new Promise((resolve) => {
                            if (navigator.serviceWorker.controller) {
                                resolve();
                                return;
                            }
                            navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), {
                                once: true,
                            });
                        }),
                        new Promise((resolve) => setTimeout(resolve, 8000)),
                    ]).catch((swCtlErr) => {
                        console.warn("Buffet: waiting for service worker controller:", swCtlErr);
                    });
                }

                // ✅ Step 3: Save chat log
                try {
                    if (skipBuffetChatDuplicate || skipDineFlashChatDuplicate) {
                        // Saved during early chat bootstrap.
                    } else if (window.BASE && window.BASE.includes('/dine_flash/')) {
                        await saveChat(tokenFromQR, 'user', 'chat', bookingIdfromQR);
                    } else {
                        await saveChat(tokenFromQR, 'user', 'chat', tokenFromQR);
                    }
                    // console.log("💾 Chat saved successfully");
                } catch (chatErr) {
                    console.error("❌ Chat saving failed:", chatErr);
                    appendMessage(
                        "⚠️ Temporary data couldn’t be saved. You can continue using the app, or re-enter details if needed.",
                        'server', null, 'error'
                    );
                }

            } catch (err) {
                chatInput.value = tokenFromQR;
                // console.error("❌ Unexpected error in handleToken:", err);
                appendMessage(
                    "⚠️ Something went wrong while processing your request. Please try entering the details manually once more.",
                    'server', null, 'error'
                );
            }
        };

        // ✅ Always show permission modal regardless of prior state
        // console.log("📢 Showing permission modal...")
        PermissionService.showModal(true);

        // ✅ Defer main flow until modal OK button is clicked
        PermissionService.setDeferredCallback(async () => {
            // console.log("🧩 Permission modal confirmed (OK clicked)");

            try {
                AppUtils.getNotificationHelpPath();
                // console.log("📂 Notification help path loaded");

                const handleTokenPromise = handleToken().catch((err) => {
                    console.error("❌ Error in deferred handleToken flow:", err);
                    appendMessage(
                        "⚠️ Live alerts initialization is taking longer than expected. Status updates will still load.",
                        'server', null, 'error'
                    );
                    return null;
                });

                const fetchStatusTask = (async () => {
                    try {
                        let statusPromise = buffetStatusFetchPromise || dineFlashStatusFetchPromise || hospitalStatusFetchPromise;
                        if (!statusPromise) {
                            if (window.BASE && window.BASE.includes('/dine_flash/')) {
                                statusPromise = fetchOrderStatusOnce(tokenFromQR, null, bookingIdfromQR);
                            } else if (isHospitalFlashSurface) {
                                statusPromise = fetchOrderStatusOnce(tokenFromQR, null, bookingIdfromQR, {
                                    registrationBatchId: registrationBatchIdFromQR || getStoredBatchId(),
                                });
                            } else {
                                statusPromise = fetchOrderStatusOnce(tokenFromQR);
                            }
                        }
                        check_status = await statusPromise;

                        AppUtils.handoffDiag("HANDOFF_HOME_RESTORE_STATUS", {
                            page: "home",
                            token_no: tokenFromQR != null ? String(tokenFromQR) : "",
                            vendor_id: vendorId != null ? String(vendorId) : "",
                            branch: check_status ? "status_ok" : "status_missing",
                            has_token: Boolean(tokenFromQR),
                            has_vendor: Boolean(vendorId),
                        });

                        if (!check_status) {
                            console.warn("⚠️ Could not retrieve order status for token:", tokenFromQR);
                            appendMessage(
                                "⚠️ Couldn’t fetch the latest update right now. Please wait a few seconds or try again manually.",
                                'server', null, 'error'
                            );
                        }
                    } catch (fetchErr) {
                        console.error("❌ Order status fetch failed:", fetchErr);
                        appendMessage(
                            "⚠️ Couldn’t load current status. You’ll still get alerts once updates are available, or you can retry manually.",
                            'server', null, 'error'
                        );
                    }
                })();

                // Buffet + other flavours: push/SW setup in parallel with status fetch.
                await Promise.all([handleTokenPromise, fetchStatusTask]);

                // console.log("🎉 Permission flow and order fetch complete");

            } catch (err) {
                console.error("❌ Error during permission flow:", err);
                appendMessage(
                    "⚠️ A technical issue occurred while initializing. Please re-enter your details and try again.",
                    'server', null, 'error'
                );
            } finally {
                if (isDineFlashBuffetSurface) {
                    delete window.buffetQrTokenFromRedirect;
                }
                if (isDineFlashTableBookingSurface) {
                    delete window.dineFlashBookingFromRedirect;
                }
            }
        });

    } else {
        // console.log("💬 No QR detected or opened from push notification. Loading chat window...");
        AppUtils.handoffDiag("HANDOFF_HOME_RESTORE_SKIP", {
            page: "home",
            reason: !tokenFromQR ? "no_token_from_qr" : "opened_from_push",
            token_no: tokenFromQR != null ? String(tokenFromQR) : "",
            from_push: isOpenedFromPush || "",
            standalone: Boolean(window.navigator.standalone),
        });
        await showChatWindow({});
        AppUtils.playWelcomeMessage();
    }


    // Send button logic
    sendButton.addEventListener('click', async function () {
        let message = chatInput.value.trim();
        if (message === '') return;
        // Dine Flash only: clear the input immediately after capture so the typed
        // value cannot be re-sent during the saveChat / fetchOrderStatusOnce awaits
        // (prevents the visible lag + accidental double-submit). `message` is already
        // captured above; no Dine Flash path re-reads chatInput.value after this point.
        if (window.BASE && window.BASE.includes('/dine_flash/')) {
            chatInput.value = '';
        }
        const actualSequence = chatInput.dataset.actualSequence;

        if (window.BASE && window.BASE.includes('/airline_flash/') && actualSequence) {
            // Use the real unmasked value for backend logic
            message = actualSequence;

            // Clean up after sending
            delete chatInput.dataset.actualSequence;
        }


        const granted = await PermissionService.requestPermissions();
        if (!granted) {
            console.warn("⚠️ Notification permission not granted by user.");
            AppUtils.showToast("Notification not enabled. Proceeding without push alerts");
        }

        if (IosPwaInstallService.shouldRePrompt()) {
            IosPwaInstallService.showModal();
        }

        // Detect if it's a reply to a selected server message
        const selectedMessage = document.querySelector(".message-bubble.server.selected");

        if (selectedMessage) {
            console.log(" 💬 Selected message has token number:", selectedMessage.dataset.tokenNo)
            const tokenNo = selectedMessage.dataset.tokenNo;
            if (isDineFlashBuffetSurface && !tokenNo) {
                appendMessage(
                    "Please tap Reply on an order status card to message the kitchen.",
                    "server",
                    null
                );
                chatInput.value = "";
                clearReplyMode();
                return;
            }
            if (tokenNo) {
                // This is a reply to a message with tokenNo
                await fetchOrderStatusOnce(tokenNo, message, tokenNo); // Attach token + reply inside this function
            } else {
                console.warn("Selected message has no token number.");
            }
            if (window.BASE && window.BASE.includes('/airline_flash/')) {
                storedName = await getPassengerName(tokenNo);
                appendMessage(message, 'user', "", "chat", tokenNo, storedName);
            } else if (isDineFlashBuffetSurface) {
                appendMessage(message, 'user', "", "chat", tokenNo);
            } else if (isHospitalFlashSurface) {
                // Presentation label is customer UI metadata only — never used for routing.
                const presentationLabel =
                    resolveHospitalReplyPresentationLabel(selectedMessage);
                const chatPayload = presentationLabel
                    ? { content: message, utility_name: presentationLabel }
                    : { content: message };
                const userHtml = ChatTemplateService.build({
                    type: "chat",
                    text: chatPayload,
                });
                appendMessage(userHtml, "user", null, "chat", tokenNo);
                await saveChat(chatPayload, "user", "chat", tokenNo);
            } else {
                appendMessage(message, 'user', null);
            }

            if (!isHospitalFlashSurface) {
                await saveChat(message, 'user', 'chat', tokenNo);
            }
        } else {
            // No message selected → assume user typed token number directly
            if (window.BASE && window.BASE.includes('/airline_flash/')) {
                storedName = await getPassengerName(message);
                appendMessage(message, 'user', "", "chat", message, storedName);
            }
            else if (window.BASE && window.BASE.includes('/dine_flash/')) {
                bookingNo = BookingMappingService.getBookingNo(message);
                bookingId = BookingMappingService.getBookingId(message);
                if (!bookingNo) {
                    appendMessage(message, 'user', null);
                    appendMessage(`Invalid Booking Number. Please check and try again.`, 'server', null);
                    chatInput.value = '';
                    return; // Stop further processing
                }
                console.log("Booking No for display:", bookingNo);
                // ❗ If multiple booking numbers → show selection UI instead
                if (Array.isArray(bookingNo)) {
                    appendChoiceOptions(bookingNo);
                    return;  // << STOP HERE
                }

                // Otherwise continue normally
                appendMessage(bookingNo, 'user', null, "chat", bookingId);
                setActiveDineBookingId(bookingId);
            }

            else if (isDineFlashBuffetSurface) {
                if (!/^[0-9]+$/.test(message)) {
                    appendMessage(
                        "Please enter a valid token or bill number (digits only), or tap Reply on a status card to message the kitchen.",
                        "server",
                        null
                    );
                    chatInput.value = "";
                    return;
                }
                appendMessage(message, "user", "", "chat", message);
                await saveChat(message, "user", "chat", message);
                try {
                    await fetchOrderStatusOnce(message, null, null, { manualEntry: true });
                } finally {
                    // Buffet manual lookup only: clear even when check-status returns 400.
                    chatInput.value = "";
                }
            } else if (isHospitalFlashSurface) {
                appendMessage(message, "user", "", "chat", message);
                await saveChat(message, "user", "chat", message);
                try {
                    await fetchOrderStatusOnce(message, null, null, { manualEntry: true });
                } finally {
                    chatInput.value = "";
                }
            } else {
                appendMessage(message, 'user', null);
            }
            if (window.BASE && window.BASE.includes('/dine_flash/')) {
                bookingId = BookingMappingService.getBookingId(message);
                setActiveDineBookingId(bookingId);
                await saveChat(bookingNo, 'user', 'chat', bookingId);
                await fetchOrderStatusOnce(bookingNo, null, bookingId); // Pass booking_id so payload uses it (not booking_no)
            } else if (!isDineFlashBuffetSurface && !isHospitalFlashSurface) {
                await saveChat(message, 'user', 'chat', message);
                await fetchOrderStatusOnce(message); // Use message as tokenNo  
            }

        }

        // ✅ Clear input
        chatInput.value = '';
        clearReplyMode();
    });

    function appendChoiceOptions(bookingList) {
        const chatContainer = document.getElementById("chat-container");

        // Row wrapper exactly like appendMessage()
        const messageRow = document.createElement("div");
        messageRow.classList.add("message-row", "server");

        // Server logo
        const logoImg = document.createElement("img");
        logoImg.alt = "Vendor Logo";
        logoImg.className = "server-logo";
        hydrateServerLogoElement(logoImg);
        messageRow.appendChild(logoImg);

        // Clear input
        chatInput.value = '';
        // Chat bubble
        const bubble = document.createElement("div");
        bubble.classList.add("message-bubble", "server", "choice-bubble");

        bubble.innerHTML = `
            <div class="message-content">
                <div class="choice-title">Multiple bookings found</div>
                <div class="choice-subtitle">Please select the correct booking</div>
                <div class="choice-options"></div>
            </div>
        `;

        const optionsContainer = bubble.querySelector(".choice-options");

        bookingList.forEach(item => {

            const trimmed = BookingMappingService.getTrimmedKey(item.booking_no);

            // Outer container (no more button-inside-button issue)
            const wrapper = document.createElement("div");
            wrapper.className = "choice-option-btn";
            wrapper.dataset.bookingId = item.booking_id;
            wrapper.dataset.trimmedNo = trimmed;

            wrapper.innerHTML = `
                <div class="opt-main">Booking No: <strong>${item.booking_no}</strong></div>
                <button class="view-btn slide-reveal loop-sheen">
                    Tap to View Status
                </button>
            `;

            // Selecting only the actual click button
            const actionBtn = wrapper.querySelector(".view-btn");

            actionBtn.addEventListener("click", async () => {

                // Stop animation after click
                actionBtn.classList.remove("loop-sheen");
                actionBtn.classList.add("clicked");

                // Visual highlighting
                document.querySelectorAll(".view-btn").forEach(el => el.classList.remove("selected"));
                actionBtn.classList.add("selected");
                bubble.classList.add("selected-choice");

                // Add message to chat
                appendMessage(item.booking_no, 'user', null, "chat", item.booking_id);
                setActiveDineBookingId(item.booking_id);
                await saveChat(item.booking_no, 'user', 'chat', item.booking_id);

                // Trigger API call
                await fetchOrderStatusOnce(trimmed, null, item.booking_id);

                messageRow.innerHTML = "";
            });

            optionsContainer.appendChild(wrapper);
        });

        messageRow.appendChild(bubble);
        chatContainer.appendChild(messageRow);

        chatContainer.scrollTop = chatContainer.scrollHeight;
    }

    /** Persist QR user token chat only after push subscription exists (avoids 500 on early save). */
    async function persistBuffetQrUserChatIfNeeded(linkToken) {
        const raw = window.buffetQrTokenFromRedirect;
        if (!raw || window.buffetQrUserChatPersisted) return;
        const userToken = String(raw).trim();
        const tokenKey =
            linkToken != null && String(linkToken).trim() !== ""
                ? String(linkToken).trim()
                : userToken;
        if (!userToken) return;
        try {
            await saveChat(userToken, "user", "chat", tokenKey);
            window.buffetQrUserChatPersisted = true;
        } catch (chatErr) {
            console.warn("Buffet user token chat save:", chatErr);
        }
    }

    // -------------------------------------------------------------------------
    // Dine Flash Buffet only — full order-detail snapshot tracking.
    //
    // A "snapshot" = the complete order-details card rendered from a backend lookup.
    // We track which tokens currently have a snapshot on screen so that:
    //   • QR reloads do not duplicate the restored snapshot,
    //   • repeated manual token entry replaces the snapshot instead of stacking copies.
    // Incremental status updates, manager messages and utility pushes are NOT snapshots
    // and never touch this store.
    // -------------------------------------------------------------------------
    function ensureBuffetSnapshotTokenStore() {
        if (!(window.buffetOrderSnapshotTokens instanceof Set)) {
            window.buffetOrderSnapshotTokens = new Set();
        }
        return window.buffetOrderSnapshotTokens;
    }

    function buffetSnapshotExists(tokenKey) {
        if (!tokenKey) return false;
        if (ensureBuffetSnapshotTokenStore().has(tokenKey)) return true;
        const chatContainer = document.getElementById("chat-container");
        return !!(
            chatContainer &&
            chatContainer.querySelector(
                `.message-row.server [data-buffet-snapshot-token="${tokenKey}"]`
            )
        );
    }

    function removeBuffetSnapshot(tokenKey) {
        if (!tokenKey) return;
        const chatContainer = document.getElementById("chat-container");
        if (chatContainer) {
            chatContainer
                .querySelectorAll(`[data-buffet-snapshot-token="${tokenKey}"]`)
                .forEach((node) => {
                    const row = node.closest(".message-row");
                    (row || node).remove();
                });
        }
        ensureBuffetSnapshotTokenStore().delete(tokenKey);
    }

    const hospitalBatchPayloadById = new Map();

    function getHospitalBatchIdFromContext(options = {}) {
        if (options.registrationBatchId) {
            return normalizeRegistrationBatchId(options.registrationBatchId);
        }
        return getStoredBatchId();
    }

    function captureHospitalStatusRequestContext(payload, options, bookingIdParam, activeVendor) {
        const batchId =
            payload.registration_batch_id != null
                ? normalizeRegistrationBatchId(payload.registration_batch_id)
                : null;
        let reqBookingId = null;
        if (payload.booking_id != null) {
            reqBookingId = normalizeHospitalBookingId(payload.booking_id);
        } else if (
            bookingIdParam != null &&
            /^\d+$/.test(String(bookingIdParam).trim())
        ) {
            reqBookingId = normalizeHospitalBookingId(bookingIdParam);
        }
        const vendorId =
            activeVendor != null && String(activeVendor).trim() !== ""
                ? String(activeVendor).trim()
                : "";
        return { batchId, bookingId: reqBookingId, vendorId };
    }

    async function hospitalRequestStillOwnsStoredTracking(context) {
        if (!context) return false;
        if (!context.batchId && !context.bookingId) {
            return false;
        }

        const storedBatch = getStoredBatchId();
        const storedBooking = getStoredBookingId();
        if (context.batchId) {
            if (storedBatch && storedBatch !== context.batchId) {
                return false;
            }
        } else if (context.bookingId) {
            if (storedBooking && storedBooking !== context.bookingId) {
                return false;
            }
        }

        const activeVendor = await AppUtils.getActiveVendor();
        const currentVendor =
            activeVendor != null && String(activeVendor).trim() !== ""
                ? String(activeVendor).trim()
                : "";
        if (
            context.vendorId &&
            currentVendor &&
            context.vendorId !== currentVendor
        ) {
            return false;
        }
        return true;
    }

    function shouldPersistHospitalStatusTracking(context, data) {
        if (!context || (!context.batchId && !context.bookingId)) {
            return false;
        }
        const storedBatch = getStoredBatchId();
        const storedBooking = getStoredBookingId();
        const responseBatch = normalizeRegistrationBatchId(
            data?.registration_batch_id
        );

        if (context.batchId) {
            if (storedBatch && storedBatch !== context.batchId) {
                return false;
            }
            if (responseBatch && responseBatch !== context.batchId) {
                return false;
            }
        } else if (context.bookingId) {
            if (storedBooking && storedBooking !== context.bookingId) {
                return false;
            }
        }

        if (responseBatch && storedBatch && responseBatch !== storedBatch) {
            return false;
        }
        return true;
    }

    async function shouldApplyHospitalFetchStatusUi(context, data, options = {}) {
        const manualEntry = options.manualEntry === true;
        if (manualEntry && !context?.batchId && !context?.bookingId) {
            return true;
        }
        if (!context?.batchId && !context?.bookingId) {
            return true;
        }
        return (
            (await hospitalRequestStillOwnsStoredTracking(context)) &&
            shouldPersistHospitalStatusTracking(context, data)
        );
    }

    function rememberHospitalBatchPayload(data) {
        const batchId = data?.registration_batch_id;
        if (batchId) {
            hospitalBatchPayloadById.set(String(batchId), data);
        }
    }

    function hospitalBatchCardExists(batchId) {
        if (!batchId) return false;
        const chatContainer = document.getElementById("chat-container");
        return Boolean(
            chatContainer?.querySelector(`[data-registration-batch-id="${batchId}"]`)
        );
    }

    function removeHospitalBatchCard(batchId) {
        if (!batchId) return;
        const chatContainer = document.getElementById("chat-container");
        chatContainer
            ?.querySelectorAll(`[data-registration-batch-id="${batchId}"]`)
            .forEach((node) => {
                const row = node.closest(".message-row");
                (row || node).remove();
            });
        hospitalBatchPayloadById.delete(String(batchId));
    }

    function tagLatestHospitalBatchBubble(batchId, bookingIds, departments = null) {
        const chatContainer = document.getElementById("chat-container");
        const bubbles = chatContainer?.querySelectorAll(".message-row.server .message-bubble.server");
        const bubble = bubbles?.[bubbles.length - 1];
        if (!bubble || !batchId) return;
        bubble.dataset.registrationBatchId = String(batchId);
        // Customer presentation only — never used for reply routing.
        const depts = Array.isArray(departments) ? departments : [];
        if (depts.length === 1) {
            const name = String(depts[0]?.utility_name || "").trim();
            if (name) {
                bubble.dataset.utilityName = name;
            }
        } else {
            bubble.dataset.utilityName = "All departments";
        }
        if (bookingIds?.length) {
            bubble.dataset.bookingIds = bookingIds.map(String).join(",");
        }
    }

    function tagLatestHospitalServerBubble(attrs = {}) {
        const chatContainer = document.getElementById("chat-container");
        const bubbles = chatContainer?.querySelectorAll(
            ".message-row.server .message-bubble.server"
        );
        const bubble = bubbles?.[bubbles.length - 1];
        if (!bubble) return;
        if (attrs.utilityName) {
            bubble.dataset.utilityName = String(attrs.utilityName);
        }
    }

    function resolveHospitalReplyPresentationLabel(selectedMessage) {
        if (!selectedMessage) return null;
        // Prefer explicit presentation label (single-dept cards store the real
        // department here; multi-dept cards store "All departments").
        const label = (selectedMessage.dataset.utilityName || "").trim();
        if (label) return label;
        if (selectedMessage.dataset.registrationBatchId) {
            return "All departments";
        }
        return null;
    }

    function replaceHospitalBatchCard(batchId, html, data) {
        removeHospitalBatchCard(batchId);
        appendMessage(html, "server", null, "hospitalstatus", batchId);
        tagLatestHospitalBatchBubble(
            batchId,
            (data?.departments || []).map((dept) => dept.booking_id),
            data?.departments
        );
        rememberHospitalBatchPayload(data);
    }

    function mergeHospitalDepartmentUpdate(pushData) {
        const batchId = String(pushData?.registration_batch_id || "").trim();
        if (!batchId) return null;
        const current = hospitalBatchPayloadById.get(batchId);
        if (!current || !Array.isArray(current.departments)) return null;
        const bookingId = Number(pushData.booking_id);
        if (!Number.isFinite(bookingId)) return null;
        const departments = current.departments.map((dept) =>
            Number(dept.booking_id) === bookingId
                ? {
                    ...dept,
                    status: pushData.status ?? dept.status,
                    counter_no: pushData.counter_no ?? dept.counter_no,
                    booking_no: pushData.booking_no ?? dept.booking_no,
                    utility_name: pushData.utility_name ?? dept.utility_name,
                }
                : dept
        );
        return { ...current, departments };
    }

    async function renderHospitalStatusCard(data, options = {}) {
        const renderType = data?.type || "hospitalstatus";
        const messageHTML = ChatTemplateService.build({ type: renderType, text: data });
        const isBatch = isHospitalBatchPayload(data);
        const batchId = data?.registration_batch_id ? String(data.registration_batch_id) : null;
        const appendKey = isBatch ? batchId : (data.booking_id ?? options.bookingId ?? null);
        const manualEntry = options.manualEntry === true;

        if (isBatch && batchId) {
            if (manualEntry || !hospitalBatchCardExists(batchId)) {
                if (manualEntry) {
                    removeHospitalBatchCard(batchId);
                }
                appendMessage(messageHTML, "server", null, renderType, batchId);
                tagLatestHospitalBatchBubble(
                    batchId,
                    data.departments.map((dept) => dept.booking_id),
                    data.departments
                );
                rememberHospitalBatchPayload(data);
                await saveChat(data, "server", renderType, batchId);
            }
            return;
        }

        appendMessage(messageHTML, "server", null, renderType, appendKey);
        if (!isBatch && data?.utility_name) {
            tagLatestHospitalServerBubble({ utilityName: data.utility_name });
        }
        await saveChat(data, "server", renderType, appendKey);
    }

    async function fetchOrderStatusOnce(token, replyText = null, bookingId = null, options = {}) {
        const activeVendor = await AppUtils.getActiveVendor();
        let payload = {};
        let type = '';
        // Decide flavour based on the actual URL path.
        // `window.BASE` is injected by templates and can drift across flavours.
        const path = (window.location && window.location.pathname) ? window.location.pathname : '';
        if (path.includes('/airline_flash/')) {
            payload = { sequence_code: token, vendor_id: activeVendor };
            type = 'flightstatus';
        }
        else if (path.includes('/dine_flash_buffet/')) {
            payload = { token_no: token, vendor_id: activeVendor };
            type = 'buffetstatus';
        }
        else if (path.includes('/dine_flash/')) {
            payload = { booking_id: bookingId || token, vendor_id: activeVendor };
            type = 'dinestatus';
            setActiveDineBookingId(bookingId || token);
        }
        else if (path.includes('/hospital_flash/')) {
            // Reply routing: booking_id and registration_batch_id only.
            // Presentation labels must never influence this payload.
            const isNumericBookingId =
                bookingId != null && /^\d+$/.test(String(bookingId).trim());
            if (replyText && isNumericBookingId) {
                payload = { booking_id: bookingId, vendor_id: activeVendor };
            } else if (replyText) {
                const batchFromBubble =
                    bookingId != null && !isNumericBookingId
                        ? String(bookingId).trim()
                        : null;
                const batchId =
                    batchFromBubble || getHospitalBatchIdFromContext(options);
                if (batchId) {
                    payload = {
                        registration_batch_id: batchId,
                        vendor_id: activeVendor,
                    };
                } else if (bookingId) {
                    payload = { booking_id: bookingId, vendor_id: activeVendor };
                } else {
                    payload = { booking_no: token, vendor_id: activeVendor };
                }
            } else {
                const batchId = getHospitalBatchIdFromContext(options);
                const manualEntry = options.manualEntry === true;
                if (batchId) {
                    payload = {
                        registration_batch_id: batchId,
                        vendor_id: activeVendor,
                    };
                } else if (bookingId) {
                    payload = { booking_id: bookingId, vendor_id: activeVendor };
                } else if (manualEntry) {
                    payload = { booking_no: token, vendor_id: activeVendor };
                } else {
                    console.warn(
                        "[hospital_flash] Skipping automatic status fetch: missing registration batch."
                    );
                    return null;
                }
            }
            type = 'hospitalstatus';
        }
        else {
            payload = { token_no: token, vendor_id: activeVendor };
            type = 'foodstatus';
        }
        if (replyText) payload.reply_text = replyText;

        let hospitalRequestContext = null;
        if (type === "hospitalstatus" && path.includes("/hospital_flash/")) {
            hospitalRequestContext = captureHospitalStatusRequestContext(
                payload,
                options,
                bookingId,
                activeVendor
            );
        }

        AppUtils.handoffDiag("HANDOFF_CHECK_STATUS", {
            page: "home",
            api_type: type,
            token_no: token != null ? String(token) : "",
            vendor_id: activeVendor != null ? String(activeVendor) : "",
            booking_id: bookingId != null ? String(bookingId) : "",
            branch: "fetchOrderStatusOnce",
        });

        const buffetEarlyPushLink =
            type === "buffetstatus" &&
            ((typeof window.PROJECT_NAME === "string" &&
                window.PROJECT_NAME.trim().toLowerCase() === "dine_flash_buffet") ||
                (path && path.toLowerCase().includes("dine_flash_buffet")));

        let buffetPushLinked = false;

        try {
            const resp = await fetch(apiEndpoints.CHECK_STATUS, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRFToken': AppUtils.getCSRFToken(),
                },
                body: JSON.stringify(payload),
            });

            const data = await resp.json();
            // console.log("Status response data:", data);

            if (!resp.ok) {
                const err = data.error || "Unknown server error";
                if (type === "hospitalstatus" && path.includes("/hospital_flash/")) {
                    if (
                        await hospitalRequestStillOwnsStoredTracking(
                            hospitalRequestContext
                        )
                    ) {
                        clearHospitalTrackingIds();
                    }
                }
                appendMessage(`❌ ${err}`, 'server', null);
                throw new Error(err);
            }
            if (type === 'dinestatus' && data?.logo_url) {
                AppUtils.storageSet("activeVendorLogo", String(data.logo_url));
            }
            let mayApplyHospitalStatusFetchUpdate = true;
            if (type === "hospitalstatus" && path.includes("/hospital_flash/")) {
                mayApplyHospitalStatusFetchUpdate =
                    await shouldApplyHospitalFetchStatusUi(
                        hospitalRequestContext,
                        data,
                        options
                    );
            }
            if (
                type === "hospitalstatus" &&
                mayApplyHospitalStatusFetchUpdate &&
                data?.logo_url
            ) {
                AppUtils.storageSet("activeVendorLogo", String(data.logo_url));
            }
            if (type === "hospitalstatus" && mayApplyHospitalStatusFetchUpdate) {
                if (data?.registration_batch_id) {
                    saveBatchId(data.registration_batch_id);
                }
                if (data?.departments?.[0]?.booking_id != null) {
                    saveBookingId(data.departments[0].booking_id);
                }
            }

            if (buffetEarlyPushLink && data?.vendor_id != null) {
                const fromResponse = data?.token_no;
                const subscribeToken =
                    fromResponse != null && String(fromResponse).trim() !== ""
                        ? fromResponse
                        : token;
                const resolved =
                    subscribeToken != null && String(subscribeToken).trim() !== ""
                        ? subscribeToken
                        : token;
                if (resolved != null && String(resolved).trim() !== "") {
                    await PushSubscriptionService.subscribe(resolved, data.vendor_id);
                    PushHealthMonitorService.startMonitor(token, data.vendor_id);
                    await AppUtils.setToken(String(resolved));
                    buffetPushLinked = true;
                    await persistBuffetQrUserChatIfNeeded(resolved);
                }
            }
            if (!replyText) {
                if (type === "buffetstatus") {
                    const buffetTokenKey = String(
                        data.token_no != null && String(data.token_no).trim() !== ""
                            ? data.token_no
                            : token
                    ).trim();
                    const snapshotToken =
                        data.token_no != null ? data.token_no : token;
                    const manualEntry = options.manualEntry === true;

                    // Build the full order-detail snapshot as ONE message so it can be
                    // tracked, deduplicated and replaced as a single unit.
                    // `manual_lookup` selects the compact single-row summary renderer;
                    // the auto/QR order-created card keeps the original full renderer.
                    const snapshotPayload = { type: "buffet_order_details", ...data, manual_lookup: manualEntry };
                    const snapshotHtml = ChatTemplateService.build({
                        type: "buffet_order_details",
                        text: snapshotPayload,
                    });

                    const snapshotAlreadyShown = buffetSnapshotExists(buffetTokenKey);
                    dineFlashDiag("fetchOrderStatusOnce buffet snapshot decision", {
                        token: buffetTokenKey,
                        snapshot_already_shown: snapshotAlreadyShown,
                        manual_entry: manualEntry,
                        will_append: manualEntry || !snapshotAlreadyShown,
                        chat_children_before: document.getElementById('chat-container')?.childElementCount,
                        is_restoring_history: Boolean(window.isRestoringHistory),
                    });

                    // Manual valid token entry must ALWAYS show the latest details. If a
                    // snapshot already exists (restored or from an earlier lookup), replace
                    // it in place instead of stacking a duplicate card.
                    // QR / auto flows keep dedup: an already-present snapshot is left as-is.
                    if (manualEntry || !snapshotAlreadyShown) {
                        if (manualEntry) {
                            removeBuffetSnapshot(buffetTokenKey);
                        }
                        appendMessage(
                            snapshotHtml,
                            "server",
                            null,
                            "buffet_order_details",
                            snapshotToken
                        );
                        ensureBuffetSnapshotTokenStore().add(buffetTokenKey);
                        await saveChat(
                            snapshotPayload,
                            "server",
                            "buffet_order_details",
                            snapshotToken
                        );
                    }
                } else {
                    const renderType = data?.type || type;
                    const messageHTML = ChatTemplateService.build({
                        type: renderType,
                        text: data
                    });
                    // console.log("Built message HTML:", messageHTML);
                    if (renderType === 'flightstatus') {
                        appendMessage(messageHTML, 'server', null, renderType, data.sequence_code);
                        await saveChat(data, 'server', renderType, data.sequence_code);
                    }
                    else if (renderType === 'dinestatus') {
                        dineFlashDiag("fetchOrderStatusOnce APPENDING initial dinestatus card", {
                            booking_id: bookingId,
                            chat_children_before: document.getElementById('chat-container')?.childElementCount,
                            is_restoring_history: Boolean(window.isRestoringHistory),
                        });
                        appendMessage(messageHTML, 'server', null, renderType, bookingId);
                        await saveChat(data, 'server', renderType, bookingId);
                    }
                    else if (renderType === 'hospitalstatus') {
                        if (mayApplyHospitalStatusFetchUpdate) {
                            await renderHospitalStatusCard(data, {
                                bookingId,
                                manualEntry: options.manualEntry === true,
                            });
                        }
                    }
                    else {
                        appendMessage(messageHTML, 'server', null, renderType, data.token_no);
                        await saveChat(data, 'server', renderType, data.token_no);
                    }
                }
                const skipHospitalFetchUserNotify =
                    type === "hospitalstatus" &&
                    path.includes("/hospital_flash/") &&
                    !mayApplyHospitalStatusFetchUpdate;
                if (BuffetBackgroundAudio && type === "buffetstatus") {
                    try {
                        BuffetBackgroundAudio.onOrderTracked(data);
                        BuffetAlertUi.onOrderTracked(data);
                    } catch (e) {
                        console.warn("[buffet] background audio start failed:", e);
                    }
                    try { BuffetOrderStatusPoll?.track(data); } catch (e) {
                        console.warn("[buffet] status poll start failed:", e);
                    }
                }
                // Hospital Flash: the page now tracks these department visits — start the
                // keep-alive and download each waiting visit's "called" announcement.
                if (HospitalBackgroundAudio && type === "hospitalstatus" && !skipHospitalFetchUserNotify) {
                    try {
                        HospitalBackgroundAudio.onVisitsTracked(data);
                        HospitalAlertUi.onVisitsTracked(data);
                    } catch (e) {
                        console.warn("[hospital_flash] background audio start failed:", e);
                    }
                    try { HospitalStatusPoll?.track(data); } catch (e) {
                        console.warn("[hospital_flash] status poll start failed:", e);
                    }
                }
                if (!skipHospitalFetchUserNotify) {
                    if (isDineFlashTableBookingSurface && type === 'dinestatus') {
                        // Booking entry: same coordinated announcement as pushes. An ended
                        // booking (reload, resume, restore) only shows its card: its final
                        // update was already announced once when its push arrived.
                        const dineEntryStatus = String(data?.status || "").trim().toLowerCase();
                        const dineBookingEnded =
                            dineEntryStatus === "booking_cancelled" ||
                            dineEntryStatus === "operation_closed";
                        if (!dineBookingEnded) {
                            await DineFlashBackgroundAlertUi.remind(data, 'usercheck');
                        }
                    } else if (BuffetAlertUi && type === "buffetstatus") {
                        // Buffet order entry: spoken message + popup through the coordinated queue.
                        // Opening / switching / restoring a chat (`silentOpen`) only refreshes
                        // the card: announcements come from pushes, repeat cycles and Snooze.
                        if (options.silentOpen !== true) {
                            await BuffetAlertUi.remind(data, 'usercheck');
                        }
                    } else if (HospitalAlertUi && type === "hospitalstatus") {
                        // Hospital Flash: a reload / restore never replays an alert. The entry
                        // message plays once per tracked registration (first open after
                        // registering) and whenever the patient types a token themselves.
                        if (claimHospitalEntryAnnouncement(data, options)) {
                            const hospitalEntryIsSingle =
                                !(Array.isArray(data?.departments) && data.departments.length > 0) &&
                                Boolean(HospitalBackgroundAudio?.alertKeyOf?.(data));
                            if (hospitalEntryIsSingle) {
                                await HospitalAlertUi.remind(data, 'usercheck');
                            } else {
                                await showNotificationModal(data, 'usercheck');
                                AppUtils.notifyOrderReady(data);
                            }
                        }
                    } else {
                        await showNotificationModal(data, 'usercheck');
                        AppUtils.notifyOrderReady(data);
                    }
                }
            }
            if (window.BASE && window.BASE.includes('/dine_flash/')) {
                console.info("[dine_flash] fetchOrderStatusOnce calling subscribe", {
                    booking_id: bookingId,
                    vendor_id: data.vendor_id,
                    notification_permission: Notification.permission,
                });
                await PushSubscriptionService.subscribe(bookingId, data.vendor_id);
                PushHealthMonitorService.startMonitor(bookingId, data.vendor_id);
                if (isDineFlashTableBookingSurface) {
                    try {
                        DineFlashBackgroundAudioService.onBookingTracked(data, bookingId);
                        DineFlashBackgroundAlertUi.onBookingTracked(data, bookingId);
                    } catch (e) {
                        console.warn("[dine_flash] background audio start failed:", e);
                    }
                    try { DineBookingStatusPoll?.track(data, bookingId); } catch (e) {
                        console.warn("[dine_flash] status poll start failed:", e);
                    }
                }
            }
            else if (!buffetEarlyPushLink || !buffetPushLinked) {
                // Dine Flash Buffet: customers often open the page without QR params, so
                // `tokenFromQR` is empty while `token` / `data.token_no` hold the order token.
                // Linking the push subscription must use that token or web push finds no rows.
                let subscribeToken = tokenFromQR;
                if (type === "buffetstatus") {
                    const fromResponse = data?.token_no;
                    subscribeToken =
                        fromResponse != null && String(fromResponse).trim() !== ""
                            ? fromResponse
                            : token;
                }
                const resolved =
                    subscribeToken != null && String(subscribeToken).trim() !== ""
                        ? subscribeToken
                        : token;
                await PushSubscriptionService.subscribe(resolved, data.vendor_id);
                PushHealthMonitorService.startMonitor(token, data.vendor_id);
                if (type === "buffetstatus" && resolved != null && String(resolved).trim() !== "") {
                    await AppUtils.setToken(String(resolved));
                    await persistBuffetQrUserChatIfNeeded(resolved);
                }
            }
            return data;  // << important: return the fetched data
        } catch (err) {
            console.error("Error fetching order status:", err);
            throw err;
        }
    }

    async function showChatWindow(data) {
        const chatContainer = document.getElementById('chat-container');
        const chatInput = document.getElementById('chat-input');

        if (!chatContainer || !chatInput) return;
        await VendorUIService.ready();
        const vendorId = await AppUtils.getActiveVendor();
        const browser_id = AppUtils.getCurrentBrowserId();

        dineFlashDiag("showChatWindow", {
            vendor_id: vendorId,
            browser_id_present: Boolean(browser_id),
            will_restore: Boolean(browser_id),
            chat_children_current: chatContainer.childElementCount,
        });

        if (!browser_id) {
            console.warn("No browser ID, skipping restore wait.");
        } else {
            await ChatRestoreService.restore(vendorId);
            chatContainer.scrollTop = chatContainer.scrollHeight;
        }
    }
});
