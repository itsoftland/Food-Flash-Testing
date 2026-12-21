"""Dine Flash restaurant-name voice: Neerja pipeline, cache, fallback and announcement wiring."""
import array
import io
import math
import os
import struct
import tempfile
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
            mock.patch.dict(rnv._failed_at, clear=True),
            mock.patch.dict(rnv._clip_cache, clear=True),
            mock.patch.object(rnv, "_inflight", set()),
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
            ex.return_value.submit.assert_called_once_with(rnv._generate, "910001", "Vaiga's.")
            # Same job is not queued twice while in flight.
            self.assertIsNone(rnv.cached_clip(FakeVendor(), NAME_ON))
            ex.return_value.submit.assert_called_once()

    def test_generate_writes_cache_and_removes_stale_names(self):
        stale = rnv.clip_path("910001", "Old Name.")
        stale.parent.mkdir(parents=True)
        stale.write_bytes(b"old")
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)):
            self.assertTrue(rnv._generate("910001", "Vaiga's."))
        self.assertFalse(stale.exists())
        clip = rnv.cached_clip(FakeVendor(), NAME_ON)
        self.assertEqual(clip[:3], (1, 2, RATE))
        self.assertEqual(len(clip[3]), 8000)

    def test_failure_is_logged_and_not_retried_immediately(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")):
            with self.assertLogs("orders.dine_flash.restaurant_name_voice", level="WARNING"):
                self.assertFalse(rnv._generate("910001", "Vaiga's."))
        self.assertFalse(rnv.clip_path("910001", "Vaiga's.").exists())
        with mock.patch.object(rnv, "_get_executor") as ex:
            self.assertFalse(rnv.schedule("910001", "Vaiga's."))
            ex.assert_not_called()
            with mock.patch.object(rnv.time, "monotonic", return_value=rnv.time.monotonic() + rnv.RETRY_AFTER_S + 1):
                self.assertTrue(rnv.schedule("910001", "Vaiga's."))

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
        for p in (mock.patch.dict(rnv._failed_at, clear=True), mock.patch.object(rnv, "_inflight", set())):
            p.start()
            self.addCleanup(p.stop)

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

    def test_name_on_uses_cached_clip_or_falls_back(self):
        store.save_company_default(self.company, {"announce_restaurant_name": True}, self.user)
        plain = self.get().content
        # Not generated yet: announcement without the name, generation queued in the background.
        first = self.get(vendor_id="910001")
        self.assertEqual(first.status_code, 200)
        self.assertEqual(len(first.content), len(plain) + int(RATE * 0.1) * 2)  # only the gap differs (1 s vs 0.9 s)
        self.executor.return_value.submit.assert_called_once()
        # Generated: the name is part of the announcement.
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(5000, 4000)):
            self.assertTrue(rnv._generate("910001", "Outlet 910001."))
        with_name = self.get(vendor_id="910001")
        self.assertGreater(len(with_name.content), len(first.content))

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
