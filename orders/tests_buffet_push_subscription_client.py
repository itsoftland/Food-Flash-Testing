"""
Dine Flash Buffet web push subscription (client).

  1. services/pushSubscriptionService.js ensureServiceWorkerReady — Buffet, like Dine Flash,
     registers the service worker when none exists (scripts.js URL / scope) and waits for
     `ready` only, all inside the existing 5 s timeout. Hospital / Food Flash keep the
     controller wait. Node harness: dineflash/services/test/pushSubscriptionReadiness.harness.mjs
  2. services/permissionService.js handleAgree quick path — on Buffet, a permission granted
     after the 2.5 s wait still runs the deferred callback (post-permission subscribe), once.
     Node harness: buffet/services/test/permissionLateGrant.harness.mjs

Run: venv/bin/python -m unittest orders.tests_buffet_push_subscription_client
"""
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
PUSH_SERVICE = STATIC_ROOT / "services/pushSubscriptionService.js"
PERMISSION_SERVICE = STATIC_ROOT / "services/permissionService.js"
HEALTH_SERVICE = STATIC_ROOT / "services/pushHealthMonitorService.js"
SCRIPTS = STATIC_ROOT / "scripts.js"


def _run_harness(path: Path):
    return subprocess.run(
        [_resolve_node_executable(), str(path)],
        capture_output=True,
        text=True,
        cwd=str(path.parent),
        timeout=300,
        check=False,
    )


@unittest.skipUnless(_resolve_node_executable(), "node not available")
class BuffetPushSubscriptionClientTests(unittest.TestCase):
    def test_readiness_harness(self):
        proc = _run_harness(STATIC_ROOT / "dineflash/services/test/pushSubscriptionReadiness.harness.mjs")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        for scenario in (
            "buffet_no_registration",
            "buffet_existing_registration",
            "buffet_ready_timeout",
            "buffet_slow_registration",
            "buffet_slow_lookup",
            "buffet_registration_error",
            "hospital_unchanged",
            "food_unchanged",
        ):
            self.assertIn(f"[{scenario}] ok", proc.stdout)

    def test_handle_token_readiness_harness(self):
        """handleToken() Step 1: Dine Flash / Buffet wait at most 10 s, then subscribe(); finally clears flags."""
        harness = Path(__file__).resolve().parent / "static/orders/js/dineflash/services/test/handleTokenReadiness.harness.mjs"
        proc = subprocess.run(
            [_resolve_node_executable(), str(harness)],
            capture_output=True,
            text=True,
            cwd=str(harness.parent),
            timeout=300,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("handleTokenReadiness.harness: all assertions passed", proc.stdout)

    def test_late_grant_harness(self):
        proc = _run_harness(STATIC_ROOT / "buffet/services/test/permissionLateGrant.harness.mjs")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("permissionLateGrant.harness: all assertions passed", proc.stdout)

    def test_readiness_scope(self):
        push = PUSH_SERVICE.read_text(encoding="utf-8")
        self.assertIn('window.BASE?.includes("/dine_flash_buffet/") ||', push)
        self.assertIn("isDineFlash || isDineFlashBuffetSurface(),", push)
        self.assertIn("if (readyOnly) {", push)

    def test_late_grant_scope(self):
        permission = PERMISSION_SERVICE.read_text(encoding="utf-8")
        self.assertIn('=== "dine_flash_buffet" ||', permission)
        self.assertIn('String(window.BASE || "").includes("/dine_flash_buffet/");', permission)
        self.assertIn(
            "if (!granted && isDineFlashBuffetPage()) {\n"
            "                        runDeferredCallbackOnLateGrant(permissionPromise);",
            permission,
        )
        # Taken and cleared before it runs: at most once.
        self.assertIn("const callback = deferredCallback;", permission)
        self.assertLess(
            permission.index("deferredCallback = null;\n                AppUtils.showToast"),
            permission.index("await callback();"),
        )
        # Buffet home uses the quick path that carries this fix.
        scripts = SCRIPTS.read_text(encoding="utf-8")
        self.assertIn(
            "if (isDineFlashBuffetSurface) {\n        PermissionService.init({ dineFlashFastPermissionUX: true });",
            scripts,
        )

    def test_module_versions(self):
        scripts = SCRIPTS.read_text(encoding="utf-8")
        health = HEALTH_SERVICE.read_text(encoding="utf-8")
        self.assertIn('from "./services/permissionService.js?v=20261231_1";', scripts)
        self.assertIn('from "./services/pushSubscriptionService.js?v=20261231_1";', scripts)
        self.assertIn('from "./services/pushHealthMonitorService.js?v=20261231_1";', scripts)
        self.assertIn('from "./pushSubscriptionService.js?v=20261231_1";', health)


if __name__ == "__main__":
    unittest.main()
