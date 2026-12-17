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


HARNESS = (
    Path(__file__).resolve().parent
    / "static/orders/js/dineflash/services/test/backgroundAudioKeepAlive.harness.mjs"
)


class DineFlashBackgroundAudioClientTests(unittest.TestCase):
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
