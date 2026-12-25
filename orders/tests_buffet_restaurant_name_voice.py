"""Dine Flash Buffet restaurant-name voice: request-time synthesis, Windows fallback, cache and composition."""
import array
import io
import math
import re
import shutil
import tempfile
import threading
import time
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from django.test import SimpleTestCase, override_settings

from orders.buffet import restaurant_name_voice as rnv
from orders.buffet import voice_announcement as va
from orders.buffet import windows_speech_fallback as wsf
from orders.dine_flash import neerja_tts

RATE = 22050
VALUES = {"voice_enabled": True, "announce_restaurant_name": True, "voice_pronunciation_text": "central", "voice_interval_sec": 1}


def tone(n=RATE // 2, amp=8000, freq=220.0):
    return array.array("h", (int(amp * math.sin(2 * math.pi * freq * i / RATE)) for i in range(n)))


def vendor(vendor_id=800706, name="Central Main", alias=None):
    return SimpleNamespace(vendor_id=vendor_id, name=name, alias_name=alias, pk=1, admin_outlet_id=2)


def seconds(wav_bytes):
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        return wf.getnframes() / wf.getframerate()


def clip_seconds(name):
    with wave.open(str(va._clip_path(name)), "rb") as wf:
        return wf.getnframes() / wf.getframerate()


class _Base(SimpleTestCase):
    def setUp(self):
        self.media = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.media, ignore_errors=True)
        override = override_settings(MEDIA_ROOT=self.media)
        override.enable()
        self.addCleanup(override.disable)
        for registry in (rnv._clip_cache, rnv._vendor_locks):
            registry.clear()
        # The pipeline runs in-process: never spawn the background pool in these tests.
        patcher = mock.patch.object(rnv, "_get_executor", side_effect=AssertionError("no background pool in tests"))
        patcher.start()
        self.addCleanup(patcher.stop)

    def path_for(self, text="central.", vendor_id=800706):
        return rnv.clip_path(vendor_id, text)


class CachedClipTests(_Base):
    def test_cached_clip_is_reused_without_synthesis(self):
        path = self.path_for()
        neerja_tts.write_wav(path, tone())
        with mock.patch.object(neerja_tts, "synthesize_clip") as neural, mock.patch.object(wsf, "synthesize_clip") as win:
            first = rnv.ensure_clip(vendor(), VALUES)
            second = rnv.ensure_clip(vendor(), VALUES)
        self.assertEqual(first[:3], (1, 2, RATE))
        self.assertEqual(first, second)
        neural.assert_not_called()
        win.assert_not_called()

    def test_off_settings_never_synthesize(self):
        with mock.patch.object(neerja_tts, "synthesize_clip") as neural:
            self.assertIsNone(rnv.ensure_clip(vendor(), {**VALUES, "announce_restaurant_name": False}))
            self.assertIsNone(rnv.ensure_clip(vendor(), {**VALUES, "voice_enabled": False}))
            self.assertIsNone(rnv.ensure_clip(None, VALUES))
        neural.assert_not_called()


