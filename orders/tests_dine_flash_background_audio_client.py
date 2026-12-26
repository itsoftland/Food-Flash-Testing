"""Run the Node harness for the Dine Flash background-audio keep-alive and sound fallback."""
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


STATIC_ROOT = Path(__file__).resolve().parent / "static/orders/js"
HARNESS = STATIC_ROOT / "dineflash/services/test/backgroundAudioKeepAlive.harness.mjs"


class DineFlashBackgroundAudioClientTests(unittest.TestCase):
    def test_scripts_wiring_is_gated_to_dine_flash_table_booking(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        self.assertIn("isDineFlashTableBookingSurface &&\n        (await DineFlashBackgroundAlertUi.presentAlert(", scripts)
        # Dine cases (dine_manager, dinestatus, thankyou) get one coordinated sound.
        self.assertEqual(scripts.count("if (!(await presentDineFlashAlert(pushData,"), 3)
        self.assertNotIn("deferDineFlashAlertIfHidden", scripts)
        self.assertIn("DineFlashBackgroundAlertUi.onBookingTracked(data, bookingId)", scripts)
        self.assertIn("DineFlashBackgroundAlertUi.onPushStatusUpdate(pushData)", scripts)
        # Booking entry and Snooze reminders use the same coordinated path, Dine only.
        self.assertIn("if (isDineFlashTableBookingSurface && type === 'dinestatus') {", scripts)
        self.assertIn("await DineFlashBackgroundAlertUi.remind(data, 'usercheck');", scripts)
        self.assertIn("onReminder: isDineFlashTableBookingSurface", scripts)
        self.assertIn("DineFlashBackgroundAlertUi.remindAfterSnooze(data)", scripts)
        self.assertIn("showNotificationModal(data, source, { silent: true })", scripts)
        # In-page OK / Snooze acknowledge one booking, Dine only.
        self.assertIn(
            "onAcknowledge: isDineFlashTableBookingSurface\n"
            "            ? (data, action) => { DineFlashBackgroundAlertUi.onAcknowledge(data, action); }",
            scripts,
        )

    def test_android_notification_open_never_acknowledges(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        start = scripts.index('if (event.data && event.data.type === "OPEN_CHAT") {')
        end = scripts.index("if (event.data?.type === 'PUSH_RECEIVED')", start)
        open_chat = scripts[start:end]
        self.assertIn("await showChatWindow(event.data.payload);", open_chat)
        for forbidden in ("onAcknowledge", "acknowledgeBooking", "ok-notification", "disable-notifications"):
            self.assertNotIn(forbidden, open_chat)
        ui = (STATIC_ROOT / "dineflash/services/backgroundAlertUiService.js").read_text(encoding="utf-8")
        # acknowledgeBooking is reached only through the in-page OK / Snooze hook.
        self.assertEqual(ui.count("acknowledgeBooking"), 1)

    def test_shared_utils_player_lease_is_dine_flash_only(self):
        utils = (STATIC_ROOT / "utils.js").read_text(encoding="utf-8")
        self.assertIn("if (!isDineFlashProject() || !owner || !unlockedNotificationAudio) return null;", utils)
        self.assertIn("if (notificationPlayerOwner && isDineFlashProject()) return;", utils)
        self.assertIn("if (!dineFlash || !unlockedNotificationAudio) {", utils)
        self.assertIn("el.src = `${BASE}static/orders/audio/0112.mp3`;", utils)

    def test_shared_notification_service_hooks_are_dine_flash_only(self):
        svc = (STATIC_ROOT / "services/notificationService.js").read_text(encoding="utf-8")
        self.assertIn('window.BASE.includes("/dine_flash/") &&\n        !window.BASE.includes("/dine_flash_buffet/")', svc)
        self.assertIn('typeof options.onReminder === "function" && isDineFlashTableBookingPage()', svc)
        self.assertIn("if (options.silent && isDineFlashTableBookingPage()) {", svc)
        # Every Snooze / restore path goes through remindAgain (no direct sound + speech left).
        self.assertEqual(svc.count("remindAgain("), 5)  # definition + snooze + restore timer + expired restore + Hospital restore timer
        self.assertEqual(svc.count("AppUtils.notifyOrderReady("), 1)  # only remindAgain's non-Dine default
        self.assertIn('typeof options.onAcknowledge === "function" && isDineFlashTableBookingPage()', svc)
        # Snooze disabled only for Dine Flash final statuses; enabled everywhere else as before.
        self.assertIn("snoozeBtn.disabled = isDineFlashTableBookingPage() && isDineFlashTerminalPayload(pushData);", svc)
        self.assertIn("if (acknowledgeHandler && isDineFlashTerminalPayload(snoozedData)) return;", svc)

    def test_mini_view_chip_on_every_dine_flash_customer_card(self):
        template = (STATIC_ROOT / "services/chatTemplateService.js").read_text(encoding="utf-8")
        # Chip is Dine Flash customer-surface only, with no status restriction.
        self.assertIn("const waitingHintRow =\n    isDineFlashCustomerSurface\n      ?", template)
        self.assertNotIn('isDineFlashCustomerSurface && statusKey === "waiting"', template)
        # The waiting hint text stays waiting-only.
        self.assertIn('${statusKey === "waiting" ? \'<span class="df-waiting-hint-text">', template)
        self.assertIn('class="df-mini-view-chip"', template)
        self.assertEqual(template.count("df-mini-view-chip"), 1)

    def test_mini_view_eligibility_not_status_gated(self):
        ui = (STATIC_ROOT / "dineflash/services/backgroundAlertUiService.js").read_text(encoding="utf-8")
        self.assertNotIn("MiniView.isWaiting() &&", ui)
        self.assertNotIn("!MiniView.isWaiting()", ui)
        self.assertNotIn("dismissed_not_waiting", ui)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_background_audio_harness_passes(self):
        node = _resolve_node_executable()
        proc = subprocess.run(
            [node, str(HARNESS)],
            capture_output=True,
            text=True,
            cwd=str(HARNESS.parent),
            timeout=300,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )
        self.assertIn("backgroundAudioKeepAlive.harness: all assertions passed", proc.stdout)
