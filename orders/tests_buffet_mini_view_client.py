"""Dine Flash Buffet Mini View: wiring / flavour isolation checks and the Node harness."""
import subprocess
import unittest
from pathlib import Path

from orders.tests_buffet_background_audio_client import _resolve_node_executable

ORDERS_ROOT = Path(__file__).resolve().parent
STATIC_ROOT = ORDERS_ROOT / "static/orders/js"
HARNESS = STATIC_ROOT / "buffet/services/test/buffetMiniView.harness.mjs"
MINI_VIEW = STATIC_ROOT / "dineflash/services/miniViewService.js"
ALERT_UI = STATIC_ROOT / "buffet/services/buffetAlertUiService.js"
DINE_ALERT_UI = STATIC_ROOT / "dineflash/services/backgroundAlertUiService.js"
AUDIO_SERVICE = STATIC_ROOT / "buffet/services/buffetBackgroundAudioService.js"


class BuffetMiniViewClientTests(unittest.TestCase):
    def test_buffet_reuses_shared_mini_view(self):
        alert_ui = ALERT_UI.read_text(encoding="utf-8")
        # One shared service: Buffet builds its instance from the Dine Flash module (new cache key).
        self.assertIn(
            'import { createMiniViewService } from "../../dineflash/services/miniViewService.js?v=20261222_1";',
            alert_ui,
        )
        self.assertIn("const MiniView = createMiniViewService(BUFFET_MINI_VIEW_PROFILE);", alert_ui)
        self.assertNotIn("No Mini View: Buffet has none.", alert_ui)
        self.assertIn('window.addEventListener("buffet:auto-pip-request", onAutoPipRequest);', alert_ui)
        mini = MINI_VIEW.read_text(encoding="utf-8")
        self.assertIn("export function createMiniViewService(profile = DINE_FLASH_PROFILE) {", mini)
        self.assertIn("export const DineFlashMiniViewService = createMiniViewService(DINE_FLASH_PROFILE);", mini)

    def test_dine_flash_mini_view_wiring_unchanged(self):
        dine = DINE_ALERT_UI.read_text(encoding="utf-8")
        self.assertIn('import { DineFlashMiniViewService as MiniView } from "./miniViewService.js?v=20261221_3";', dine)
        self.assertIn('!window.BASE.includes("/dine_flash_buffet/")', dine)
        self.assertIn('window.addEventListener("df:auto-pip-request", () => {', dine)
        # Dine Flash Mini View diagnostics stay Dine Flash only.
        mini = MINI_VIEW.read_text(encoding="utf-8")
        self.assertIn('if (typeof base !== "string" || !base.includes("/dine_flash/") || base.includes("/dine_flash_buffet/")) return;', mini)

    def test_buffet_auto_pip_media_handler(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn('window.dispatchEvent(new CustomEvent("buffet:auto-pip-request"));', audio)
        self.assertIn('["pause", "play", "stop", "enterpictureinpicture"].forEach((action) => {', audio)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_buffet_mini_view_harness_passes(self):
        proc = subprocess.run(
            [_resolve_node_executable(), str(HARNESS)],
            capture_output=True,
            text=True,
            cwd=str(HARNESS.parent),
            timeout=180,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for base in ("/dine_flash_buffet/", "/dine_flash/", "/food_flash/", "/hospital_flash/", "/airline_flash/", "/cms/"):
            self.assertIn(f"[{base}] ok", proc.stdout)
        self.assertIn("buffetMiniView.harness: all assertions passed", proc.stdout)