class SynthesisTests(_Base):
    def test_missing_cache_neerja_success_is_stored_and_reused(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone()) as neural, \
                mock.patch.object(wsf, "synthesize_clip") as win:
            clip = rnv.ensure_clip(vendor(), VALUES)
            again = rnv.ensure_clip(vendor(), VALUES)
        self.assertIsNotNone(clip)
        self.assertEqual(clip[:3], (1, 2, RATE))
        self.assertTrue(self.path_for().is_file())
        self.assertEqual(clip, again)
        self.assertEqual(neural.call_count, 1)
        self.assertEqual(neural.call_args.args[0], "central.")
        win.assert_not_called()

    def test_neerja_failure_uses_windows_fallback(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(wsf, "is_supported", return_value=True), \
                mock.patch.object(wsf, "synthesize_clip", return_value=tone()) as win:
            clip = rnv.ensure_clip(vendor(), VALUES)
        self.assertIsNotNone(clip)
        self.assertEqual(clip[:3], (1, 2, RATE))
        self.assertTrue(self.path_for().is_file())
        self.assertEqual(win.call_args.args[0], "central.")

    def test_both_engines_failing_drops_the_name_and_logs(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")) as neural, \
                mock.patch.object(wsf, "is_supported", return_value=True), \
                mock.patch.object(wsf, "synthesize_clip", side_effect=wsf.WindowsSpeechError("PowerShell exit 1: no voice")) as win:
            with self.assertLogs("orders.buffet.restaurant_name_voice", level="WARNING") as logs:
                self.assertIsNone(rnv.ensure_clip(vendor(), VALUES))
        text = "\n".join(logs.output)
        self.assertIn("Neerja synthesis failed", text)
        self.assertIn("Windows speech fallback failed | PowerShell exit 1: no voice", text)
        self.assertFalse(self.path_for().exists())
        self.assertEqual((neural.call_count, win.call_count), (1, 1))

    def test_a_failure_is_not_remembered_the_next_request_tries_again(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=[neerja_tts.SynthesisError("x"), tone()]) as neural, \
                mock.patch.object(wsf, "is_supported", return_value=False):
            self.assertIsNone(rnv.ensure_clip(vendor(), VALUES))
            self.assertIsNotNone(rnv.ensure_clip(vendor(), VALUES))
        self.assertEqual(neural.call_count, 2)

    def test_no_fallback_off_windows(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(wsf, "is_supported", return_value=False), \
                mock.patch.object(wsf, "synthesize_clip") as win:
            self.assertIsNone(rnv.ensure_clip(vendor(), VALUES))
        win.assert_not_called()

    def test_unexpected_write_error_is_contained(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone()), \
                mock.patch.object(neerja_tts, "write_wav", side_effect=PermissionError("read-only media")):
            with self.assertLogs("orders.buffet.restaurant_name_voice", level="WARNING") as logs:
                self.assertIsNone(rnv.ensure_clip(vendor(), VALUES))
        self.assertIn("PermissionError", "\n".join(logs.output))

    def test_bad_vendor_id_never_writes(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone()) as neural:
            self.assertIsNone(rnv.ensure_clip(vendor(vendor_id="../x"), VALUES))
        neural.assert_not_called()
        self.assertEqual(list(Path(self.media).rglob("*.wav")), [])

    def test_stale_clip_of_the_outlet_is_removed(self):
        stale = self.path_for("old name.")
        neerja_tts.write_wav(stale, tone())
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone()):
            rnv.ensure_clip(vendor(), VALUES)
        self.assertFalse(stale.exists())
        self.assertTrue(self.path_for().is_file())


class OutletTextTests(_Base):
    def test_text_priority_and_per_outlet_cache(self):
        texts = []

        def fake(text, timeout=None):
            texts.append(text)
            return tone()

        outlets = [
            (vendor(800706, name="Central Main", alias="Central Alias"), {**VALUES, "voice_pronunciation_text": "central"}),
            (vendor(800707, name="Beach Cafe", alias="Beach Alias"), {**VALUES, "voice_pronunciation_text": ""}),
            (vendor(800708, name="Hill Top", alias=None), {**VALUES, "voice_pronunciation_text": ""}),
        ]
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=fake):
            for outlet, values in outlets:
                self.assertIsNotNone(rnv.ensure_clip(outlet, values))
        self.assertEqual(texts, ["central.", "Beach Alias.", "Hill Top."])
        for outlet, text in zip((800706, 800707, 800708), texts):
            self.assertTrue(rnv.clip_path(outlet, text).is_file(), outlet)
        # one folder per public vendor id, under the Buffet cache root
        self.assertEqual(
            sorted(p.name for p in rnv.cache_root().iterdir()), ["800706", "800707", "800708"]
        )
        self.assertIn("dine_flash_buffet", str(rnv.cache_root()))


class ConcurrencyTests(_Base):
    def _run(self, count=8):
        results, errors = [], []

        def worker():
            try:
                results.append(rnv.ensure_clip(vendor(), VALUES))
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(count)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        self.assertEqual(errors, [])
        return results

    def test_concurrent_requests_synthesize_once(self):
        def slow(text, timeout=None):
            time.sleep(0.3)
            return tone()

        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=slow) as neural:
            results = self._run()
        self.assertEqual(neural.call_count, 1)
        self.assertEqual(len(results), 8)
        self.assertTrue(all(r is not None and r[:3] == (1, 2, RATE) for r in results))

    def test_concurrent_requests_share_one_failure(self):
        def slow_fail(text, timeout=None):
            time.sleep(0.2)
            raise neerja_tts.SynthesisError("offline")

        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=slow_fail) as neural, \
                mock.patch.object(wsf, "is_supported", return_value=False):
            results = self._run()
        self.assertEqual(neural.call_count, 1)
        self.assertEqual(results, [None] * 8)

    def test_different_outlets_do_not_block_each_other(self):
        started = threading.Event()
        release = threading.Event()

        def fake(text, timeout=None):
            if text == "central.":
                started.set()
                release.wait(5)
            return tone()

        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=fake):
            slow = threading.Thread(target=lambda: rnv.ensure_clip(vendor(), VALUES))
            slow.start()
            self.assertTrue(started.wait(5))
            other = rnv.ensure_clip(vendor(800707, name="Other"), {**VALUES, "voice_pronunciation_text": ""})
            release.set()
            slow.join(5)
        self.assertIsNotNone(other)


