"""
Dine Flash background delivery: booking-status poll + service-worker push / notification /
cache-first audio + in-memory tone and bell. Wiring and flavour-isolation checks, and the
Node harnesses:

  dineflash/services/test/bookingStatusPoll.harness.mjs
  dineflash/services/test/dineServiceWorker.harness.mjs
  dineflash/services/test/backgroundAudioKeepAlive.harness.mjs (in-memory tone / bell)

Run: venv/bin/python manage.py test orders.tests_dine_flash_background_delivery_client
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
TEST_DIR = STATIC_ROOT / "dineflash/services/test"
POLL_SERVICE = STATIC_ROOT / "dineflash/services/bookingStatusPollService.js"
AUDIO_SERVICE = STATIC_ROOT / "dineflash/services/backgroundAudioKeepAliveService.js"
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


class DineFlashBackgroundDeliveryClientTests(unittest.TestCase):
    def test_poll_service_is_dine_only_and_never_replays(self):
        poll = POLL_SERVICE.read_text(encoding="utf-8")
        self.assertIn('window.BASE.includes("/dine_flash/")', poll)
        self.assertIn('!window.BASE.includes("/dine_flash_buffet/")', poll)
        self.assertIn("const LIVE_STATUS_URL = `${BASE}api/dine-live-status/`;", poll)
        self.assertIn("const HIDDEN_INTERVAL_MS = 5000;", poll)
        self.assertIn("const VISIBLE_INTERVAL_MS = 15000;", poll)
        self.assertIn("const FRESH_CHANGE_SECONDS = 120;", poll)
        self.assertIn(
            'const ANNOUNCED_STATUSES = new Set(["allocated", "occupied", "booking_cancelled", "operation_closed"]);',
            poll,
        )
        # No wake recovery: nothing polls on visibility / focus / pageshow / online.
        for event in ("visibilitychange", "pageshow", "addEventListener(\"focus\"", "\"online\""):
            self.assertNotIn(event, poll)
        # Never the check-status endpoint (created → waiting, manager notification).
        self.assertNotIn("check-status", poll)

    def test_scripts_wiring(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        self.assertIn('import("./dineflash/services/bookingStatusPollService.js?v=20261230_1")', scripts)
        self.assertIn('backgroundAudioKeepAliveService.js?v=20270101_1"', scripts)
        self.assertIn("let DineBookingStatusPoll = null;\n    if (isDineFlashTableBookingSurface) {", scripts)
        self.assertEqual(scripts.count("navigator.serviceWorker.addEventListener('message'"), 1)
        self.assertIn("const BackgroundStatusPoll = DineBookingStatusPoll || BuffetOrderStatusPoll;", scripts)
        self.assertIn("BackgroundStatusPoll.consumePollDelivery(pushData)", scripts)
        self.assertIn("try { BackgroundStatusPoll.notePushStatus(pushData); } catch (_) {}", scripts)
        self.assertIn("try { DineBookingStatusPoll?.track(data, bookingId); } catch (e) {", scripts)
        self.assertIn("pageStatusOf: (bookingId) => DineFlashBackgroundAudioService.getBookingStatus(bookingId), // Dine Flash only", scripts)
        self.assertIn('delivery_source: diagPayload.delivery_source || "push",', scripts)
        # Duplicate check runs before the card / audio, after the flavour filters.
        dup = scripts.index("BackgroundStatusPoll.consumePollDelivery(pushData)")
        self.assertLess(scripts.index('dineFlashClientDiag("FILTERS_PASSED"'), dup)
        self.assertLess(dup, scripts.index("dineFlashLockedAlert = DineFlashBackgroundAudioService.onPushStatusUpdate(pushData);"))
        self.assertNotIn("CONSUME_CACHED_PUSH", scripts)

    def test_service_worker_changes_are_dine_scoped(self):
        sw = SERVICE_WORKER.read_text(encoding="utf-8")
        self.assertIn('if (EXPECTED_PROJECT === "dine_flash") {\n    handleDineFlashPush(event);\n    return;\n  }', sw)
        self.assertIn('if (normalizeProjectName(payload?.project) !== "dineflash") {', sw)
        self.assertIn("isClientUrl: isDineFlashTableBookingClientUrl,", sw)
        self.assertIn('const onScreen = flavourClients.some((c) => c.focused && c.visibilityState === "visible");', sw)
        for step in ("SW_PUSH_RECEIVED", "PAGE_MESSAGE_SENT", "NOTIFICATION_SHOWN"):
            self.assertIn(f'"{step}"', sw)
        self.assertIn('dine_flash: { prefix: "df-static-audio-", cache: "df-static-audio-v1", scope: "/dine_flash/" },', sw)
        cached_paths = sw.split("function flavourStaticAudioPaths() {", 1)[1].split("function precacheFlavourStaticAudio", 1)[0]
        self.assertNotIn("voice", cached_paths)
        self.assertEqual(cached_paths.count("static/orders/audio/"), 3)
        self.assertNotIn("CONSUME_CACHED_PUSH", sw)
        self.assertNotIn("__latest_push__", sw)
        self.assertNotIn("{{", sw)
        self.assertNotIn("{%", sw)

    def test_audio_uses_in_memory_tone_and_bell(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn("const STATIC_AUDIO_SRCS = [KEEPALIVE_SRC, BELL_SRC];", audio)
        self.assertIn("keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);", audio)
        self.assertNotIn("keepAliveAudio.src = KEEPALIVE_SRC;", audio)
        self.assertNotIn('.src.includes("keepalive_tone.wav")', audio)
        self.assertIn('{ src: staticSrc(BELL_SRC), label: "bell" }', audio)
        self.assertIn("getBookingStatus:", audio)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_status_poll_harness_passes(self):
        proc = _run_harness("bookingStatusPoll.harness.mjs")
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for base in ("/dine_flash/", "/dine_flash_buffet/", "/hospital_flash/", "/food_flash/"):
            self.assertIn(f"[{base}] ok", proc.stdout)
        self.assertIn("bookingStatusPoll.harness: all assertions passed", proc.stdout)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_service_worker_harness_passes(self):
        proc = _run_harness("dineServiceWorker.harness.mjs")
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for scope in ("[dine_flash]", "[/hospital_flash/]", "[/food_flash/]", "[/airline_flash/]", "[/cms/]"):
            self.assertIn(f"{scope} ok", proc.stdout)
        self.assertIn("dineServiceWorker.harness: all assertions passed", proc.stdout)
