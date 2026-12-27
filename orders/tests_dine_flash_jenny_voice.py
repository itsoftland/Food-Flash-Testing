"""
Dine Flash second voice (Jenny): Neerja output unchanged, Jenny audio isolated, Jenny allowed
only in the Dine Flash flavour.
"""
import array
import hashlib
import importlib
import math
import tempfile
from pathlib import Path
from unittest import mock

from django.test import RequestFactory, SimpleTestCase, TestCase, override_settings
from django.urls import reverse

from orders.dine_flash import calling_settings as store
from orders.dine_flash import generate_voice_clips as gen
from orders.dine_flash import neerja_tts
from orders.dine_flash import restaurant_name_voice as rnv
from orders.dine_flash import voice_announcement as va
from orders.dine_flash import voice_profiles
from orders.tests_dine_flash_voice_announcement import _runs, _write_clip

RATE = 22050
NEERJA, JENNY = voice_profiles.NEERJA, voice_profiles.JENNY


def tone(n, amp, freq=220.0):
    return array.array("h", (int(amp * math.sin(2 * math.pi * freq * i / RATE)) for i in range(n)))


class FakeVendor:
    vendor_id = 910001
    pk = 1
    admin_outlet_id = 1
    name = "Vaiga"
    alias_name = "Vaiga's"


def settings_with(voice, **extra):
    return {**store.BUILTIN_DEFAULTS, "voice_accent": voice, "announce_restaurant_name": True, **extra}


# ── Neerja unchanged ────────────────────────────────────────────────────────

