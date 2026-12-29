// ============================================================================
// 🌐 Universal Service Worker — Multi-Flavour Safe + Persistent BASE_URL + ACK
// ============================================================================

let BASE_URL = null;
let lastVisitedPage = null;

const CACHE_NAME = "push-store";
const BASE_URL_CACHE = "sw-base-url-store";
// Expected project/flavour for this PWA deployment.
// Used to ignore cross-flavour pushes (e.g., food_flash -> airline_flash).
//
// Derive from the SW scope (/food_flash/ or /airline_flash/) instead of relying
// only on server-side template context.
const EXPECTED_PROJECT = (() => {
  try {
    const scope = String(self.registration?.scope || "").toLowerCase();
    if (scope.includes("/airline_flash")) return "airline_flash";
    if (scope.includes("/dine_flash_buffet")) return "dine_flash_buffet";
    if (scope.includes("/dine_flash")) return "dine_flash";
    if (scope.includes("/hospital_flash")) return "hospital_flash";
    if (scope.includes("/food_flash")) return "food_flash";
    
    // Fallback to last segment if none matches
    const parts = scope.split("/").filter(Boolean);
    const last = parts[parts.length - 1];
    return (last || "food_flash").toLowerCase().trim();
  } catch (e) {
    return "food_flash";
  }
})();

// ⚠️ TEMP DIAGNOSTIC (iOS chat-card loss). Dine Flash AND Dine Flash Buffet
// deployments only (EXPECTED_PROJECT derived from SW scope). Logs how many window
// clients a push is delivered to, and which branch the notification click takes.
// Remove with the other `[diag]` logs once root cause is found.
function dineFlashSwDiag(label, data) {
  if (EXPECTED_PROJECT !== "dine_flash" && EXPECTED_PROJECT !== "dine_flash_buffet") return;
  console.info(`[diag][${EXPECTED_PROJECT}] ${label}`, {
    ts: new Date().toISOString(),
    ...(data || {}),
  });
}

// ⚠️ TEMP DIAGNOSTIC (iOS push-delivery chain). POSTs a single breadcrumb to the
// server (/api/dine_flash_client_diag/) so a push can be traced end-to-end
// without Safari Web Inspector. Dine Flash + Dine Flash Buffet only. Fire-and-
// forget, never throws, never blocks push delivery. Remove with the other
// `[diag]` logs once root cause is found.
function dineFlashClientDiag(step, fields) {
  // Returns the request's promise (never rejects) so a push handler can keep the worker
  // alive until the breadcrumb is sent.
  if (EXPECTED_PROJECT !== "dine_flash" && EXPECTED_PROJECT !== "dine_flash_buffet") return Promise.resolve();
  try {
    const root = BASE_URL || self.registration.scope; // both end with "/"
    const url = `${root}api/dine_flash_client_diag/`;
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      keepalive: true, // survive the SW going idle after the push handler
      body: JSON.stringify({
        step,
        source: "service_worker",
        timestamp: Date.now(),
        ...(fields || {}),
      }),
    }).catch(() => {});
  } catch (e) {
    // Diagnostics must never affect push delivery.
    return Promise.resolve();
  }
}

// Hospital Flash Called-flow diagnostic only. POSTs to existing
// /api/hospital_flash_client_diag/ → orders.log. Does not change push decisions.
function hospitalFlashClientDiag(step, fields) {
  if (EXPECTED_PROJECT !== "hospital_flash") return Promise.resolve();
  try {
    const root = BASE_URL || self.registration.scope;
    const url = `${root}api/hospital_flash_client_diag/`;
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({
        step,
        source: "service_worker",
        project: "hospital_flash",
        timestamp: Date.now(),
        ...(fields || {}),
      }),
    }).catch(() => {});
  } catch (e) {
    // Diagnostics must never affect push delivery.
    return Promise.resolve();
  }
}

function normalizeProjectName(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[_-]/g, "")
    .trim();
}

function projectsMatch(expected, incoming) {
  const e = normalizeProjectName(expected);
  const i = normalizeProjectName(incoming);
  if (!e || !i) return false;
  return e === i || e.startsWith(i) || i.startsWith(e);
}

function inferProjectFromUrl(url) {
  const raw = String(url || "").toLowerCase();
  if (raw.includes("/airline_flash") || raw.includes("/airlineflash")) return "airline_flash";
  if (raw.includes("/dine_flash_buffet") || raw.includes("/dineflashbuffet")) return "dine_flash_buffet";
  if (raw.includes("/dine_flash") || raw.includes("/dineflash")) return "dine_flash";
  if (raw.includes("/food_flash") || raw.includes("/foodflash")) return "food_flash";

  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    return (parts[0] || "").toLowerCase();
  } catch (e) {
    const parts = raw.split("/").filter(Boolean);
    return (parts[0] || "").toLowerCase();
  }
}

