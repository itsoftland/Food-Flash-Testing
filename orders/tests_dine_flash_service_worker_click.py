"""Run the Node harness for the Dine Flash notification click in the shared service worker."""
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
SERVICE_WORKER = ORDERS_ROOT / "templates/orders/service-worker.js"
HARNESS = ORDERS_ROOT / "static/orders/js/dineflash/services/test/serviceWorkerClick.harness.mjs"


class DineFlashServiceWorkerClickTests(unittest.TestCase):
    def test_dine_branch_is_gated_and_runs_after_cms(self):
        source = SERVICE_WORKER.read_text(encoding="utf-8")
        start = source.index('self.addEventListener("notificationclick"')
        cms = source.index('if (EXPECTED_PROJECT === "cms") {', start)
        dine = source.index('if (EXPECTED_PROJECT === "dine_flash") {', start)
        shared = source.index('const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });', start)
        self.assertLess(cms, dine)
        self.assertLess(dine, shared)
        self.assertIn('return path.includes("/dine_flash/") && !path.includes("/dine_flash_buffet");', source)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_service_worker_click_harness_passes(self):
        proc = subprocess.run(
            [_resolve_node_executable(), str(HARNESS)],
            capture_output=True,
            text=True,
            cwd=str(HARNESS.parent),
            timeout=60,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        self.assertIn("serviceWorkerClick.harness: all assertions passed", proc.stdout)
