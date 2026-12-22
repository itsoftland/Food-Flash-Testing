// Mini View (compact live booking / order status) — Dine Flash and Dine Flash Buffet.
//
// Adapted from the Food Flash MiniTrackerPipService (services/miniTrackerPipService.js):
// a floating Picture-in-Picture window drawn from a canvas (Android Chrome), with an
// in-page card as the fallback where the floating window is not available.
//
// `createMiniViewService(profile)` builds one Mini View; the profile only sets its wording,
// status groups and element ids. Dine Flash uses DINE_FLASH_PROFILE (the booking: booking
// number, table status, allocated place / table); Dine Flash Buffet passes its own profile
// from buffet/services/buffetAlertUiService.js. Each page loads one flavour's Mini View.

export const DINE_FLASH_PROFILE = Object.freeze({
    brand: "DINE FLASH",
    defaultName: "Dine Flash",
    initialStatus: "waiting",
    waitingStatuses: new Set(["waiting", "booked", "created"]),
    readyStatuses: new Set(["allocated", "utility_transfer"]),
    statusText: {
        waiting: "⏳ WAITING FOR TABLE",
        booked: "⏳ WAITING FOR TABLE",
        created: "⏳ WAITING FOR TABLE",
        allocated: "🔔 TABLE ALLOCATED!",
        utility_transfer: "🔁 TABLE TRANSFERRED",
        occupied: "🪑 TABLE OCCUPIED",
        booking_cancelled: "BOOKING CANCELLED",
        operation_closed: "THANK YOU",
    },
    waitingPill: (_status, tick) => (tick % 2 === 0 ? "⏳ WAITING FOR TABLE..." : "🍽 WAITING FOR TABLE..."),
    readyHead: "TABLE READY",
    liveHead: "LIVE BOOKING",
    numberLabel: "Booking",
    idleTitle: "Ready for Booking",
    idleLine: "Enter your booking number — live updates appear here",
    inlineId: "df-mini-bar",
    anchorBarId: "df-push-readiness-bar",
    logTag: "[dine_flash]",
});

// TEMP device diagnostics → existing /api/dine_flash_client_diag/ (logging only, fire-and-forget).
// Dine Flash table-booking page only; backend-allowlisted keys only (detail packed into `branch` / `reason`).
const DIAG_PAUSE_INTERVAL_MS = 10000;
function diag(step, fields = {}) {
    try {
        const base = (typeof window !== "undefined" && window.BASE) || "";
        if (typeof base !== "string" || !base.includes("/dine_flash/") || base.includes("/dine_flash_buffet/")) return;
        fetch(`${base}api/dine_flash_client_diag/`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            keepalive: true,
            body: JSON.stringify({
                step,
                source: "mini_view",
                project: "dine_flash",
                page: "home",
                timestamp: Date.now(),
                ...fields,
            }),
        }).catch(() => {});
    } catch (_) {}
}