// Buffet item-level notification identity (tag + cache key).
// Only when dine_flash_buffet AND top-level item_id is present.
// Same order+item → same identity (type is NOT part of identity).
function buffetNotificationIdentity(payload) {
  const token = payload?.token_no;
  if (
    EXPECTED_PROJECT === "dine_flash_buffet" &&
    payload?.item_id != null &&
    String(payload.item_id).trim() !== ""
  ) {
    const itemId = String(payload.item_id).trim();
    return {
      tag: `${token}:${itemId}`,
      key: `push_${token}_${itemId}`,
    };
  }
  return {
    tag: token,
    key: `push_${token}`,
  };
}

// ============================================================================
// 🧱 Install & Activate
// ============================================================================
self.addEventListener("install", (event) => {
  // console.log("[Service Worker] ✅ Installed");
  if (EXPECTED_PROJECT === "hospital_flash") {
    // Hospital Flash: precache the keep-alive tone and bells (never blocks the install).
    event.waitUntil(precacheHospitalStaticAudio().finally(() => self.skipWaiting()));
    return;
  }
  if (FLAVOUR_STATIC_AUDIO) {
    // Dine Flash / Dine Flash Buffet: same precache of the tone and bells (never blocks the install).
    event.waitUntil(precacheFlavourStaticAudio().finally(() => self.skipWaiting()));
    return;
  }
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  // console.log("[Service Worker] 🚀 Activated — Scope:", self.registration.scope);
  // One-time purge of cached pushes that may have been stored before
  // the `payload.project` filtering was introduced.
  event.waitUntil((async () => {
    try {
      await caches.delete(CACHE_NAME);
      // console.log("[Service Worker] 🧹 Purged old push cache:", CACHE_NAME);
      if (EXPECTED_PROJECT === "hospital_flash") {
        const keys = await caches.keys();
        await Promise.allSettled(
          keys
            .filter((k) => k.startsWith(HOSPITAL_STATIC_CACHE_PREFIX) && k !== HOSPITAL_STATIC_CACHE)
            .map((k) => caches.delete(k))
        );
      }
      if (FLAVOUR_STATIC_AUDIO) {
        const keys = await caches.keys();
        await Promise.allSettled(
          keys
            .filter((k) => k.startsWith(FLAVOUR_STATIC_AUDIO.prefix) && k !== FLAVOUR_STATIC_AUDIO.cache)
            .map((k) => caches.delete(k))
        );
      }
    } catch (err) {
      console.warn("[Service Worker] ⚠️ Failed to purge push cache:", err);
    }
  })().finally(() => self.clients.claim()));
});

// ============================================================================
// 💬 Message Listener (Base URL + ACK Support)
// ============================================================================
self.addEventListener("message", (event) => {
  const data = event.data || {};

  // 🔹 Persist BASE_URL
  if (data.type === "SET_BASE_URL") {
    BASE_URL = data.baseUrl;
    // console.log("[Service Worker] 🌐 Base URL set to:", BASE_URL);

    event.waitUntil((async () => {
      try {
        const cache = await caches.open(BASE_URL_CACHE);
        await cache.put("base_url", new Response(BASE_URL));
        // console.log("[Service Worker] 💾 Base URL saved persistently");
      } catch (err) {
        console.warn("[Service Worker] ⚠️ Failed to store BASE_URL:", err);
      }
    })());
  }

  // 🔹 Track last visited page
  if (data.type === "UPDATE_LAST_PAGE") {
    lastVisitedPage = data.url;
    // console.log("[Service Worker] 🔄 Last visited page updated:", lastVisitedPage);
  }

  // 🔹 Acknowledgment from client
  if (data.type === "PUSH_STATUS_ACK") {
    // console.log(`[Service Worker] ✅ ACK received from client: ${data.clientId}`);
  }
});

