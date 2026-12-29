"""Hospital Flash Mini View: wiring / flavour isolation checks and the Node harness."""
import subprocess
import unittest
from pathlib import Path

from orders.tests_hospital_background_audio_client import _resolve_node_executable

ORDERS_ROOT = Path(__file__).resolve().parent
STATIC_ROOT = ORDERS_ROOT / "static/orders/js"
HARNESS = STATIC_ROOT / "hospital/services/test/hospitalMiniView.harness.mjs"
MINI_VIEW = STATIC_ROOT / "dineflash/services/miniViewService.js"
ALERT_UI = STATIC_ROOT / "hospital/services/hospitalAlertUiService.js"
AUDIO_SERVICE = STATIC_ROOT / "hospital/services/hospitalBackgroundAudioService.js"
BUFFET_ALERT_UI = STATIC_ROOT / "buffet/services/buffetAlertUiService.js"
DINE_ALERT_UI = STATIC_ROOT / "dineflash/services/backgroundAlertUiService.js"


class HospitalMiniViewClientTests(unittest.TestCase):
    def test_hospital_reuses_shared_mini_view(self):
        alert_ui = ALERT_UI.read_text(encoding="utf-8")
        self.assertIn(
            'import { createMiniViewService } from "../../dineflash/services/miniViewService.js?v=20261222_1";',
            alert_ui,
        )
        self.assertIn("const MiniView = createMiniViewService(HOSPITAL_MINI_VIEW_PROFILE);", alert_ui)
        self.assertIn('inlineId: "hf-mini-bar",', alert_ui)
        self.assertIn('anchorBarId: "hf-push-readiness-bar",', alert_ui)
        self.assertIn('window.addEventListener("hospital:auto-pip-request", onAutoPipRequest);', alert_ui)
        self.assertIn('id="hf-mini-view-chip"', alert_ui)
        self.assertNotIn("without Mini View", alert_ui)
        # Shared engine unchanged: its Dine Flash default instance and Dine Flash-only diagnostics.
        mini = MINI_VIEW.read_text(encoding="utf-8")
        self.assertIn("export function createMiniViewService(profile = DINE_FLASH_PROFILE) {", mini)
        self.assertIn("export const DineFlashMiniViewService = createMiniViewService(DINE_FLASH_PROFILE);", mini)
        self.assertIn('if (typeof base !== "string" || !base.includes("/dine_flash/") || base.includes("/dine_flash_buffet/")) return;', mini)

    def test_floating_window_only_from_a_tap(self):
        alert_ui = ALERT_UI.read_text(encoding="utf-8")
        # Automatic paths show the in-page card; open() is reached only through openMiniView
        # (first tap after return, Chrome auto-PiP) — the card and chip open it themselves.
        self.assertEqual(alert_ui.count("MiniView.open("), 1)
        self.assertIn('openMiniView("return_tap");', alert_ui)
        self.assertIn('openMiniView("auto_pip");', alert_ui)
        self.assertIn('document.addEventListener("click", reopenMiniViewOnTap, { once: true, passive: true });', alert_ui)
        self.assertNotIn('"pointerdown", reopenMiniViewOnTap', alert_ui)
        hidden = alert_ui.split("function onVisibilityChange() {", 1)[1].split("\n}\n", 1)[0]
        self.assertIn('if (document.visibilityState !== "visible") return;', hidden)
        self.assertNotIn("openMiniView(", hidden)

    def test_status_comes_from_visit_state(self):
        alert_ui = ALERT_UI.read_text(encoding="utf-8")
        show = alert_ui.split("function showVisitOnMiniView(key) {", 1)[1].split("\n}\n", 1)[0]
        self.assertIn("audio?.getVisitState?.(key)", show)
        self.assertIn("status: info.status,", show)
        self.assertIn('utility_name: info.status === "called" && info.department ? info.department : undefined,', show)
        self.assertNotIn("pushData", show)
        self.assertIn('const MESSAGE_TYPES = new Set(["hospital_manager", "hospital_pre_announcement"]);', alert_ui)

    def test_audio_service_auto_pip_and_read_only_visits(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn('window.dispatchEvent(new CustomEvent("hospital:auto-pip-request"));', audio)
        self.assertIn('["pause", "play", "stop", "enterpictureinpicture"].forEach((action) => {', audio)
        self.assertIn("function activeVisitKeys() {", audio)
        self.assertIn("    activeVisitKeys,\n", audio)
        # Pause / Play behaviour unchanged (no Hospital-specific PiP pause handling).
        self.assertIn('navigator.mediaSession.setActionHandler("pause", () => pauseAnnouncements("media_pause"));', audio)
        self.assertIn('navigator.mediaSession.setActionHandler("play", () => resumeAnnouncements("media_play"));', audio)
        for forbidden in ("df:auto-pip-request", "buffet:auto-pip-request", "miniViewService"):
            self.assertNotIn(forbidden, audio)

    def test_other_flavours_mini_view_wiring_unchanged(self):
        buffet = BUFFET_ALERT_UI.read_text(encoding="utf-8")
        self.assertIn('window.addEventListener("buffet:auto-pip-request", onAutoPipRequest);', buffet)
        self.assertNotIn("hospital", buffet.lower())
        dine = DINE_ALERT_UI.read_text(encoding="utf-8")
        self.assertIn('import { DineFlashMiniViewService as MiniView } from "./miniViewService.js?v=20261221_3";', dine)
        self.assertNotIn("hospital:auto-pip-request", dine)
        self.assertNotIn("hospital", MINI_VIEW.read_text(encoding="utf-8").lower())

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_hospital_mini_view_harness_passes(self):
        proc = subprocess.run(
            [_resolve_node_executable(), str(HARNESS)],
            capture_output=True,
            text=True,
            cwd=str(HARNESS.parent),
            timeout=180,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for base in ("/hospital_flash/", "/dine_flash/", "/dine_flash_buffet/", "/food_flash/", "/airline_flash/", "/cms/"):
            self.assertIn(f"[{base}] ok", proc.stdout)
        self.assertIn("hospitalMiniView.harness: all assertions passed", proc.stdout)


if __name__ == "__main__":
    unittest.main()
