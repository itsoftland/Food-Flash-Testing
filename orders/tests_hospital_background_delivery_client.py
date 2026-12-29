"""
Hospital Flash background delivery: status poll + service-worker push / notification /
cache-first audio. Wiring and flavour-isolation checks, and the two Node harnesses:

  hospital/services/test/hospitalStatusPoll.harness.mjs
  hospital/services/test/hospitalServiceWorker.harness.mjs

Run: venv/bin/python manage.py test orders.tests_hospital_background_delivery_client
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
TEST_DIR = STATIC_ROOT / "hospital/services/test"
POLL_SERVICE = STATIC_ROOT / "hospital/services/hospitalStatusPollService.js"
AUDIO_SERVICE = STATIC_ROOT / "hospital/services/hospitalBackgroundAudioService.js"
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


class HospitalBackgroundDeliveryClientTests(unittest.TestCase):
    def test_poll_service_is_hospital_only_and_never_replays(self):
        poll = POLL_SERVICE.read_text(encoding="utf-8")
        self.assertIn('window.BASE.includes("/hospital_flash/")', poll)
        self.assertIn("const LIVE_STATUS_URL = `${BASE}api/hospital-live-status/`;", poll)
        self.assertIn("const FRESH_CHANGE_SECONDS = 120;", poll)
        self.assertIn('const ANNOUNCED_STATUSES = new Set(["called", "completed", "cancelled"]);', poll)
        # No wake recovery: nothing polls on visibility / focus / pageshow / online.
        for event in ("visibilitychange", "pageshow", "addEventListener(\"focus\"", "\"online\""):
            self.assertNotIn(event, poll)
        # Never the check-status endpoint (it notifies the managers).
        self.assertNotIn("check-status", poll)

    def test_scripts_wiring(self):
        scripts = (STATIC_ROOT / "scripts.js").read_text(encoding="utf-8")
        self.assertIn('import("./hospital/services/hospitalStatusPollService.js?v=20261228_1")', scripts)
        self.assertIn("let HospitalStatusPoll = null;\n    if (HospitalBackgroundAudio) {", scripts)
        self.assertIn("const handleServiceWorkerMessage = async (event) => {", scripts)
        self.assertIn("navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);", scripts)
        self.assertEqual(scripts.count("navigator.serviceWorker.addEventListener('message'"), 1)
        self.assertIn("try { HospitalStatusPoll?.notePushStatus(pushData); } catch (_) {}", scripts)
        self.assertIn("try { HospitalStatusPoll?.track(data); } catch (e) {", scripts)
        self.assertIn('hospitalFlashClientDiag("PAGE_MESSAGE_RECEIVED", {', scripts)
        # Wake recovery / cached-push replay deliberately not introduced.
        self.assertNotIn("CONSUME_CACHED_PUSH", scripts)

    def test_service_worker_changes_are_hospital_scoped(self):
        sw = SERVICE_WORKER.read_text(encoding="utf-8")
        self.assertIn('if (EXPECTED_PROJECT === "hospital_flash") {\n    handleHospitalPush(event);\n    return;\n  }', sw)
        self.assertIn('if (EXPECTED_PROJECT === "hospital_flash") {\n  self.addEventListener("fetch", (event) => {', sw)
        # One fetch handler per flavour block (Hospital above; the Dine Flash / Buffet one, see
        # orders.tests_dine_flash_background_delivery_client); each is flavour-gated.
        self.assertEqual(sw.count('self.addEventListener("fetch"'), 2)
        self.assertIn('if (FLAVOUR_STATIC_AUDIO) {\n  self.addEventListener("fetch", (event) => {', sw)
        self.assertIn('const onScreen = hospitalClients.some((c) => c.focused && c.visibilityState === "visible");', sw)
        for step in ("SW_PUSH_RECEIVED", "PAGE_MESSAGE_SENT", "NOTIFICATION_SHOWN"):
            self.assertIn(f'hospitalFlashClientDiag("{step}"', sw)
        # Only the tone and bells are cached; voice recordings never are (they follow the voice
        # settings). The harness also checks a voice request is not intercepted.
        cached_paths = sw.split("function hospitalStaticAudioPaths() {", 1)[1].split("function precacheHospitalStaticAudio", 1)[0]
        self.assertNotIn("voice", cached_paths)
        self.assertEqual(cached_paths.count("static/orders/audio/"), 3)
        # No cached-push replay.
        self.assertNotIn("CONSUME_CACHED_PUSH", sw)
        self.assertNotIn("__latest_push__", sw)
        # Rendered as a Django template: no template syntax inside.
        self.assertNotIn("{{", sw)
        self.assertNotIn("{%", sw)

    def test_audio_uses_in_memory_tone_and_bell(self):
        audio = AUDIO_SERVICE.read_text(encoding="utf-8")
        self.assertIn("const STATIC_AUDIO_SRCS = [KEEPALIVE_SRC, BELL_SRC];", audio)
        self.assertIn("keepAliveAudio.src = staticSrc(KEEPALIVE_SRC);", audio)
        self.assertNotIn("keepAliveAudio.src = KEEPALIVE_SRC;", audio)
        self.assertIn('diag(played ? "AUDIO_PLAY_STARTED" : "AUDIO_PLAY_FAILED", {', audio)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_status_poll_harness_passes(self):
        proc = _run_harness("hospitalStatusPoll.harness.mjs")
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for base in ("/hospital_flash/", "/dine_flash/", "/dine_flash_buffet/", "/food_flash/"):
            self.assertIn(f"[{base}] ok", proc.stdout)
        self.assertIn("hospitalStatusPoll.harness: all assertions passed", proc.stdout)

    @unittest.skipUnless(_resolve_node_executable(), "Node.js executable not found")
    def test_service_worker_harness_passes(self):
        proc = _run_harness("hospitalServiceWorker.harness.mjs")
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        for scope in ("[hospital_flash]", "[/food_flash/]", "[/cms/]"):
            self.assertIn(f"{scope} ok", proc.stdout)
        self.assertIn("hospitalServiceWorker.harness: all assertions passed", proc.stdout)
