"""Dine Flash restaurant-name voice: Neerja pipeline, cache, fallback and announcement wiring."""
import array
import io
import math
import os
import struct
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from unittest import mock

from django.test import RequestFactory, SimpleTestCase, TestCase, override_settings

from orders.dine_flash import calling_settings as store
from orders.dine_flash import neerja_tts
from orders.dine_flash import restaurant_name_voice as rnv
from orders.dine_flash import voice_announcement as va
from orders.tests_dine_flash_calling_settings import make_company
from orders.tests_dine_flash_voice_announcement import _runs, _write_clip

RATE = 22050


def tone(n, amp, freq=220.0):
    return array.array("h", (int(amp * math.sin(2 * math.pi * freq * i / RATE)) for i in range(n)))


class NeerjaPipelineTests(SimpleTestCase):
    def test_voice_and_rate_match_the_recorded_clips(self):
        self.assertEqual((neerja_tts.VOICE, neerja_tts.RATE, neerja_tts.SAMPLE_RATE), ("en-IN-NeerjaNeural", "-6%", 22050))

    def test_trim_keeps_short_lead_and_tail(self):
        silence = array.array("h", [0] * (neerja_tts.FRAME * 20))
        voiced = tone(neerja_tts.FRAME * 10, 8000)
        out = neerja_tts.trim(silence + voiced + silence)
        expected = (10 + neerja_tts.LEAD_FRAMES + neerja_tts.TAIL_FRAMES) * neerja_tts.FRAME
        self.assertEqual(len(out), expected)
        self.assertEqual(neerja_tts.trim(array.array("h", [0] * 5000)), array.array("h"))

    def test_normalize_hits_target_level_without_clipping(self):
        for amp in (500, 3000, 30000):
            with self.subTest(amp=amp):
                out = neerja_tts.normalize(tone(RATE // 2, amp))
                rms = math.sqrt(sum(s * s for s in out) / len(out))
                if amp >= 500 * 3:  # quiet input is limited by MAX_GAIN
                    self.assertAlmostEqual(rms, neerja_tts.TARGET_RMS, delta=neerja_tts.TARGET_RMS * 0.03)
                self.assertLessEqual(max(abs(s) for s in out), int(neerja_tts.LIMIT_CEILING))

    def test_failures_become_synthesis_errors(self):
        for exc in (TimeoutError(), OSError("network down"), RuntimeError("boom")):
            with self.subTest(exc=exc), mock.patch.object(neerja_tts, "_fetch_mp3", side_effect=exc):
                with self.assertRaises(neerja_tts.SynthesisError):
                    neerja_tts.synthesize_clip("Vaiga's.")
        with mock.patch.object(neerja_tts, "_fetch_mp3", return_value=b"x"):
            with self.assertRaises(neerja_tts.SynthesisError):
                neerja_tts.synthesize_clip("Vaiga's.")
        with self.assertRaises(neerja_tts.SynthesisError):
            neerja_tts.synthesize_clip("   ")

    def test_write_wav_format_and_atomic(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sub" / "x.wav"
            neerja_tts.write_wav(path, tone(1000, 1000))
            with wave.open(str(path), "rb") as wf:
                self.assertEqual((wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.getnframes()), (1, 2, RATE, 1000))
            self.assertEqual([p.name for p in path.parent.iterdir()], ["x.wav"])  # no temp files left
            if os.name == "posix":
                self.assertEqual(path.stat().st_mode & 0o777, 0o644)  # readable by static/media servers


@unittest.skipUnless(os.environ.get("DINE_TTS_NETWORK_TESTS") == "1", "set DINE_TTS_NETWORK_TESTS=1 (needs internet)")
class NeerjaCalibrationNetworkTests(SimpleTestCase):
    """Live check that synthesized speech still matches the recorded clips."""

    def test_five_matches_recorded_clip(self):
        with wave.open(str(va.VOICE_DIR / "5.wav"), "rb") as wf:
            recorded = struct.unpack("<%dh" % wf.getnframes(), wf.readframes(wf.getnframes()))
        generated = neerja_tts.synthesize_clip("five")
        self.assertAlmostEqual(len(generated) / len(recorded), 1.0, delta=0.06)
        rms = lambda x: math.sqrt(sum(s * s for s in x) / len(x))  # noqa: E731
        self.assertAlmostEqual(rms(generated) / rms(recorded), 1.0, delta=0.12)


class FakeVendor:
    def __init__(self, vendor_id=910001, name="Vaiga Restaurant", alias_name="Vaiga's"):
        self.vendor_id, self.name, self.alias_name = vendor_id, name, alias_name


NAME_ON = {**store.BUILTIN_DEFAULTS, "announce_restaurant_name": True}


class NameCacheTests(SimpleTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for p in (
            override_settings(MEDIA_ROOT=self.tmp.name),
            mock.patch.dict(rnv._clip_cache, clear=True),
            mock.patch.dict(rnv._vendor_locks, clear=True),
        ):
            p.enable() if hasattr(p, "enable") else p.start()
            self.addCleanup(p.disable if hasattr(p, "disable") else p.stop)

    def test_spoken_text_prefers_pronunciation(self):
        vendor = FakeVendor()
        self.assertEqual(rnv.spoken_text(vendor, NAME_ON), "Vaiga's.")
        self.assertEqual(rnv.spoken_text(vendor, {**NAME_ON, "voice_pronunciation_text": "Vy-ga's"}), "Vy-ga's.")
        self.assertEqual(rnv.spoken_text(FakeVendor(alias_name=None), NAME_ON), "Vaiga Restaurant.")
        self.assertEqual(rnv.spoken_text(FakeVendor(name="", alias_name=""), NAME_ON), "")

    def test_key_changes_with_text_and_pipeline(self):
        a = rnv.clip_key("Vaiga's.")
        self.assertEqual(a, rnv.clip_key("Vaiga's."))
        self.assertNotEqual(a, rnv.clip_key("Vaigas."))
        with mock.patch.object(neerja_tts, "PIPELINE_VERSION", "999"):
            self.assertNotEqual(a, rnv.clip_key("Vaiga's."))

    def test_no_name_when_voice_or_option_off(self):
        with mock.patch.object(rnv, "schedule") as schedule:
            self.assertIsNone(rnv.cached_clip(FakeVendor(), store.BUILTIN_DEFAULTS))
            self.assertIsNone(rnv.cached_clip(FakeVendor(), {**NAME_ON, "voice_enabled": False}))
        schedule.assert_not_called()

    def test_miss_queues_background_generation_and_never_synthesizes_inline(self):
        with mock.patch.object(neerja_tts, "synthesize_clip") as synth, mock.patch.object(rnv, "_get_executor") as ex:
            self.assertIsNone(rnv.cached_clip(FakeVendor(), NAME_ON))
            synth.assert_not_called()
            ex.return_value.submit.assert_called_once_with(rnv.generate, "910001", "Vaiga's.")

    def test_generate_writes_cache_and_removes_stale_names(self):
        stale = rnv.clip_path("910001", "Old Name.")
        stale.parent.mkdir(parents=True)
        stale.write_bytes(b"old")
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)):
            self.assertTrue(rnv.generate("910001", "Vaiga's."))
        self.assertFalse(stale.exists())
        clip = rnv.cached_clip(FakeVendor(), NAME_ON)
        self.assertEqual(clip[:3], (1, 2, RATE))
        self.assertEqual(len(clip[3]), 8000)

    def test_failure_is_logged_and_the_next_request_tries_again(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=False):
            with self.assertLogs("orders.dine_flash.restaurant_name_voice", level="WARNING"):
                self.assertFalse(rnv.generate("910001", "Vaiga's."))
        self.assertFalse(rnv.clip_path("910001", "Vaiga's.").exists())
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)):
            self.assertTrue(rnv.generate("910001", "Vaiga's."))

    def test_bad_vendor_id_never_writes(self):
        self.assertIsNone(rnv.clip_path("../etc", "x."))
        self.assertFalse(rnv.schedule("../etc", "x."))


