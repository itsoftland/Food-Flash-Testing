"""
Dine Flash Buffet second voice (Jenny): Neerja output unchanged, Jenny audio isolated (Buffet
phrases and the shared Dine Flash clips), Jenny allowed in Buffet but not in Hospital Flash.
"""
import array
import hashlib
import math
import tempfile
from pathlib import Path
from unittest import mock

from django.test import RequestFactory, SimpleTestCase, TestCase, override_settings
from django.urls import reverse

from orders.buffet import generate_voice_clips as gen
from orders.buffet import restaurant_name_voice as rnv
from orders.buffet import voice_announcement as va
from orders.dine_flash import calling_settings as store
from orders.dine_flash import neerja_tts, voice_profiles
from orders.dine_flash import restaurant_name_voice as dine_rnv
from orders.tests_dine_flash_voice_announcement import _runs, _write_clip

RATE = 22050
NEERJA, JENNY = voice_profiles.NEERJA, voice_profiles.JENNY
BELL, N_OWN, N_SHARED, J_OWN, J_SHARED = 9, 100, 150, 200, 250


def tone(n, amp, freq=220.0):
    return array.array("h", (int(amp * math.sin(2 * math.pi * freq * i / RATE)) for i in range(n)))


class FakeVendor:
    vendor_id = 800706
    pk = 1
    admin_outlet_id = 1
    name = "Vaiga"
    alias_name = "Vaiga's"


def settings_with(voice, **extra):
    return {**store.BUILTIN_DEFAULTS, "voice_accent": voice, "announce_restaurant_name": True, **extra}


def _enable(case, patches):
    for p in patches:
        p.enable() if hasattr(p, "enable") else p.start()
        case.addCleanup(p.disable if hasattr(p, "disable") else p.stop)


# ── Neerja unchanged ────────────────────────────────────────────────────────

