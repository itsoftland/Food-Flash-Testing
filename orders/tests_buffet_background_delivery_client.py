"""
Dine Flash Buffet background delivery: order-status poll + service-worker push / notification /
cache-first audio + in-memory tone and bell. Wiring and flavour-isolation checks, and the
Node harnesses:

  buffet/services/test/orderStatusPoll.harness.mjs
  buffet/services/test/buffetServiceWorker.harness.mjs
  buffet/services/test/buffetBackgroundAudio.harness.mjs (in-memory tone / bell; run by
  orders.tests_buffet_background_audio_client)

Run: venv/bin/python manage.py test orders.tests_buffet_background_delivery_client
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
TEST_DIR = STATIC_ROOT / "buffet/services/test"
POLL_SERVICE = STATIC_ROOT / "buffet/services/orderStatusPollService.js"
AUDIO_SERVICE = STATIC_ROOT / "buffet/services/buffetBackgroundAudioService.js"
SERVICE_WORKER = ORDERS_ROOT / "templates/orders/service-worker.js"


def _run_harness(name):
    return subprocess.run(
        [_resolve_node_executable(), str(TEST_DIR / name)],
        capture_output=True,
        text=True,
        cwd=str(TEST_DIR),
        timeout=300,
        check=False,
    )


class BuffetBackgroundDeliveryClientTests(unittest.TestCase):
    def test_poll_service_is_buffet_only_and_never_replays(self):
        poll = POLL_SERVICE.read_text(encoding="utf-8")
        self.assertIn('window.BASE.includes("/dine_flash_buffet/")', poll)
        self.assertIn("const LIVE_STATUS_URL = `${BASE}api/buffet-live-status/`;", poll)
        self.assertIn("const HIDDEN_INTERVAL_MS = 5000;", poll)
        self.assertIn("const VISIBLE_INTERVAL_MS = 15000;", poll)
        self.assertIn("const FRESH_CHANGE_SECONDS = 120;", poll)
        # Only status pushes: never manager messages, station summaries or pre-announcements.
        types = poll.split("const STATUS_PUSH_TYPES = new Set([", 1)[1].split("]);", 1)[0]
        for forbidden in ("buffet_manager", "buffet_utilities_status", "buffet_pre_announcement", "call"):
            self.assertNotIn(forbidden, types)
        for event in ("visibilitychange", "pageshow", "addEventListener(\"focus\"", "\"online\""):
            self.assertNotIn(event, poll)
        self.assertNotIn("check-status", poll)

    def test_scripts_wiring(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        self.assertIn('import("./buffet/services/orderStatusPollService.js?v=20261229_1")', scripts)
        self.assertIn("let BuffetOrderStatusPoll = null;\n    if (BuffetBackgroundAudio) {", scripts)
        self.assertIn("const BackgroundStatusPoll = DineBookingStatusPoll || BuffetOrderStatusPoll;", scripts)
        self.assertIn("try { BuffetOrderStatusPoll?.track(data); } catch (e) {", scripts)
        self.assertEqual(scripts.count("navigator.serviceWorker.addEventListener('message'"), 1)
        self.assertNotIn("CONSUME_CACHED_PUSH", scripts)

    def test_service_worker_changes_are_buffet_scoped(self):
        sw = SERVICE_WORKER.read_text(encoding="utf-8")
        self.assertIn('if (EXPECTED_PROJECT === "dine_flash_buffet") {\n    handleBuffetPush(event);\n    return;\n  }', sw)
        self.assertIn('if (normalizeProjectName(payload?.project) !== "dineflashbuffet") {', sw)
        self.assertIn("isClientUrl: isBuffetClientUrl,", sw)
        self.assertIn('push_status: type === "buffet_manager" ? "" : payload?.status,', sw)
        self.assertIn('dine_flash_buffet: { prefix: "dfb-static-audio-", cache: "dfb-static-audio-v1", scope: "/dine_flash_buffet/" },', sw)
        # The per-item notification identity is unchanged.
        self.assertIn("tag: `${token}:${itemId}`,", sw)
        self.assertNotIn("{{", sw)
        self.assertNotIn("{%", sw)

    def test_audio_uses_in_memory_tone_and_bell(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn("const STATIC_AUDIO_SRCS = [KEEPALIVE_SRC, BELL_SRC];", audio)
        self.assertIn("keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);", audio)
        self.assertNotIn("keepAliveAudio.src = KEEPALIVE_SRC;", audio)
        self.assertNotIn('.src.includes("keepalive_tone.wav")', audio)
        self.assertIn('{ src: staticSrc(BELL_SRC), label: "bell" }', audio)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_status_poll_harness_passes(self):
        proc = _run_harness("orderStatusPoll.harness.mjs")
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for base in ("/dine_flash_buffet/", "/dine_flash/", "/hospital_flash/", "/food_flash/"):
            self.assertIn(f"[{base}] ok", proc.stdout)
        self.assertIn("orderStatusPoll.harness: all assertions passed", proc.stdout)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_service_worker_harness_passes(self):
        proc = _run_harness("buffetServiceWorker.harness.mjs")
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for scope in ("[dine_flash_buffet]", "[/dine_flash/]", "[/hospital_flash/]", "[/food_flash/]", "[/airline_flash/]", "[/cms/]"):
            self.assertIn(f"{scope} ok", proc.stdout)
        self.assertIn("buffetServiceWorker.harness: all assertions passed", proc.stdout)
