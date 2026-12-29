// Hospital Flash service-worker push / notification / cache-first audio, with the real
// orders/templates/orders/service-worker.js evaluated in a simulated worker global.
// Run: node hospitalServiceWorker.harness.mjs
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
const HOSP = "/hospital_flash/";
const status = (st, extra = {}) => ({
    type: "hospitalstatus", status: st, project: "hospital_flash", title: "Department Status Update",
    body: `Lab (LAB-1): ${st}`, booking_id: 41, booking_no: "LAB-1", token_no: 7, vendor_id: 5001, ...extra,
});

// ---------- Hospital Flash ----------
{
    const w = makeWorker(HOSP);
    assert.equal((w.listeners.fetch || []).length, 1, "Hospital registers the cache-first fetch handler");

    // Install: tone + bells precached, then skipWaiting (also when one file fails).
    await w.dispatch("install", {});
    const audioCache = w.cacheStore.get("hf-static-audio-v1");
    assert.ok(audioCache, "audio cache created");
    assert.deepEqual([...audioCache.keys()].sort(), [
        `${ORIGIN}/hospital_flash/static/orders/audio/0112.mp3`,
        `${ORIGIN}/hospital_flash/static/orders/audio/dine_flash/bell_loud.wav`,
        `${ORIGIN}/hospital_flash/static/orders/audio/dine_flash/keepalive_tone.wav`,
    ]);
    assert.equal(w.skipWaitingCalls(), 1);

    // Activate removes older Hospital audio caches only.
    w.cacheStore.set("hf-static-audio-v0", new Map());
    w.cacheStore.set("other-cache", new Map());
    await w.dispatch("activate", {});
    assert.equal(w.cacheStore.has("hf-static-audio-v0"), false);
    assert.equal(w.cacheStore.has("hf-static-audio-v1"), true);
    assert.equal(w.cacheStore.has("other-cache"), true);

    // Cache-first: hit served without network, even with the network down (Doze).
    const tone = `${ORIGIN}/hospital_flash/static/orders/audio/dine_flash/keepalive_tone.wav`;
    w.ctx.networkDown = true;
    const before = w.network.length;
    let ev = await w.dispatch("fetch", { request: new FakeRequest(tone) });
    assert.ok(ev.responded, "tone intercepted");
    assert.equal(await (await ev.responded).text(), `net:${tone}`, "cached copy (from install)");
    ev = await w.dispatch("fetch", { request: new FakeRequest(tone, { headers: { Range: "bytes=0-" } }) });
    assert.equal((await ev.responded).status, 200, "ranged request served the full cached file");
    assert.equal(w.network.length, before, "no network used");
    w.ctx.networkDown = false;
    // Miss: network, then stored (complete responses only).
    audioCache.clear();
    ev = await w.dispatch("fetch", { request: new FakeRequest(tone, { headers: { Range: "bytes=0-" } }) });
    assert.equal((await ev.responded).status, 206);
    assert.equal(audioCache.size, 0, "a ranged 206 is never cached");
    ev = await w.dispatch("fetch", { request: new FakeRequest(tone) });
    await ev.responded; await Promise.resolve();
    assert.equal(audioCache.size, 1, "complete response cached");
    // Not intercepted: voice recordings, other assets, other origins, non-GET.
    for (const req of [
        new FakeRequest(`${ORIGIN}/hospital_flash/api/hospital-voice-audio/?booking_id=41&kind=called&voice=jenny`),
        new FakeRequest(`${ORIGIN}/hospital_flash/static/orders/js/scripts.js`),
        new FakeRequest(`https://cdn.example/hospital_flash/static/orders/audio/0112.mp3`),
        new FakeRequest(tone, { method: "POST" }),
    ]) {
        ev = await w.dispatch("fetch", { request: req });
        assert.equal(ev.responded, undefined, `not intercepted: ${req.url}`);
    }

    // Locked / hidden page: OS notification + both page messages + diagnostics.
    const hidden = w.client(`${ORIGIN}/hospital_flash/home/`);
    const otherFlavour = w.client(`${ORIGIN}/dine_flash/home/`);
    w.setClients([hidden, otherFlavour]);
    await w.dispatch("push", w.pushEvent(status("called")));
    assert.equal(w.notifications.length, 1);
    const n = w.notifications[0];
    assert.equal(n.title, "Department Status Update");
    assert.equal(n.options.body, "Lab (LAB-1): called");
    assert.equal(n.options.tag, 7, "existing tag (token_no) kept");
    assert.equal(n.options.renotify, true);
    assert.equal(n.options.requireInteraction, true);
    assert.deepEqual([...n.options.vibrate], [200, 100, 200]);
    assert.equal(n.options.data.booking_id, 41);
    assert.deepEqual(hidden.messages.map((m) => m.type), ["PUSH_RECEIVED", "PUSH_STATUS_UPDATE"]);
    assert.equal(otherFlavour.messages.length, 0, "other flavour windows never messaged");
    assert.equal(steps(w, "SW_PUSH_RECEIVED").length, 1);
    assert.equal(steps(w, "PAGE_MESSAGE_SENT")[0].posted_to_clients, "1");
    const shown = steps(w, "NOTIFICATION_SHOWN")[0];
    assert.equal(shown.shown, "1");
    assert.equal(shown.reason, "displayed");
    assert.equal(shown.fallback, "0");
    assert.ok(w.cacheStore.get("push-store").has(`${ORIGIN}/sw/push_7`), "copy cached for the notification click");

    // Visible but not focused (e.g. split screen / just woken): still notified (was suppressed).
    w.notifications.length = 0;
    w.setClients([w.client(`${ORIGIN}/hospital_flash/home/`, { visibilityState: "visible" })]);
    await w.dispatch("push", w.pushEvent(status("completed")));
    assert.equal(w.notifications.length, 1, "visible-but-unfocused page still gets the notification");

    // Focused AND visible: the patient is looking at the page → no OS notification, page still told.
    w.notifications.length = 0;
    const onScreen = w.client(`${ORIGIN}/hospital_flash/home/`, { focused: true, visibilityState: "visible" });
    w.setClients([onScreen]);
    await w.dispatch("push", w.pushEvent(status("called")));
    assert.equal(w.notifications.length, 0);
    assert.equal(onScreen.messages.length, 2);
    assert.equal(steps(w, "NOTIFICATION_SHOWN").at(-1).reason, "focused_visible");

    // Notification independent of the page: a page that cannot be messaged still gets it.
    w.notifications.length = 0;
    w.setClients([w.client(`${ORIGIN}/hospital_flash/home/`, { throws: true })]);
    await w.dispatch("push", w.pushEvent(status("called")));
    assert.equal(w.notifications.length, 1);
    assert.equal(steps(w, "PAGE_MESSAGE_SENT").at(-1).posted_to_clients, "0");

    // Icon / badge failure → retried without them; then minimal with a tag.
    w.setClients([]);
    w.notifications.length = 0;
    w.failNextShows(1);
    await w.dispatch("push", w.pushEvent(status("called", { icon: "https://bad.example/x.png" })));
    assert.equal(w.notifications.length, 1);
    assert.equal(w.notifications[0].options.icon, undefined);
    assert.equal(w.notifications[0].options.badge, undefined);
    assert.equal(steps(w, "NOTIFICATION_SHOWN").at(-1).fallback, "1");
    w.notifications.length = 0;
    w.failNextShows(2);
    await w.dispatch("push", w.pushEvent(status("called", { token_no: undefined })));
    assert.equal(w.notifications.length, 1);
    assert.equal(w.notifications[0].options.tag, "hospital-flash-update", "minimal notification always has a tag");
    assert.equal(steps(w, "NOTIFICATION_SHOWN").at(-1).fallback, "2");
    w.notifications.length = 0;
    w.failNextShows(3);
    await w.dispatch("push", w.pushEvent(status("called")));
    assert.equal(w.notifications.length, 0);
    assert.equal(steps(w, "NOTIFICATION_SHOWN").at(-1).shown, "0");
    assert.match(steps(w, "NOTIFICATION_SHOWN").at(-1).reason, /^show_failed_/);

    // Defensive parsing: a non-JSON push still notifies (generic title).
    w.notifications.length = 0;
    await w.dispatch("push", w.pushEvent("Your token is ready"));
    assert.equal(w.notifications.length, 1);
    assert.equal(w.notifications[0].options.body, "Your token is ready");

    // Another flavour's push reaching this worker: ignored.
    w.notifications.length = 0;
    const page = w.client(`${ORIGIN}/hospital_flash/home/`);
    w.setClients([page]);
    await w.dispatch("push", w.pushEvent({ ...status("called"), project: "dine_flash" }));
    assert.equal(w.notifications.length, 0);
    assert.equal(page.messages.length, 0);

    // Staff message: chat text never logged; pre-announcement and message both notify.
    w.diag.length = 0;
    await w.dispatch("push", w.pushEvent({ type: "hospital_manager", status: "Please come to room 4", project: "hospital_flash", booking_id: 41, token_no: 7, message_id: 9, title: "Message from Hospital" }));
    assert.ok(w.diag.every((d) => !JSON.stringify(d).includes("room 4")), "chat text not in diagnostics");
    assert.equal(w.notifications.length, 1);
    await w.dispatch("push", w.pushEvent({ type: "hospital_pre_announcement", status: "waiting", project: "hospital_flash", booking_id: 41, token_no: 7, title: "Almost Your Turn", distance_from_called: 1 }));
    assert.equal(w.notifications.length, 2);
    assert.equal(steps(w, "PAGE_MESSAGE_SENT").length, 2);
    console.log("[hospital_flash] ok");
}