// ============================================================================
// 📦 Push Received
// ============================================================================
self.addEventListener("push", (event) => {
  if (!event.data) return;

  if (EXPECTED_PROJECT === "hospital_flash") {
    handleHospitalPush(event);
    return;
  }

  if (EXPECTED_PROJECT === "dine_flash") {
    handleDineFlashPush(event);
    return;
  }

  if (EXPECTED_PROJECT === "dine_flash_buffet") {
    handleBuffetPush(event);
    return;
  }

  const payload = event.data.json();

  dineFlashClientDiag("SW_PUSH_RECEIVED", {
    message_id: payload?.message_id,
    booking_id: payload?.booking_id,
    token_no: payload?.token_no,
    browser_id: payload?.browser_id,
    type: payload?.type,
    project: EXPECTED_PROJECT,
  });

  const isDineFlashPush =
    projectsMatch(EXPECTED_PROJECT, "dine_flash") &&
    payload?.type === "dinestatus";
  if (isDineFlashPush) {
    console.info("[dine_flash] SW push received", {
      booking_id: payload.booking_id,
      status: payload.status,
      token_no: payload.token_no,
    });
  }

  // Filter out unrelated flavour pushes.
  const incomingProject =
    payload?.project != null ? String(payload.project).toLowerCase().trim() : null;
  if (EXPECTED_PROJECT && !projectsMatch(EXPECTED_PROJECT, incomingProject)) {
    return; // Don't forward/cache/show notification for other project.
  }

  // Extra safety: Airline UI expects `sequence_code`.
  if (EXPECTED_PROJECT === "airline_flash") {
    const seq = payload?.sequence_code != null ? String(payload.sequence_code).trim() : "";
    if (!seq) return;
  }

  const { tag: notificationTag, key } = buffetNotificationIdentity(payload);

  // 🔹 Notify active clients (live update)
  event.waitUntil((async () => {
    const allClients = await self.clients.matchAll({ includeUncontrolled: true });
    for (const client of allClients) {
      const clientProject = inferProjectFromUrl(client?.url);
      if (EXPECTED_PROJECT && !projectsMatch(EXPECTED_PROJECT, clientProject)) {
        continue;
      }
      client.postMessage({ type: "PUSH_RECEIVED", payload });
    }
  })());

  // 🔹 Cache and show system notification if needed
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(new Request(key), new Response(JSON.stringify(payload)));
        // console.log("[Service Worker] 💾 Push data cached:", key);
      } catch (err) {
        console.error("[Service Worker] ❌ Caching failed:", err);
      }

      const allClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      const matchingClients = allClients.filter((client) =>
        projectsMatch(EXPECTED_PROJECT, inferProjectFromUrl(client?.url))
      );

      console.info(`[${EXPECTED_PROJECT}][diag] window clients`, {
        booking_id: payload?.booking_id,
        booking_no: payload?.booking_no,
        type: payload?.type,
        client_count: allClients.length,
        matching_client_count: matchingClients.length,
        urls: allClients.map((client) => client.url),
      });

      let shouldShowSystemNotification = true;

      dineFlashClientDiag("SW_POSTMESSAGE_SENT", {
        message_id: payload?.message_id,
        booking_id: payload?.booking_id,
        token_no: payload?.token_no,
        browser_id: payload?.browser_id,
        client_count: allClients.length,
        matching_client_count: matchingClients.length,
        type: payload?.type,
        project: EXPECTED_PROJECT,
      });

      allClients.forEach((client) => {
        const clientProject = inferProjectFromUrl(client?.url);
        if (EXPECTED_PROJECT && !projectsMatch(EXPECTED_PROJECT, clientProject)) {
          return;
        }

        client.postMessage({
          type: "PUSH_STATUS_UPDATE",
          payload,
        });

        if (client.focused || client.visibilityState === "visible") {
          shouldShowSystemNotification = false;
        }
      });

      dineFlashSwDiag("push -> PUSH_STATUS_UPDATE dispatched to window clients", {
        booking_id: payload?.booking_id,
        token_no: payload?.token_no,
        type: payload?.type,
        window_client_count: allClients.length,
        matching_client_count: matchingClients.length,
        will_show_system_notification: shouldShowSystemNotification,
      });

      if (shouldShowSystemNotification) {
        const customTitle = payload.title || "🍽 New Update";
        const customBody = payload.body || "You have a new update.";
        const icon = payload.icon;

        // console.log("[Service Worker] 🔔 Showing system notification");

        await self.registration.showNotification(customTitle, {
          body: customBody,
          data: payload,
          icon: icon,
          badge: icon,
          tag: notificationTag,
          requireInteraction: true,
          vibrate: [200, 100, 200],
          renotify: true,
        });
      } else {
        console.log("[Service Worker] 👁 Active tab present — skipped system notification");
      }
    })()
  );
});

// ============================================================================
// Hospital Flash: push → OS notification (independent of the page) + page messages
// ============================================================================
// Adapted from Food Flash's push handler: defensive parsing; the notification is shown
// whatever the page does (a frozen page or failed audio never delays it); icon / badge
// failures fall back to a plainer notification; one waitUntil covers everything.
const HOSPITAL_ALERT_TYPES = new Set(["hospitalstatus", "hospital_manager", "hospital_pre_announcement"]);

function parsePushPayload(event) {
  try {
    const data = event.data.json();
    if (data && typeof data === "object") return data;
  } catch (_) {}
  try {
    const text = event.data.text();
    return text ? { body: text, project: EXPECTED_PROJECT } : null;
  } catch (_) {
    return null;
  }
}

function hospitalPushDiagFields(payload) {
  const type = String(payload?.type || "");
  return {
    message_id: payload?.message_id,
    booking_id: payload?.booking_id,
    token_no: payload?.token_no,
    type,
    // A staff message carries its chat text in `status`: never logged.
    status: type === "hospital_manager" ? "" : payload?.status,
    project: EXPECTED_PROJECT,
  };
}

