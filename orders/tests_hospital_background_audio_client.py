"""Hospital Flash background audio: wiring / flavour isolation checks and the Node harness."""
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
HARNESS = STATIC_ROOT / "hospital/services/test/hospitalBackgroundAudio.harness.mjs"
AUDIO_SERVICE = STATIC_ROOT / "hospital/services/hospitalBackgroundAudioService.js"
ALERT_UI = STATIC_ROOT / "hospital/services/hospitalAlertUiService.js"
ADAPTER = STATIC_ROOT / "hospital/services/hospitalCallingSettingsAdapter.js"


class HospitalBackgroundAudioClientTests(unittest.TestCase):
    def test_services_are_gated_to_hospital(self):
        for path in (AUDIO_SERVICE, ALERT_UI):
            self.assertIn('window.BASE.includes("/hospital_flash/")', path.read_text(encoding="utf-8"), path.name)
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        for fn in (
            "function startKeepAlive(reason) {\n    if (!isHospitalPage()) return;",
            "function onVisitsTracked(data) {\n    if (!isHospitalPage() || !data) return;",
            "function onPushStatusUpdate(pushData) {\n    if (!isHospitalPage() || !pushData) return null;",
            "function announce(pushData, opts = {}) {\n    if (!isHospitalPage()",
            "function acknowledgeVisit(dataOrKey, reason = \"ok\") {\n    if (!isHospitalPage()) return false;",
            "function init() {\n    if (initialized || !isHospitalPage()) return;",
        ):
            self.assertIn(fn, audio)
        self.assertIn("`${BASE}api/hospital-voice-audio/`", audio)
        self.assertIn('import CallingSettings from "./hospitalCallingSettingsAdapter.js', audio)
        for forbidden in ("dine-voice-audio", "buffet-voice-audio", "dine-calling-settings", "buffet-calling-settings",
                          "df:auto-pip-request", "buffet:auto-pip-request", "../../dineflash/", "../../buffet/"):
            self.assertNotIn(forbidden, audio)
        # Hospital Mini View: the audio service only passes Chrome's auto-PiP action on.
        self.assertIn('window.dispatchEvent(new CustomEvent("hospital:auto-pip-request"));', audio)
        adapter = ADAPTER.read_text(encoding="utf-8")
        self.assertIn("const SETTINGS_URL = `${BASE}api/hospital-calling-settings/`;", adapter)
        self.assertNotIn("buffet-calling-settings", adapter)

    def test_alert_identity_is_booking_and_department(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn("return `${vendorIdOf(data)}:${bookingId}:${normalize(departmentOf(data))}`;", audio)
        key_fn = audio.split("function alertKeyOf(data) {", 1)[1].split("\n}\n", 1)[0]
        self.assertNotIn("token_no", key_fn)
        svc = (STATIC_ROOT / "services/notificationService.js").read_text(encoding="utf-8")
        self.assertIn("return `${HOSPITAL_STATE_PREFIX}${vendor}:${bookingId}:${dept}`;", svc)
        self.assertIn("const token = orderStateKey(pushData);", svc)
        # Outside Hospital (no Hospital handler) the popup state stays keyed by token_no.
        self.assertIn("if (hospitalAcknowledgeHandler && pushData && typeof pushData === \"object\") {", svc)
        self.assertIn("return pushData?.token_no;", svc)

    def test_only_called_repeats(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn('const REPEATING_KINDS = new Set(["called"]);', audio)
        self.assertIn("if (!key || !REPEATING_KINDS.has(announcementKind(pushData))) return;", audio)
        self.assertIn("plays: 3,", audio)
        self.assertIn("repeatIntervalMs: 60000,  // next cycle until OK / Snooze", audio)

    def test_preloads_every_announcement_kind(self):
        # Production 2026-12-28: a live "cancelled" download missed the start timeout → bell.
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn(
            'const PRELOAD_KINDS = ["called", "pre_announcement", "completed", "cancelled", "manager_message"];',
            audio,
        )
        self.assertIn("const VOICE_CACHE_LIMIT = 40;", audio)
        self.assertNotIn('STATUS_KINDS[info.status] !== "waiting"', audio, "not limited to waiting visits")

    def test_keepalive_pause_breadcrumb_is_logging_only(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn('diag("HOSPITAL_AUDIO_KEEPALIVE_PAUSED", {', audio)
        handler = audio.split("function onKeepAlivePause(event) {", 1)[1].split("\nfunction ", 1)[0]
        self.assertNotIn(".play(", handler)
        self.assertNotIn(".pause(", handler)

    def test_scripts_wiring_is_hospital_only(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        self.assertIn(
            'let HospitalBackgroundAudio = null;\n    let HospitalAlertUi = null;\n'
            '    if (isHospitalFlashSurface && window.BASE && window.BASE.includes("/hospital_flash/")) {',
            scripts,
        )
        self.assertIn('import("./hospital/services/hospitalBackgroundAudioService.js?v=20261229_2")', scripts)
        self.assertIn('import("./hospital/services/hospitalAlertUiService.js?v=20261229_1")', scripts)
        self.assertNotIn('from "./hospital/services/hospitalBackgroundAudioService.js', scripts)
        # Manager message, single-department status, pre-announcement; batch snapshots stay card-only.
        self.assertEqual(scripts.count("if (!(await presentHospitalAlert(pushData,"), 3)
        self.assertIn("if (hasBatchDepartments) {\n                                    await renderHospitalStatusCard(pushData);\n                                    break;\n                                }\n                                if (!(await presentHospitalAlert(pushData, 'push', hospitalLockedAlert))) {", scripts)
        self.assertIn("hospitalLockedAlert = HospitalBackgroundAudio.onPushStatusUpdate(pushData);", scripts)
        self.assertIn('hospitalFlashClientDiag("PAGE_PUSH_DUPLICATE_SKIPPED", {', scripts)
        self.assertIn("showPopup: (data, source) => showNotificationModal(data, source, { hospitalSilent: true }),", scripts)
        self.assertIn("onHospitalReminder: HospitalAlertUi", scripts)
        self.assertIn("onHospitalAcknowledge: HospitalAlertUi", scripts)
        self.assertIn('if (HospitalBackgroundAudio && type === "hospitalstatus" && !skipHospitalFetchUserNotify) {', scripts)
        # Existing diagnostics kept.
        for step in ("HOSPITALSTATUS_HANDLER_REACHED", "PAGE_LISTENER_READY", "HANDOFF_WRITE_CALLER"):
            self.assertIn(step, scripts)
        # Other flavours' wiring untouched.
        self.assertEqual(scripts.count("if (!(await presentDineFlashAlert(pushData,"), 3)
        self.assertEqual(scripts.count("if (!(await presentBuffetAlert(pushData,"), 3)
        self.assertEqual(scripts.count("{ silent: true }"), 1)

    def test_reload_never_replays(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        self.assertIn('} else if (HospitalAlertUi && type === "hospitalstatus") {', scripts)
        self.assertIn("if (claimHospitalEntryAnnouncement(data, options)) {", scripts)
        self.assertIn('const HOSPITAL_ENTRY_ANNOUNCED_KEY = "hospital_flash:entryAnnounced:v1";', scripts)
        self.assertIn("if (options.manualEntry === true) return true;", scripts)
        svc = (STATIC_ROOT / "services/notificationService.js").read_text(encoding="utf-8")
        restore = svc.split("if (isHospitalStateKey(token)) {\n            // Hospital Flash: a reload never replays an alert.", 1)[1].split("continue;", 1)[0]
        self.assertIn("} else if (!state.acknowledged && remaining > 0) {", restore)
        self.assertNotIn("} else {", restore, "an expired Snooze is not replayed on reload")
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn('const HANDLED_STORAGE_KEY = "hospital_flash:announcedAlerts:v1";', audio)

    def test_shared_files_keep_other_flavours(self):
        svc = (STATIC_ROOT / "services/notificationService.js").read_text(encoding="utf-8")
        self.assertIn('typeof options.onHospitalReminder === "function" && isHospitalFlashPage()', svc)
        self.assertIn('typeof options.onHospitalAcknowledge === "function" && isHospitalFlashPage()', svc)
        self.assertIn("} else if (options.hospitalSilent && isHospitalFlashPage()) {", svc)
        self.assertIn("if (hospitalAcknowledgeHandler && isHospitalTerminalPayload(pushData)) snoozeBtn.disabled = true;", svc)
        self.assertIn("if (options.silent && isDineFlashTableBookingPage()) {", svc)
        self.assertIn("} else if (options.buffetSilent && isDineFlashBuffetPage()) {", svc)
        utils = (STATIC_ROOT / "utils.js").read_text(encoding="utf-8")
        self.assertIn("if (isHospitalFlashProject() && owner && unlockedNotificationAudio) {", utils)
        self.assertIn("if (notificationPlayerOwner && isHospitalFlashProject()) return;", utils)
        self.assertIn("if (isDineFlashBuffetProject() && owner && unlockedNotificationAudio) {", utils)
        self.assertIn("if (!isDineFlashProject() || !owner || !unlockedNotificationAudio) return null;", utils)

    def test_service_worker_hospital_click_branch(self):
        sw = (ORDERS_ROOT / "templates/orders/service-worker.js").read_text(encoding="utf-8")
        self.assertIn('if (EXPECTED_PROJECT === "hospital_flash") {\n        await focusHospitalClient(pushData);\n        return;\n      }', sw)
        self.assertIn('return new URL(url).pathname.toLowerCase().includes("/hospital_flash/");', sw)
        self.assertIn('if (EXPECTED_PROJECT === "dine_flash") {\n        await focusDineFlashClient(pushData);', sw)
        self.assertNotIn("hospitalBackgroundAudio", sw)

    def test_cache_busting(self):
        index = (ORDERS_ROOT / "templates/orders/index.html").read_text(encoding="utf-8")
        self.assertIn("orders/js/scripts.js' %}?v={{ APP_VERSION }}&cb=20261227_1", index)
        base = (ORDERS_ROOT / "templates/orders/layouts/base.html").read_text(encoding="utf-8")
        self.assertIn("orders/js/utils.js' %}?v={{ APP_VERSION }}&cb=20261227_1", base)
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        self.assertIn('const notificationCacheBust = "20261225_1";', scripts)

    def test_assets_exist(self):
        audio_dir = ORDERS_ROOT / "static/orders/audio"
        for rel in ("dine_flash/keepalive_tone.wav", "dine_flash/bell_loud.wav", "0112.mp3"):
            self.assertTrue((audio_dir / rel).is_file(), rel)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_hospital_background_audio_harness_passes(self):
        proc = subprocess.run(
            [_resolve_node_executable(), str(HARNESS)],
            capture_output=True,
            text=True,
            cwd=str(HARNESS.parent),
            timeout=300,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for base in ("/hospital_flash/", "/dine_flash_buffet/", "/dine_flash/", "/food_flash/", "/airline_flash/"):
            self.assertIn(f"[{base}] ok", proc.stdout)
        self.assertIn("hospitalBackgroundAudio.harness: all assertions passed", proc.stdout)
