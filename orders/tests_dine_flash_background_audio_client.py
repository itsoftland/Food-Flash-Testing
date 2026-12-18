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
        self.assertIn("showNotificationModal(data, source, { silent: true })", scripts)

    def test_shared_notification_service_hooks_are_dine_flash_only(self):
        svc = (STATIC_ROOT / "services/notificationService.js").read_text(encoding="utf-8")
        self.assertIn('window.BASE.includes("/dine_flash/") &&\n        !window.BASE.includes("/dine_flash_buffet/")', svc)
        self.assertIn('typeof options.onReminder === "function" && isDineFlashTableBookingPage()', svc)
        self.assertIn("if (options.silent && isDineFlashTableBookingPage()) {", svc)
        # Every Snooze / restore path goes through remindAgain (no direct sound + speech left).
        self.assertEqual(svc.count("remindAgain("), 4)  # definition + snooze + restore timer + expired restore
        self.assertEqual(svc.count("AppUtils.notifyOrderReady("), 1)  # only remindAgain's non-Dine default

    def test_mini_view_chip_only_on_dine_flash_waiting_card(self):
        template = (STATIC_ROOT / "services/chatTemplateService.js").read_text(encoding="utf-8")
        self.assertIn('isDineFlashCustomerSurface && statusKey === "waiting"', template)
        self.assertIn('class="df-mini-view-chip"', template)
        self.assertEqual(template.count("df-mini-view-chip"), 1)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_background_audio_harness_passes(self):
        node = _resolve_node_executable()
        proc = subprocess.run(
            [node, str(HARNESS)],
            capture_output=True,
            text=True,
            cwd=str(HARNESS.parent),
            timeout=120,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )
        self.assertIn("backgroundAudioKeepAlive.harness: all assertions passed", proc.stdout)