/** showNotification, then without icon / badge, then minimal (always with a tag). */
async function showHospitalNotification(title, options) {
  const attempts = [
    options,
    { ...options, icon: undefined, badge: undefined },
    {
      body: options.body,
      data: options.data,
      tag: options.tag || "hospital-flash-update",
      renotify: true,
      requireInteraction: true,
      vibrate: options.vibrate,
    },
  ];
  let lastErr = null;
  for (let i = 0; i < attempts.length; i += 1) {
    try {
      await self.registration.showNotification(title, attempts[i]);
      return { shown: true, fallback: i };
    } catch (err) {
      lastErr = err;
    }
  }
  return { shown: false, fallback: attempts.length, error: String(lastErr?.name || "unknown") };
}

function handleHospitalPush(event) {
  const payload = parsePushPayload(event);
  if (!payload) return;
  const diagFields = hospitalPushDiagFields(payload);
  const received = hospitalFlashClientDiag("SW_PUSH_RECEIVED", diagFields);

  // Filter out unrelated flavour pushes.
  const incomingProject =
    payload?.project != null ? String(payload.project).toLowerCase().trim() : null;
  if (!projectsMatch(EXPECTED_PROJECT, incomingProject)) {
    event.waitUntil(received);
    return;
  }

  const { tag: notificationTag, key } = buffetNotificationIdentity(payload);

  event.waitUntil((async () => {
    let allClients = [];
    try {
      allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    } catch (_) {}
    const hospitalClients = allClients.filter((client) => isHospitalClientUrl(client?.url));
    // Only a patient actually looking at the page (focused AND visible) skips the OS
    // notification; a locked / backgrounded page still gets it (Food Flash rule).
    const onScreen = hospitalClients.some((c) => c.focused && c.visibilityState === "visible");

    // 1. OS notification first: never waits for the page, its audio or the cache.
    const notified = onScreen
      ? Promise.resolve({ shown: false, reason: "focused_visible" })
      : showHospitalNotification(payload.title || "🍽 New Update", {
          body: payload.body || "You have a new update.",
          data: payload,
          icon: payload.icon,
          badge: payload.icon,
          tag: notificationTag,
          requireInteraction: true,
          vibrate: [200, 100, 200],
          renotify: true,
        }).then((r) => ({ ...r, reason: r.shown ? "displayed" : `show_failed_${r.error}` }));

    // 2. Page messages (a frozen page receives them when it runs again).
    let posted = 0;
    for (const client of hospitalClients) {
      try {
        client.postMessage({ type: "PUSH_RECEIVED", payload });
        client.postMessage({ type: "PUSH_STATUS_UPDATE", payload });
        posted += 1;
      } catch (_) {}
    }

    // 3. Copy for the notification click (focusHospitalClient).
    const cached = caches.open(CACHE_NAME)
      .then((cache) => cache.put(new Request(key), new Response(JSON.stringify(payload))))
      .catch(() => {});

    const notice = await notified;
    const isAlert = HOSPITAL_ALERT_TYPES.has(String(payload?.type || ""));
    await Promise.allSettled([
      received,
      cached,
      isAlert
        ? hospitalFlashClientDiag("PAGE_MESSAGE_SENT", {
            ...diagFields,
            client_count: allClients.length,
            matching_client_count: hospitalClients.length,
            posted_to_clients: posted,
          })
        : null,
      hospitalFlashClientDiag("NOTIFICATION_SHOWN", {
        ...diagFields,
        shown: notice.shown ? 1 : 0,
        reason: notice.reason,
        fallback: notice.fallback ?? "",
        matching_client_count: hospitalClients.length,
      }),
    ]);
  })());
}

// ============================================================================
// Hospital Flash: keep-alive tone + bells precached and served cache-first
// ============================================================================
// The patient page loops the tone and swaps back to it after every announcement; while the
// phone dozes Android restricts the network, so these files come from the cache. Voice
// recordings (api/hospital-voice-audio/) are never cached here: they follow the voice settings.
const HOSPITAL_STATIC_CACHE_PREFIX = "hf-static-audio-";
const HOSPITAL_STATIC_CACHE = `${HOSPITAL_STATIC_CACHE_PREFIX}v1`;

function hospitalStaticAudioPaths() {
  let scopePath = "/hospital_flash/";
  try {
    scopePath = new URL(self.registration.scope).pathname.replace(/\/?$/, "/");
  } catch (_) {}
  return [
    `${scopePath}static/orders/audio/dine_flash/keepalive_tone.wav`,
    `${scopePath}static/orders/audio/dine_flash/bell_loud.wav`,
    `${scopePath}static/orders/audio/0112.mp3`,
  ];
}

function precacheHospitalStaticAudio() {
  return caches.open(HOSPITAL_STATIC_CACHE)
    .then((cache) => Promise.allSettled(hospitalStaticAudioPaths().map((p) => cache.add(p))))
    .catch(() => {});
}

