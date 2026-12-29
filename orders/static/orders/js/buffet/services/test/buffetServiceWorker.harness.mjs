// Dine Flash Buffet service-worker push / notification / cache-first audio, with the real
// orders/templates/orders/service-worker.js evaluated in a simulated worker global
// (simulator copied from hospital/services/test/hospitalServiceWorker.harness.mjs).
// Run: node buffetServiceWorker.harness.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SW_PATH = path.resolve(HERE, "../../../../../../templates/orders/service-worker.js");
const SW_SOURCE = fs.readFileSync(SW_PATH, "utf-8");
const ORIGIN = "https://h.test";

class FakeRequest {
    constructor(url, init = {}) {
        this.url = new URL(String(url), `${ORIGIN}/sw/`).href;
        this.method = init.method || "GET";
        this.headers = new Map(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
        this.headers.has = Map.prototype.has.bind(this.headers);
    }
}
class FakeResponse {
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.ok = this.status >= 200 && this.status < 300; }
    clone() { return new FakeResponse(this.body, { status: this.status }); }
    async text() { return String(this.body); }
    async json() { return JSON.parse(this.body); }
}
const keyOf = (r) => (typeof r === "string" ? new URL(r, `${ORIGIN}/sw/`).href : r.url);

function makeWorker(scopePath) {
    const listeners = {};
    const cacheStore = new Map(); // cache name -> Map(url -> response)
    const network = [];
    const diag = [];
    const notifications = [];
    let showFailures = 0;
    let skipWaitingCalls = 0;
    let clientList = [];
    const openCache = (name) => {
        if (!cacheStore.has(name)) cacheStore.set(name, new Map());
        const m = cacheStore.get(name);
        return {
            async match(r) { return m.get(keyOf(r)); },
            async put(r, resp) { m.set(keyOf(r), resp); },
            async add(r) { const resp = await ctx.fetch(new FakeRequest(r)); if (!resp.ok) throw new Error("bad"); m.set(keyOf(r), resp); },
            async delete(r) { return m.delete(keyOf(r)); },
        };
    };
    const self = {
        location: new URL(`${ORIGIN}${scopePath}service-worker.js`),
        registration: {
            scope: `${ORIGIN}${scopePath}`,
            async showNotification(title, options) {
                if (showFailures > 0) { showFailures -= 1; throw new TypeError("icon / options rejected"); }
                notifications.push({ title, options });
            },
        },
        clients: {
            async matchAll() { return clientList; },
            async claim() {},
            async openWindow() { return null; },
        },
        addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
        skipWaiting() { skipWaitingCalls += 1; return Promise.resolve(); },
    };
    const ctx = {
        self,
        caches: {
            open: async (name) => openCache(name),
            delete: async (name) => cacheStore.delete(name),
            keys: async () => [...cacheStore.keys()],
        },
        fetch: async (req, opts) => {
            const url = typeof req === "string" ? new URL(req, `${ORIGIN}/`).href : req.url;
            if (url.includes("hospital_flash_client_diag") || url.includes("dine_flash_client_diag")) {
                diag.push(JSON.parse(opts.body));
                return new FakeResponse("", { status: 200 });
            }
            network.push(url);
            if (ctx.networkDown) throw new TypeError("Failed to fetch");
            const ranged = typeof req !== "string" && req.headers.has("range");
            return new FakeResponse(`net:${url}`, { status: ranged ? 206 : 200 });
        },
        Request: FakeRequest,
        Response: FakeResponse,
        URL, URLSearchParams, Promise,
        console: { ...console, log() {}, info() {}, warn() {} }, // the shared path's own logs: not under test
        setTimeout, clearTimeout, JSON, Date, Map, Set, String, Number, Boolean, Object, Array,
        BroadcastChannel: class { close() {} },
        networkDown: false,
    };
    vm.createContext(ctx);
    vm.runInContext(SW_SOURCE, ctx, { filename: "service-worker.js" });

    const dispatch = async (type, event) => {
        const waits = [];
        const ev = {
            ...event,
            waitUntil: (p) => waits.push(Promise.resolve(p)),
            respondWith: (p) => { ev.responded = Promise.resolve(p); },
        };
        for (const fn of listeners[type] || []) fn(ev);
        await Promise.allSettled(waits);
        // Diagnostics run after the awaited work; let fire-and-forget promises settle.
        for (let i = 0; i < 20; i++) await Promise.resolve();
        return ev;
    };
    const pushEvent = (payload) => ({
        data: typeof payload === "string"
            ? { json() { return JSON.parse(payload); }, text() { return payload; } }
            : { json() { return payload; }, text() { return JSON.stringify(payload); } },
    });
    const client = (url, { focused = false, visibilityState = "hidden", throws = false } = {}) => {
        const messages = [];
        return {
            url, focused, visibilityState, messages, id: `c-${Math.random()}`,
            postMessage(m) { if (throws) throw new Error("detached"); messages.push(m); },
            focus: async function () { return this; },
        };
    };
    return {
        listeners, cacheStore, network, diag, notifications, ctx, dispatch, pushEvent, client,
        setClients: (list) => { clientList = list; },
        failNextShows: (n) => { showFailures = n; },
        skipWaitingCalls: () => skipWaitingCalls,
    };
}