class NeerjaUnchangedTests(SimpleTestCase):
    """Values recorded from the code before Jenny was added."""

    # sha256 of build_announcement_wav from the committed Neerja clips (reference, kind, tail, voice on, name).
    GOLDEN = {
        ("VIP-3", "table_ready", 900, True, False): "cca60399d589b3a646cc6e990c22fccf3eb050770fb635cc8a13e671959eee6c",
        ("VIP-3", "table_ready", 900, True, True): "d6c823a557af0c57a22be96e93cae7eee8259afd96f926db95df67335d32dc8e",
        ("VIP-3", "table_ready", 900, False, True): "2f4497b0ae7c871b8e916e8fcb776317ab146c98567bda1269ce3a2e47d6f56e",
        ("AB-105", "cancelled", 0, True, False): "46dac6d1416c6e3a567b7454107c8c2dd0ff1d59575a989e2a155352c2d194c7",
        ("T-24", "manager_message", 900, True, False): "558a93ef195a7e86ba4077e6ee2910499092b514c31bb9f92b110a53714c0921",
        ("007", "occupied", 0, True, False): "16ba109f92a0d62fd63101fbb24e9e4925c6ddef655e20831d9911ea8b4be1a6",
        ("5000", "closed", 900, True, False): "389f5f0dd6c9a82a81db839e6df518991541287177771447382a04dd1b52a459",
    }
    NAME_KEYS = {"Vaiga's.": "1132887e82bcba27", "Food Flash Cafe.": "85647ea3976851d8", "Oottu-puraa.": "572614b9a6a20764"}

    def setUp(self):
        va._CLIP_CACHE.clear()
        self.addCleanup(va._CLIP_CACHE.clear)

    def test_constants_paths_and_default(self):
        self.assertEqual((neerja_tts.VOICE, neerja_tts.RATE, neerja_tts.PIPELINE_VERSION), ("en-IN-NeerjaNeural", "-6%", "1"))
        self.assertEqual(voice_profiles.DEFAULT_VOICE, NEERJA)
        self.assertEqual(voice_profiles.tts_params(NEERJA), ("en-IN-NeerjaNeural", "-6%"))
        self.assertEqual(va.voice_dir(), va.AUDIO_DIR / "voice")
        self.assertEqual(va.voice_dir(NEERJA), va.VOICE_DIR)
        self.assertEqual(gen.voice_dir(NEERJA), gen.VOICE_DIR)
        self.assertEqual(store.BUILTIN_DEFAULTS["voice_accent"], NEERJA)

    def test_announcement_bytes_identical_to_before(self):
        name = (1, 2, RATE, array.array("h", [((i * 37) % 4000) - 2000 for i in range(9000)]).tobytes())
        for (ref, kind, tail, voice_on, with_name), digest in self.GOLDEN.items():
            with self.subTest(ref=ref, kind=kind, tail=tail, voice_on=voice_on, with_name=with_name):
                kwargs = {"voice_enabled": voice_on, "restaurant_name_clip": name if with_name else None}
                self.assertEqual(hashlib.sha256(va.build_announcement_wav(ref, kind, tail, **kwargs)).hexdigest(), digest)
                explicit = va.build_announcement_wav(ref, kind, tail, voice=NEERJA, **kwargs)
                self.assertEqual(hashlib.sha256(explicit).hexdigest(), digest)

    @override_settings(MEDIA_ROOT="/srv/media")
    def test_name_keys_and_paths_identical_to_before(self):
        for text, key in self.NAME_KEYS.items():
            with self.subTest(text=text):
                self.assertEqual(rnv.clip_key(text), key)
                self.assertEqual(rnv.clip_key(text, NEERJA), key)
                self.assertEqual(rnv.clip_path("910001", text), Path("/srv/media/dine_flash/voice_names/910001") / f"{key}.wav")
        self.assertEqual(rnv.cache_root_for(NEERJA), rnv.cache_root())

    def test_neerja_synthesis_call_and_windows_fallback_unchanged(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")) as neural, \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=True), \
                mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip", return_value=tone(4000, 5000)) as win:
            self.assertIsNotNone(rnv._synthesize("Vaiga's."))
        neural.assert_called_once_with("Vaiga's.")
        win.assert_called_once_with("Vaiga's.")

    def test_engine_defaults_to_neerja(self):
        with mock.patch.object(neerja_tts, "_fetch_mp3", side_effect=neerja_tts.SynthesisError("offline")) as fetch:
            with self.assertRaises(neerja_tts.SynthesisError):
                neerja_tts.synthesize_clip("Booking")
        fetch.assert_called_once_with("Booking", neerja_tts.SYNTH_TIMEOUT_S, "en-IN-NeerjaNeural", "-6%")

    def test_unknown_or_missing_saved_voice_plays_neerja(self):
        for values in ({}, None, {"voice_accent": "foreign"}, {"voice_accent": ""}):
            with self.subTest(values=values):
                self.assertEqual(voice_profiles.of_settings(values), NEERJA)


# ── Jenny isolation ─────────────────────────────────────────────────────────