class NameAnnouncementTests(SimpleTestCase):
    """WAV assembly with the restaurant name, voice off, and every fallback."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.voice = root / "voice"
        self.voice.mkdir()
        self.values = {}
        names = ["__bell__", *va.REQUIRED_CLIPS, va.NAME_JOIN_CLIP]
        for i, name in enumerate(names, start=1):
            self.values[name] = i * 7
            _write_clip(root / "bell_loud.wav" if name == "__bell__" else self.voice / f"{name}.wav", i * 7)
        for p in (
            mock.patch.object(va, "VOICE_DIR", self.voice),
            mock.patch.object(va, "BELL_PATH", root / "bell_loud.wav"),
            mock.patch.dict(va._CLIP_CACHE, clear=True),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.tmp.cleanup)
        self.name_clip = (1, 2, RATE, struct.pack("<h", 4321) * 30)

    def spoken(self, wav):
        _, runs = _runs(wav)
        return [v for v, _ in runs if v]

    def test_name_follows_joining_phrase(self):
        wav = va.build_announcement_wav("VIP-3", "table_ready", 900, restaurant_name_clip=self.name_clip)
        expected = [self.values[c] for c in ["__bell__", "attention_please", "booking", "letter_v", "letter_i", "letter_p", "3", va.NAME_JOIN_CLIP]]
        self.assertEqual(self.spoken(wav), expected + [4321])
        _, runs = _runs(wav)
        self.assertEqual(runs[-1], [0, int(RATE * 0.9)])
        # A short pause between "ready at" and the name.
        idx = [i for i, r in enumerate(runs) if r[0] == 4321][0]
        self.assertEqual(runs[idx - 1], [0, int(RATE * va.BEFORE_NAME_MS / 1000)])

    def test_name_only_for_table_ready(self):
        for kind in ("manager_message", "cancelled", "occupied", "closed"):
            with self.subTest(kind=kind):
                self.assertNotIn(4321, self.spoken(va.build_announcement_wav("VIP-3", kind, restaurant_name_clip=self.name_clip)))

    def test_fallbacks_play_todays_announcement(self):
        plain = va.build_announcement_wav("VIP-3", "table_ready", 900)
        wrong_format = (1, 2, 16000, self.name_clip[3])
        for clip in (None, wrong_format, (1, 2, RATE, b"")):
            with self.subTest(clip=clip and clip[:3]):
                self.assertEqual(va.build_announcement_wav("VIP-3", "table_ready", 900, restaurant_name_clip=clip), plain)
        (self.voice / f"{va.NAME_JOIN_CLIP}.wav").unlink()
        va._CLIP_CACHE.clear()
        self.assertEqual(va.build_announcement_wav("VIP-3", "table_ready", 900, restaurant_name_clip=self.name_clip), plain)

    def test_voice_off_is_bell_and_gap_only(self):
        for kind in va.ANNOUNCEMENT_KINDS:
            with self.subTest(kind=kind):
                wav = va.build_announcement_wav("VIP-3", kind, 2000, voice_enabled=False, restaurant_name_clip=self.name_clip)
                _, runs = _runs(wav)
                self.assertEqual([tuple(r) for r in runs],
                                 [(0, int(RATE * va.LEAD_IN_MS / 1000)), (self.values["__bell__"], 50), (0, int(RATE * 2.0))])

    def test_voice_off_needs_only_the_bell(self):
        (self.voice / "letter_v.wav").unlink()
        va._CLIP_CACHE.clear()
        self.assertTrue(va.build_announcement_wav("VIP-3", "table_ready", voice_enabled=False))


@override_settings(PROJECT_NAME="dine_flash")
class EndpointSettingsTests(TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        media = override_settings(MEDIA_ROOT=self.tmp.name)
        media.enable()
        self.addCleanup(media.disable)
        self.user, self.company, (self.vendor,) = make_company("a", [910001])
        executor = mock.patch.object(rnv, "_get_executor")
        self.executor = executor.start()
        self.addCleanup(executor.stop)
        locks = mock.patch.dict(rnv._vendor_locks, clear=True)
        locks.start()
        self.addCleanup(locks.stop)

    def get(self, **params):
        base = {"booking_no": "VIP-3", "kind": "table_ready", "tail_ms": "900"}
        return va.dine_voice_audio(RequestFactory().get("/dine_flash/api/dine-voice-audio/", {**base, **params}))

    def test_outlet_without_settings_gets_identical_audio(self):
        self.assertEqual(self.get(vendor_id="910001", v="").content, self.get().content)
        self.assertEqual(self.get(vendor_id="999999").content, self.get().content)

    def test_saved_interval_replaces_request_gap(self):
        store.save_company_default(self.company, {"voice_interval_sec": 3}, self.user)
        frames = lambda wav: wave.open(io.BytesIO(wav), "rb").getnframes()  # noqa: E731
        plain = frames(self.get().content)  # request gap 0.9 s
        custom = frames(self.get(vendor_id="910001", v="abc").content)
        self.assertEqual(custom - plain, int(RATE * 3.0) - int(RATE * 0.9))

    def test_voice_off_returns_bell_only(self):
        store.save_company_default(self.company, {"voice_enabled": False}, self.user)
        res = self.get(vendor_id="910001")
        self.assertEqual(res.status_code, 200)
        with wave.open(str(va.BELL_PATH), "rb") as wf:
            bell_frames = wf.getnframes()
        with wave.open(io.BytesIO(res.content), "rb") as wf:
            total = wf.getnframes()
        lead = int(RATE * va.LEAD_IN_MS / 1000)
        self.assertEqual(total, lead + bell_frames + int(RATE * 1.0))

    def test_name_on_generates_on_first_request_then_reuses_the_clip(self):
        store.save_company_default(self.company, {"announce_restaurant_name": True}, self.user)
        plain = self.get().content
        # No engine can make the name: the announcement plays without it (only the gap differs, 1 s vs 0.9 s).
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=False):
            first = self.get(vendor_id="910001")
        self.assertEqual(first.status_code, 200)
        self.assertEqual(len(first.content), len(plain) + int(RATE * 0.1) * 2)
        # Neerja works: the first request makes the clip and the name is part of the announcement.
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(5000, 4000)) as synth:
            with_name = self.get(vendor_id="910001")
            again = self.get(vendor_id="910001")
        self.assertGreater(len(with_name.content), len(first.content))
        self.assertEqual(with_name.content, again.content)
        self.assertEqual(synth.call_count, 1)

    def test_invalid_vendor_id_rejected(self):
        for bad in ("abc", "1.5", "9" * 13, "１２３"):
            with self.subTest(bad=bad):
                self.assertEqual(self.get(vendor_id=bad).status_code, 400)

    def test_settings_errors_fall_back_to_todays_audio(self):
        with mock.patch.object(store, "resolve_for_vendor", side_effect=RuntimeError("db down")):
            with self.assertLogs("orders.dine_flash.voice_announcement", level="ERROR"):
                self.assertEqual(self.get(vendor_id="910001").content, self.get().content)


class RepoNameAssetTests(SimpleTestCase):
    def test_joining_phrase_present_matching_bell_and_level(self):
        path = va.VOICE_DIR / f"{va.NAME_JOIN_CLIP}.wav"
        self.assertTrue(path.is_file())
        with wave.open(str(va.BELL_PATH), "rb") as wf:
            bell = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate())
        with wave.open(str(path), "rb") as wf:
            self.assertEqual((wf.getnchannels(), wf.getsampwidth(), wf.getframerate()), bell)
            samples = struct.unpack("<%dh" % wf.getnframes(), wf.readframes(wf.getnframes()))
        rms = math.sqrt(sum(s * s for s in samples) / len(samples))
        self.assertTrue(6800 <= rms <= 7700, rms)  # the recorded clips measure 6829-7632
        self.assertNotIn(va.NAME_JOIN_CLIP, va.REQUIRED_CLIPS)  # optional: never breaks other kinds


class RequestTimeNameTests(SimpleTestCase):
    """Synchronous generation on a cache miss: Neerja, then one Windows Heera call; locking and failure handling."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for p in (
            override_settings(MEDIA_ROOT=self.tmp.name),
            mock.patch.dict(rnv._clip_cache, clear=True),
            mock.patch.dict(rnv._vendor_locks, clear=True),
            mock.patch.object(rnv, "_get_executor", side_effect=AssertionError("no background pool in these tests")),
        ):
            p.enable() if hasattr(p, "enable") else p.start()
            self.addCleanup(p.disable if hasattr(p, "disable") else p.stop)

    def path(self, text="central.", vendor_id=910001):
        return rnv.clip_path(vendor_id, text)

    def test_cached_clip_is_reused_without_synthesis(self):
        neerja_tts.write_wav(self.path("Vaiga's."), tone(4000, 5000))
        with mock.patch.object(neerja_tts, "synthesize_clip") as neural, mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip") as win:
            clip = rnv.ensure_clip(FakeVendor(), NAME_ON)
        self.assertEqual(clip[:3], (1, 2, RATE))
        neural.assert_not_called()
        win.assert_not_called()

    def test_off_settings_never_synthesize(self):
        with mock.patch.object(neerja_tts, "synthesize_clip") as neural:
            self.assertIsNone(rnv.ensure_clip(FakeVendor(), store.BUILTIN_DEFAULTS))
            self.assertIsNone(rnv.ensure_clip(FakeVendor(), {**NAME_ON, "voice_enabled": False}))
            self.assertIsNone(rnv.ensure_clip(None, NAME_ON))
        neural.assert_not_called()

    def test_miss_with_neerja_success_is_stored_and_reused(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as neural, \
                mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip") as win:
            first = rnv.ensure_clip(FakeVendor(), NAME_ON)
            second = rnv.ensure_clip(FakeVendor(), NAME_ON)
        self.assertEqual(first, second)
        self.assertEqual(first[:3], (1, 2, RATE))
        self.assertTrue(self.path("Vaiga's.").is_file())
        self.assertIn("dine_flash", str(self.path("Vaiga's.")))
        self.assertNotIn("dine_flash_buffet", str(self.path("Vaiga's.")))
        self.assertEqual(neural.call_count, 1)
        self.assertEqual(neural.call_args.args[0], "Vaiga's.")
        win.assert_not_called()

    def test_neerja_failure_uses_the_windows_fallback(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=True), \
                mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip", return_value=tone(4000, 5000)) as win:
            clip = rnv.ensure_clip(FakeVendor(), NAME_ON)
        self.assertEqual(clip[:3], (1, 2, RATE))
        self.assertEqual(win.call_args.args[0], "Vaiga's.")
        self.assertTrue(self.path("Vaiga's.").is_file())

    def test_both_failing_drops_the_name_and_logs(self):
        wsf = rnv.windows_speech_fallback
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(wsf, "is_supported", return_value=True), \
                mock.patch.object(wsf, "synthesize_clip", side_effect=wsf.WindowsSpeechError("PowerShell exit 1: no voice")):
            with self.assertLogs("orders.dine_flash.restaurant_name_voice", level="WARNING") as logs:
                self.assertIsNone(rnv.ensure_clip(FakeVendor(), NAME_ON))
        text = "\n".join(logs.output)
        self.assertIn("Neerja synthesis failed", text)
        self.assertIn("Windows speech fallback failed | PowerShell exit 1: no voice", text)
        self.assertFalse(self.path("Vaiga's.").exists())

    def test_no_fallback_off_windows(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=False), \
                mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip") as win:
            self.assertIsNone(rnv.ensure_clip(FakeVendor(), NAME_ON))
        win.assert_not_called()

    def test_write_error_is_contained(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)), \
                mock.patch.object(neerja_tts, "write_wav", side_effect=PermissionError("read-only media")):
            with self.assertLogs("orders.dine_flash.restaurant_name_voice", level="WARNING") as logs:
                self.assertIsNone(rnv.ensure_clip(FakeVendor(), NAME_ON))
        self.assertIn("PermissionError", "\n".join(logs.output))

    def test_outlet_specific_pronunciation_and_folders(self):
        texts = []

        def fake(text, timeout=None):
            texts.append(text)
            return tone(4000, 5000)

        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=fake):
            rnv.ensure_clip(FakeVendor(910001), {**NAME_ON, "voice_pronunciation_text": "central"})
            rnv.ensure_clip(FakeVendor(910002, alias_name="Beach"), NAME_ON)
            rnv.ensure_clip(FakeVendor(910003, name="Hill Top", alias_name=None), NAME_ON)
        self.assertEqual(texts, ["central.", "Beach.", "Hill Top."])
        self.assertEqual(sorted(p.name for p in rnv.cache_root().iterdir()), ["910001", "910002", "910003"])

    def test_concurrent_requests_synthesize_once(self):
        def slow(text, timeout=None):
            time.sleep(0.3)
            return tone(4000, 5000)

        results = []
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=slow) as neural:
            threads = [threading.Thread(target=lambda: results.append(rnv.ensure_clip(FakeVendor(), NAME_ON))) for _ in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(10)
        self.assertEqual(neural.call_count, 1)
        self.assertEqual(len(results), 8)
        self.assertTrue(all(r is not None for r in results))

    def test_concurrent_requests_share_one_failure(self):
        def slow_fail(text, timeout=None):
            time.sleep(0.2)
            raise neerja_tts.SynthesisError("offline")

        results = []
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=slow_fail) as neural, \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=False):
            threads = [threading.Thread(target=lambda: results.append(rnv.ensure_clip(FakeVendor(), NAME_ON))) for _ in range(6)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(10)
        self.assertEqual(neural.call_count, 1)
        self.assertEqual(results, [None] * 6)

    def test_generated_clip_is_in_the_table_ready_announcement_only(self):
        def seconds_of(name):
            with wave.open(str(va.VOICE_DIR / f"{name}.wav"), "rb") as wf:
                return wf.getnframes() / wf.getframerate()

        def total(wav):
            with wave.open(io.BytesIO(wav), "rb") as wf:
                return wf.getnframes() / wf.getframerate()

        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(RATE, 5000)):  # 1.0 s
            clip = rnv.ensure_clip(FakeVendor(), NAME_ON)
        plain = va.build_announcement_wav("VIP-3", "table_ready", 1000)
        with_name = va.build_announcement_wav("VIP-3", "table_ready", 1000, restaurant_name_clip=clip)
        expected = total(plain) - seconds_of("your_table_is_ready") + seconds_of(va.NAME_JOIN_CLIP) + va.BEFORE_NAME_MS / 1000 + 1.0
        self.assertAlmostEqual(total(with_name), expected, places=2)
        for kind in ("manager_message", "cancelled", "occupied", "closed"):
            self.assertEqual(
                va.build_announcement_wav("VIP-3", kind, 0, restaurant_name_clip=clip), va.build_announcement_wav("VIP-3", kind, 0), kind
            )

    def test_name_error_keeps_the_saved_gap_and_voice_setting(self):
        resolved = {"source": "outlet", "version": "v1", "settings": {**NAME_ON, "voice_interval_sec": 4, "voice_enabled": True}}
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = FakeVendor()
        with mock.patch("vendors.models.Vendor.objects", vendor_qs), \
                mock.patch.object(store, "resolve_for_vendor", return_value=resolved), \
                mock.patch.object(rnv, "ensure_clip", side_effect=PermissionError("media is read-only")):
            with self.assertLogs("orders.dine_flash.voice_announcement", level="ERROR") as logs:
                result = va._outlet_voice_options("910001", 900, "table_ready")
        self.assertEqual(result, (4000, True, None))
        self.assertIn("restaurant name audio unavailable", logs.output[0])


