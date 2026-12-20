// Dine Flash notification click in the shared service worker (orders/templates/orders/service-worker.js).
// Run: node serviceWorkerClick.harness.mjs
// Loads the real worker source once per registration scope with a mocked `self`, then
// dispatches `notificationclick`. Dine Flash must focus only a Dine Flash table-booking
// window (never Buffet / another flavour on the same origin) and only post OPEN_CHAT —
// it never acknowledges anything. Other flavours keep their existing click path.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SW_PATH = path.resolve(HERE, "../../../../../../templates/orders/service-worker.js");
const SOURCE = readFileSync(SW_PATH, "utf-8");
const ORIGIN = "https://x.test";

function makeClient(id, pathName, { visible = false, focused = false } = {}) {
    const client = {
        id,
        url: `${ORIGIN}${pathName}`,
        visibilityState: visible ? "visible" : "hidden",
        focused,
        messages: [],
        focusCalls: 0,
        navigations: [],
        postMessage(msg) { this.messages.push(msg); },
        async focus() { this.focusCalls += 1; this.focused = true; return this; },
        async navigate(url) { this.navigations.push(url); return this; },
    };
    return client;
}

async function click(scopePath, clients, payload) {
    const listeners = {};
    const opened = [];
    const fetches = [];
    const waits = [];
    const self = {
        registration: { scope: `${ORIGIN}${scopePath}`, showNotification: async () => {} },
        addEventListener: (type, fn) => { listeners[type] = fn; },
        skipWaiting: () => {},
        clients: {
            matchAll: async () => clients,
            openWindow: async (url) => { opened.push(url); return makeClient("new", new URL(url).pathname); },
            claim: async () => {},
        },
    };
    const context = vm.createContext({
        self,
        caches: {
            open: async () => ({ match: async () => undefined, delete: async () => true, put: async () => {}, keys: async () => [] }),
            keys: async () => [],
            delete: async () => true,
        },
        fetch: async (url) => { fetches.push(String(url)); return { ok: true }; },
        BroadcastChannel: class { close() {} },
        Request: class { constructor(u) { this.url = u; } },
        Response: class { constructor(b) { this.body = b; } },
        URL,
        console: { log() {}, info() {}, warn() {}, error() {} },
        setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)), // waitForAck: 2 s → 5 ms
        clearTimeout,
        Date,
        JSON,
        Promise,
    });
    vm.runInContext(SOURCE, context, { filename: "service-worker.js" });
    const event = {
        notification: { data: payload, close() {} },
        waitUntil: (p) => waits.push(p),
    };
    listeners.notificationclick(event);
    await Promise.all(waits);
    return { opened, fetches };
}

const dinePayload = { project: "dine_flash", type: "dinestatus", status: "allocated", booking_id: 7, token_no: 70, message_id: 1 };

// 1. Dine Flash: the visible Dine window, never Food Flash / Buffet tabs listed first.
{
    const food = makeClient("food", "/food_flash/", { visible: true, focused: true });
    const buffet = makeClient("buffet", "/dine_flash_buffet/", { visible: true });
    const dineHidden = makeClient("dine-hidden", "/dine_flash/");
    const dineVisible = makeClient("dine-visible", "/dine_flash/", { visible: true });
    const { opened } = await click("/dine_flash/", [food, buffet, dineHidden, dineVisible], dinePayload);
    assert.equal(dineVisible.focusCalls, 1, "visible Dine Flash window focused");
    assert.deepEqual(dineVisible.messages.map((m) => m.type), ["OPEN_CHAT"], "OPEN_CHAT only, once");
    assert.equal(dineVisible.messages[0].payload.booking_id, 7);
    for (const other of [food, buffet, dineHidden]) {
        assert.equal(other.focusCalls, 0, `${other.id} not focused`);
        assert.equal(other.messages.length, 0, `${other.id} gets no message`);
    }
    assert.deepEqual(opened, [], "no extra window");
}

// 2. Dine Flash: a focused Dine window wins over a merely visible one.
{
    const visible = makeClient("dine-visible", "/dine_flash/", { visible: true });
    const focused = makeClient("dine-focused", "/dine_flash/", { visible: true, focused: true });
    await click("/dine_flash/", [visible, focused], dinePayload);
    assert.equal(focused.messages.length, 1);
    assert.equal(visible.messages.length, 0);
}

// 3. Dine Flash: only other flavours open → a new Dine Flash window, nothing sent elsewhere.
{
    const food = makeClient("food", "/food_flash/", { visible: true });
    const buffet = makeClient("buffet", "/dine_flash_buffet/home/", { visible: true });
    const { opened } = await click("/dine_flash/", [food, buffet], dinePayload);
    assert.deepEqual(opened, [`${ORIGIN}/dine_flash/?from_push=true`], "opens the Dine Flash page");
    assert.equal(food.messages.length + buffet.messages.length, 0);
    assert.equal(food.focusCalls + buffet.focusCalls, 0);
}

// 4. Dine Flash: a hidden Dine window (screen locked / app in background) is still used.
{
    const dine = makeClient("dine", "/dine_flash/");
    const { opened } = await click("/dine_flash/", [dine], dinePayload);
    assert.equal(dine.focusCalls, 1);
    assert.deepEqual(dine.messages.map((m) => m.type), ["OPEN_CHAT"]);
    assert.deepEqual(opened, []);
}

// 5. Other flavours: existing path unchanged (first window client, OPEN_CHAT).
for (const [scopePath, project] of [["/food_flash/", "food_flash"], ["/dine_flash_buffet/", "dine_flash_buffet"], ["/hospital_flash/", "hospital_flash"]]) {
    const first = makeClient("first", scopePath);
    const second = makeClient("second", scopePath, { visible: true, focused: true });
    const { opened } = await click(scopePath, [first, second], { project, token_no: 5, type: "foodstatus" });
    assert.equal(first.messages.length, 1, `${project}: existing allClients[0] behaviour`);
    assert.equal(first.messages[0].type, "OPEN_CHAT");
    assert.equal(second.messages.length, 0);
    assert.deepEqual(opened, []);
}

// 6. Cross-flavour push on the Dine Flash worker is still ignored (existing project guard).
{
    const dine = makeClient("dine", "/dine_flash/", { visible: true });
    const { opened } = await click("/dine_flash/", [dine], { ...dinePayload, project: "food_flash" });
    assert.equal(dine.messages.length, 0);
    assert.deepEqual(opened, []);
}

console.log("serviceWorkerClick.harness: all assertions passed");