async function hospitalCacheFirst(request, path) {
  let cache = null;
  try {
    cache = await caches.open(HOSPITAL_STATIC_CACHE);
    const hit = await cache.match(path);
    if (hit) return hit;
  } catch (_) {}
  const resp = await fetch(request);
  // Store complete responses only (a media element's ranged 206 is passed through).
  if (cache && resp && resp.status === 200 && !request.headers.has("range")) {
    cache.put(path, resp.clone()).catch(() => {});
  }
  return resp;
}

if (EXPECTED_PROJECT === "hospital_flash") {
  self.addEventListener("fetch", (event) => {
    const request = event.request;
    if (!request || request.method !== "GET") return;
    let url;
    try {
      url = new URL(request.url);
    } catch (_) {
      return;
    }
    if (url.origin !== self.location.origin) return;
    if (!hospitalStaticAudioPaths().includes(url.pathname)) return;
    event.respondWith(hospitalCacheFirst(request, url.pathname));
  });
}

// ============================================================================
// Shared helpers for the flavour push handlers below (behaviour-neutral; Hospital Flash keeps
// its own copies above). parsePushPayload (above) is shared the same way.
// ============================================================================

/** showNotification, then without icon / badge, then minimal (always with a tag). */
async function showNotificationWithFallbacks(title, options, fallbackTag) {
  const attempts = [
    options,
    { ...options, icon: undefined, badge: undefined },
    {
      body: options.body,
      data: options.data,
      tag: options.tag || fallbackTag,
      renotify: true,
      requireInteraction: true,
      vibrate: options.vibrate,
    },
  ];
  let lastErr = null;
  for (let i = 0; i < attempts.length; i += 1) {
    try {
      await self.registration.showNotification(title, attempts[i]);
      return { shown: true, fallback: i };
    } catch (err) {
      lastErr = err;
    }
  }
  return { shown: false, fallback: attempts.length, error: String(lastErr?.name || "unknown") };
}

/**
 * One push for one flavour: OS notification first (never waits for the page, its audio or the
 * cache), then both page messages to that flavour's windows only, the copy for the
 * notification click, and the breadcrumbs — all under a single waitUntil.
 * Only a window that is focused AND visible skips the OS notification (Food Flash rule).
 */
function deliverFlavourPush(event, payload, { isClientUrl, fallbackTag, diag, diagFields, received }) {
  const { tag: notificationTag, key } = buffetNotificationIdentity(payload);
  event.waitUntil((async () => {
    let allClients = [];
    try {
      allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    } catch (_) {}
    const flavourClients = allClients.filter((client) => isClientUrl(client?.url));
    const onScreen = flavourClients.some((c) => c.focused && c.visibilityState === "visible");

    const notified = onScreen
      ? Promise.resolve({ shown: false, reason: "focused_visible" })
      : showNotificationWithFallbacks(payload.title || "🍽 New Update", {
          body: payload.body || "You have a new update.",
          data: payload,
          icon: payload.icon,
          badge: payload.icon,
          tag: notificationTag,
          requireInteraction: true,
          vibrate: [200, 100, 200],
          renotify: true,
        }, fallbackTag).then((r) => ({ ...r, reason: r.shown ? "displayed" : `show_failed_${r.error}` }));

    // A frozen page receives these when it runs again.
    let posted = 0;
    for (const client of flavourClients) {
      try {
        client.postMessage({ type: "PUSH_RECEIVED", payload });
        client.postMessage({ type: "PUSH_STATUS_UPDATE", payload });
        posted += 1;
      } catch (_) {}
    }

    const cached = caches.open(CACHE_NAME)
      .then((cache) => cache.put(new Request(key), new Response(JSON.stringify(payload))))
      .catch(() => {});

    const notice = await notified;
    await Promise.allSettled([
      received,
      cached,
      diag("PAGE_MESSAGE_SENT", {
        ...diagFields,
        client_count: allClients.length,
        matching_client_count: flavourClients.length,
        posted_to_clients: posted,
      }),
      diag("NOTIFICATION_SHOWN", {
        ...diagFields,
        shown: notice.shown ? 1 : 0,
        reason: notice.reason,
        fallback: notice.fallback ?? "",
        matching_client_count: flavourClients.length,
      }),
    ]);
  })());
}

// ============================================================================
// Dine Flash: push → OS notification (independent of the page) + page messages
// ============================================================================
// Only Dine Flash table-booking windows are messaged or counted as "on screen" (never a Dine
// Flash Buffet or other window on this origin); only a "dine_flash" push is accepted.
function dineFlashPushDiagFields(payload) {
  const type = String(payload?.type || "");
  return {
    message_id: payload?.message_id,
    booking_id: payload?.booking_id,
    token_no: payload?.token_no,
    browser_id: payload?.browser_id,
    type,
    // A manager message carries its chat text in `status`: never logged.
    push_status: type === "dine_manager" ? "" : payload?.status,
    project: EXPECTED_PROJECT,
  };
}