class AnnouncementCompositionTests(_Base):
    def _expected_with_name(self, plain_s, name_s):
        return plain_s - clip_seconds("is_ready_please_collect") + clip_seconds(va.NAME_JOIN_CLIP) + va.BEFORE_NAME_MS / 1000 + name_s

    def test_generated_clip_is_in_the_order_ready_announcement(self):
        name = tone(RATE)  # 1.0 s
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=name):
            clip = rnv.ensure_clip(vendor(), VALUES)
        plain = va.build_announcement_wav("12", "order_ready", 1000)
        with_name = va.build_announcement_wav("12", "order_ready", 1000, restaurant_name_clip=clip)
        self.assertNotEqual(plain, with_name)
        self.assertAlmostEqual(seconds(with_name), self._expected_with_name(seconds(plain), 1.0), places=2)
        # The name clip's samples are in the output, after the "is ready at" phrase.
        with wave.open(io.BytesIO(with_name), "rb") as wf:
            self.assertEqual((wf.getnchannels(), wf.getsampwidth(), wf.getframerate()), (1, 2, RATE))
            self.assertIn(clip[3][: 2 * 2000], wf.readframes(wf.getnframes()))

    def test_other_kinds_and_voice_off_never_get_the_name(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone()):
            clip = rnv.ensure_clip(vendor(), VALUES)
        for kind in ("delivered", "cancelled", "manager_message", "item_delivered", "item_cancelled"):
            self.assertEqual(
                va.build_announcement_wav("12", kind, 0, restaurant_name_clip=clip), va.build_announcement_wav("12", kind, 0), kind
            )
        self.assertEqual(
            va.build_announcement_wav("12", "order_ready", 0, voice_enabled=False, restaurant_name_clip=clip),
            va.build_announcement_wav("12", "order_ready", 0, voice_enabled=False),
        )

    def test_failure_keeps_todays_announcement(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("x")), \
                mock.patch.object(wsf, "is_supported", return_value=False):
            clip = rnv.ensure_clip(vendor(), VALUES)
        self.assertIsNone(clip)
        self.assertEqual(
            va.build_announcement_wav("12", "order_ready", 1000, restaurant_name_clip=clip),
            va.build_announcement_wav("12", "order_ready", 1000),
        )

    def test_endpoint_synthesizes_on_first_request_and_reuses_the_file(self):
        resolved = {"source": "outlet", "version": "v1", "settings": {**VALUES, "voice_interval_sec": 1}}
        fake_vendor = vendor()
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = fake_vendor
        url = "/dine_flash_buffet/api/buffet-voice-audio/"
        params = {"token_no": "12", "kind": "order_ready", "vendor_id": "800706"}
        with override_settings(PROJECT_NAME="dine_flash_buffet"), \
                mock.patch("vendors.models.Vendor.objects", vendor_qs), \
                mock.patch("orders.dine_flash.calling_settings.resolve_for_vendor", return_value=resolved), \
                mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(RATE)) as neural:
            first = self.client.get(url, params)
            second = self.client.get(url, params)
            baseline = self.client.get(url, {"token_no": "12", "kind": "order_ready", "tail_ms": "1000"})
        self.assertEqual((first.status_code, second.status_code, baseline.status_code), (200, 200, 200))
        self.assertEqual(neural.call_count, 1)
        self.assertEqual(first.content, second.content)
        self.assertAlmostEqual(seconds(first.content), self._expected_with_name(seconds(baseline.content), 1.0), places=2)

    def test_endpoint_without_clip_still_returns_the_plain_announcement(self):
        resolved = {"source": "outlet", "version": "v1", "settings": {**VALUES, "voice_interval_sec": 1}}
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = vendor()
        url = "/dine_flash_buffet/api/buffet-voice-audio/"
        with override_settings(PROJECT_NAME="dine_flash_buffet"), \
                mock.patch("vendors.models.Vendor.objects", vendor_qs), \
                mock.patch("orders.dine_flash.calling_settings.resolve_for_vendor", return_value=resolved), \
                mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("x")), \
                mock.patch.object(wsf, "is_supported", return_value=False):
            res = self.client.get(url, {"token_no": "12", "kind": "order_ready", "vendor_id": "800706"})
            plain = self.client.get(url, {"token_no": "12", "kind": "order_ready", "tail_ms": "1000"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.content, plain.content)


class WindowsFallbackTests(SimpleTestCase):
    @staticmethod
    def _write_raw(path, rate=16000, channels=1, n=8000):
        with wave.open(path, "wb") as wf:
            wf.setnchannels(channels)
            wf.setsampwidth(2)
            wf.setframerate(rate)
            wf.writeframes(array.array("h", tone(n * channels, freq=300)).tobytes())

    def _fake_run(self, fail_first=False, scripts=None):
        calls = {"n": 0}

        def run(cmd, check, timeout, **kwargs):
            calls["n"] += 1
            script = cmd[-1]
            self.assertIs(kwargs["stdin"], wsf.subprocess.DEVNULL)
            self.assertIs(kwargs["stdout"], wsf.subprocess.DEVNULL)
            self.assertIs(kwargs["stderr"], wsf.subprocess.PIPE)
            if scripts is not None:
                scripts.append((script, timeout))
            if fail_first and calls["n"] == 1:
                raise RuntimeError("Heera unavailable")
            path = re.search(r"(?:WriteAllBytes|SetOutputToWaveFile)\('([^']+)'", script).group(1)
            self._write_raw(path)

        return run

    def test_not_supported_off_windows(self):
        with mock.patch.object(wsf.sys, "platform", "linux"):
            self.assertFalse(wsf.is_supported())
            with self.assertRaises(wsf.WindowsSpeechError):
                wsf.synthesize_clip("central.")

    def test_heera_result_is_resampled_to_the_buffet_format(self):
        scripts = []
        with mock.patch.object(wsf.sys, "platform", "win32"), mock.patch.object(wsf.subprocess, "run", self._fake_run(scripts=scripts)):
            samples = wsf.synthesize_clip("R&B <Cafe>.")
        self.assertEqual(len(scripts), 1)
        script, timeout = scripts[0]
        self.assertIn("*Heera*", script)
        self.assertIn("R&amp;B &lt;Cafe&gt;.", script)  # SSML-escaped
        self.assertEqual(timeout, wsf.WINDOWS_TIMEOUT_S)
        self.assertGreaterEqual(len(samples), neerja_tts.FRAME * 5)
        self.assertAlmostEqual(len(samples), 8000 * RATE / 16000, delta=600)  # 16 kHz source resampled to 22.05 kHz
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "n.wav"
            neerja_tts.write_wav(out, samples)
            with wave.open(str(out), "rb") as wf:
                self.assertEqual((wf.getnchannels(), wf.getsampwidth(), wf.getframerate()), (1, 2, RATE))

    def test_one_powershell_attempt_only_like_food_flash(self):
        scripts = []
        with mock.patch.object(wsf.sys, "platform", "win32"), \
                mock.patch.object(wsf.subprocess, "run", self._fake_run(fail_first=True, scripts=scripts)):
            with self.assertRaises(wsf.WindowsSpeechError) as ctx:
                wsf.synthesize_clip("central.")
        self.assertEqual(len(scripts), 1)  # no second Windows voice
        self.assertIn("RuntimeError: Heera unavailable", str(ctx.exception))

    def test_stereo_output_is_reduced_to_mono(self):
        def run(cmd, check, timeout, **kwargs):
            path = re.search(r"WriteAllBytes\('([^']+)'", cmd[-1]).group(1)
            self._write_raw(path, rate=22050, channels=2, n=11025)

        with mock.patch.object(wsf.sys, "platform", "win32"), mock.patch.object(wsf.subprocess, "run", run):
            samples = wsf.synthesize_clip("central.")
        self.assertGreaterEqual(len(samples), neerja_tts.FRAME * 5)

    def test_failure_raises_and_leaves_no_temp_file(self):
        created = []
        real = tempfile.NamedTemporaryFile

        def tracking(*args, **kwargs):
            handle = real(*args, **kwargs)
            created.append(handle.name)
            return handle

        with mock.patch.object(wsf.sys, "platform", "win32"), \
                mock.patch.object(wsf.tempfile, "NamedTemporaryFile", tracking), \
                mock.patch.object(wsf.subprocess, "run", side_effect=wsf.subprocess.TimeoutExpired("powershell", 12)):
            with self.assertRaises(wsf.WindowsSpeechError) as ctx:
                wsf.synthesize_clip("central.")
        self.assertIn("timed out after 12s", str(ctx.exception))
        self.assertEqual(len(created), 1)
        self.assertFalse(Path(created[0]).exists())

    def test_powershell_errors_are_diagnosable(self):
        def run(cmd, check, timeout, **kwargs):
            raise wsf.subprocess.CalledProcessError(
                1, cmd, stderr="Exception calling AsTask: voice \u00e9 not found\r\n  at line 1".encode("utf-8")
            )

        with mock.patch.object(wsf.sys, "platform", "win32"), mock.patch.object(wsf.subprocess, "run", run):
            with self.assertRaises(wsf.WindowsSpeechError) as ctx:
                wsf.synthesize_clip("central.")
        message = str(ctx.exception)
        self.assertEqual(message, "PowerShell exit 1: Exception calling AsTask: voice ? not found at line 1")
        message.encode("ascii")  # safe for cp1252 log handlers

    def test_timeout_missing_powershell_and_bad_output_are_named(self):
        for error, expected in (
            (wsf.subprocess.TimeoutExpired("powershell", 12, stderr=b"slow"), "timed out after 12s: slow"),
            (FileNotFoundError("powershell"), "powershell executable not found"),
        ):
            with mock.patch.object(wsf.sys, "platform", "win32"), mock.patch.object(wsf.subprocess, "run", side_effect=error):
                with self.assertRaises(wsf.WindowsSpeechError) as ctx:
                    wsf.synthesize_clip("central.")
            self.assertIn(expected, str(ctx.exception))

        def empty_wav(cmd, check, timeout, **kwargs):
            path = re.search(r"WriteAllBytes\('([^']+)'", cmd[-1]).group(1)
            self._write_raw(path, n=100)

        with mock.patch.object(wsf.sys, "platform", "win32"), mock.patch.object(wsf.subprocess, "run", empty_wav):
            with self.assertRaises(wsf.WindowsSpeechError) as ctx:
                wsf.synthesize_clip("central.")
        self.assertIn("too short", str(ctx.exception))


class SavedSettingsSurviveNameErrorTests(SimpleTestCase):
    def test_name_error_keeps_the_saved_gap_and_voice_setting(self):
        resolved = {"source": "outlet", "version": "v1", "settings": {**VALUES, "voice_interval_sec": 4, "voice_enabled": True}}
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = vendor()
        with mock.patch("vendors.models.Vendor.objects", vendor_qs), \
                mock.patch("orders.dine_flash.calling_settings.resolve_for_vendor", return_value=resolved), \
                mock.patch.object(rnv, "ensure_clip", side_effect=PermissionError("media is read-only")):
            with self.assertLogs("orders.buffet.voice_announcement", level="ERROR") as logs:
                tail_ms, voice_enabled, name_clip = va._outlet_voice_options("800706", 900, "order_ready")
        self.assertEqual((tail_ms, voice_enabled, name_clip), (4000, True, None))
        self.assertIn("restaurant name audio unavailable", logs.output[0])


class ReadyOnlyNameTests(_Base):
    """Only order_ready generates, reads or waits for the name clip; every other kind never touches it."""

    url = "/dine_flash_buffet/api/buffet-voice-audio/"
    OTHER_KINDS = tuple(k for k in va.ANNOUNCEMENT_KINDS if k != "order_ready")

    def _endpoint(self, kind, **extra):
        resolved = {"source": "outlet", "version": "v1", "settings": {**VALUES, "voice_interval_sec": 1}}
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = vendor()
        with override_settings(PROJECT_NAME="dine_flash_buffet"), \
                mock.patch("vendors.models.Vendor.objects", vendor_qs), \
                mock.patch("orders.dine_flash.calling_settings.resolve_for_vendor", return_value=resolved):
            return self.client.get(self.url, {"token_no": "12", "kind": kind, "vendor_id": "800706", **extra})

    def test_name_kind_is_order_ready(self):
        self.assertEqual(va.NAME_KIND, "order_ready")
        self.assertEqual(va.announcement_sequence("12", va.NAME_KIND, with_restaurant_name=True)[-1], va.RESTAURANT_NAME)

    def test_ready_generates_then_reuses_the_clip(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(RATE)) as neural:
            first = self._endpoint("order_ready")
            second = self._endpoint("order_ready")
        self.assertEqual((first.status_code, second.status_code), (200, 200))
        self.assertEqual(neural.call_count, 1)
        self.assertTrue(self.path_for().is_file())
        self.assertEqual(first.content, second.content)

    def test_other_kinds_never_generate_or_read_the_name(self):
        with mock.patch.object(neerja_tts, "synthesize_clip") as neural, \
                mock.patch.object(wsf, "synthesize_clip") as win, \
                mock.patch.object(rnv, "ensure_clip") as ensure, \
                mock.patch.object(rnv, "cached_clip") as cached, \
                mock.patch.object(rnv, "schedule") as schedule:
            for kind in self.OTHER_KINDS:
                res = self._endpoint(kind)
                self.assertEqual(res.status_code, 200, kind)
        for call in (neural, win, ensure, cached, schedule):
            call.assert_not_called()
        self.assertEqual(list(Path(self.media).rglob("*")), [])

    def test_other_kinds_do_not_wait_for_a_running_synthesis(self):
        lock = rnv._vendor_lock("800706")
        self.assertTrue(lock.acquire(blocking=False))  # an order_ready synthesis is "running" for this outlet
        try:
            results = {}

            def worker(kind):
                results[kind] = self._endpoint(kind).status_code

            threads = [threading.Thread(target=worker, args=(kind,)) for kind in self.OTHER_KINDS]
            for t in threads:
                t.start()
            for t in threads:
                t.join(3)
            self.assertFalse(any(t.is_alive() for t in threads), "a non-ready request is waiting for the name lock")
            self.assertEqual(results, {kind: 200 for kind in self.OTHER_KINDS})
        finally:
            lock.release()

    def test_other_kinds_keep_the_saved_gap_and_voice_setting(self):
        resolved = {"source": "outlet", "version": "v1", "settings": {**VALUES, "voice_interval_sec": 4, "voice_enabled": False}}
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = vendor()
        with mock.patch("vendors.models.Vendor.objects", vendor_qs), \
                mock.patch("orders.dine_flash.calling_settings.resolve_for_vendor", return_value=resolved):
            for kind in self.OTHER_KINDS:
                self.assertEqual(va._outlet_voice_options("800706", 900, kind), (4000, False, None), kind)