// Breadcrumb values compared as text (the server logs them as text).
const steps = (w, name) => w.diag.filter((d) => d.step === name)
    .map((d) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v === undefined || v === null ? v : String(v)])));

const BUFFET = "/dine_flash_buffet/";
const item = (st, extra = {}) => ({
    type: `item_${st}`, status: st, project: "dine_flash_buffet", title: `Order ${st[0].toUpperCase()}${st.slice(1)}`,
    body: `Your Order 12 for Pasta is now ${st}.`, booking_id: 41, token_no: 12, item_id: 301, vendor_id: 5001, ...extra,
});

// ---------- Dine Flash Buffet ----------
{
    const w = makeWorker(BUFFET);
    assert.equal((w.listeners.fetch || []).length, 1, "Buffet registers the cache-first fetch handler");

    await w.dispatch("install", {});
    const audioCache = w.cacheStore.get("dfb-static-audio-v1");
    assert.ok(audioCache, "audio cache created");
    assert.deepEqual([...audioCache.keys()].sort(), [
        `${ORIGIN}/dine_flash_buffet/static/orders/audio/0112.mp3`,
        `${ORIGIN}/dine_flash_buffet/static/orders/audio/dine_flash/bell_loud.wav`,
        `${ORIGIN}/dine_flash_buffet/static/orders/audio/dine_flash/keepalive_tone.wav`,
    ]);
    assert.equal(w.cacheStore.has("df-static-audio-v1"), false, "no Dine Flash cache");
    assert.equal(w.skipWaitingCalls(), 1);

    w.cacheStore.set("dfb-static-audio-v0", new Map());
    w.cacheStore.set("df-static-audio-v1", new Map());
    await w.dispatch("activate", {});
    assert.equal(w.cacheStore.has("dfb-static-audio-v0"), false);
    assert.equal(w.cacheStore.has("dfb-static-audio-v1"), true);
    assert.equal(w.cacheStore.has("df-static-audio-v1"), true, "Dine Flash cache untouched");

    const bell = `${ORIGIN}/dine_flash_buffet/static/orders/audio/dine_flash/bell_loud.wav`;
    w.ctx.networkDown = true;
    const before = w.network.length;
    let ev = await w.dispatch("fetch", { request: new FakeRequest(bell) });
    assert.ok(ev.responded, "bell intercepted");
    assert.equal(await (await ev.responded).text(), `net:${bell}`);
    assert.equal(w.network.length, before, "no network used");
    w.ctx.networkDown = false;
    for (const req of [
        new FakeRequest(`${ORIGIN}/dine_flash_buffet/api/buffet-voice-audio/?token_no=12&kind=ready`),
        new FakeRequest(`${ORIGIN}/dine_flash/static/orders/audio/dine_flash/bell_loud.wav`),
        new FakeRequest(bell, { method: "POST" }),
    ]) {
        ev = await w.dispatch("fetch", { request: req });
        assert.equal(ev.responded, undefined, `not intercepted: ${req.url}`);
    }

    // Hidden page: OS notification (per-item tag kept), both messages, diagnostics; Dine Flash
    // and Hospital windows never messaged.
    const hidden = w.client(`${ORIGIN}/dine_flash_buffet/home/`);
    const dine = w.client(`${ORIGIN}/dine_flash/home/`);
    const hospital = w.client(`${ORIGIN}/hospital_flash/home/`);
    w.setClients([hidden, dine, hospital]);
    await w.dispatch("push", w.pushEvent(item("ready")));
    assert.equal(w.notifications.length, 1);
    const n = w.notifications[0];
    assert.equal(n.options.tag, "12:301", "existing per-item tag (token:item) kept");
    assert.equal(n.options.renotify, true);
    assert.equal(n.options.requireInteraction, true);
    assert.deepEqual(hidden.messages.map((m) => m.type), ["PUSH_RECEIVED", "PUSH_STATUS_UPDATE"]);
    assert.equal(dine.messages.length, 0, "Dine Flash window never messaged");
    assert.equal(hospital.messages.length, 0, "Hospital window never messaged");
    const got = steps(w, "SW_PUSH_RECEIVED")[0];
    assert.equal(got.item_id, "301");
    assert.equal(got.push_status, "ready");
    assert.equal(steps(w, "PAGE_MESSAGE_SENT")[0].posted_to_clients, "1");
    assert.equal(steps(w, "NOTIFICATION_SHOWN")[0].reason, "displayed");
    assert.ok(w.cacheStore.get("push-store").has(`${ORIGIN}/sw/push_12_301`), "per-item copy for the click");

    // Two items: separate notifications (tags differ); order-level push uses the token tag.
    w.notifications.length = 0;
    await w.dispatch("push", w.pushEvent(item("ready", { item_id: 302 })));
    await w.dispatch("push", w.pushEvent({ type: "buffet_item_ready", status: "ready", project: "dine_flash_buffet", booking_id: 41, token_no: 12, title: "Order Update by Manager" }));
    assert.deepEqual(w.notifications.map((x) => x.options.tag), ["12:302", 12]);

    // A focused, visible Dine Flash window does not suppress the Buffet notification.
    w.notifications.length = 0;
    w.setClients([w.client(`${ORIGIN}/dine_flash_buffet/home/`), w.client(`${ORIGIN}/dine_flash/home/`, { focused: true, visibilityState: "visible" })]);
    await w.dispatch("push", w.pushEvent(item("cancelled")));
    assert.equal(w.notifications.length, 1, "another flavour's window never suppresses");

    // Visible but not focused: still notified. Focused AND visible: suppressed, page told.
    w.notifications.length = 0;
    w.setClients([w.client(`${ORIGIN}/dine_flash_buffet/home/`, { visibilityState: "visible" })]);
    await w.dispatch("push", w.pushEvent(item("ready")));
    assert.equal(w.notifications.length, 1);
    w.notifications.length = 0;
    const onScreen = w.client(`${ORIGIN}/dine_flash_buffet/home/`, { focused: true, visibilityState: "visible" });
    w.setClients([onScreen]);
    await w.dispatch("push", w.pushEvent(item("ready")));
    assert.equal(w.notifications.length, 0);
    assert.equal(onScreen.messages.length, 2);
    assert.equal(steps(w, "NOTIFICATION_SHOWN").at(-1).reason, "focused_visible");

    // Fallbacks.
    w.setClients([]);
    w.notifications.length = 0;
    w.failNextShows(1);
    await w.dispatch("push", w.pushEvent(item("ready", { icon: "https://bad.example/x.png" })));
    assert.equal(w.notifications.length, 1);
    assert.equal(w.notifications[0].options.icon, undefined);
    w.notifications.length = 0;
    w.failNextShows(2);
    await w.dispatch("push", w.pushEvent(item("ready", { token_no: undefined, item_id: undefined })));
    assert.equal(w.notifications[0].options.tag, "dine-flash-buffet-update", "minimal notification always has a tag");

    // Defensive parsing.
    w.notifications.length = 0;
    await w.dispatch("push", w.pushEvent("Your pasta is ready"));
    assert.equal(w.notifications.length, 1);

    // Another flavour's push: ignored.
    w.notifications.length = 0;
    const page = w.client(`${ORIGIN}/dine_flash_buffet/home/`);
    w.setClients([page]);
    for (const project of ["dine_flash", "hospital_flash", undefined]) {
        await w.dispatch("push", w.pushEvent({ ...item("ready"), project }));
    }
    assert.equal(w.notifications.length, 0);
    assert.equal(page.messages.length, 0);

    // Manager message: chat text never logged; pre-announcement notified (bell-only on the page).
    w.diag.length = 0;
    await w.dispatch("push", w.pushEvent({ type: "buffet_manager", status: "Your plate is at counter 2", project: "dine_flash_buffet", booking_id: 41, token_no: 12, message_id: 9 }));
    assert.ok(w.diag.every((d) => !JSON.stringify(d).includes("counter 2")), "chat text not in diagnostics");
    await w.dispatch("push", w.pushEvent({ type: "buffet_pre_announcement", status: "preparing", project: "dine_flash_buffet", booking_id: 41, token_no: 12, item_id: 301 }));
    assert.equal(w.notifications.length, 2);
    console.log("[dine_flash_buffet] ok");
}