// ---------- Other flavours: shared push path unchanged ----------
// (Dine Flash and Dine Flash Buffet have their own handlers: dineflash/services/test/
// dineServiceWorker.harness.mjs and buffet/services/test/buffetServiceWorker.harness.mjs.)
for (const scope of ["/food_flash/", "/cms/"]) {
    const w = makeWorker(scope);
    assert.equal((w.listeners.fetch || []).length, 0, `${scope}: no fetch handler`);
    await w.dispatch("install", {});
    assert.equal(w.cacheStore.has("hf-static-audio-v1"), false, `${scope}: nothing precached`);
    assert.equal(w.skipWaitingCalls(), 1);
    const project = scope.replace(/\//g, "");
    // Existing rule: a visible (even unfocused) window suppresses the OS notification.
    const visible = w.client(`${ORIGIN}${scope}home/`, { visibilityState: "visible" });
    w.setClients([visible]);
    await w.dispatch("push", w.pushEvent({ type: "x", status: "ready", project, token_no: 3, title: "T", body: "B" }));
    assert.equal(w.notifications.length, 0, `${scope}: existing suppression unchanged`);
    assert.ok(visible.messages.some((m) => m.type === "PUSH_STATUS_UPDATE"));
    w.setClients([w.client(`${ORIGIN}${scope}home/`)]);
    await w.dispatch("push", w.pushEvent({ type: "x", status: "ready", project, token_no: 3, title: "T", body: "B" }));
    assert.equal(w.notifications.length, 1, `${scope}: hidden page notified as before`);
    assert.equal(w.notifications[0].options.tag, 3);
    assert.equal(w.diag.filter((d) => d.step === "NOTIFICATION_SHOWN").length, 0, `${scope}: no Hospital diagnostics`);
    console.log(`[${scope}] ok`);
}
console.log("hospitalServiceWorker.harness: all assertions passed");