function handleDineFlashPush(event) {
  const payload = parsePushPayload(event);
  if (!payload) return;
  const diagFields = dineFlashPushDiagFields(payload);
  const received = dineFlashClientDiag("SW_PUSH_RECEIVED", diagFields);
  // Exact flavour ("dine_flash_buffet" also starts with "dine_flash").
  if (normalizeProjectName(payload?.project) !== "dineflash") {
    event.waitUntil(received);
    return;
  }
  deliverFlavourPush(event, payload, {
    isClientUrl: isDineFlashTableBookingClientUrl,
    fallbackTag: "dine-flash-update",
    diag: dineFlashClientDiag,
    diagFields,
    received,
  });
}

// ============================================================================
// Dine Flash Buffet: push → OS notification (independent of the page) + page messages
// ============================================================================
// Only Dine Flash Buffet windows are messaged or counted as "on screen"; only a
// "dine_flash_buffet" push is accepted. The notification tag stays buffetNotificationIdentity
// (per order + item for item pushes), so item notifications stay separate.
function isBuffetClientUrl(url) {
  try {
    return new URL(url).pathname.toLowerCase().includes("/dine_flash_buffet/");
  } catch (_) {
    return false;
  }
}

function buffetPushDiagFields(payload) {
  const type = String(payload?.type || "");
  return {
    message_id: payload?.message_id,
    booking_id: payload?.booking_id,
    token_no: payload?.token_no,
    item_id: payload?.item_id,
    browser_id: payload?.browser_id,
    type,
    // A manager message carries its chat text in `status`: never logged.
    push_status: type === "buffet_manager" ? "" : payload?.status,
    project: EXPECTED_PROJECT,
  };
}

function handleBuffetPush(event) {
  const payload = parsePushPayload(event);
  if (!payload) return;
  const diagFields = buffetPushDiagFields(payload);
  const received = dineFlashClientDiag("SW_PUSH_RECEIVED", diagFields);
  if (normalizeProjectName(payload?.project) !== "dineflashbuffet") {
    event.waitUntil(received);
    return;
  }
  deliverFlavourPush(event, payload, {
    isClientUrl: isBuffetClientUrl,
    fallbackTag: "dine-flash-buffet-update",
    diag: dineFlashClientDiag,
    diagFields,
    received,
  });
}

// ============================================================================
// Dine Flash / Dine Flash Buffet: keep-alive tone + bells precached and served cache-first
// ============================================================================
// As for Hospital Flash: the page loops the tone and returns to it after every announcement;
// while the phone dozes Android restricts the network, so these files come from the cache.
// Voice recordings (api/dine-voice-audio/, api/buffet-voice-audio/) are never cached here.
const FLAVOUR_STATIC_AUDIO = {
  dine_flash: { prefix: "df-static-audio-", cache: "df-static-audio-v1", scope: "/dine_flash/" },
  dine_flash_buffet: { prefix: "dfb-static-audio-", cache: "dfb-static-audio-v1", scope: "/dine_flash_buffet/" },
}[EXPECTED_PROJECT] || null;

function flavourStaticAudioPaths() {
  let scopePath = FLAVOUR_STATIC_AUDIO.scope;
  try {
    scopePath = new URL(self.registration.scope).pathname.replace(/\/?$/, "/");
  } catch (_) {}
  return [
    `${scopePath}static/orders/audio/dine_flash/keepalive_tone.wav`,
    `${scopePath}static/orders/audio/dine_flash/bell_loud.wav`,
    `${scopePath}static/orders/audio/0112.mp3`,
  ];
}

function precacheFlavourStaticAudio() {
  return caches.open(FLAVOUR_STATIC_AUDIO.cache)
    .then((cache) => Promise.allSettled(flavourStaticAudioPaths().map((p) => cache.add(p))))
    .catch(() => {});
}

async function flavourCacheFirst(request, path) {
  let cache = null;
  try {
    cache = await caches.open(FLAVOUR_STATIC_AUDIO.cache);
    const hit = await cache.match(path);
    if (hit) return hit;
  } catch (_) {}
  const resp = await fetch(request);
  // Store complete responses only (a media element's ranged 206 is passed through).
  if (cache && resp && resp.status === 200 && !request.headers.has("range")) {
    cache.put(path, resp.clone()).catch(() => {});
  }
  return resp;
}

if (FLAVOUR_STATIC_AUDIO) {
  self.addEventListener("fetch", (event) => {
    const request = event.request;
    if (!request || request.method !== "GET") return;
    let url;
    try {
      url = new URL(request.url);
    } catch (_) {
      return;
    }
    if (url.origin !== self.location.origin) return;
    if (!flavourStaticAudioPaths().includes(url.pathname)) return;
    event.respondWith(flavourCacheFirst(request, url.pathname));
  });
}

