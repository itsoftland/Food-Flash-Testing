"""Dine Flash recorded voice announcement: booking-reference speech, WAV assembly and endpoint."""
import io
import json
import struct
import tempfile
import wave
from pathlib import Path
from unittest import mock

from django.test import RequestFactory, SimpleTestCase, override_settings
from django.urls import reverse

from orders.dine_flash import voice_announcement as va

RATE = 22050


def _write_clip(path: Path, value: int, frames: int = 50):
    """Synthetic clip: `frames` samples of one non-zero value, so its position is recognisable."""
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(RATE)
        wf.writeframes(struct.pack("<h", value) * frames)


def _runs(wav_bytes):
    """Decode a WAV into [(value, count)] runs: silence shows as value 0."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        params = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate())
        raw = wf.readframes(wf.getnframes())
    samples = struct.unpack("<%dh" % (len(raw) // 2), raw)
    runs = []
    for s in samples:
        if runs and runs[-1][0] == s:
            runs[-1][1] += 1
        else:
            runs.append([s, 1])
    return params, runs


class BookingReferenceSpeechTests(SimpleTestCase):
    def test_examples_keep_prefix_and_number(self):
        L = lambda *cs: [f"letter_{c}" for c in cs]  # noqa: E731
        self.assertEqual(va.booking_reference_to_clips("VIP-3"), L("v", "i", "p") + ["3"])
        self.assertEqual(va.booking_reference_to_clips("VIP-12"), L("v", "i", "p") + ["12"])
        self.assertEqual(va.booking_reference_to_clips("VIP-13"), L("v", "i", "p") + ["13"])
        self.assertEqual(va.booking_reference_to_clips("AB-105"), L("a", "b") + ["1", "hundred", "5"])
        self.assertEqual(va.booking_reference_to_clips("T-24"), L("t") + ["20", "4"])

    def test_case_insensitive_and_hyphens_only_ignored(self):
        self.assertEqual(va.booking_reference_to_clips("vip-3"), va.booking_reference_to_clips("VIP-3"))
        self.assertEqual(va.booking_reference_to_clips("VIP--3"), va.booking_reference_to_clips("VIP3"))
        self.assertEqual(va.booking_reference_to_clips("  T-24 "), va.booking_reference_to_clips("T-24"))

    def test_numbers(self):
        self.assertEqual(va.booking_reference_to_clips("571"), ["5", "hundred", "70", "1"])
        self.assertEqual(va.booking_reference_to_clips("2000"), ["2", "thousand"])
        self.assertEqual(va.booking_reference_to_clips("0"), ["0"])
        # Leading zeros / very long runs: digit by digit, nothing dropped.
        self.assertEqual(va.booking_reference_to_clips("T-007"), ["letter_t", "0", "0", "7"])
        self.assertEqual(va.booking_reference_to_clips("12345"), ["1", "2", "3", "4", "5"])

    def test_unsupported_characters_are_rejected_not_dropped(self):
        for ref in ("VIP 3", "VIP/3", "VIÉ-3", "VIP#3", "٣", "", "-", "A" * 21):
            with self.subTest(ref=ref):
                with self.assertRaises(va.UnsupportedBookingReference):
                    va.booking_reference_to_clips(ref)

    def test_every_generated_clip_is_a_known_asset_name(self):
        for ref in ("VIP-3", "AB-105", "T-24", "Z-9999", "Q-0012"):
            for clip in va.booking_reference_to_clips(ref):
                self.assertIn(clip, va.REQUIRED_CLIPS)


class AnnouncementSequenceTests(SimpleTestCase):
    def test_wording_per_kind(self):
        ref = ["letter_t", "20", "4"]
        words = lambda kind: [i for i in va.announcement_sequence("T-24", kind) if not isinstance(i, tuple)]  # noqa: E731
        self.assertEqual(words("table_ready"), ["__bell__", "attention_please", "booking", *ref, "your_table_is_ready"])
        self.assertEqual(words("manager_message"), ["__bell__", "attention_please", "new_message_regarding_booking", *ref])
        self.assertEqual(words("cancelled"), ["__bell__", "attention_please", "booking", *ref, "has_been_cancelled"])
        self.assertEqual(words("closed"), ["__bell__", "attention_please", "booking", *ref, "is_now_closed"])
        self.assertEqual(words("occupied"), ["__bell__", "attention_please", "booking", *ref, "enjoy_your_meal"])

    def test_unknown_kind_rejected(self):
        with self.assertRaises(ValueError):
            va.announcement_sequence("T-24", "waiting")


class WavAssemblyTests(SimpleTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.voice = root / "voice"
        self.voice.mkdir()
        self.values = {}
        names = ["__bell__", *va.REQUIRED_CLIPS]
        for i, name in enumerate(names, start=1):
            self.values[name] = i * 7
            path = root / "bell_loud.wav" if name == "__bell__" else self.voice / f"{name}.wav"
            _write_clip(path, i * 7)
        patches = [
            mock.patch.object(va, "VOICE_DIR", self.voice),
            mock.patch.object(va, "BELL_PATH", root / "bell_loud.wav"),
            mock.patch.dict(va._CLIP_CACHE, clear=True),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.tmp.cleanup)

    def test_bell_then_announcement_then_gap_in_order(self):
        params, runs = _runs(va.build_announcement_wav("AB-105", "table_ready", tail_ms=900))
        self.assertEqual(params, (1, 2, RATE))
        ms = lambda n: int(RATE * n / 1000)  # noqa: E731
        expected = (
            [(0, ms(va.LEAD_IN_MS)), (self.values["__bell__"], 50), (0, ms(va.AFTER_BELL_MS)),
             (self.values["attention_please"], 50), (0, ms(va.AFTER_ATTENTION_MS))]
            + [(self.values[c], 50) for c in ["booking", "letter_a", "letter_b", "1", "hundred", "5", "your_table_is_ready"]]
            + [(0, ms(900))]
        )
        self.assertEqual([tuple(r) for r in runs], expected)

    def test_tail_is_clamped(self):
        _, runs = _runs(va.build_announcement_wav("T-24", "closed", tail_ms=999999))
        self.assertEqual(runs[-1], [0, int(RATE * va.MAX_TAIL_MS / 1000)])

    def test_missing_clip_reports_names_instead_of_partial_audio(self):
        (self.voice / "letter_t.wav").unlink()
        (self.voice / "is_now_closed.wav").unlink()
        with self.assertRaises(va.MissingVoiceClips) as ctx:
            va.build_announcement_wav("T-24", "closed")
        self.assertEqual(ctx.exception.missing, ["is_now_closed", "letter_t"])

    def test_mismatched_clip_format_is_refused(self):
        with wave.open(str(self.voice / "booking.wav"), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            wf.writeframes(b"\x01\x00" * 10)
        with self.assertRaises(va.MissingVoiceClips):
            va.build_announcement_wav("T-24", "table_ready")

    # ── endpoint ──
    def _get(self, **params):
        request = RequestFactory().get("/dine_flash/api/dine-voice-audio/", params)
        return va.dine_voice_audio(request)

    @override_settings(PROJECT_NAME="dine_flash")
    def test_endpoint_returns_wav_without_caching(self):
        resp = self._get(booking_no="VIP-3", kind="manager_message", tail_ms="900")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp["Content-Type"], "audio/wav")
        self.assertIn("no-store", resp["Cache-Control"])
        _, runs = _runs(resp.content)
        self.assertEqual(runs[1][0], self.values["__bell__"])

    @override_settings(PROJECT_NAME="dine_flash")
    def test_endpoint_occupied_announcement(self):
        resp = self._get(booking_no="VIP-13", kind="occupied", tail_ms="900")
        self.assertEqual(resp.status_code, 200)
        _, runs = _runs(resp.content)
        spoken = [v for v, _ in runs if v]
        expected = [self.values[c] for c in
                    ["__bell__", "attention_please", "booking", "letter_v", "letter_i", "letter_p", "13", "enjoy_your_meal"]]
        self.assertEqual(spoken, expected)
        self.assertEqual(runs[-1], [0, int(RATE * 0.9)])

    @override_settings(PROJECT_NAME="dine_flash")
    def test_endpoint_validates_inputs(self):
        self.assertEqual(self._get(booking_no="VIP-3", kind="waiting").status_code, 400)
        self.assertEqual(self._get(booking_no="VIP 3", kind="closed").status_code, 400)
        self.assertEqual(self._get(booking_no="VIP-3", kind="closed", tail_ms="x").status_code, 400)
        post = va.dine_voice_audio(RequestFactory().post("/x/", {"booking_no": "VIP-3", "kind": "closed"}))
        self.assertEqual(post.status_code, 405)

    @override_settings(PROJECT_NAME="dine_flash")
    def test_endpoint_missing_clips_is_404_with_names(self):
        (self.voice / "letter_v.wav").unlink()
        resp = self._get(booking_no="VIP-3", kind="table_ready")
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(json.loads(resp.content)["missing"], ["letter_v"])

    def test_endpoint_is_404_for_other_flavours(self):
        for project in ("food_flash", "dine_flash_buffet", "hospital_flash", "airline_flash", "cms"):
            with self.subTest(project=project), override_settings(PROJECT_NAME=project):
                self.assertEqual(self._get(booking_no="VIP-3", kind="table_ready").status_code, 404)


class RepoAssetTests(SimpleTestCase):
    def test_url_registered(self):
        self.assertTrue(reverse("dine_voice_audio").endswith("api/dine-voice-audio/"))

    def test_number_clips_present_and_match_bell_format(self):
        with wave.open(str(va.BELL_PATH), "rb") as wf:
            bell = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate())
        for name in va.NUMBER_CLIPS:
            path = va.VOICE_DIR / f"{name}.wav"
            self.assertTrue(path.is_file(), name)
            with wave.open(str(path), "rb") as wf:
                self.assertEqual((wf.getnchannels(), wf.getsampwidth(), wf.getframerate()), bell, name)

    def test_all_announcement_clips_present_in_repo(self):
        # Neerja (en-IN) clips generated with the Food Flash settings; every kind can be built.
        self.assertEqual(va.missing_clips(), [])
        for kind in va.ANNOUNCEMENT_KINDS:
            with self.subTest(kind=kind):
                self.assertTrue(va.build_announcement_wav("VIP-13", kind, tail_ms=900))
