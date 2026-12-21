"""Run the Node harness for Dine Flash Mini View eligibility (no booking-status restriction)."""
import subprocess
import unittest
from pathlib import Path

from orders.tests_dine_flash_background_audio_client import _resolve_node_executable

STATIC_ROOT = Path(__file__).resolve().parent / "static/orders/js"
HARNESS = STATIC_ROOT / "dineflash/services/test/miniViewEligibility.harness.mjs"


class DineFlashMiniViewEligibilityClientTests(unittest.TestCase):
    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_mini_view_eligibility_harness_passes(self):
        proc = subprocess.run(
            [_resolve_node_executable(), str(HARNESS)],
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
        self.assertIn("miniViewEligibility.harness: all assertions passed", proc.stdout)