// ---------- Dine Flash / Hospital Flash keep their own handlers and caches ----------
for (const [scope, cache] of [["/dine_flash/", "df-static-audio-v1"], ["/hospital_flash/", "hf-static-audio-v1"]]) {
    const w = makeWorker(scope);
    assert.equal((w.listeners.fetch || []).length, 1);
    await w.dispatch("install", {});
    assert.ok(w.cacheStore.has(cache));
    assert.equal(w.cacheStore.has("dfb-static-audio-v1"), false);
    console.log(`[${scope}] ok`);
}

// ---------- Other flavours: shared push path unchanged ----------
for (const scope of ["/food_flash/", "/airline_flash/", "/cms/"]) {
    const w = makeWorker(scope);
    assert.equal((w.listeners.fetch || []).length, 0, `${scope}: no fetch handler`);
    await w.dispatch("install", {});
    assert.equal(w.cacheStore.has("dfb-static-audio-v1"), false);
    const project = scope.replace(/\//g, "");
    const extra = project === "airline_flash" ? { sequence_code: "S1" } : {};
    w.setClients([w.client(`${ORIGIN}${scope}home/`, { visibilityState: "visible" })]);
    await w.dispatch("push", w.pushEvent({ type: "x", status: "ready", project, token_no: 3, title: "T", body: "B", ...extra }));
    assert.equal(w.notifications.length, 0, `${scope}: existing suppression unchanged`);
    w.setClients([w.client(`${ORIGIN}${scope}home/`)]);
    await w.dispatch("push", w.pushEvent({ type: "x", status: "ready", project, token_no: 3, title: "T", body: "B", ...extra }));
    assert.equal(w.notifications.length, 1, `${scope}: hidden page notified as before`);
    assert.equal(w.diag.filter((d) => d.step === "NOTIFICATION_SHOWN").length, 0);
    console.log(`[${scope}] ok`);
}
console.log("buffetServiceWorker.harness: all assertions passed");