class BuffetNeerjaUnchangedTests(SimpleTestCase):
    """Values recorded from the Buffet code before Jenny was added."""

    # sha256 of build_announcement_wav from the committed clips (token, kind, tail, voice on, name).
    GOLDEN = {
        ("12", "order_ready", 900, True, False): "036e5635355faf7314da78d7c18ec19fe01f48c563c515d00293667dfd4e126c",
        ("12", "order_ready", 900, True, True): "995b6a2782f1e3bbd367a1696249697f2235ce00a95eb31a48a8cb56be4315ba",
        ("12", "order_ready", 900, False, True): "2f4497b0ae7c871b8e916e8fcb776317ab146c98567bda1269ce3a2e47d6f56e",
        ("105", "cancelled", 0, True, False): "ddad9ffa67d74887bbbdee7497c1476ba1fbc5ccfc92b7a4fe5e91de77719dcb",
        ("007", "item_cancelled", 900, True, False): "fe7aae3591b8554c49ea96c4b6ebe82e440d41d2cdc562633003d90395067f44",
        ("5000", "delivered", 0, True, False): "35e6c2296c34e8b0c9ce8d5e7bcf2679f6792025d91f43774c53be61e65d9e34",
        ("9999", "item_delivered", 900, True, False): "4f4199b8640c8cd5345eccf29671c7d0035435c4b22fc807fe4831067b792179",
        ("123456789012", "manager_message", 99999, True, False): "7c6417ba164cc30804fac0c91f978e5b91afbf4f0ce67e7a9fa67580405c1ec6",
    }
    NAME_KEYS = {"Vaiga's.": "1132887e82bcba27", "Food Flash Cafe.": "85647ea3976851d8", "Oottu-puraa.": "572614b9a6a20764"}

    def setUp(self):
        _enable(self, [mock.patch.dict(va._CLIP_CACHE, clear=True)])

    def test_announcement_bytes_identical_to_before(self):
        name = (1, 2, RATE, array.array("h", [((i * 37) % 4000) - 2000 for i in range(9000)]).tobytes())
        for (token, kind, tail, voice_on, with_name), digest in self.GOLDEN.items():
            with self.subTest(token=token, kind=kind, tail=tail, voice_on=voice_on, with_name=with_name):
                kwargs = {"voice_enabled": voice_on, "restaurant_name_clip": name if with_name else None}
                self.assertEqual(hashlib.sha256(va.build_announcement_wav(token, kind, tail, **kwargs)).hexdigest(), digest)
                explicit = va.build_announcement_wav(token, kind, tail, voice=NEERJA, **kwargs)
                self.assertEqual(hashlib.sha256(explicit).hexdigest(), digest)

    def test_neerja_folders_and_cache_keys_unchanged(self):
        for name in (*va.REQUIRED_CLIPS, va.NAME_JOIN_CLIP, "__bell__"):
            with self.subTest(name=name):
                self.assertEqual(va._voice_clip_path(name, NEERJA), va._clip_path(name))
        self.assertEqual(va._clip_path("order").parent, va.AUDIO_ROOT / "dine_flash_buffet" / "voice")
        self.assertEqual(va._clip_path("attention_please").parent, va.AUDIO_ROOT / "dine_flash" / "voice")
        va._read_clip("order")
        self.assertIn("order", va._CLIP_CACHE)  # Neerja keys stay bare clip names

    @override_settings(MEDIA_ROOT="/srv/media")
    def test_name_keys_and_paths_identical_to_before(self):
        for text, key in self.NAME_KEYS.items():
            with self.subTest(text=text):
                self.assertEqual(rnv.clip_key(text), key)
                self.assertEqual(rnv.clip_path("800706", text), Path("/srv/media/dine_flash_buffet/voice_names/800706") / f"{key}.wav")
                self.assertEqual(rnv.clip_path("800706", text, NEERJA), rnv.clip_path("800706", text))
        self.assertEqual(rnv.cache_root_for(NEERJA), rnv.cache_root())

    def test_neerja_synthesis_and_windows_fallback_unchanged(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")) as neural, \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=True), \
                mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip", return_value=tone(4000, 5000)) as win:
            self.assertIsNotNone(rnv._synthesize("Vaiga's."))
        neural.assert_called_once_with("Vaiga's.")
        win.assert_called_once_with("Vaiga's.")

    def test_generator_default_is_neerja_folder(self):
        self.assertEqual(gen.voice_dir(NEERJA), va.BUFFET_VOICE_DIR)
        self.assertEqual(gen.voice_dir(JENNY), va.AUDIO_ROOT / "dine_flash_buffet" / "voice_jenny")


# ── Jenny isolation ─────────────────────────────────────────────────────────

