/**
 * Node harness for Dine Flash multi-booking lifecycle (no browser):
 * selector visibility + unseen dot, manual selection, and the selected booking
 * ending while other bookings stay active (no switch, no Latest lookup restore).
 * Run: node multiBookingLifecycle.harness.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servicesDir = path.resolve(__dirname, "..");

// ── Minimal DOM for the selector ────────────────────────────────────────────
class FakeClassList {
    constructor() {
        this.set = new Set();
    }
    add(...names) {
        names.forEach((n) => this.set.add(n));
    }
    contains(name) {
        return this.set.has(name);
    }
}

class FakeElement {
    constructor(tag) {
        this.tagName = tag;
        this.children = [];
        this.attrs = {};
        this.listeners = {};
        this.classList = new FakeClassList();
        this.hidden = false;
        this.textContent = "";
        this.title = "";
    }
    set className(value) {
        this.classList = new FakeClassList();
        String(value || "").split(/\s+/).filter(Boolean).forEach((n) => this.classList.add(n));
    }
    set innerHTML(_value) {
        this.children = [];
    }
    get innerHTML() {
        return "";
    }
    appendChild(child) {
        this.children.push(child);
        return child;
    }
    setAttribute(key, value) {
        this.attrs[key] = String(value);
    }
    addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
    }
    click() {
        (this.listeners.click || []).forEach((fn) => fn({ preventDefault() {} }));
    }
}

const selectorRoot = new FakeElement("div");
globalThis.document = {
    getElementById(id) {
        return id === "dine-flash-active-booking-selector" ? selectorRoot : null;
    },
    createElement(tag) {
        return new FakeElement(tag);
    },
};

// ── App globals ─────────────────────────────────────────────────────────────
const storage = new Map();
const networkCalls = [];
globalThis.fetch = async (url) => {
    networkCalls.push(String(url));
    throw new Error(`unexpected network call: ${url}`);
};

globalThis.window = { PROJECT_NAME: "dine_flash", BASE: "/caller_on/" };
globalThis.sessionStorage = {
    _data: {},
    getItem(k) {
        return this._data[k] ?? null;
    },
    setItem(k, v) {
        this._data[k] = String(v);
    },
    removeItem(k) {
        delete this._data[k];
    },
};

function prefixedKey(key) {
    return `dine_flash:${key}`;
}

globalThis.AppUtils = {
    storageGet(key) {
        const pk = prefixedKey(key);
        return storage.has(pk) ? storage.get(pk) : null;
    },
    storageSet(key, value) {
        storage.set(prefixedKey(key), value);
    },
    storageRemove(key) {
        storage.delete(prefixedKey(key));
    },
    setCurrentVendors: async (v) => globalThis.AppUtils.storageSet("activeVendor", String(v)),
    setToken: async (t) => globalThis.AppUtils.storageSet("token", String(t)),
    getActiveVendor: async () => globalThis.AppUtils.storageGet("activeVendor"),
    getOrderLookupId() {
        return "lookup-key";
    },
};

const homeViewCalls = [];
window.__dineFlashApplySelectedBookingHomeView = async (id, no, opts) => {
    homeViewCalls.push({ id, no, opts: opts || null });
    return null;
};

// ── Modules (same URLs the services import, so test hooks hit the same instances) ──
const compatSource = fs.readFileSync(
    path.join(servicesDir, "multiBookingPushCompatibilityService.js"),
    "utf8"
);
function importedUrl(fileName) {
    const match = compatSource.match(new RegExp(`\\./${fileName.replace(".", "\\.")}(\\?v=[^"']*)?`));
    assert.ok(match, `${fileName} import not found in multiBookingPushCompatibilityService.js`);
    return pathToFileURL(path.join(servicesDir, fileName)).href + (match[1] || "");
}

const restoreMod = await import(importedUrl("selectedBookingRestoreService.js"));
const selectorMod = await import(importedUrl("activeBookingSelectorService.js"));
const compatMod = await import(
    pathToFileURL(path.join(servicesDir, "multiBookingPushCompatibilityService.js")).href
);
const selectedMod = await import(
    pathToFileURL(path.join(servicesDir, "selectedBookingService.js")).href
);
const unseenMod = await import(
    pathToFileURL(path.join(servicesDir, "bookingUnseenUpdateService.js")).href
);

// ── Helpers ─────────────────────────────────────────────────────────────────
const L5 = { booking_id: "887", booking_no: "L-5", vendor_id: "841164", order_lookup_id: "lookup-key" };
const AC9 = { booking_id: "891", booking_no: "AC-9", vendor_id: "841164", order_lookup_id: "lookup-key" };
const AC10 = { booking_id: "892", booking_no: "AC-10", vendor_id: "841164", order_lookup_id: "lookup-key" };
const VIP11 = { booking_id: "893", booking_no: "VIP-11", vendor_id: "841164", order_lookup_id: "lookup-key" };
const VIP12 = { booking_id: "894", booking_no: "VIP-12", vendor_id: "841164", order_lookup_id: "lookup-key" };

let activeList = [];
const listFetchCalls = [];
function serveActive(lookupId) {
    listFetchCalls.push(lookupId);
    return activeList === null ? null : activeList.map((b) => ({ ...b }));
}
restoreMod.__setTestFetchActiveBookingsImpl(async (id) => serveActive(id));
selectorMod.__setTestFetchActiveBookingsImpl(async (id) => serveActive(id));

function reset({ multi = true, selected = null, list = [] } = {}) {
    storage.clear();
    sessionStorage._data = {};
    homeViewCalls.length = 0;
    listFetchCalls.length = 0;
    networkCalls.length = 0;
    selectorRoot.children = [];
    selectorRoot.hidden = true;
    activeList = list;
    if (multi) AppUtils.storageSet("multi_booking_mode", "1");
    if (selected) {
        selectedMod.setSelectedBooking(selected);
        AppUtils.storageSet("token", selected.booking_no);
    }
}

function renderedItems() {
    if (selectorRoot.hidden) return [];
    const panel = selectorRoot.children[0];
    const list = panel && panel.children.find((c) => c.classList.contains("buffet-aos-list"));
    return (list ? list.children : []).map((item) => ({
        el: item,
        no: item.children[0].children[0].textContent,
        current: item.classList.contains("is-current"),
        unseen: item.classList.contains("has-unseen"),
    }));
}

function terminalPush(booking, type = "thankyou", status = "operation_closed") {
    return { type, status, booking_id: booking.booking_id, booking_no: booking.booking_no };
}

async function run() {
    // 1. "+" bookings stay listed: three active, selected is one of them.
    reset({ selected: AC10, list: [AC10, AC9, VIP11] });
    await selectorMod.refreshActiveBookingSelector();
    let items = renderedItems();
    assert.deepEqual(items.map((i) => i.no), ["AC-10", "AC-9", "VIP-11"]);
    assert.equal(items.find((i) => i.current).no, "AC-10");

    // 5/6. AC-10 (selected) closes while AC-9 stays active: no switch, no Latest lookup.
    reset({ selected: AC10, list: [AC9] });
    let result = await compatMod.handleDineFlashActiveBookingLifecyclePush(
        terminalPush(AC10),
        "thankyou"
    );
    assert.equal(result.outcome, "handled");
    assert.equal(selectedMod.getSelectedBooking().booking_id, "892", "stays on the closed booking chat");
    assert.equal(AppUtils.storageGet("activeDineBookingId"), "892");
    assert.equal(homeViewCalls.length, 0, "no home reload / status fetch for another booking");
    assert.equal(networkCalls.length, 0, "Latest lookup (resolve_order_lookup) never called");
    items = renderedItems();
    assert.deepEqual(items.map((i) => i.no), ["AC-9"], "single remaining booking stays reachable");
    assert.equal(items[0].current, false);

    // 3. Update for another booking: blue dot on its entry, chat untouched.
    assert.equal(compatMod.isPushForSelectedBooking({ booking_id: "891" }), false);
    unseenMod.markUnseen("891");
    await selectorMod.repaintActiveBookingSelector();
    items = renderedItems();
    assert.equal(items[0].unseen, true);
    assert.equal(selectedMod.getSelectedBooking().booking_id, "892");
    assert.equal(homeViewCalls.length, 0);

    // 4. Manual selection opens that booking's conversation and clears its dot.
    items[0].el.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(homeViewCalls.map((c) => [c.id, c.no]), [["891", "AC-9"]]);
    assert.equal(selectedMod.getSelectedBooking().booking_id, "891");
    assert.equal(unseenMod.hasUnseen("891"), false);
    items = renderedItems();
    assert.equal(items[0].current, true);

    // Scenario B: VIP-11 allocated, AC-9 waiting, VIP-12 (selected) closed.
    reset({ selected: VIP12, list: [VIP11, AC9] });
    await compatMod.handleDineFlashActiveBookingLifecyclePush(terminalPush(VIP12), "thankyou");
    assert.equal(selectedMod.getSelectedBooking().booking_id, "894");
    assert.equal(homeViewCalls.length, 0);
    assert.equal(networkCalls.length, 0);
    items = renderedItems();
    assert.deepEqual(items.map((i) => i.no), ["VIP-11", "AC-9"]);
    assert.ok(items.every((i) => !i.current));

    // Cancelled (dinestatus) behaves the same as closed.
    reset({ selected: AC9, list: [VIP11] });
    await compatMod.handleDineFlashActiveBookingLifecyclePush(
        terminalPush(AC9, "dinestatus", "booking_cancelled"),
        "dinestatus"
    );
    assert.equal(selectedMod.getSelectedBooking().booking_id, "891");
    assert.equal(homeViewCalls.length, 0);
    assert.equal(networkCalls.length, 0);

    // 7. All bookings ended: nothing restored, selector hidden.
    reset({ selected: AC10, list: [] });
    result = await restoreMod.reactIfSelectedBookingInactive({ bookingHint: "892" });
    assert.equal(result.outcome, "selected_inactive_kept");
    assert.equal(selectedMod.getSelectedBooking().booking_id, "892");
    assert.equal(networkCalls.length, 0);
    await selectorMod.refreshActiveBookingSelector();
    assert.equal(selectorRoot.hidden, true);

    // 8. Active-booking API failure: no inference, no fallback, no switch.
    reset({ selected: AC10, list: null });
    result = await restoreMod.reactIfSelectedBookingInactive({ bookingHint: "892" });
    assert.deepEqual(result, { outcome: "noop", reason: "validate_unavailable" });
    assert.equal(selectedMod.getSelectedBooking().booking_id, "892");
    assert.equal(homeViewCalls.length, 0);
    assert.equal(networkCalls.length, 0);

    // Push for a different booking than the selected one: lifecycle no-op.
    reset({ selected: AC9, list: [AC9] });
    result = await restoreMod.reactIfSelectedBookingInactive({ bookingHint: "892" });
    assert.deepEqual(result, { outcome: "noop", reason: "different_booking" });

    // Selected still active: unchanged.
    reset({ selected: AC9, list: [AC9, VIP11] });
    result = await restoreMod.reactIfSelectedBookingInactive({ bookingHint: "891" });
    assert.deepEqual(result, { outcome: "still_active" });

    // Non-terminal push: no lifecycle handling at all.
    reset({ selected: AC9, list: [AC9] });
    result = await compatMod.handleDineFlashActiveBookingLifecyclePush(
        { type: "dinestatus", status: "allocated", booking_id: "891" },
        "dinestatus"
    );
    assert.equal(result.outcome, "noop");
    assert.equal(listFetchCalls.length, 0);

    // Single remaining booking that IS on screen: selector hidden (unchanged UX).
    reset({ selected: AC9, list: [AC9] });
    await selectorMod.refreshActiveBookingSelector();
    assert.equal(selectorRoot.hidden, true);

    // Single-booking mode (no "+"): one booking never shows the selector.
    reset({ multi: false, list: [L5] });
    AppUtils.storageSet("activeDineBookingId", "999");
    await selectorMod.refreshActiveBookingSelector();
    assert.equal(selectorRoot.hidden, true);
    await selectorMod.repaintActiveBookingSelector();
    assert.equal(selectorRoot.hidden, true);
    assert.equal(selectedMod.getSelectedBooking(), null, "no selection written in single mode");

    console.log("multiBookingLifecycle.harness: all assertions passed");
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