@override_settings(PROJECT_NAME="dine_flash")
class ReadyOnlyNameTests(SimpleTestCase):
    """Only table_ready generates, reads or waits for the name clip; every other kind never touches it."""

    OTHER_KINDS = tuple(k for k in va.ANNOUNCEMENT_KINDS if k != "table_ready")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for p in (
            override_settings(MEDIA_ROOT=self.tmp.name),
            mock.patch.dict(rnv._clip_cache, clear=True),
            mock.patch.dict(rnv._vendor_locks, clear=True),
            mock.patch.object(rnv, "_get_executor", side_effect=AssertionError("no background pool in these tests")),
        ):
            p.enable() if hasattr(p, "enable") else p.start()
            self.addCleanup(p.disable if hasattr(p, "disable") else p.stop)

    def _endpoint(self, kind, interval=1, voice_enabled=True):
        resolved = {"source": "outlet", "version": "v1", "settings": {**NAME_ON, "voice_interval_sec": interval, "voice_enabled": voice_enabled}}
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = FakeVendor()
        with mock.patch("vendors.models.Vendor.objects", vendor_qs), \
                mock.patch.object(store, "resolve_for_vendor", return_value=resolved):
            request = RequestFactory().get("/dine_flash/api/dine-voice-audio/", {"booking_no": "VIP-3", "kind": kind, "vendor_id": "910001"})
            return va.dine_voice_audio(request)

    def test_name_kind_is_table_ready(self):
        self.assertEqual(va.NAME_KIND, "table_ready")
        self.assertEqual(va.announcement_sequence("VIP-3", va.NAME_KIND, with_restaurant_name=True)[-1], va.RESTAURANT_NAME)

    def test_ready_generates_then_reuses_the_clip(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(RATE, 5000)) as neural:
            first = self._endpoint("table_ready")
            second = self._endpoint("table_ready")
        self.assertEqual((first.status_code, second.status_code), (200, 200))
        self.assertEqual(neural.call_count, 1)
        self.assertTrue(rnv.clip_path("910001", "Vaiga's.").is_file())
        self.assertEqual(first.content, second.content)

    def test_other_kinds_never_generate_or_read_the_name(self):
        with mock.patch.object(neerja_tts, "synthesize_clip") as neural, \
                mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip") as win, \
                mock.patch.object(rnv, "ensure_clip") as ensure, \
                mock.patch.object(rnv, "cached_clip") as cached, \
                mock.patch.object(rnv, "schedule") as schedule:
            for kind in self.OTHER_KINDS:
                self.assertEqual(self._endpoint(kind).status_code, 200, kind)
        for call in (neural, win, ensure, cached, schedule):
            call.assert_not_called()
        self.assertEqual(list(Path(self.tmp.name).rglob("*")), [])

    def test_other_kinds_do_not_wait_for_a_running_synthesis(self):
        lock = rnv._vendor_lock("910001")
        self.assertTrue(lock.acquire(blocking=False))  # a table_ready synthesis is "running" for this outlet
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
        resolved = {"source": "outlet", "version": "v1", "settings": {**NAME_ON, "voice_interval_sec": 4, "voice_enabled": False}}
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = FakeVendor()
        with mock.patch("vendors.models.Vendor.objects", vendor_qs), mock.patch.object(store, "resolve_for_vendor", return_value=resolved):
            for kind in self.OTHER_KINDS:
                self.assertEqual(va._outlet_voice_options("910001", 900, kind), (4000, False, None), kind)