class JennyClipIsolationTests(SimpleTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.neerja_dir, self.jenny_dir = root / "voice", root / "voice_jenny"
        self.neerja_dir.mkdir()
        self.jenny_dir.mkdir()
        _write_clip(root / "bell_loud.wav", 9)
        clips = (*va.REQUIRED_CLIPS, va.NAME_JOIN_CLIP)
        for name in clips:
            _write_clip(self.neerja_dir / f"{name}.wav", 100)  # every Neerja sample = 100
            _write_clip(self.jenny_dir / f"{name}.wav", 200)   # every Jenny sample = 200
        for p in (
            mock.patch.object(va, "VOICE_DIR", self.neerja_dir),
            mock.patch.object(va, "JENNY_VOICE_DIR", self.jenny_dir),
            mock.patch.object(va, "BELL_PATH", root / "bell_loud.wav"),
            mock.patch.dict(va._CLIP_CACHE, clear=True),
        ):
            p.start()
            self.addCleanup(p.stop)

    def spoken_values(self, wav):
        return {value for value, _ in _runs(wav)[1]} - {0, 9}

    def test_each_voice_reads_only_its_own_folder(self):
        for kind in va.ANNOUNCEMENT_KINDS:
            with self.subTest(kind=kind):
                self.assertEqual(self.spoken_values(va.build_announcement_wav("VIP-3", kind, 900, voice=NEERJA)), {100})
                self.assertEqual(self.spoken_values(va.build_announcement_wav("VIP-3", kind, 900, voice=JENNY)), {200})

    def test_cache_keeps_voices_apart_and_shares_only_the_bell(self):
        self.assertEqual(va._read_clip("booking", NEERJA)[3], va._read_clip("booking")[3])
        self.assertNotEqual(va._read_clip("booking", NEERJA)[3], va._read_clip("booking", JENNY)[3])
        self.assertIs(va._read_clip("__bell__", JENNY), va._read_clip("__bell__", NEERJA))

    def test_jenny_name_joins_jenny_phrase(self):
        name = (1, 2, RATE, array.array("h", [200] * 30).tobytes())
        wav = va.build_announcement_wav("VIP-3", "table_ready", 0, voice=JENNY, restaurant_name_clip=name)
        self.assertEqual(self.spoken_values(wav), {200})
        self.assertIn(va.NAME_JOIN_CLIP, va.announcement_sequence("VIP-3", "table_ready", with_restaurant_name=True))

    def test_missing_jenny_clip_is_reported_never_borrowed_from_neerja(self):
        (self.jenny_dir / "letter_v.wav").unlink()
        (self.jenny_dir / f"{va.NAME_JOIN_CLIP}.wav").unlink()
        with self.assertRaises(va.MissingVoiceClips) as ctx:
            va.build_announcement_wav("VIP-3", "table_ready", voice=JENNY)
        self.assertEqual(ctx.exception.missing, ["letter_v"])
        self.assertEqual(va.missing_clips(voice=JENNY), ["letter_v"])
        self.assertEqual(va.missing_clips(voice=NEERJA), [])
        # No Jenny join clip: the name is left out (as for Neerja), never joined with Neerja's phrase.
        name = (1, 2, RATE, array.array("h", [200] * 30).tobytes())
        wav = va.build_announcement_wav("T-24", "table_ready", voice=JENNY, restaurant_name_clip=name)
        self.assertEqual(self.spoken_values(wav), {200})
        self.assertFalse([key for key in va._CLIP_CACHE if key[0] == NEERJA and key[1] != "__bell__"])

    def test_unknown_voice_is_refused(self):
        with self.assertRaises(ValueError):
            va.build_announcement_wav("VIP-3", "table_ready", voice="foreign")

    @override_settings(PROJECT_NAME="dine_flash")
    def test_endpoint_jenny_missing_clips_is_404_with_names(self):
        for name in va.REQUIRED_CLIPS:
            (self.jenny_dir / f"{name}.wav").unlink()
        request = RequestFactory().get("/dine_flash/api/dine-voice-audio/", {"booking_no": "T-24", "kind": "closed", "vendor_id": "910001"})
        with mock.patch.object(va, "_outlet_voice_settings", return_value=(900, True, None, JENNY)):
            resp = va.dine_voice_audio(request)
        self.assertEqual(resp.status_code, 404)
        self.assertIn(b"voice_clips_missing", resp.content)
        self.assertIn(b"letter_t", resp.content)

    @override_settings(PROJECT_NAME="dine_flash")
    def test_endpoint_plays_the_outlet_voice(self):
        request = RequestFactory().get("/dine_flash/api/dine-voice-audio/", {"booking_no": "T-24", "kind": "closed", "vendor_id": "910001"})
        for voice, value in ((NEERJA, 100), (JENNY, 200)):
            with self.subTest(voice=voice), mock.patch.object(va, "_outlet_voice_settings", return_value=(0, True, None, voice)):
                resp = va.dine_voice_audio(request)
                self.assertEqual(resp.status_code, 200)
                self.assertEqual(self.spoken_values(resp.content), {value})


class OutletVoiceSettingsTests(SimpleTestCase):
    def resolve(self, source, values):
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = FakeVendor()
        return (
            mock.patch("vendors.models.Vendor.objects", vendor_qs),
            mock.patch.object(store, "resolve_for_vendor", return_value={"source": source, "version": "v", "settings": values}),
        )

    def test_saved_voice_is_returned_with_a_name_of_that_voice(self):
        values = settings_with(JENNY, voice_interval_sec=2)
        p1, p2 = self.resolve("outlet", values)
        with p1, p2, mock.patch.object(rnv, "ensure_clip", return_value="jenny-name") as ensure:
            self.assertEqual(va._outlet_voice_settings("910001", 900, "table_ready"), (2000, True, "jenny-name", JENNY))
            self.assertEqual(va._outlet_voice_options("910001", 900, "table_ready"), (2000, True, "jenny-name"))
        self.assertEqual(ensure.call_args.args[1]["voice_accent"], JENNY)

    def test_nothing_saved_unknown_outlet_or_error_is_neerja(self):
        p1, p2 = self.resolve("builtin", settings_with(JENNY))
        with p1, p2:
            self.assertEqual(va._outlet_voice_settings("910001", 900, "table_ready"), (900, True, None, NEERJA))
        self.assertEqual(va._outlet_voice_settings("", 900, "table_ready"), (900, True, None, NEERJA))
        with mock.patch.object(store, "resolve_for_vendor", side_effect=RuntimeError("db down")), \
                mock.patch("vendors.models.Vendor.objects") as qs, self.assertLogs("orders.dine_flash.voice_announcement", "ERROR"):
            qs.filter.return_value.only.return_value.first.return_value = FakeVendor()
            self.assertEqual(va._outlet_voice_settings("910001", 900, "table_ready"), (900, True, None, NEERJA))


class JennyNameCacheTests(SimpleTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.media = Path(tmp.name)
        for p in (
            override_settings(MEDIA_ROOT=tmp.name),
            mock.patch.dict(rnv._clip_cache, clear=True),
            mock.patch.dict(rnv._vendor_locks, clear=True),
            mock.patch.object(rnv, "_get_executor", side_effect=AssertionError("no background pool in these tests")),
        ):
            p.enable() if hasattr(p, "enable") else p.start()
            self.addCleanup(p.disable if hasattr(p, "disable") else p.stop)

    def test_jenny_key_folder_and_engine(self):
        self.assertEqual(voice_profiles.tts_params(JENNY), ("en-US-JennyNeural", "-6%"))
        self.assertNotEqual(rnv.clip_key("Vaiga's.", JENNY), rnv.clip_key("Vaiga's."))
        path = rnv.clip_path("910001", "Vaiga's.", JENNY)
        self.assertEqual(path.parent, self.media / "dine_flash" / "voice_names_jenny" / "910001")
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as synth:
            self.assertTrue(rnv.generate("910001", "Vaiga's.", JENNY))
        synth.assert_called_once_with("Vaiga's.", voice="en-US-JennyNeural", rate="-6%")
        self.assertTrue(path.is_file())
        self.assertFalse((self.media / "dine_flash" / "voice_names").exists())

    def test_writing_one_voice_never_deletes_the_other(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)):
            self.assertTrue(rnv.generate("910001", "Vaiga's."))
            self.assertTrue(rnv.generate("910001", "Vaiga's.", JENNY))
            self.assertTrue(rnv.generate("910001", "Vaiga Kitchen.", JENNY))  # rename: old Jenny clip removed
        self.assertTrue(rnv.clip_path("910001", "Vaiga's.").is_file())
        self.assertFalse(rnv.clip_path("910001", "Vaiga's.", JENNY).is_file())
        self.assertTrue(rnv.clip_path("910001", "Vaiga Kitchen.", JENNY).is_file())

    def test_jenny_failure_drops_the_name_without_windows_heera(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=True), \
                mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip") as win:
            self.assertIsNone(rnv.ensure_clip(FakeVendor(), settings_with(JENNY)))
        win.assert_not_called()

    def test_ensure_clip_follows_the_saved_voice(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as synth:
            self.assertIsNotNone(rnv.ensure_clip(FakeVendor(), settings_with(JENNY)))
            self.assertIsNotNone(rnv.ensure_clip(FakeVendor(), settings_with(NEERJA)))
        self.assertEqual(synth.call_args_list[0], mock.call("Vaiga's.", voice="en-US-JennyNeural", rate="-6%"))
        self.assertEqual(synth.call_args_list[1], mock.call("Vaiga's."))
        self.assertTrue(rnv.clip_path(FakeVendor.vendor_id, "Vaiga's.", JENNY).is_file())
        self.assertTrue(rnv.clip_path(FakeVendor.vendor_id, "Vaiga's.").is_file())

    def test_schedule_passes_the_voice(self):
        with mock.patch.object(rnv, "_get_executor") as ex:
            self.assertTrue(rnv.schedule("910001", "Vaiga's.", JENNY))
        ex.return_value.submit.assert_called_once_with(rnv.generate, "910001", "Vaiga's.", JENNY)


class RepoJennyClipTests(SimpleTestCase):
    """The committed Jenny set: complete, in the bell's format, and its own audio (never Neerja's files)."""

    def setUp(self):
        va._CLIP_CACHE.clear()
        self.addCleanup(va._CLIP_CACHE.clear)

    def test_every_clip_present_and_matches_bell_format(self):
        import wave

        with wave.open(str(va.BELL_PATH), "rb") as wf:
            bell = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate())
        names = (*va.REQUIRED_CLIPS, va.NAME_JOIN_CLIP)
        self.assertEqual(va.missing_clips(names, voice=JENNY), [])
        self.assertEqual(sorted(p.stem for p in va.JENNY_VOICE_DIR.glob("*.wav")), sorted(names))
        self.assertEqual(sorted(names), sorted(gen.CLIPS))
        for name in names:
            with self.subTest(name=name), wave.open(str(va.JENNY_VOICE_DIR / f"{name}.wav"), "rb") as wf:
                self.assertEqual((wf.getnchannels(), wf.getsampwidth(), wf.getframerate()), bell)
                self.assertGreater(wf.getnframes(), RATE // 5)

    def test_jenny_files_differ_from_neerja_files(self):
        for name in (*va.REQUIRED_CLIPS, va.NAME_JOIN_CLIP):
            with self.subTest(name=name):
                self.assertNotEqual((va.JENNY_VOICE_DIR / f"{name}.wav").read_bytes(), (va.VOICE_DIR / f"{name}.wav").read_bytes())

    def test_every_kind_builds_and_differs_from_neerja(self):
        for kind in va.ANNOUNCEMENT_KINDS:
            with self.subTest(kind=kind):
                jenny = va.build_announcement_wav("VIP-13", kind, tail_ms=900, voice=JENNY)
                self.assertTrue(jenny)
                self.assertNotEqual(jenny, va.build_announcement_wav("VIP-13", kind, tail_ms=900))


class GeneratorTests(SimpleTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        p = mock.patch.object(gen, "VOICE_DIR", self.root / "voice")
        p.start()
        self.addCleanup(p.stop)

    def run_gen(self, *argv):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as synth, \
                mock.patch("builtins.print"):
            code = gen.main(list(argv))
        return code, synth

    def test_jenny_writes_only_its_own_folder(self):
        code, synth = self.run_gen("--voice", "jenny", "--only", "booking", "--only", "letter_a")
        self.assertEqual(code, 0)
        self.assertEqual(sorted(p.name for p in (self.root / "voice_jenny").iterdir()), ["booking.wav", "letter_a.wav"])
        self.assertFalse((self.root / "voice").exists())
        synth.assert_any_call("Booking", voice="en-US-JennyNeural", rate="-6%")

    def test_out_folder_for_auditions(self):
        out = self.root / "audition"
        code, _ = self.run_gen("--voice", "jenny", "--only", "booking", "--out", str(out))
        self.assertEqual(code, 0)
        self.assertEqual([p.name for p in out.iterdir()], ["booking.wav"])
        self.assertFalse((self.root / "voice_jenny").exists())

    def test_default_is_neerja_into_the_neerja_folder(self):
        code, synth = self.run_gen("--only", "booking")
        self.assertEqual(code, 0)
        self.assertTrue((self.root / "voice" / "booking.wav").is_file())
        synth.assert_called_once_with("Booking", voice="en-IN-NeerjaNeural", rate="-6%")

    def test_unknown_voice_rejected(self):
        with self.assertRaises(SystemExit), mock.patch("sys.stderr"):
            gen.main(["--voice", "foreign"])

    def test_generator_and_endpoint_agree_on_folders(self):
        for voice in voice_profiles.VOICES:
            self.assertEqual(gen.voice_dir(voice).relative_to(gen.VOICE_DIR.parent), va.voice_dir(voice).relative_to(va.AUDIO_DIR))


# ── Cross-flavour protection ────────────────────────────────────────────────

class FlavourValidationTests(SimpleTestCase):
    @override_settings(PROJECT_NAME="dine_flash")
    def test_dine_flash_accepts_jenny_and_neerja(self):
        self.assertEqual(store.validate_settings({"voice_accent": "JENNY"})["voice_accent"], JENNY)
        self.assertEqual(store.validate_settings({"voice_accent": "indian"})["voice_accent"], NEERJA)
        with self.assertRaises(store.CallingSettingsError) as ctx:
            store.validate_settings({"voice_accent": "foreign"})
        self.assertIn("voice_accent", ctx.exception.errors)

    def test_other_flavours_accept_only_neerja(self):
        for project in ("dine_flash_buffet", "hospital_flash", "food_flash", "cms", ""):
            with self.subTest(project=project), override_settings(PROJECT_NAME=project):
                with self.assertRaises(store.CallingSettingsError) as ctx:
                    store.validate_settings({"voice_accent": "jenny"})
                self.assertEqual(ctx.exception.errors["voice_accent"], "only Indian Female (Neerja) is available")
                self.assertEqual(store.validate_settings({"voice_accent": "indian"})["voice_accent"], NEERJA)

    def test_only_dine_flash_settings_offer_jenny(self):
        from company import buffet_calling_settings_views, calling_settings_views, hospital_calling_settings_views

        neerja = {"value": "indian", "label": "Indian Female (Neerja)"}
        self.assertEqual(calling_settings_views.VOICE_OPTIONS, [neerja, {"value": "jenny", "label": "US Female (Jenny)"}])
        for module in (buffet_calling_settings_views, hospital_calling_settings_views):
            self.assertEqual(module.VOICE_OPTIONS, [neerja])

    def test_model_choices_and_choices_only_migration(self):
        from django.db import migrations

        from orders.models import CallingSettings

        field = CallingSettings._meta.get_field("voice_accent")
        self.assertEqual([c for c, _ in field.choices], [NEERJA, JENNY])
        self.assertEqual(field.default, NEERJA)
        mig = importlib.import_module("orders.migrations.0003_alter_callingsettings_voice_accent").Migration
        self.assertEqual(mig.dependencies, [("orders", "0002_callingsettings")])
        self.assertEqual(len(mig.operations), 1)
        self.assertIsInstance(mig.operations[0], migrations.AlterField)
        self.assertEqual(mig.operations[0].name, "voice_accent")

    def test_buffet_and_hospital_name_keys_unchanged(self):
        from orders.buffet import restaurant_name_voice as buffet_rnv
        from orders.hospital import voice_announcement as hospital_va

        self.assertEqual(buffet_rnv.clip_key("Vaiga's."), NeerjaUnchangedTests.NAME_KEYS["Vaiga's."])
        blob = f"{hospital_va.TEXT_VERSION}|1|en-IN-NeerjaNeural|-6%|Token 5."
        self.assertEqual(hospital_va.clip_key("Token 5."), hashlib.sha1(blob.encode("utf-8")).hexdigest()[:24])


# ── End to end: settings API → saved voice → version → announcement audio ───

class JennySettingsEndToEndTests(TestCase):
    def setUp(self):
        from rest_framework.test import APIClient

        from orders.tests_dine_flash_calling_settings import make_company

        self.user, self.company, (self.a1, self.a2) = make_company("a", [910001, 910002])
        self.api = APIClient()
        self.api.force_authenticate(self.user)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.media = Path(tmp.name)
        for p in (
            override_settings(PROJECT_NAME="dine_flash", MEDIA_ROOT=tmp.name),
            mock.patch("company.calling_settings_views._on_settings_saved"),
            mock.patch.dict(va._CLIP_CACHE, clear=True),
            mock.patch.dict(rnv._clip_cache, clear=True),
            mock.patch.dict(rnv._vendor_locks, clear=True),
        ):
            p.enable() if hasattr(p, "enable") else p.start()
            self.addCleanup(p.disable if hasattr(p, "disable") else p.stop)

    def post(self, url_name, body):
        return self.api.post(reverse(url_name), body, format="json")

    def save_company(self, **values):
        return self.post("company:calling_settings_api", {"action": "save_company", "settings": values})

    def voice(self, vendor, kind="closed"):
        request = RequestFactory().get("/dine_flash/api/dine-voice-audio/", {"booking_no": "T-24", "kind": kind, "vendor_id": str(vendor.vendor_id)})
        resp = va.dine_voice_audio(request)
        self.assertEqual(resp.status_code, 200, resp.content[:200])
        return resp.content

    def test_dine_flash_saves_both_voices_per_company_and_outlet(self):
        self.assertEqual(self.save_company(voice_accent="jenny").status_code, 200)
        self.assertEqual(self.post("company:calling_settings_api", {"action": "save_outlet", "vendor": self.a2.pk, "settings": {"voice_accent": "indian"}}).status_code, 200)
        self.assertEqual(store.resolve_for_vendor(self.a1)["settings"]["voice_accent"], JENNY)
        self.assertEqual(store.resolve_for_vendor(self.a2)["settings"]["voice_accent"], NEERJA)
        rows = {o["vendor_id"]: o["effective"]["settings"]["voice_accent"] for o in self.api.get(reverse("company:calling_settings_api")).data["outlets"]}
        self.assertEqual(rows, {910001: JENNY, 910002: NEERJA})

    def test_jenny_hidden_and_refused_when_its_clips_are_missing(self):
        with tempfile.TemporaryDirectory() as empty, mock.patch.object(va, "JENNY_VOICE_DIR", Path(empty)):
            options = self.api.get(reverse("company:calling_settings_api")).data["voice_options"]
            self.assertEqual([o["value"] for o in options], [NEERJA])
            for body in ({"action": "save_company", "settings": {"voice_accent": "jenny"}},
                         {"action": "save_outlet", "vendor": self.a1.pk, "settings": {"voice_accent": "jenny"}},
                         {"action": "apply_all", "confirm": True, "expected_override_vendors": [], "settings": {"voice_accent": "jenny"}}):
                with self.subTest(action=body["action"]):
                    res = self.post("company:calling_settings_api", body)
                    self.assertEqual(res.status_code, 400)
                    self.assertIn("voice_accent", res.data["errors"])
            self.assertEqual(self.save_company(voice_accent="indian").status_code, 200)
        self.assertEqual(store.resolve_for_vendor(self.a1)["settings"]["voice_accent"], NEERJA)

    def test_switching_voice_changes_version_and_audio(self):
        from orders.dine_flash.calling_settings_public import PUBLIC_FIELDS, push_settings_fields

        self.save_company(voice_accent="indian")
        neerja_version = store.resolve_for_vendor(self.a1)["version"]
        neerja_audio = self.voice(self.a1)
        self.assertEqual(neerja_audio, va.build_announcement_wav("T-24", "closed", 1000))

        self.save_company(voice_accent="jenny")
        jenny_version = store.resolve_for_vendor(self.a1)["version"]
        self.assertNotEqual(jenny_version, neerja_version)                       # the page's voice URL `v`
        self.assertEqual(push_settings_fields(self.a1)["calling_settings_version"], jenny_version)
        public = self.client.get(reverse("dine_calling_settings"), {"vendor_id": "910001"})
        self.assertEqual(public.status_code, 200)
        self.assertEqual(public.json()["version"], jenny_version)
        self.assertNotIn("voice_accent", PUBLIC_FIELDS)
        jenny_audio = self.voice(self.a1)
        self.assertEqual(jenny_audio, va.build_announcement_wav("T-24", "closed", 1000, voice=JENNY))
        self.assertNotEqual(jenny_audio, neerja_audio)

        self.save_company(voice_accent="indian")                                 # and back: identical Neerja audio
        self.assertEqual(store.resolve_for_vendor(self.a1)["version"], neerja_version)
        self.assertEqual(self.voice(self.a1), neerja_audio)

    def test_restaurant_name_follows_the_voice_and_both_caches_survive(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as synth, \
                mock.patch.object(rnv, "_get_executor"):
            self.save_company(voice_accent="jenny", announce_restaurant_name=True)
            jenny_wav = self.voice(self.a1, "table_ready")
            self.save_company(voice_accent="indian")
            neerja_wav = self.voice(self.a1, "table_ready")
        self.assertEqual(synth.call_args_list, [mock.call("Outlet 910001.", voice="en-US-JennyNeural", rate="-6%"), mock.call("Outlet 910001.")])
        self.assertEqual(len(list((self.media / "dine_flash" / "voice_names_jenny" / "910001").glob("*.wav"))), 1)
        self.assertEqual(len(list((self.media / "dine_flash" / "voice_names" / "910001").glob("*.wav"))), 1)
        jenny_name = rnv._read(rnv.clip_path(910001, "Outlet 910001.", JENNY))
        neerja_name = rnv._read(rnv.clip_path(910001, "Outlet 910001."))
        self.assertEqual(jenny_wav, va.build_announcement_wav("T-24", "table_ready", 1000, restaurant_name_clip=jenny_name, voice=JENNY))
        self.assertEqual(neerja_wav, va.build_announcement_wav("T-24", "table_ready", 1000, restaurant_name_clip=neerja_name))

    def test_buffet_and_hospital_apis_still_accept_only_neerja(self):
        for project, url_name in (("dine_flash_buffet", "company:buffet_calling_settings_api"),
                                  ("hospital_flash", "company:hospital_calling_settings_api")):
            with self.subTest(project=project), override_settings(PROJECT_NAME=project), \
                    mock.patch("company.buffet_calling_settings_views._on_settings_saved"):
                self.assertEqual([o["value"] for o in self.api.get(reverse(url_name)).data["voice_options"]], [NEERJA])
                res = self.post(url_name, {"action": "save_company", "settings": {"voice_accent": "jenny"}})
                self.assertEqual(res.status_code, 400)
                self.assertEqual(res.data["errors"]["voice_accent"], "only Indian Female (Neerja) is available")
                self.assertEqual(self.post(url_name, {"action": "save_company", "settings": {"voice_accent": "indian"}}).status_code, 200)
        self.assertEqual(store.company_default(self.company)["settings"]["voice_accent"], NEERJA)

    def test_dine_flash_api_rejects_unknown_voice(self):
        res = self.save_company(voice_accent="foreign")
        self.assertEqual(res.status_code, 400)
        self.assertIn("voice_accent", res.data["errors"])
