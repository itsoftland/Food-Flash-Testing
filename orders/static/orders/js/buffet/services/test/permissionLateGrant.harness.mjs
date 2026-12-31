// Permission modal quick path (services/permissionService.js handleAgree), browser simulated.
// Run: node permissionLateGrant.harness.mjs
// (re-spawns itself once per scenario: the service keeps the deferred callback in module state)
//
// Dine Flash Buffet only: when the native prompt is still open after the 2.5 s wait and the
// customer allows it later, the deferred callback (post-permission subscribe) runs exactly once.
// Every other flavour keeps the previous behaviour: a late grant never runs the callback.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICE = path.resolve(HERE, "../../../services/permissionService.js");
const SCENARIOS = [
    "buffet_late_grant",
    "buffet_late_deny",
    "buffet_in_time_grant",
    "buffet_already_granted",
    "dine_booking_late_grant",
    "hospital_late_grant",
    "food_late_grant",
];

if (!process.argv[2]) {
    for (const scenario of SCENARIOS) {
        const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), scenario], { encoding: "utf-8" });
        if (proc.status !== 0) {
            console.error(`[${scenario}] failed\n${proc.stdout}\n${proc.stderr}`);
            process.exit(1);
        }
        process.stdout.write(proc.stdout);
    }
    console.log("permissionLateGrant.harness: all assertions passed");
    process.exit(0);
}

const scenario = process.argv[2];
const PAGES = {
    buffet: { PROJECT_NAME: "dine_flash_buffet", BASE: "/dine_flash_buffet/", pathname: "/dine_flash_buffet/home/" },
    dine: { PROJECT_NAME: "dine_flash", BASE: "/dine_flash/", pathname: "/dine_flash/table_booking/" },
    hospital: { PROJECT_NAME: "hospital_flash", BASE: "/hospital_flash/", pathname: "/hospital_flash/home/" },
    food: { PROJECT_NAME: "food_flash", BASE: "/food_flash/", pathname: "/food_flash/home/" },
};
const page = PAGES[scenario.split("_")[0]];

// ---------- browser mocks ----------
const report = console.log.bind(console);
for (const level of ["log", "info", "warn", "error"]) console[level] = () => {};
globalThis.window = { PROJECT_NAME: page.PROJECT_NAME, BASE: page.BASE, location: { pathname: page.pathname, search: "", href: `https://x${page.pathname}` } };

const listeners = {};
const button = (id) => ({
    blur() {},
    disabled: false,
    style: {},
    addEventListener(type, fn) { listeners[`${id}:${type}`] = fn; },
});
const elements = {
    permissionModal: {},
    "grant-permission": button("grant-permission"),
    "deny-permission": button("deny-permission"),
};
let modalsShown = 0;
globalThis.document = {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: () => [],
    body: { classList: { remove() {} }, style: {} },
};
globalThis.bootstrap = {
    Modal: class {
        show() { modalsShown += 1; }
        static getInstance() { return { hide() {} }; }
    },
};
const store = new Map();
globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
};

// Native prompt: answered only when the scenario says so.
let answerPrompt;
let promptRequests = 0;
globalThis.Notification = {
    permission: "default",
    requestPermission: () => {
        promptRequests += 1;
        return new Promise((resolve) => {
            answerPrompt = (result) => {
                Notification.permission = result;
                resolve(result);
            };
        });
    },
};

const toasts = [];
globalThis.AppUtils = {
    unlockNotificationSound: async () => {},
    showToast: (message) => toasts.push(message),
    storageGet: () => null,
};

// Timers: the 2.5 s permission wait fires only when the scenario asks for it.
const pending = [];
globalThis.setTimeout = (fn, ms) => { pending.push({ fn, ms }); return pending.length; };
const fireTimer = (ms) => {
    const index = pending.findIndex((t) => t.ms === ms);
    assert.ok(index >= 0, `a ${ms} ms timer is pending`);
    const [t] = pending.splice(index, 1);
    t.fn();
};

const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

const { PermissionService } = await import(pathToFileURL(SERVICE).href);

PermissionService.init({ dineFlashFastPermissionUX: true });
let callbackRuns = 0;
PermissionService.setDeferredCallback(async () => { callbackRuns += 1; });
const agree = () => listeners["grant-permission:click"]();

if (scenario === "buffet_late_grant") {
    const click = agree();
    await flush();
    assert.equal(promptRequests, 1, "native prompt requested inside the click");
    fireTimer(2500);
    await click;
    assert.equal(callbackRuns, 0, "prompt still open after 2.5 s: nothing runs yet");
    assert.equal(store.get("permissionStatus"), "granted", "existing permissionStatus write unchanged");
    answerPrompt("granted");
    await flush();
    assert.equal(callbackRuns, 1, "late grant runs the deferred callback");
    assert.ok(toasts.includes("Notifications enabled"));
    // A second Agree (permission now granted) must not run the callback again.
    await agree();
    await flush();
    assert.equal(callbackRuns, 1, "callback runs at most once");
} else if (scenario === "buffet_late_deny") {
    const click = agree();
    await flush();
    fireTimer(2500);
    await click;
    answerPrompt("denied");
    await flush();
    assert.equal(callbackRuns, 0, "late deny never runs the callback");
    assert.equal(toasts.length, 0);
} else if (scenario === "buffet_in_time_grant") {
    // Existing path: answered within 2.5 s → callback once; no late handler is attached.
    const click = agree();
    await flush();
    answerPrompt("granted");
    await click;
    await flush();
    assert.equal(callbackRuns, 1, "in-time grant runs the callback (unchanged)");
    fireTimer(2500); // the losing timer of the race
    await flush();
    assert.equal(callbackRuns, 1, "still exactly once");
} else if (scenario === "buffet_already_granted") {
    Notification.permission = "granted";
    await agree();
    await flush();
    assert.equal(promptRequests, 0, "no prompt when already granted (unchanged)");
    assert.equal(callbackRuns, 1);
} else {
    // Dine Flash booking page / Hospital / Food Flash: a late grant never runs the callback.
    const click = agree();
    await flush();
    fireTimer(2500);
    await click;
    answerPrompt("granted");
    await flush();
    assert.equal(callbackRuns, 0, "late grant ignored outside Dine Flash Buffet (unchanged)");
    assert.equal(toasts.length, 0);
}
report(`[${scenario}] ok`);
process.exit(0);
