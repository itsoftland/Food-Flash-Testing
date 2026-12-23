"""Dine Flash Buffet background audio: wiring / flavour isolation checks and the Node harness."""
import os
import shutil
import subprocess
import unittest
from pathlib import Path


def _resolve_node_executable() -> str | None:
    for candidate in (
        shutil.which("node"),
        "/usr/share/cursor/resources/app/resources/helpers/node",
    ):
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


ORDERS_ROOT = Path(__file__).resolve().parent
STATIC_ROOT = ORDERS_ROOT / "static/orders/js"
HARNESS = STATIC_ROOT / "buffet/services/test/buffetBackgroundAudio.harness.mjs"
AUDIO_SERVICE = STATIC_ROOT / "buffet/services/buffetBackgroundAudioService.js"
ALERT_UI = STATIC_ROOT / "buffet/services/buffetAlertUiService.js"


class BuffetBackgroundAudioClientTests(unittest.TestCase):
    def test_services_are_gated_to_buffet(self):
        for path in (AUDIO_SERVICE, ALERT_UI):
            src = path.read_text(encoding="utf-8")
            self.assertIn('window.BASE.includes("/dine_flash_buffet/")', src, path.name)
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        # Every public entry point checks the surface first.
        for fn in (
            "function startKeepAlive(reason) {\n    if (!isBuffetPage()) return;",
            "function onOrderTracked(data) {\n    if (!isBuffetPage() || !data) return;",
            "function onPushStatusUpdate(pushData) {\n    if (!isBuffetPage() || !pushData) return null;",
            "function announce(pushData, opts = {}) {\n    if (!isBuffetPage()",
            "function acknowledgeOrder(dataOrKey, reason = \"ok\") {\n    if (!isBuffetPage()) return false;",
            "function init() {\n    if (initialized || !isBuffetPage()) return;",
        ):
            self.assertIn(fn, audio)
        # Buffet endpoints / settings only; never the Dine Flash ones. Chrome auto-PiP opens the
        # Buffet Mini View through its own event, never the Dine Flash one.
        self.assertIn("`${BASE}api/buffet-voice-audio/`", audio)
        self.assertIn('import CallingSettings from "./buffetCallingSettingsAdapter.js', audio)
        self.assertNotIn('from "../../dineflash/', audio)  # no Dine Flash module imported
        for forbidden in ("dine-voice-audio", "dine-calling-settings", "df:auto-pip-request"):
            self.assertNotIn(forbidden, audio)
        self.assertIn('window.dispatchEvent(new CustomEvent("buffet:auto-pip-request"));', audio)
        adapter = (STATIC_ROOT / "buffet/services/buffetCallingSettingsAdapter.js").read_text(encoding="utf-8")
        self.assertIn("const SETTINGS_URL = `${BASE}api/buffet-calling-settings/`;", adapter)
        self.assertNotIn("dine-calling-settings", adapter)

    def test_repeat_policy_is_the_dine_flash_policy(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        dine = (STATIC_ROOT / "dineflash/services/backgroundAudioKeepAliveService.js").read_text(encoding="utf-8")
        policy = (
            "const ANNOUNCEMENT_POLICY = Object.freeze({\n"
            "    plays: 3,                 // calls per cycle: bell + announcement (+ gap), or bell only\n"
            "    tailMs: 900,              // gap after each call, built into the recording (tail_ms)\n"
        )
        self.assertIn(policy, audio)
        self.assertIn(policy, dine)
        self.assertIn("repeatIntervalMs: 60000,", audio)
        self.assertNotIn("maxCycles: 10", audio)  # no Buffet-specific cap: until OK / Snooze unless settings limit it

    def test_assets_exist_for_buffet_paths(self):
        audio_dir = ORDERS_ROOT / "static/orders/audio"
        for rel in ("dine_flash/keepalive_tone.wav", "dine_flash/bell_loud.wav", "0112.mp3",
                    "dine_flash_buffet/voice/order.wav", "dine_flash_buffet/voice/is_ready_please_collect.wav"):
            self.assertTrue((audio_dir / rel).is_file(), rel)
        src = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn("`${BASE}static/orders/audio/dine_flash/keepalive_tone.wav`", src)
        self.assertIn("`${BASE}static/orders/audio/dine_flash/bell_loud.wav`", src)

    def test_scripts_wiring_is_buffet_only(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        # Modules are loaded only on the Buffet surface; elsewhere the hooks stay null.
        self.assertIn("let BuffetBackgroundAudio = null;\n    let BuffetAlertUi = null;\n    if (isDineFlashBuffetSurface) {", scripts)
        self.assertIn('import("./buffet/services/buffetBackgroundAudioService.js?v=', scripts)
        self.assertIn('import("./buffet/services/buffetAlertUiService.js?v=', scripts)
        self.assertNotIn('from "./buffet/services/buffetBackgroundAudioService.js', scripts)
        self.assertIn("Boolean(BuffetAlertUi) &&\n        (await BuffetAlertUi.presentAlert(data, source, lockedAlert));", scripts)
        # buffet_manager, the item/station group and order_delivered fall back to the existing path.
        self.assertEqual(scripts.count("if (!(await presentBuffetAlert(pushData,"), 3)
        self.assertIn("buffetLockedAlert = BuffetBackgroundAudio.onPushStatusUpdate(pushData);", scripts)
        self.assertIn('} else if (BuffetAlertUi && type === "buffetstatus") {', scripts)
        self.assertIn("onBuffetReminder: BuffetAlertUi", scripts)
        self.assertIn("onBuffetAcknowledge: BuffetAlertUi", scripts)
        # One coordinated sound: Buffet popup silent (its own option), vibration kept.
        self.assertIn("showPopup: (data, source) => showNotificationModal(data, source, { buffetSilent: true }),", scripts)
        # Dine Flash wiring untouched (one silent popup, three Dine cases).
        self.assertEqual(scripts.count("if (!(await presentDineFlashAlert(pushData,"), 3)
        self.assertEqual(scripts.count("{ silent: true }"), 1)

    def test_shared_notification_service_buffet_hooks(self):
        svc = (STATIC_ROOT / "services/notificationService.js").read_text(encoding="utf-8")
        self.assertIn('typeof options.onBuffetReminder === "function" && isDineFlashBuffetPage()', svc)
        self.assertIn('typeof options.onBuffetAcknowledge === "function" && isDineFlashBuffetPage()', svc)
        self.assertIn("} else if (options.buffetSilent && isDineFlashBuffetPage()) {", svc)
        self.assertIn("if (buffetAcknowledgeHandler && isBuffetTerminalPayload(pushData)) snoozeBtn.disabled = true;", svc)
        self.assertIn("if (buffetAcknowledgeHandler && isBuffetTerminalPayload(snoozedData)) return;", svc)
        # Dine Flash gates unchanged; `silent` and the Snooze-disable stay Dine Flash only.
        self.assertIn('typeof options.onReminder === "function" && isDineFlashTableBookingPage()', svc)
        self.assertIn("if (options.silent && isDineFlashTableBookingPage()) {", svc)
        self.assertIn("snoozeBtn.disabled = isDineFlashTableBookingPage() && isDineFlashTerminalPayload(pushData);", svc)

    def test_shared_utils_player_lease_for_buffet(self):
        utils = (STATIC_ROOT / "utils.js").read_text(encoding="utf-8")
        self.assertIn('return String(projectName || "").toLowerCase().trim() === "dine_flash_buffet";', utils)
        self.assertIn("if (isDineFlashBuffetProject() && owner && unlockedNotificationAudio) {", utils)
        self.assertIn("if (notificationPlayerOwner && isDineFlashBuffetProject()) return;", utils)
        # Dine Flash lines unchanged.
        self.assertIn("if (!isDineFlashProject() || !owner || !unlockedNotificationAudio) return null;", utils)
        self.assertIn("if (notificationPlayerOwner && isDineFlashProject()) return;", utils)

    def test_service_worker_not_changed_for_buffet_audio(self):
        sw = (ORDERS_ROOT / "templates/orders/service-worker.js").read_text(encoding="utf-8")
        self.assertNotIn("buffetBackgroundAudio", sw)

    def test_cache_busting(self):
        index = (ORDERS_ROOT / "templates/orders/index.html").read_text(encoding="utf-8")
        self.assertIn("orders/js/scripts.js' %}?v={{ APP_VERSION }}&cb=20261223_1", index)
        base = (ORDERS_ROOT / "templates/orders/layouts/base.html").read_text(encoding="utf-8")
        self.assertIn("orders/js/utils.js' %}?v={{ APP_VERSION }}&cb=20261222_1", base)
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        self.assertIn('const notificationCacheBust = "20261222_2";', scripts)
        self.assertIn('buffetBackgroundAudioService.js?v=20261223_1"', scripts)
        self.assertIn('buffetAlertUiService.js?v=20261223_1"', scripts)

    def test_chat_navigation_never_announces(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        hook = scripts.split("window.__buffetApplySelectedOrderHomeView = async function", 1)[1].split("// Phase 6", 1)[0]
        # Select / switch / refresh / restore all go through this hook: silent status check.
        self.assertIn("silenceOtherOrders?.(token", hook)
        self.assertIn("manualEntry: true, silentOpen: true", hook)
        # Typed / QR entries keep their announcement; only silentOpen takes the open path.
        self.assertEqual(scripts.count("silentOpen: true"), 1)
        self.assertIn("if (options.silentOpen !== true) {", scripts)
        self.assertNotIn("remindOnOpen", scripts)
        self.assertNotIn("isNewOrderStatus", scripts)
        self.assertIn("await BuffetAlertUi.remind(data, 'usercheck');", scripts)
        # Dine Flash multi-booking hook untouched by this change.
        dine_hook = scripts.split("window.__dineFlashApplySelectedBookingHomeView = async function", 1)[1].split("const skipMultiBookingRestore", 1)[0]
        self.assertNotIn("silentOpen", dine_hook)
        self.assertNotIn("silenceOtherOrders", dine_hook)

    def test_stop_control_wiring(self):
        ui = ALERT_UI.read_text(encoding="utf-8")
        self.assertIn("Announcement playing", ui)
        self.assertIn('window.addEventListener("buffet:alert-active", updateBar);', ui)
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn("function stopCurrentAlert(", audio)
        self.assertIn('new CustomEvent("buffet:alert-active")', audio)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_buffet_background_audio_harness_passes(self):
        node = _resolve_node_executable()
        proc = subprocess.run(
            [node, str(HARNESS)],
            capture_output=True,
            text=True,
            cwd=str(HARNESS.parent),
            timeout=300,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for base in ("/dine_flash_buffet/", "/dine_flash/", "/food_flash/", "/hospital_flash/", "/airline_flash/"):
            self.assertIn(f"[{base}] ok", proc.stdout)
        self.assertIn("buffetBackgroundAudio.harness: all assertions passed", proc.stdout)