export function createMiniViewService(profile = DINE_FLASH_PROFILE) {
    const STATUS_TEXT = profile.statusText;
    let canvas = null;
    let ctx = null;
    let video = null;
    let drawTimer = null;
    let pipOpen = false;
    let userClosedThisSession = false;
    let frameTick = 0;
    let lastPauseDiagAt = 0;               // TEMP diag throttle only

    const currentState = {
        bookingNo: "",
        bookingId: "",
        outletName: profile.defaultName,
        status: profile.initialStatus,
        place: "",
        tableNo: "",
    };

    const isIosStandalone = () => {
        try {
            const isIOS = /iPad|iPhone|iPod/i.test(navigator.userAgent || "");
            const standalone = Boolean(
                (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
                window.navigator?.standalone === true
            );
            return isIOS && standalone;
        } catch (_) {
            return false;
        }
    };

    // TEMP diag only: read-only, never throws (PiP properties may be missing in some environments).
    const diagVideoSummary = () => {
        const parts = [];
        try { parts.push(`vis=${document.visibilityState}`); } catch (_) { parts.push("vis=na"); }
        try { parts.push(`rs=${video ? video.readyState : "none"}`); } catch (_) { parts.push("rs=na"); }
        try { parts.push(`paused=${video ? (video.paused ? 1 : 0) : "none"}`); } catch (_) { parts.push("paused=na"); }
        try { parts.push(`pip_el=${document.pictureInPictureElement ? 1 : 0}`); } catch (_) { parts.push("pip_el=na"); }
        try { parts.push(`wpm=${(video && video.webkitPresentationMode) || "none"}`); } catch (_) { parts.push("wpm=na"); }
        return parts.join("|");
    };

    const diagStateFields = () => {
        try {
            return {
                booking_id: currentState.bookingId || "",
                booking_no: currentState.bookingNo || "",
                reason: `st=${currentState.status}|pip_open=${pipOpen ? 1 : 0}|user_closed=${userClosedThisSession ? 1 : 0}`,
            };
        } catch (_) {
            return {};
        }
    };

    const diagErrorText = (err) => {
        try {
            return `${err?.name || "unknown"}:${String(err?.message || "").slice(0, 100)}`;
        } catch (_) {
            return "unknown";
        }
    };

    const miniDiag = (step, extra = {}) => {
        try {
            diag(step, { ...diagStateFields(), branch: diagVideoSummary(), ...extra });
        } catch (_) {}
    };

    const statusKey = () => String(currentState.status || profile.initialStatus).toLowerCase().trim();
    const isTableReady = () => Boolean(currentState.bookingNo) && profile.readyStatuses.has(statusKey());
    const isWaiting = () => Boolean(currentState.bookingNo) && profile.waitingStatuses.has(statusKey());
    const statusText = () => {
        if (!currentState.bookingNo) return "✨ LIVE TRACKER ON";
        return STATUS_TEXT[statusKey()] || statusKey().replace(/_/g, " ").toUpperCase();
    };
    const placeLine = () => {
        const parts = [];
        if (currentState.place && currentState.place !== "-") parts.push(currentState.place);
        if (currentState.tableNo) parts.push(`Table ${currentState.tableNo}`);
        if (isTableReady() && parts.length) return `📍 ${parts.join(" · ")}`;
        return `📍 ${currentState.outletName || profile.defaultName}`;
    };

    const ensureElements = () => {
        if (!canvas && typeof document !== "undefined") {
            canvas = document.createElement("canvas");
            canvas.width = 480;
            canvas.height = 240;
            ctx = canvas.getContext("2d");
        }
        if (!video && typeof document !== "undefined") {
            video = document.createElement("video");
            video.muted = true;
            video.volume = 0;
            video.disableRemotePlayback = true;
            video.playsInline = true;
            video.autoplay = true;
            video.setAttribute("muted", "");
            video.setAttribute("playsinline", "");
            video.setAttribute("webkit-playsinline", "");
            video.width = 480;
            video.height = 240;
            video.style.cssText =
                "position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;";
            document.body?.appendChild(video);

            // Chrome pauses silent videos when the screen turns off, which closes the floating window.
            // Resume straight away while the mini view is meant to be open.
            video.addEventListener("pause", () => {
                if (!pipOpen) return;
                setTimeout(() => {
                    if (pipOpen && video && video.paused) {
                        try { renderFrame(); } catch (_) {}
                        video.play().catch(() => {});
                    }
                }, 0);
                // TEMP diag: while the floating window is meant to be open, at most once per 10 s.
                const now = Date.now();
                if (now - lastPauseDiagAt >= DIAG_PAUSE_INTERVAL_MS) {
                    lastPauseDiagAt = now;
                    miniDiag("MINI_VIEW_VIDEO_PAUSE");
                }
            });
            video.addEventListener("enterpictureinpicture", () => {
                hideInline(); // only ONE mini view: the floating window replaces the in-page card
                pipOpen = true;
                userClosedThisSession = false;
                startLoop();
                miniDiag("MINI_VIEW_PIP_ENTER");
            });
            video.addEventListener("leavepictureinpicture", () => {
                const diagWasOpen = pipOpen; // TEMP diag only
                if (pipOpen) userClosedThisSession = true;
                pipOpen = false;
                stopLoop();
                miniDiag("MINI_VIEW_PIP_LEAVE", { outcome: `was_open=${diagWasOpen ? 1 : 0}` });
            });
        }
        return Boolean(canvas && ctx && video);
    };

    const isSupported = () => {
        try {
            if (typeof document === "undefined" || isIosStandalone()) return false;
            const testCanvas = canvas || document.createElement("canvas");
            const testVideo = video || document.createElement("video");
            if (typeof testCanvas.captureStream !== "function") return false;
            const standardPip =
                typeof testVideo.requestPictureInPicture === "function" &&
                document.pictureInPictureEnabled !== false;
            const webkitPip = typeof testVideo.webkitSetPresentationMode === "function";
            return standardPip || webkitPip;
        } catch (_) {
            return false;
        }
    };

    const drawRoundedRect = (c, x, y, w, h, r) => {
        c.beginPath();
        c.moveTo(x + r, y);
        c.arcTo(x + w, y, x + w, y + h, r);
        c.arcTo(x + w, y + h, x, y + h, r);
        c.arcTo(x, y + h, x, y, r);
        c.arcTo(x, y, x + w, y, r);
        c.closePath();
    };

    const renderFrame = () => {
        if (!ctx || !canvas) return;
        frameTick += 1;
        const w = canvas.width;
        const h = canvas.height;
        const hasBooking = Boolean(currentState.bookingNo);
        const ready = isTableReady();
        const waiting = isWaiting();

        const grad = ctx.createLinearGradient(0, 0, w, h);
        if (ready) {
            grad.addColorStop(0, frameTick % 2 === 0 ? "#14532d" : "#166534");
            grad.addColorStop(1, "#15803d");
        } else if (waiting) {
            grad.addColorStop(0, "#0f172a");
            grad.addColorStop(1, "#1e293b");
        } else {
            grad.addColorStop(0, "#1f2937");
            grad.addColorStop(1, "#374151");
        }
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);

        ctx.strokeStyle = ready ? "#4ade80" : (waiting ? "#f59e0b" : "#94a3b8");
        ctx.lineWidth = 4;
        drawRoundedRect(ctx, 8, 8, w - 16, h - 16, 18);
        ctx.stroke();

        ctx.fillStyle = ready ? "#bbf7d0" : "#94a3b8";
        ctx.font = "bold 19px system-ui, -apple-system, sans-serif";
        ctx.textBaseline = "top";
        ctx.fillText(`${profile.brand} • ${ready ? profile.readyHead : profile.liveHead}`, 26, 24);

        ctx.fillStyle = "#ffffff";
        let bigPx = hasBooking ? 54 : 38;
        const bigText = hasBooking ? `${profile.numberLabel} ${currentState.bookingNo}` : profile.idleTitle;
        ctx.font = `800 ${bigPx}px system-ui, -apple-system, sans-serif`;
        while (bigPx > 26 && ctx.measureText(bigText).width > w - 52) {
            bigPx -= 2;
            ctx.font = `800 ${bigPx}px system-ui, -apple-system, sans-serif`;
        }
        ctx.fillText(bigText, 26, hasBooking ? 60 : 66);

        const pill = waiting ? profile.waitingPill(statusKey(), frameTick) : statusText();
        ctx.fillStyle = ready ? "#fde047" : (waiting ? "#f59e0b" : "#38bdf8");
        drawRoundedRect(ctx, 26, 128, w - 52, 40, 20);
        ctx.fill();
        ctx.fillStyle = ready ? "#14532d" : "#0f172a";
        ctx.font = "800 22px system-ui, -apple-system, sans-serif";
        ctx.fillText(pill, 42, 137);

        const nameLine = hasBooking ? placeLine() : profile.idleLine;
        ctx.fillStyle = ready ? "#dcfce7" : "#e2e8f0";
        let fontPx = 24;
        ctx.font = `700 ${fontPx}px system-ui, -apple-system, sans-serif`;
        while (fontPx > 13 && ctx.measureText(nameLine).width > w - 52) {
            fontPx -= 1;
            ctx.font = `700 ${fontPx}px system-ui, -apple-system, sans-serif`;
        }
        ctx.fillText(nameLine, 26, 184);
    };

    // ------------------------------------------------------------------
    // In-page Mini View card (fallback where the floating window is not possible).
    // ------------------------------------------------------------------
    let inlineEl = null;
    let inlineVisible = false;
    let inlineUserClosed = false;
    let inlineForced = false;

    const escapeHtml = (v) => String(v ?? "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    const ensureInlineStyles = () => {
        if (document.getElementById("df-mini-bar-style")) return;
        const st = document.createElement("style");
        st.id = "df-mini-bar-style";
        st.textContent = `
      .df-mini-bar{position:fixed;bottom:var(--df-mini-bottom, 140px);right:calc(10px + var(--safe-right, 0px));width:190px;max-width:52vw;z-index:1040;
        box-sizing:border-box;padding:7px 9px 8px;border-radius:12px;color:#fff;cursor:pointer;
        background:linear-gradient(135deg,#0f172a,#1e293b);border:3px solid #f59e0b;
        box-shadow:0 6px 18px rgba(0,0,0,.35);font-family:system-ui,-apple-system,sans-serif}
      .df-mini-bar.is-ready{background:linear-gradient(135deg,#14532d,#15803d);border-color:#4ade80;animation:dfMiniPulse 1.2s ease-in-out infinite}
      @keyframes dfMiniPulse{0%,100%{box-shadow:0 0 0 0 rgba(74,222,128,.6)}50%{box-shadow:0 0 0 6px rgba(74,222,128,0)}}
      .df-mini-bar .df-mini-head{font-size:.58rem;font-weight:800;letter-spacing:.03em;opacity:.85;padding-right:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .df-mini-bar .df-mini-booking{font-size:1.3rem;font-weight:800;line-height:1.1;margin:2px 0 4px;word-break:break-word}
      .df-mini-bar .df-mini-status{display:block;font-weight:800;font-size:.66rem;padding:2px 8px;border-radius:999px;background:#f59e0b;color:#0f172a}
      .df-mini-bar.is-ready .df-mini-status{background:#fde047;color:#14532d}
      .df-mini-bar .df-mini-place{display:block;margin-top:4px;font-weight:700;font-size:.68rem;line-height:1.2;word-break:break-word}
      .df-mini-bar .df-mini-close{position:absolute;top:2px;right:4px;border:0;background:transparent;color:#fff;font-size:.8rem;font-weight:800;line-height:1;padding:2px 4px;opacity:.85}
    `;
        document.head.appendChild(st);
    };

    const ensureInlineEl = () => {
        if (inlineEl && document.body.contains(inlineEl)) return inlineEl;
        const host = document.body;
        if (!host) return null;
        ensureInlineStyles();
        inlineEl = document.createElement("div");
        inlineEl.id = profile.inlineId;
        inlineEl.className = "df-mini-bar";
        inlineEl.setAttribute("role", "status");
        inlineEl.setAttribute("aria-live", "polite");
        inlineEl.style.display = "none";
        host.appendChild(inlineEl);
        inlineEl.addEventListener("click", (e) => {
            const btn = e.target.closest("button[data-act]");
            if (btn && btn.dataset.act === "close") {
                inlineUserClosed = true;
                hideInline();
                return;
            }
            // Tapping the card turns it into the floating mini view.
            void open(null, { silent: true }).then((ok) => { if (ok) hideInline(); });
        });
        return inlineEl;
    };

    // Place the in-page card just below the "Keep sound & screen ON" bar (right side),
    // falling back to the top-right of the chat area.
    const anchorInline = (el) => {
        try {
            const bar = document.getElementById(profile.anchorBarId);
            const r = bar && !bar.hidden ? bar.getBoundingClientRect() : null;
            const chat = document.getElementById("chat-container");
            const cr = chat ? chat.getBoundingClientRect() : null;
            if (r && r.height > 0 && r.bottom > 0) {
                el.style.top = `${Math.round(r.bottom + 6)}px`;
                el.style.bottom = "auto";
                el.style.right = "10px";
            } else if (cr && cr.height > 0) {
                el.style.top = `${Math.round(cr.top + 30)}px`;
                el.style.bottom = "auto";
                el.style.right = "10px";
            } else {
                el.style.top = "";
                el.style.bottom = "";
                el.style.right = "";
            }
        } catch (_) {}
    };
    if (typeof window !== "undefined") {
        window.addEventListener("resize", () => {
            const el = document.getElementById(profile.inlineId);
            if (el && el.style.display !== "none") anchorInline(el);
        });
    }

    const renderInline = () => {
        if (!inlineVisible) return;
        const el = ensureInlineEl();
        if (!el) return;
        const ready = isTableReady();
        el.className = "df-mini-bar";
        el.classList.toggle("is-ready", ready);
        const hasBooking = Boolean(currentState.bookingNo);
        el.innerHTML = `
      <button type="button" class="df-mini-close" data-act="close" aria-label="Close mini view">✕</button>
      <div class="df-mini-head">${escapeHtml(profile.brand)} • ${escapeHtml(ready ? profile.readyHead : profile.liveHead)}</div>
      <div class="df-mini-booking">${hasBooking ? escapeHtml(profile.numberLabel) + " " + escapeHtml(currentState.bookingNo) : escapeHtml(profile.idleTitle)}</div>
      <span class="df-mini-status">${escapeHtml(statusText())}</span>
      <span class="df-mini-place">${escapeHtml(placeLine())}</span>`;
        anchorInline(el);
        el.style.display = "block";
    };

    const showInline = (payload = null, options = {}) => {
        if (payload) updateState(payload);
        // Only ONE mini view: phones that support the floating window use that;
        // the in-page card is the fallback (or shown on purpose with `force`).
        if (isSupported() && !options.force) {
            if (inlineForced && inlineVisible && !pipOpen) {
                renderInline();
                return true;
            }
            hideInline();
            return false;
        }
        if (options.force) inlineForced = true;
        if (options.auto && inlineUserClosed && !isTableReady()) return false;
        if (!options.auto) inlineUserClosed = false;
        inlineVisible = true;
        renderInline();
        return true;
    };

    function hideInline() {
        inlineVisible = false;
        inlineForced = false;
        if (inlineEl) inlineEl.style.display = "none";
    }

    const startLoop = () => {
        if (drawTimer) return;
        renderFrame();
        drawTimer = setInterval(renderFrame, 1000);
    };

    const stopLoop = () => {
        if (drawTimer) {
            clearInterval(drawTimer);
            drawTimer = null;
        }
    };

    const waitForMetadata = (vid, timeoutMs = 900) => {
        if (vid.readyState >= 1) return Promise.resolve();
        return new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(t);
                resolve();
            };
            const t = setTimeout(finish, timeoutMs);
            vid.addEventListener("loadedmetadata", finish, { once: true });
        });
    };

    const updateState = (payload) => {
        if (!payload || typeof payload !== "object") return;
        const prevBookingId = currentState.bookingId;
        const prevBookingNo = currentState.bookingNo;
        const prevStatus = String(currentState.status || "").toLowerCase().trim();
        let bookingChanged = false;
        let statusChanged = false;

        const bookingNo = payload.booking_no || payload.table_booking_no;
        if (bookingNo != null && String(bookingNo).trim()) {
            const nextNo = String(bookingNo).trim();
            if (nextNo !== currentState.bookingNo) {
                if (prevBookingNo) bookingChanged = true;
                currentState.place = "";
                currentState.tableNo = "";
            }
            currentState.bookingNo = nextNo;
        }
        if (payload.booking_id != null && String(payload.booking_id).trim()) {
            const nextId = String(payload.booking_id).trim();
            if (prevBookingId && nextId !== prevBookingId) bookingChanged = true;
            currentState.bookingId = nextId;
        }
        const outlet = payload.alias_name || payload.name;
        if (outlet && String(outlet).trim()) currentState.outletName = String(outlet).trim();
        const type = String(payload.type || "").toLowerCase();
        if (type === "thankyou") {
            if (prevStatus !== "operation_closed") statusChanged = true;
            currentState.status = "operation_closed";
        } else if (payload.status && (type === "dinestatus" || !type)) {
            const nextStatus = String(payload.status).trim();
            if (nextStatus.toLowerCase() !== prevStatus) statusChanged = true;
            currentState.status = nextStatus;
        }
        if (bookingChanged || statusChanged) {
            // A genuinely new booking or status transition makes Mini View eligible again.
            userClosedThisSession = false;
        }
        if (payload.utility_name && String(payload.utility_name).trim() !== "-") {
            currentState.place = String(payload.utility_name).trim();
        }
        const table = payload.table_number ?? payload.table_no ?? payload.seat_no;
        if (table != null && String(table).trim()) currentState.tableNo = String(table).trim();
        if (pipOpen && ctx) renderFrame();
        renderInline();
    };

    const close = async () => {
        stopLoop();
        pipOpen = false;
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else if (video && typeof video.webkitSetPresentationMode === "function") {
                video.webkitSetPresentationMode("inline");
            }
        } catch (_) {}
        try { video?.pause(); } catch (_) {}
    };

    const prepare = () => {
        if (!isSupported()) return false;
        if (!ensureElements()) return false;
        renderFrame();
        try {
            if (!video.srcObject) video.srcObject = canvas.captureStream(2);
            if (video.readyState === 0) {
                void video.play().then(() => {
                    if (!pipOpen) {
                        try { video.pause(); } catch (_) {}
                    }
                }).catch(() => {});
            }
            return true;
        } catch (_) {
            return false;
        }
    };

    const open = async (payload = null, options = {}) => {
        const silent = Boolean(options?.silent);
        if (payload) updateState(payload);
        if (!isSupported()) {
            if (!silent && window.AppUtils?.showToast) {
                AppUtils.showToast(
                    isIosStandalone()
                        ? "Mini View works in Safari browser tab"
                        : "Mini View is not supported on this browser"
                );
            }
            return false;
        }
        if (pipOpen || document.pictureInPictureElement) return true;
        if (!ensureElements()) return false;

        renderFrame();
        try {
            if (!video.srcObject) video.srcObject = canvas.captureStream(2);
            if (video.readyState >= 1) {
                // Call requestPictureInPicture synchronously inside the user tap while activation is live.
                void video.play().catch(() => {});
                if (typeof video.requestPictureInPicture === "function") {
                    await video.requestPictureInPicture();
                } else if (typeof video.webkitSetPresentationMode === "function") {
                    video.webkitSetPresentationMode("picture-in-picture");
                }
            } else {
                await video.play();
                await waitForMetadata(video, 900);
                if (typeof video.requestPictureInPicture === "function") {
                    await video.requestPictureInPicture();
                } else if (typeof video.webkitSetPresentationMode === "function") {
                    video.webkitSetPresentationMode("picture-in-picture");
                }
            }
            pipOpen = true;
            userClosedThisSession = false;
            startLoop();
            miniDiag("MINI_VIEW_OPEN", { outcome: "ok" }); // TEMP diag: after the request settled
            return true;
        } catch (err) {
            console.warn(`${profile.logTag} Mini View open failed:`, err);
            miniDiag("MINI_VIEW_OPEN", { outcome: "error", error: diagErrorText(err) });
            if (!silent && window.AppUtils?.showToast) {
                AppUtils.showToast("Could not open Mini View on this browser");
            }
            return false;
        }
    };

    const toggle = async (payload = null) => {
        if (payload) updateState(payload);
        if (pipOpen || document.pictureInPictureElement) {
            await close();
            return false;
        }
        if (inlineVisible) {
            inlineUserClosed = true;
            hideInline();
            return false;
        }
        // Mini View chip: show the in-page card (as in Food Flash); tapping the card floats it.
        showInline(null, { force: true });
        return true;
    };

    return {
        isSupported,
        isActive: () => pipOpen && Boolean(document.pictureInPictureElement || (video && video.webkitPresentationMode === "picture-in-picture")),
        wasDismissed: () => userClosedThisSession,
        isWaiting,
        hasBooking: () => Boolean(currentState.bookingNo),
        getState: () => ({ ...currentState }),
        prepare,
        open,
        updateState,
        toggle,
        close,
        showInline,
        hideInline,
        isInlineVisible: () => inlineVisible,
    };
}

export const DineFlashMiniViewService = createMiniViewService(DINE_FLASH_PROFILE);

export default DineFlashMiniViewService;