class BuffetJennyClipIsolationTests(SimpleTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.dirs = {key: root / key for key in ("n_own", "n_shared", "j_own", "j_shared")}
        for d in self.dirs.values():
            d.mkdir()
        _write_clip(root / "bell.wav", BELL)
        own = (*va.BUFFET_PHRASE_CLIPS, va.NAME_JOIN_CLIP)
        shared = (*va.SHARED_PHRASE_CLIPS, *va.NUMBER_CLIPS)
        for names, (n_dir, j_dir), (n_val, j_val) in ((own, ("n_own", "j_own"), (N_OWN, J_OWN)),
                                                      (shared, ("n_shared", "j_shared"), (N_SHARED, J_SHARED))):
            for name in names:
                _write_clip(self.dirs[n_dir] / f"{name}.wav", n_val)
                _write_clip(self.dirs[j_dir] / f"{name}.wav", j_val)
        _enable(self, [
            mock.patch.object(va, "BUFFET_VOICE_DIR", self.dirs["n_own"]),
            mock.patch.object(va, "SHARED_VOICE_DIR", self.dirs["n_shared"]),
            mock.patch.object(va, "BUFFET_JENNY_VOICE_DIR", self.dirs["j_own"]),
            mock.patch.object(va, "SHARED_JENNY_VOICE_DIR", self.dirs["j_shared"]),
            mock.patch.object(va, "BELL_PATH", root / "bell.wav"),
            mock.patch.dict(va._CLIP_CACHE, clear=True),
        ])

    def spoken(self, wav):
        return {value for value, _ in _runs(wav)[1]} - {0, BELL}

    def test_each_voice_reads_only_its_own_buffet_and_shared_folders(self):
        for kind in va.ANNOUNCEMENT_KINDS:
            with self.subTest(kind=kind):
                # every kind joins a Buffet phrase with shared clips ("Attention please.", numbers …)
                self.assertEqual(self.spoken(va.build_announcement_wav("12", kind, 900, voice=NEERJA)), {N_OWN, N_SHARED})
                self.assertEqual(self.spoken(va.build_announcement_wav("12", kind, 900, voice=JENNY)), {J_OWN, J_SHARED})

    def test_cache_keeps_voices_apart_and_shares_only_the_bell(self):
        self.assertNotEqual(va._read_clip("order", NEERJA)[3], va._read_clip("order", JENNY)[3])
        self.assertNotEqual(va._read_clip("attention_please", NEERJA)[3], va._read_clip("attention_please", JENNY)[3])
        self.assertIs(va._read_clip("__bell__", JENNY), va._read_clip("__bell__", NEERJA))
        self.assertEqual(sorted(k for k in va._CLIP_CACHE if isinstance(k, tuple)), [(JENNY, "attention_please"), (JENNY, "order")])

    def test_missing_jenny_buffet_clip_is_reported_never_borrowed(self):
        (self.dirs["j_own"] / "order.wav").unlink()
        with self.assertRaises(va.MissingVoiceClips) as ctx:
            va.build_announcement_wav("12", "order_ready", voice=JENNY)
        self.assertEqual(ctx.exception.missing, ["order"])
        self.assertEqual(va.missing_clips(voice=JENNY), ["order"])
        self.assertEqual(va.missing_clips(voice=NEERJA), [])

    def test_missing_jenny_shared_clip_is_reported_never_borrowed(self):
        (self.dirs["j_shared"] / "attention_please.wav").unlink()
        (self.dirs["j_shared"] / "7.wav").unlink()
        with self.assertRaises(va.MissingVoiceClips) as ctx:
            va.build_announcement_wav("27", "cancelled", voice=JENNY)  # twenty + seven
        self.assertEqual(ctx.exception.missing, ["7", "attention_please"])
        self.assertEqual(va._voice_clip_path("attention_please", JENNY).parent, self.dirs["j_shared"])

    def test_jenny_buffet_folder_overrides_shared_within_the_voice(self):
        _write_clip(self.dirs["j_own"] / "attention_please.wav", 222)  # same rule as Neerja: Buffet folder first
        self.assertEqual(self.spoken(va.build_announcement_wav("12", "cancelled", voice=JENNY)), {222, J_OWN, J_SHARED})

    def test_jenny_name_joins_only_jenny_phrase(self):
        name = (1, 2, RATE, array.array("h", [J_OWN] * 30).tobytes())
        self.assertEqual(self.spoken(va.build_announcement_wav("12", "order_ready", 0, voice=JENNY, restaurant_name_clip=name)), {J_OWN, J_SHARED})
        (self.dirs["j_own"] / f"{va.NAME_JOIN_CLIP}.wav").unlink()  # no Jenny join: name left out, never Neerja's join
        va._CLIP_CACHE.clear()  # as in a fresh process (clips are cached for the process lifetime)
        wav = va.build_announcement_wav("12", "order_ready", 0, voice=JENNY, restaurant_name_clip=name)
        self.assertEqual(self.spoken(wav), {J_OWN, J_SHARED})
        self.assertNotIn(va.NAME_JOIN_CLIP, va._CLIP_CACHE)

    def test_unknown_voice_is_refused(self):
        with self.assertRaises(ValueError):
            va.build_announcement_wav("12", "order_ready", voice="foreign")

    @override_settings(PROJECT_NAME="dine_flash_buffet")
    def test_endpoint_plays_the_outlet_voice_and_404s_on_missing_jenny_clips(self):
        request = RequestFactory().get("/dine_flash_buffet/api/buffet-voice-audio/", {"token_no": "12", "kind": "cancelled", "vendor_id": "800706"})
        for voice, values in ((NEERJA, {N_OWN, N_SHARED}), (JENNY, {J_OWN, J_SHARED})):
            with self.subTest(voice=voice), mock.patch.object(va, "_outlet_voice_settings", return_value=(0, True, None, voice)):
                resp = va.buffet_voice_audio(request)
                self.assertEqual(resp.status_code, 200)
                self.assertEqual(self.spoken(resp.content), values)
        for p in self.dirs["j_shared"].glob("*.wav"):
            p.unlink()
        with mock.patch.object(va, "_outlet_voice_settings", return_value=(0, True, None, JENNY)):
            resp = va.buffet_voice_audio(request)
        self.assertEqual(resp.status_code, 404)
        self.assertIn(b"voice_clips_missing", resp.content)
        self.assertIn(b"attention_please", resp.content)


class BuffetOutletVoiceSettingsTests(SimpleTestCase):
    def resolve(self, source, values):
        vendor_qs = mock.MagicMock()
        vendor_qs.filter.return_value.only.return_value.first.return_value = FakeVendor()
        return (
            mock.patch("vendors.models.Vendor.objects", vendor_qs),
            mock.patch("orders.dine_flash.calling_settings.resolve_for_vendor",
                       return_value={"source": source, "version": "v", "settings": values}),
        )

    def test_saved_voice_is_returned_with_a_name_of_that_voice(self):
        p1, p2 = self.resolve("outlet", settings_with(JENNY, voice_interval_sec=2))
        with p1, p2, mock.patch.object(rnv, "ensure_clip", return_value="jenny-name") as ensure:
            self.assertEqual(va._outlet_voice_settings("800706", 900, "order_ready"), (2000, True, "jenny-name", JENNY))
            self.assertEqual(va._outlet_voice_options("800706", 900, "order_ready"), (2000, True, "jenny-name"))
        self.assertEqual(ensure.call_args.args[1]["voice_accent"], JENNY)

    def test_nothing_saved_or_no_outlet_is_neerja(self):
        p1, p2 = self.resolve("builtin", settings_with(JENNY))
        with p1, p2:
            self.assertEqual(va._outlet_voice_settings("800706", 900, "order_ready"), (900, True, None, NEERJA))
        self.assertEqual(va._outlet_voice_settings("", 900, "order_ready"), (900, True, None, NEERJA))


class BuffetJennyNameCacheTests(SimpleTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.media = Path(tmp.name)
        _enable(self, [
            override_settings(MEDIA_ROOT=tmp.name),
            mock.patch.dict(rnv._clip_cache, clear=True),
            mock.patch.dict(rnv._vendor_locks, clear=True),
            mock.patch.object(rnv, "_get_executor", side_effect=AssertionError("no background pool in these tests")),
        ])

    def test_jenny_key_folder_and_engine(self):
        path = rnv.clip_path("800706", "Vaiga's.", JENNY)
        self.assertEqual(path.parent, self.media / "dine_flash_buffet" / "voice_names_jenny" / "800706")
        jenny_key = dine_rnv.clip_key("Vaiga's.", JENNY)
        self.assertEqual(path.name, f"{jenny_key}.wav")
        self.assertNotEqual(path.parent, dine_rnv.clip_path("800706", "Vaiga's.", JENNY).parent)  # Dine Flash cache is separate
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as synth:
            self.assertTrue(rnv.generate("800706", "Vaiga's.", JENNY))
        synth.assert_called_once_with("Vaiga's.", voice="en-US-JennyNeural", rate="-6%")
        self.assertTrue(path.is_file())
        self.assertFalse((self.media / "dine_flash_buffet" / "voice_names").exists())

    def test_writing_one_voice_never_deletes_the_other(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)):
            self.assertTrue(rnv.generate("800706", "Vaiga's."))
            self.assertTrue(rnv.generate("800706", "Vaiga's.", JENNY))
            self.assertTrue(rnv.generate("800706", "Vaiga Kitchen.", JENNY))  # rename: old Jenny clip removed
        self.assertTrue(rnv.clip_path("800706", "Vaiga's.").is_file())
        self.assertFalse(rnv.clip_path("800706", "Vaiga's.", JENNY).is_file())
        self.assertTrue(rnv.clip_path("800706", "Vaiga Kitchen.", JENNY).is_file())

    def test_jenny_failure_drops_the_name_without_windows_heera(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")), \
                mock.patch.object(rnv.windows_speech_fallback, "is_supported", return_value=True), \
                mock.patch.object(rnv.windows_speech_fallback, "synthesize_clip") as win:
            self.assertIsNone(rnv.ensure_clip(FakeVendor(), settings_with(JENNY)))
        win.assert_not_called()

    def test_ensure_and_cached_clip_follow_the_saved_voice(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as synth:
            self.assertIsNotNone(rnv.ensure_clip(FakeVendor(), settings_with(JENNY)))
            self.assertIsNotNone(rnv.ensure_clip(FakeVendor(), settings_with(NEERJA)))
        self.assertEqual(synth.call_args_list, [mock.call("Vaiga's.", voice="en-US-JennyNeural", rate="-6%"), mock.call("Vaiga's.")])
        self.assertIsNotNone(rnv.cached_clip(FakeVendor(), settings_with(JENNY)))
        self.assertIsNotNone(rnv.cached_clip(FakeVendor(), settings_with(NEERJA)))

    def test_schedule_passes_the_voice_and_keeps_neerja_call(self):
        with mock.patch.object(rnv, "_get_executor") as ex:
            self.assertTrue(rnv.schedule("800706", "Vaiga's.", JENNY))
            self.assertTrue(rnv.schedule("800707", "Vaiga's."))
        self.assertEqual(ex.return_value.submit.call_args_list,
                         [mock.call(rnv.generate, "800706", "Vaiga's.", JENNY), mock.call(rnv.generate, "800707", "Vaiga's.")])


class BuffetGeneratorTests(SimpleTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        _enable(self, [
            mock.patch.object(va, "BUFFET_VOICE_DIR", self.root / "voice"),
            mock.patch.object(va, "BUFFET_JENNY_VOICE_DIR", self.root / "voice_jenny"),
        ])

    def run_gen(self, *argv):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as synth, mock.patch("builtins.print"):
            code = gen.main(list(argv))
        return code, synth

    def test_jenny_writes_only_its_own_buffet_folder(self):
        code, synth = self.run_gen("--voice", "jenny")
        self.assertEqual(code, 0)
        self.assertEqual(sorted(p.stem for p in (self.root / "voice_jenny").iterdir()), sorted(gen.CLIPS))
        self.assertFalse((self.root / "voice").exists())
        synth.assert_any_call("Order", voice="en-US-JennyNeural", rate="-6%")

    def test_only_and_out_for_auditions(self):
        out = self.root / "audition"
        code, _ = self.run_gen("--voice", "jenny", "--only", "is_ready_at", "--out", str(out))
        self.assertEqual(code, 0)
        self.assertEqual([p.name for p in out.iterdir()], ["is_ready_at.wav"])
        self.assertFalse((self.root / "voice_jenny").exists())

    def test_default_is_neerja_into_the_neerja_folder(self):
        code, synth = self.run_gen("--only", "order")
        self.assertEqual(code, 0)
        self.assertTrue((self.root / "voice" / "order.wav").is_file())
        synth.assert_called_once_with("Order", voice="en-IN-NeerjaNeural", rate="-6%")

    def test_unknown_voice_or_clip_rejected(self):
        for argv in (["--voice", "foreign"], ["--only", "booking"]):
            with self.subTest(argv=argv), self.assertRaises(SystemExit), mock.patch("sys.stderr"):
                gen.main(argv)


class RepoBuffetJennyClipTests(SimpleTestCase):
    """The committed Buffet Jenny set plus the shared Dine Flash Jenny clips it uses."""

    def setUp(self):
        _enable(self, [mock.patch.dict(va._CLIP_CACHE, clear=True)])

    def test_buffet_jenny_clips_present_and_match_bell_format(self):
        import wave

        with wave.open(str(va.BELL_PATH), "rb") as wf:
            bell = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate())
        self.assertEqual(sorted(p.stem for p in va.BUFFET_JENNY_VOICE_DIR.glob("*.wav")), sorted(gen.CLIPS))
        self.assertEqual(va.missing_clips((*va.REQUIRED_CLIPS, va.NAME_JOIN_CLIP), voice=JENNY), [])
        for name in gen.CLIPS:
            with self.subTest(name=name), wave.open(str(va.BUFFET_JENNY_VOICE_DIR / f"{name}.wav"), "rb") as wf:
                self.assertEqual((wf.getnchannels(), wf.getsampwidth(), wf.getframerate()), bell)
                self.assertGreater(wf.getnframes(), RATE // 5)
                self.assertNotEqual((va.BUFFET_JENNY_VOICE_DIR / f"{name}.wav").read_bytes(),
                                    (va.BUFFET_VOICE_DIR / f"{name}.wav").read_bytes())

    def test_shared_clips_come_from_the_dine_flash_jenny_set(self):
        for name in (*va.SHARED_PHRASE_CLIPS, *va.NUMBER_CLIPS):
            with self.subTest(name=name):
                self.assertEqual(va._voice_clip_path(name, JENNY), va.SHARED_JENNY_VOICE_DIR / f"{name}.wav")

    def test_every_kind_builds_and_differs_from_neerja(self):
        for kind in va.ANNOUNCEMENT_KINDS:
            with self.subTest(kind=kind):
                jenny = va.build_announcement_wav("105", kind, tail_ms=900, voice=JENNY)
                self.assertTrue(jenny)
                self.assertNotEqual(jenny, va.build_announcement_wav("105", kind, tail_ms=900))


# ── Cross-flavour protection ────────────────────────────────────────────────

class BuffetFlavourValidationTests(SimpleTestCase):
    def test_buffet_and_dine_flash_accept_jenny(self):
        for project in ("dine_flash_buffet", "dine_flash"):
            with self.subTest(project=project), override_settings(PROJECT_NAME=project):
                self.assertEqual(store.validate_settings({"voice_accent": "jenny"})["voice_accent"], JENNY)
                self.assertEqual(store.validate_settings({"voice_accent": "indian"})["voice_accent"], NEERJA)
                with self.assertRaises(store.CallingSettingsError):
                    store.validate_settings({"voice_accent": "foreign"})

    def test_hospital_flash_accepts_jenny_other_flavours_do_not(self):
        with override_settings(PROJECT_NAME="hospital_flash"):
            self.assertEqual(store.allowed_voice_accents(), ("indian", "jenny"))
        for project in ("food_flash", "cms"):
            with self.subTest(project=project), override_settings(PROJECT_NAME=project):
                with self.assertRaises(store.CallingSettingsError) as ctx:
                    store.validate_settings({"voice_accent": "jenny"})
                self.assertEqual(ctx.exception.errors["voice_accent"], "only Indian Female (Neerja) is available")

    def test_jenny_flavours_and_voice_lists_agree(self):
        self.assertEqual(store.JENNY_FLAVOURS, ("dine_flash", "dine_flash_buffet", "hospital_flash"))
        self.assertEqual(store.DINE_FLASH_VOICE_ACCENTS, voice_profiles.VOICES)


# ── End to end: Buffet settings API → saved voice → version → announcement audio ─

class BuffetJennySettingsEndToEndTests(TestCase):
    def setUp(self):
        from rest_framework.test import APIClient

        from orders.tests_dine_flash_calling_settings import make_company

        self.user, self.company, (self.o1, self.o2) = make_company("buffet", [800706, 800707])
        self.api = APIClient()
        self.api.force_authenticate(self.user)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.media = Path(tmp.name)
        _enable(self, [
            override_settings(PROJECT_NAME="dine_flash_buffet", MEDIA_ROOT=tmp.name),
            mock.patch("company.buffet_calling_settings_views._on_settings_saved"),
            mock.patch.dict(va._CLIP_CACHE, clear=True),
            mock.patch.dict(rnv._clip_cache, clear=True),
            mock.patch.dict(rnv._vendor_locks, clear=True),
        ])

    def post(self, body, url_name="company:buffet_calling_settings_api"):
        return self.api.post(reverse(url_name), body, format="json")

    def save_company(self, **values):
        return self.post({"action": "save_company", "settings": values})

    def options(self):
        return [o["value"] for o in self.api.get(reverse("company:buffet_calling_settings_api")).data["voice_options"]]

    def voice(self, vendor, kind="cancelled"):
        request = RequestFactory().get("/dine_flash_buffet/api/buffet-voice-audio/", {"token_no": "12", "kind": kind, "vendor_id": str(vendor.vendor_id)})
        resp = va.buffet_voice_audio(request)
        self.assertEqual(resp.status_code, 200, resp.content[:200])
        return resp.content

    def without(self, attr, missing):
        """Point one Jenny folder at a copy of itself that lacks `missing`."""
        import shutil

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        copy = Path(tmp.name) / "copy"
        shutil.copytree(getattr(va, attr), copy)
        (copy / f"{missing}.wav").unlink()
        return mock.patch.object(va, attr, copy)

    def test_buffet_offers_and_saves_both_voices(self):
        self.assertEqual(self.options(), [NEERJA, JENNY])
        self.assertEqual(self.save_company(voice_accent="jenny").status_code, 200)
        self.assertEqual(self.post({"action": "save_outlet", "vendor": self.o2.pk, "settings": {"voice_accent": "indian"}}).status_code, 200)
        self.assertEqual(store.resolve_for_vendor(self.o1)["settings"]["voice_accent"], JENNY)
        self.assertEqual(store.resolve_for_vendor(self.o2)["settings"]["voice_accent"], NEERJA)
        rows = {o["vendor_id"]: o["effective"]["settings"]["voice_accent"]
                for o in self.api.get(reverse("company:buffet_calling_settings_api")).data["outlets"]}
        self.assertEqual(rows, {800706: JENNY, 800707: NEERJA})

    def test_builtin_default_stays_neerja(self):
        company = self.api.get(reverse("company:buffet_calling_settings_api")).data["company_default"]
        self.assertEqual((company["source"], company["settings"]["voice_accent"]), ("builtin", NEERJA))

    def test_jenny_hidden_and_refused_when_any_clip_is_missing(self):
        cases = (("BUFFET_JENNY_VOICE_DIR", "order"), ("BUFFET_JENNY_VOICE_DIR", va.NAME_JOIN_CLIP),
                 ("SHARED_JENNY_VOICE_DIR", "attention_please"), ("SHARED_JENNY_VOICE_DIR", "70"))
        for attr, missing in cases:
            with self.subTest(folder=attr, missing=missing), self.without(attr, missing):
                self.assertEqual(self.options(), [NEERJA])
                for body in ({"action": "save_company", "settings": {"voice_accent": "jenny"}},
                             {"action": "save_outlet", "vendor": self.o1.pk, "settings": {"voice_accent": "jenny"}},
                             {"action": "apply_all", "confirm": True, "expected_override_vendors": [], "settings": {"voice_accent": "jenny"}}):
                    res = self.post(body)
                    self.assertEqual(res.status_code, 400, body["action"])
                    self.assertIn("voice_accent", res.data["errors"])
                self.assertEqual(self.save_company(voice_accent="indian").status_code, 200)  # Neerja always saves
        self.assertEqual(store.resolve_for_vendor(self.o1)["settings"]["voice_accent"], NEERJA)

    def test_switching_voice_changes_version_and_audio(self):
        from orders.buffet.calling_settings_public import PUBLIC_FIELDS, push_settings_fields

        self.save_company(voice_accent="indian")
        neerja_version = store.resolve_for_vendor(self.o1)["version"]
        neerja_audio = self.voice(self.o1)
        self.assertEqual(neerja_audio, va.build_announcement_wav("12", "cancelled", 1000))

        self.save_company(voice_accent="jenny")
        jenny_version = store.resolve_for_vendor(self.o1)["version"]
        self.assertNotEqual(jenny_version, neerja_version)                         # the page's voice URL `v`
        self.assertEqual(push_settings_fields(self.o1)["calling_settings_version"], jenny_version)
        public = self.client.get(reverse("buffet_calling_settings"), {"vendor_id": "800706"})
        self.assertEqual(public.status_code, 200)
        self.assertEqual(public.json()["version"], jenny_version)
        self.assertNotIn("voice_accent", PUBLIC_FIELDS)
        self.assertNotIn("voice_accent", public.json()["calling_settings"])
        jenny_audio = self.voice(self.o1)
        self.assertEqual(jenny_audio, va.build_announcement_wav("12", "cancelled", 1000, voice=JENNY))
        self.assertNotEqual(jenny_audio, neerja_audio)

        self.save_company(voice_accent="indian")                                   # and back: identical Neerja audio
        self.assertEqual(store.resolve_for_vendor(self.o1)["version"], neerja_version)
        self.assertEqual(self.voice(self.o1), neerja_audio)

    def test_restaurant_name_follows_the_voice_and_both_caches_survive(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=tone(4000, 5000)) as synth, \
                mock.patch.object(rnv, "_get_executor"):
            self.save_company(voice_accent="jenny", announce_restaurant_name=True)
            jenny_wav = self.voice(self.o1, "order_ready")
            self.save_company(voice_accent="indian")
            neerja_wav = self.voice(self.o1, "order_ready")
        self.assertEqual(synth.call_args_list, [mock.call("Outlet 800706.", voice="en-US-JennyNeural", rate="-6%"),
                                                mock.call("Outlet 800706.")])
        self.assertEqual(len(list((self.media / "dine_flash_buffet" / "voice_names_jenny" / "800706").glob("*.wav"))), 1)
        self.assertEqual(len(list((self.media / "dine_flash_buffet" / "voice_names" / "800706").glob("*.wav"))), 1)
        self.assertFalse((self.media / "dine_flash").exists())                       # never the Dine Flash name caches
        jenny_name = rnv._read(rnv.clip_path(800706, "Outlet 800706.", JENNY))
        neerja_name = rnv._read(rnv.clip_path(800706, "Outlet 800706."))
        self.assertEqual(jenny_wav, va.build_announcement_wav("12", "order_ready", 1000, restaurant_name_clip=jenny_name, voice=JENNY))
        self.assertEqual(neerja_wav, va.build_announcement_wav("12", "order_ready", 1000, restaurant_name_clip=neerja_name))

    def test_unknown_voice_rejected(self):
        res = self.save_company(voice_accent="foreign")
        self.assertEqual(res.status_code, 400)
        self.assertIn("voice_accent", res.data["errors"])

    def test_hospital_api_saves_jenny_independently_of_buffet_clips(self):
        # Hospital Flash synthesizes whole sentences (no recorded clips), so no clip check applies there.
        with override_settings(PROJECT_NAME="hospital_flash"), self.without("BUFFET_JENNY_VOICE_DIR", "order"):
            url = "company:hospital_calling_settings_api"
            res = self.post({"action": "save_company", "settings": {"voice_accent": "jenny"}}, url)
            self.assertEqual(res.status_code, 200)
            self.assertEqual(self.post({"action": "save_company", "settings": {"voice_accent": "foreign"}}, url).status_code, 400)

    def test_buffet_endpoints_are_buffet_only(self):
        with override_settings(PROJECT_NAME="dine_flash"):
            self.assertEqual(self.api.get(reverse("company:buffet_calling_settings_api")).status_code, 404)