// ============================================================================
// 🔔 Notification Click Handler (ACK-enabled)
// ============================================================================
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const { key } = buffetNotificationIdentity(data);

  event.waitUntil(
    (async () => {
      let pushData = data;

      try {
        const cache = await caches.open(CACHE_NAME);
        const response = await cache.match(new Request(key));
        if (response) {
          pushData = await response.json();
          await cache.delete(new Request(key));
          // console.log("[Service Worker] ✅ Retrieved cached push:", key);
        }
      } catch (err) {
        console.warn("[Service Worker] ⚠️ Failed to retrieve cached push:", err);
      }

        // Final guard for already-cached pushes (created before this filter shipped).
        const incomingProject =
          pushData?.project != null ? String(pushData.project).toLowerCase().trim() : null;
        if (EXPECTED_PROJECT && !projectsMatch(EXPECTED_PROJECT, incomingProject)) {
          return;
        }

        // Extra safety: Airline UI expects `sequence_code`.
        if (EXPECTED_PROJECT === "airline_flash") {
          const seq = pushData?.sequence_code != null ? String(pushData.sequence_code).trim() : "";
          if (!seq) return;
        }

      // Dine Flash only: open / focus a Dine Flash table-booking window (never Buffet or
      // another flavour on this origin). Opening never acknowledges the booking — only the
      // in-page OK / Snooze does; the page's visibility change hands the audio over.
      if (EXPECTED_PROJECT === "dine_flash") {
        await focusDineFlashClient(pushData);
        return;
      }

      // Hospital Flash only: focus a Hospital Flash window (never another flavour on this
      // origin). Opening never acknowledges the alert — only the in-page OK / Snooze does; the
      // page's visibility change hands the audio over and shows the waiting popup.
      if (EXPECTED_PROJECT === "hospital_flash") {
        await focusHospitalClient(pushData);
        return;
      }

      const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });

      dineFlashSwDiag("notificationclick", {
        booking_id: pushData?.booking_id,
        token_no: pushData?.token_no,
        window_client_count: allClients.length,
        branch: allClients.length > 0 ? "focus + OPEN_CHAT" : "openWindow ?from_push=true",
      });

      if (allClients.length > 0) {
        dineFlashClientDiag("NOTIFICATIONCLICK_BRANCH", {
          branch: "focus_existing_client",
          message_id: pushData?.message_id,
          booking_id: pushData?.booking_id,
          token_no: pushData?.token_no,
          browser_id: pushData?.browser_id,
          project: EXPECTED_PROJECT,
          client_count: allClients.length,
        });
        const client = allClients[0];
        client.focus();
        client.postMessage({ type: "OPEN_CHAT", payload: pushData });
        // console.log("[Service Worker] 📨 Sent OPEN_CHAT to client");

        try {
          const ack = await waitForAck(client.id, 2000);
          // console.log(`[Service Worker] ✅ ACK received from client: ${ack}`);
        } catch {
          console.warn(`[Service Worker] ⚠️ No ACK received from client: ${client.id}`);
        }
      } else {
        // 🧩 Restore BASE_URL if missing
        if (!BASE_URL) {
          try {
            const cache = await caches.open(BASE_URL_CACHE);
            const response = await cache.match("base_url");
            if (response) {
              BASE_URL = await response.text();
              // console.log("[Service Worker] 🔁 Restored BASE_URL from cache:", BASE_URL);
            }
          } catch (err) {
            console.warn("[Service Worker] ⚠️ Could not restore BASE_URL:", err);
          }
        }

        const targetUrl = `${BASE_URL || self.registration.scope}?from_push=true`;
        // console.log("[Service Worker] 🌐 Opening page from push:", targetUrl);

        dineFlashClientDiag("NOTIFICATIONCLICK_BRANCH", {
          branch: "open_new_window",
          message_id: pushData?.message_id,
          booking_id: pushData?.booking_id,
          token_no: pushData?.token_no,
          browser_id: pushData?.browser_id,
          project: EXPECTED_PROJECT,
          client_count: allClients.length,
        });
        // Handoff interaction: ?from_push=true causes /home to skip writePendingHandoff.
        dineFlashClientDiag("HANDOFF_SW_OPEN_FROM_PUSH", {
          branch: "open_new_window",
          reason: "no_clients_open_with_from_push",
          page: "service_worker",
          from_push: "true",
          message_id: pushData?.message_id,
          booking_id: pushData?.booking_id,
          token_no: pushData?.token_no,
          browser_id: pushData?.browser_id,
          project: EXPECTED_PROJECT,
          client_count: allClients.length,
        });

        const openedClient = await self.clients.openWindow(targetUrl);
        if (openedClient) {
          console.log("[Service Worker] 🌐 Opened new tab at:", targetUrl);
        } else {
          console.error("[Service Worker] ❌ Failed to open new tab");
        }
      }
    })()
  );
});

// ============================================================================
// Dine Flash: notification click → existing Dine Flash window (else open one)
// ============================================================================
function isDineFlashTableBookingClientUrl(url) {
  try {
    const path = new URL(url).pathname.toLowerCase();
    return path.includes("/dine_flash/") && !path.includes("/dine_flash_buffet");
  } catch (err) {
    return false;
  }
}

