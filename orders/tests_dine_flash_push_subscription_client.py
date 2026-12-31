"""
Dine Flash web push subscription (client): service-worker readiness and the page-load resume.

  A. services/pushSubscriptionService.js ensureServiceWorkerReady — Dine Flash registers the
     service worker when none exists (scripts.js URL / scope) and waits for `ready` only;
     other flavours keep the controller wait. Node harness:
       dineflash/services/test/pushSubscriptionReadiness.harness.mjs
  B. scripts.js resumePushSubscriptionIfNeeded — Dine Flash table booking resumes with the
     numeric booking id (save-subscription links Order.id), never the booking number, and
     skips when there is none; other flavours unchanged.

Run: venv/bin/python -m unittest orders.tests_dine_flash_push_subscription_client
"""
import json
import os
import re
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
TEST_DIR = STATIC_ROOT / "dineflash/services/test"
PUSH_SERVICE = STATIC_ROOT / "services/pushSubscriptionService.js"
HEALTH_SERVICE = STATIC_ROOT / "services/pushHealthMonitorService.js"
SCRIPTS = STATIC_ROOT / "scripts.js"


def _resume_token_snippet(scripts: str) -> str:
    """The token selection inside resumePushSubscriptionIfNeeded (up to its `if (!token)`)."""
    start = scripts.index("async function resumePushSubscriptionIfNeeded()")
    body = scripts[start:]
    first = body.index("const dineFlashResumeBookingId")
    last = body.index("if (!token) {", first)
    return body[first:last]


@unittest.skipUnless(_resolve_node_executable(), "node not available")
class DineFlashPushSubscriptionClientTests(unittest.TestCase):
    def test_readiness_harness(self):
        proc = subprocess.run(
            [_resolve_node_executable(), str(TEST_DIR / "pushSubscriptionReadiness.harness.mjs")],
            capture_output=True,
            text=True,
            cwd=str(TEST_DIR),
            timeout=300,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("pushSubscriptionReadiness.harness: all assertions passed", proc.stdout)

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

    def test_readiness_is_dine_flash_only(self):
        push = PUSH_SERVICE.read_text(encoding="utf-8")
        self.assertIn(
            "const registration = await ensureServiceWorkerReady(\n"
            "                5000,\n"
            "                isDineFlash,\n"
            "                isDineFlash || isDineFlashBuffetSurface(),\n"
            "            );",
            push,
        )
        self.assertIn(
            "async function ensureServiceWorkerReady(timeout = 5000, isDineFlash = false, readyOnly = isDineFlash) {",
            push,
        )
        self.assertIn("await navigator.serviceWorker.getRegistration(base);", push)
        self.assertIn("await navigator.serviceWorker.register(`${base}service-worker.js`, { scope: base });", push)
        # Other flavours keep the controller wait.
        self.assertIn("workerReady = Promise.all([registrationReady, controllerReady]).then(([reg]) => reg);", push)
        # Dine Flash: the lookup, the register and `ready` all run inside the timed race.
        self.assertIn("workerReady = (async () => {", push)
        self.assertIn(
            "workerReady,\n            new Promise((_, reject) => setTimeout(() => reject(new Error(\"SW ready timeout\")), timeout))",
            push,
        )
        self.assertLess(
            push.index("workerReady = (async () => {"),
            push.index("const registration = await Promise.race(["),
        )
        # Same URL / scope as the page registration in scripts.js.
        scripts = SCRIPTS.read_text(encoding="utf-8")
        self.assertIn("navigator.serviceWorker.register(`${base}service-worker.js`, { scope: base })", scripts)
        self.assertIn("const base = window.BASE || '/caller_on/';", scripts)

    def test_module_versions_are_consistent(self):
        scripts = SCRIPTS.read_text(encoding="utf-8")
        health = HEALTH_SERVICE.read_text(encoding="utf-8")
        self.assertIn('from "./services/pushSubscriptionService.js?v=20261231_1";', scripts)
        self.assertIn('from "./services/pushHealthMonitorService.js?v=20261231_1";', scripts)
        self.assertIn('from "./pushSubscriptionService.js?v=20261231_1";', health)

    def test_resume_uses_booking_id_on_dine_flash_only(self):
        snippet = _resume_token_snippet(SCRIPTS.read_text(encoding="utf-8"))
        cases = [
            # (dine table booking, bookingIdfromQR, tokenFromQR, stored token) -> expected token
            (True, "913", "VIP-1", "VIP-1", "913"),
            (True, 914, "VIP-2", None, "914"),
            (True, " 913 ", "VIP-1", None, "913"),
            (True, None, "VIP-1", "VIP-1", ""),   # no booking id: skip (never the booking number)
            (True, "VIP-1", "VIP-1", None, ""),   # non-numeric id: skip
            (True, None, None, "VIP-1", ""),      # stored token is the booking number: skip
            (False, "913", "638", "500", "638"),  # other flavours: tokenFromQR, unchanged
            (False, None, None, "500", "500"),    # other flavours: stored token, unchanged
            (False, None, None, None, None),
        ]
        script = (
            "const cases = JSON.parse(process.argv[1]);\n"
            "const out = [];\n"
            "for (const [isDineFlashTableBookingSurface, bookingIdfromQR, tokenFromQR, stored] of cases) {\n"
            "  const AppUtils = { getToken: async () => stored };\n"
            "  const token = await (async () => {\n"
            f"{snippet}\n"
            "    return token;\n"
            "  })();\n"
            "  out.push(token ?? null);\n"
            "}\n"
            "console.log(JSON.stringify(out));\n"
        )
        proc = subprocess.run(
            [_resolve_node_executable(), "--input-type=module", "-e", script,
             json.dumps([c[:4] for c in cases])],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout), [c[4] for c in cases])

    def test_other_subscribe_call_sites_unchanged(self):
        scripts = SCRIPTS.read_text(encoding="utf-8")
        # Initial subscription (QR redirect), booking-status fetch and readiness-bar grant.
        self.assertIn("await PushSubscriptionService.subscribe(bookingIdfromQR, vendorId);", scripts)
        self.assertIn("await PushSubscriptionService.subscribe(bookingId, data.vendor_id);", scripts)
        self.assertIn("PushHealthMonitorService.startMonitor(bookingId, data.vendor_id);", scripts)
        self.assertTrue(re.search(
            r"const bookingId = getActiveDineBookingId\(\);\s+const vendorId = await AppUtils\.getActiveVendor\(\);\s+"
            r"if \(bookingId && vendorId\) \{\s+await PushSubscriptionService\.subscribe\(bookingId, vendorId\);",
            scripts,
        ), "Dine Flash readiness-bar grant still subscribes with the booking id")
        # The resume call itself still subscribes with the selected token.
        self.assertIn("await PushSubscriptionService.subscribe(token, activeVendor);", scripts)
        self.assertTrue(re.search(r'reason: "missing booking id"', scripts))


if __name__ == "__main__":
    unittest.main()
