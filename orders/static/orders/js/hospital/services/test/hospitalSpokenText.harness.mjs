// Hospital Flash: prints the sentence utils.js (AppUtils.notifyOrderReady →
// buildHospitalFlashSpokenMessage) speaks for each payload in the JSON file argv[2], as a JSON
// array on stdout. orders/tests_hospital_voice_announcement.py compares it with the server's
// orders/hospital/voice_announcement.py spoken_text(), so the two never drift apart.
// Run: node hospitalSpokenText.harness.mjs cases.json
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

register(
    "data:text/javascript," +
        encodeURIComponent(
            'export async function resolve(s,c,n){if(s.startsWith("https://"))return{shortCircuit:true,url:"data:text/javascript,export const get=async()=>undefined;export const set=async()=>{};"};return n(s,c);}'
        )
);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS_ROOT = path.resolve(HERE, "../../..");
const cases = JSON.parse(readFileSync(process.argv[2], "utf-8"));

globalThis.window = globalThis;
globalThis.BASE = "/hospital_flash/";
window.PROJECT_NAME = "hospital_flash";
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
globalThis.CustomEvent ||= class { constructor(type) { this.type = type; } };
globalThis.Audio = class { constructor() { this.paused = true; } play() { return Promise.resolve(); } pause() {} };
globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = {
    visibilityState: "visible", readyState: "complete", cookie: "",
    addEventListener() {}, removeEventListener() {},
    getElementById: () => null, querySelector: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
    body: { appendChild() {} }, head: { appendChild() {} },
};
globalThis.location = { origin: "https://x.test", pathname: "/hospital_flash/home/", href: "https://x.test/hospital_flash/home/", search: "" };
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Android" } });
globalThis.VibrationManager = { start() {}, stop() {} };
const spoken = [];
globalThis.speechSynthesis = {
    getVoices: () => [{ lang: "en-US", name: "Google US English" }],
    speaking: false, pending: false,
    cancel() {},
    speak(u) { spoken.push(u.text); },
};
globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
console.log = () => {}; console.warn = () => {}; console.info = () => {}; console.error = () => {};

const { AppUtils } = await import(pathToFileURL(`${JS_ROOT}/utils.js`).href);
const out = [];
for (const payload of cases) {
    spoken.length = 0;
    AppUtils.notifyOrderReady(payload);
    out.push(spoken.length ? spoken[spoken.length - 1] : null);
}
process.stdout.write(JSON.stringify(out));
process.exit(0);