async function focusDineFlashClient(pushData) {
  const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const dineClients = allClients.filter((c) => isDineFlashTableBookingClientUrl(c.url));
  const client =
    dineClients.find((c) => c.focused) ||
    dineClients.find((c) => c.visibilityState === "visible") ||
    dineClients[0] ||
    null;

  dineFlashClientDiag("NOTIFICATIONCLICK_BRANCH", {
    branch: client ? "focus_existing_client" : "open_new_window",
    message_id: pushData?.message_id,
    booking_id: pushData?.booking_id,
    token_no: pushData?.token_no,
    browser_id: pushData?.browser_id,
    project: EXPECTED_PROJECT,
    client_count: dineClients.length,
  });

  if (client) {
    let focused = client;
    try {
      focused = (await client.focus()) || client;
    } catch (err) {
      console.warn("[Service Worker] Dine Flash focus failed:", err);
    }
    focused.postMessage({ type: "OPEN_CHAT", payload: pushData });
    try {
      await waitForAck(focused.id, 2000);
    } catch {
      console.warn(`[Service Worker] ⚠️ No ACK received from client: ${focused.id}`);
    }
    return;
  }

  if (!BASE_URL) {
    try {
      const cache = await caches.open(BASE_URL_CACHE);
      const response = await cache.match("base_url");
      if (response) BASE_URL = await response.text();
    } catch (err) {
      console.warn("[Service Worker] ⚠️ Could not restore BASE_URL:", err);
    }
  }
  const targetUrl = `${BASE_URL || self.registration.scope}?from_push=true`;
  dineFlashClientDiag("HANDOFF_SW_OPEN_FROM_PUSH", {
    branch: "open_new_window",
    reason: "no_clients_open_with_from_push",
    page: "service_worker",
    from_push: "true",
    message_id: pushData?.message_id,
    booking_id: pushData?.booking_id,
    token_no: pushData?.token_no,
    browser_id: pushData?.browser_id,
    project: EXPECTED_PROJECT,
    client_count: 0,
  });
  const openedClient = await self.clients.openWindow(targetUrl);
  if (!openedClient) console.error("[Service Worker] ❌ Failed to open new tab");
}

function isHospitalClientUrl(url) {
  try {
    return new URL(url).pathname.toLowerCase().includes("/hospital_flash/");
  } catch (_) {
    return false;
  }
}

async function focusHospitalClient(pushData) {
  const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const hospitalClients = allClients.filter((c) => isHospitalClientUrl(c.url));
  const isHome = (c) => {
    try { return new URL(c.url).pathname.toLowerCase().includes("/hospital_flash/home/"); } catch (_) { return false; }
  };
  const client =
    hospitalClients.find((c) => isHome(c) && c.focused) ||
    hospitalClients.find((c) => isHome(c) && c.visibilityState === "visible") ||
    hospitalClients.find(isHome) ||
    hospitalClients[0] ||
    null;

  hospitalFlashClientDiag("SW_NOTIFICATIONCLICK", {
    message_id: pushData?.message_id,
    booking_id: pushData?.booking_id,
    token_no: pushData?.token_no,
    type: pushData?.type,
    status: pushData?.status,
    client_count: allClients.length,
    matching_client_count: hospitalClients.length,
    reason: client ? "focus_existing_client" : "open_new_window",
  });

  if (client) {
    let focused = client;
    try {
      focused = (await client.focus()) || client;
    } catch (err) {
      console.warn("[Service Worker] Hospital Flash focus failed:", err);
    }
    focused.postMessage({ type: "OPEN_CHAT", payload: pushData });
    try {
      await waitForAck(focused.id, 2000);
    } catch {
      console.warn(`[Service Worker] ⚠️ No ACK received from client: ${focused.id}`);
    }
    return;
  }

  if (!BASE_URL) {
    try {
      const cache = await caches.open(BASE_URL_CACHE);
      const response = await cache.match("base_url");
      if (response) BASE_URL = await response.text();
    } catch (err) {
      console.warn("[Service Worker] ⚠️ Could not restore BASE_URL:", err);
    }
  }
  const targetUrl = `${BASE_URL || self.registration.scope}?from_push=true`;
  const openedClient = await self.clients.openWindow(targetUrl);
  if (!openedClient) console.error("[Service Worker] ❌ Failed to open new tab");
}

// ============================================================================
// 🧩 Helper: Wait for ACK message
// ============================================================================
function waitForAck(clientId, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel("push_ack_channel");
    const timer = setTimeout(() => {
      channel.close();
      reject();
    }, timeout);

    channel.onmessage = (e) => {
      if (
        e.data?.type === "PUSH_STATUS_ACK" &&
        e.data?.clientId === clientId
      ) {
        clearTimeout(timer);
        channel.close();
        resolve(clientId);
      }
    };
  });
}
