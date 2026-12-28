"""
Hospital Flash second voice (Jenny): Neerja sentences unchanged, Jenny sentences cached, locked,
backed off and pruned on their own, never served from Neerja (or Heera), Jenny accepted in Hospital
Flash, Dine Flash and Buffet but no other flavour.
"""
import array
import hashlib
import os
import time
from pathlib import Path
from unittest import mock

from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from orders.dine_flash import calling_settings as store
from orders.dine_flash import neerja_tts, voice_profiles
from orders.hospital import calling_settings_public as public
from orders.hospital import voice_announcement as va
from orders.tests_dine_flash_calling_settings import make_company
from orders.tests_hospital_voice_announcement import _TempMedia, _fake_samples
from vendors.models import Order, Utility, VendorConfig

NEERJA, JENNY = voice_profiles.NEERJA, voice_profiles.JENNY
JENNY_CALL = {"voice": "en-US-JennyNeural", "rate": "-6%"}
SENTENCE = "Token 12. Please proceed to the Cardiology department. Your token is now being called."
PLAIN = "Token LAB-1. Please proceed to the Lab department. Your token is now being called."


def _neerja_samples():
    return array.array("h", [3000, -3000] * 16000)


def _jenny_samples():
    return array.array("h", [2000, -2000] * 16000)


def settings_with(voice, **extra):
    return {**store.BUILTIN_DEFAULTS, "voice_accent": voice, **extra}


# ── Neerja unchanged ────────────────────────────────────────────────────────

class HospitalNeerjaUnchangedTests(SimpleTestCase):
    """Values recorded from the Hospital code before Jenny was added."""

    # (kind, template selection, token, department, hospital name) -> (spoken text, sentence key)
    SENTENCES = {
        ("called", None, "12", "Cardiology", ""): (SENTENCE, "d059203fb9af62660db6d75a"),
        ("called", None, "12", "Cardiology", "City Hospital."):
            ("City Hospital. " + SENTENCE, "9840203d0bbc855d49b714c9"),
        ("called", "template_a", "LAB-3", "Lab", "Sree Narayana Hospital."):
            ("Sree Narayana Hospital. Patient LAB-3, kindly proceed to the Lab.", "5fd09a6effe75a32d276cd34"),
        ("waiting", "template_b", "12", "Cardiology", "City Hospital."):
            ("Token 12 is waiting for Cardiology. We will announce when it is your turn.", "8998943cfa4e4725b945c87b"),
        ("completed", "default", "LAB-3", "Lab", "City Hospital."):
            ("Token LAB-3. Your consultation is complete. Thank you.", "c8893fdca753ddfd47828aca"),
        ("manager_message", None, "", "", ""):
            ("You have a new message from the hospital staff. Please check your mobile.", "981745916243ff9db0de76d1"),
    }
    # sha256 of build_announcement_wav(clip, tail) for a fixed synthetic sentence clip (None = bell only)
    WAVS = {
        (True, 0): "a396fecaba8ee105b71930f6b603d43b85cdcc24e540078a10b782367dd931d1",
        (True, 900): "d8f30b3923dc2c616e9ea0111320a36c88d093d8d5a0d8cb2dfd1c21cadb9b4e",
        (True, 99999): "2638df116ef770f8f7f3eaed61c4eac5c78807a52463780632b6cf2d1188f60b",
        (False, 900): "2f4497b0ae7c871b8e916e8fcb776317ab146c98567bda1269ce3a2e47d6f56e",
    }

    def test_spoken_text_keys_and_paths_identical_to_before(self):
        for (kind, selected, token, department, name), (text, key) in self.SENTENCES.items():
            templates = {kind: {"selected": selected}} if selected else {}
            spoken = va.spoken_text(kind, token, department, templates)
            full = va.with_hospital_name(spoken, name) if name and kind in va.NAME_KINDS else spoken
            with self.subTest(kind=kind, selected=selected, name=name), override_settings(MEDIA_ROOT="/srv/media"):
                self.assertEqual(full, text)
                self.assertEqual(va.clip_key(full), key)
                self.assertEqual(va.clip_key(full, NEERJA), key)
                self.assertEqual(va.clip_path("990001", full), Path("/srv/media/hospital_flash/voice/990001") / f"{key}.wav")
                self.assertEqual(va.cache_root_for(NEERJA), va.cache_root())

    def test_announcement_bytes_identical_to_before(self):
        clip = (1, 2, 22050, array.array("h", [((i * 53) % 3000) - 1500 for i in range(7000)]).tobytes())
        for (with_clip, tail), digest in self.WAVS.items():
            with self.subTest(with_clip=with_clip, tail=tail):
                wav = va.build_announcement_wav(clip if with_clip else None, tail)
                self.assertEqual(hashlib.sha256(wav).hexdigest(), digest)

    def test_neerja_call_and_windows_fallback_unchanged(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")) as neural, \
                mock.patch.object(va.windows_speech_fallback, "is_supported", return_value=True), \
                mock.patch.object(va.windows_speech_fallback, "synthesize_clip", return_value=_fake_samples()) as win:
            self.assertIsNotNone(va._synthesize(SENTENCE))
            self.assertIsNotNone(va._synthesize(SENTENCE, NEERJA))
        self.assertEqual(neural.call_args_list, [mock.call(SENTENCE)] * 2)   # one argument, as always
        self.assertEqual(win.call_args_list, [mock.call(SENTENCE)] * 2)

    def test_unknown_voice_refused(self):
        for call in (lambda: va.clip_key("x", "foreign"), lambda: va.clip_path("990001", "x", "foreign"),
                     lambda: va._synthesize("x", "foreign")):
            with self.assertRaises(ValueError):
                call()


# ── Jenny cache, locks, backoff, pruning ────────────────────────────────────

class HospitalJennyCacheTests(_TempMedia, SimpleTestCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.dict(va._key_locks, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_jenny_key_and_folder(self):
        self.assertEqual(voice_profiles.tts_params(JENNY), ("en-US-JennyNeural", "-6%"))
        self.assertNotEqual(va.clip_key(SENTENCE, JENNY), va.clip_key(SENTENCE))
        path = va.clip_path("990001", SENTENCE, JENNY)
        self.assertEqual(path.parent, Path(self.media) / "hospital_flash" / "voice_jenny" / "990001")
        self.assertEqual(va.cache_root_for(JENNY), Path(self.media) / "hospital_flash" / "voice_jenny")

    def test_jenny_synthesizes_with_jenny_into_its_own_folder_once(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=_jenny_samples()) as synth:
            first = va.ensure_clip("990001", SENTENCE, JENNY)
            second = va.ensure_clip("990001", SENTENCE, JENNY)
        synth.assert_called_once_with(SENTENCE, **JENNY_CALL)
        self.assertEqual(first, second)
        self.assertEqual(first, va.clip_path("990001", SENTENCE, JENNY))
        self.assertFalse((Path(self.media) / "hospital_flash" / "voice").exists())

    def test_both_voices_cache_the_same_sentence_separately(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=lambda t, *a, **k: _jenny_samples() if k else _neerja_samples()):
            neerja = va.ensure_clip("990001", SENTENCE)
            jenny = va.ensure_clip("990001", SENTENCE, JENNY)
        self.assertNotEqual(neerja, jenny)
        self.assertNotEqual(neerja.read_bytes(), jenny.read_bytes())
        self.assertEqual(va._read_wav(jenny)[3], va._read_wav(va.clip_path("990001", SENTENCE, JENNY))[3])

    def test_jenny_failure_is_404_never_heera_never_neerja(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=_neerja_samples()):
            neerja = va.ensure_clip("990001", SENTENCE)                       # Neerja's copy exists
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")) as synth, \
                mock.patch.object(va.windows_speech_fallback, "is_supported", return_value=True), \
                mock.patch.object(va.windows_speech_fallback, "synthesize_clip") as win:
            self.assertIsNone(va.ensure_clip("990001", SENTENCE, JENNY))
        win.assert_not_called()
        synth.assert_called_once_with(SENTENCE, **JENNY_CALL)
        self.assertFalse(va.clip_path("990001", SENTENCE, JENNY).exists())
        self.assertTrue(neerja.exists())

    def test_failure_backoff_is_per_voice(self):
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=neerja_tts.SynthesisError("offline")) as synth, \
                mock.patch.object(va.windows_speech_fallback, "is_supported", return_value=False):
            self.assertIsNone(va.ensure_clip("990001", SENTENCE, JENNY))
            self.assertIsNone(va.ensure_clip("990001", SENTENCE, JENNY))        # backed off: no second try
        self.assertEqual(synth.call_count, 1)
        self.assertIn(str(va.clip_path("990001", SENTENCE, JENNY)), va._failed_at)
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=_neerja_samples()) as synth:
            self.assertIsNotNone(va.ensure_clip("990001", SENTENCE))            # Neerja is not backed off
        synth.assert_called_once_with(SENTENCE)

    def test_locks_are_per_voice(self):
        neerja_key, jenny_key = str(va.clip_path("990001", SENTENCE)), str(va.clip_path("990001", SENTENCE, JENNY))
        self.assertNotEqual(neerja_key, jenny_key)
        self.assertIsNot(va._key_lock(neerja_key), va._key_lock(jenny_key))

    def test_pruning_is_per_voice_folder(self):
        old = time.time() - va.CACHE_MAX_AGE_S - 10
        stale = {}
        for voice in (NEERJA, JENNY):
            path = va.clip_path("990001", f"Old {voice}.", voice)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"x")
            os.utime(path, (old, old))
            stale[voice] = path
        with mock.patch.object(neerja_tts, "synthesize_clip", return_value=_jenny_samples()):
            va.ensure_clip("990001", SENTENCE, JENNY)
        self.assertFalse(stale[JENNY].exists())
        self.assertTrue(stale[NEERJA].exists())


class HospitalVoiceSettingsTests(SimpleTestCase):
    VENDOR = type("V", (), {"vendor_id": 990001, "pk": 1, "name": "City Hospital Pvt", "alias_name": "City Hospital"})()

    def resolve(self, source, values):
        return mock.patch.object(store, "resolve_for_vendor", return_value={"source": source, "version": "v", "settings": values})

    def test_saved_voice_and_three_value_contract(self):
        with self.resolve("outlet", settings_with(JENNY, voice_interval_sec=2, announce_restaurant_name=True)):
            self.assertEqual(va._voice_settings(self.VENDOR, 900), (2000, True, "City Hospital.", JENNY))
            self.assertEqual(va._voice_options(self.VENDOR, 900), (2000, True, "City Hospital."))
        with self.resolve("company", settings_with(NEERJA)):
            self.assertEqual(va._voice_settings(self.VENDOR, 900), (1000, True, "", NEERJA))

    def test_nothing_saved_or_error_is_neerja(self):
        with self.resolve("builtin", settings_with(JENNY)):
            self.assertEqual(va._voice_settings(self.VENDOR, 900), (900, True, "", NEERJA))
        with mock.patch.object(store, "resolve_for_vendor", side_effect=RuntimeError("db down")), \
                self.assertLogs("orders.hospital.voice_announcement", "ERROR"):
            self.assertEqual(va._voice_settings(self.VENDOR, 900), (900, True, "", NEERJA))


# ── Endpoint end to end ─────────────────────────────────────────────────────

@override_settings(PROJECT_NAME="hospital_flash")
class HospitalJennyEndpointTests(_TempMedia, TestCase):
    def setUp(self):
        super().setUp()
        self.user, self.company, (self.vendor,) = make_company("hj", [990001])
        VendorConfig.objects.get_or_create(vendor=self.vendor)
        lab = Utility.objects.create(vendor=self.vendor, utility_name="Lab Internal", display_name="Lab",
                                     display_code="LAB", department_type=Utility.DEPARTMENT_TYPE_INDIVIDUAL)
        self.order = Order.objects.create(vendor=self.vendor, utility=lab, token_no=7, table_booking_no="LAB-1", status="waiting")
        self.api = APIClient()
        self.api.force_authenticate(self.user)
        patcher = mock.patch.dict(va._key_locks, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def save(self, **values):
        res = self.api.post(reverse("company:hospital_calling_settings_api"), {"action": "save_company", "settings": values}, format="json")
        self.assertEqual(res.status_code, 200, getattr(res, "data", None))

    def get(self, kind="called", synth=None, **patches):
        params = {"booking_id": str(self.order.id), "booking_no": "LAB-1", "vendor_id": "990001", "kind": kind, "tail_ms": "0"}
        engine = synth or (lambda t, *a, **k: _jenny_samples() if k else _neerja_samples())
        with mock.patch.object(neerja_tts, "synthesize_clip", side_effect=engine) as fake, \
                mock.patch.object(va.windows_speech_fallback, "is_supported", return_value=patches.get("windows", False)), \
                mock.patch.object(va.windows_speech_fallback, "synthesize_clip", return_value=_neerja_samples()) as win:
            res = self.client.get(reverse("hospital_voice_audio"), params)
        return res, fake, win

    def test_jenny_outlet_gets_a_jenny_sentence(self):
        self.save(voice_accent="jenny")
        res, synth, _ = self.get()
        self.assertEqual(res.status_code, 200)
        synth.assert_called_once_with(PLAIN, **JENNY_CALL)
        path = va.clip_path("990001", PLAIN, JENNY)
        self.assertEqual(res.content, va.build_announcement_wav(va._read_wav(path), 1000))

    def test_hospital_name_only_for_called_and_in_jenny(self):
        self.save(voice_accent="jenny", announce_restaurant_name=True, voice_pronunciation_text="City Hospital")
        _, synth, _ = self.get("called")
        synth.assert_called_once_with(f"City Hospital. {PLAIN}", **JENNY_CALL)
        for kind in ("waiting", "completed", "cancelled", "pre_announcement", "manager_message"):
            with self.subTest(kind=kind):
                _, synth, _ = self.get(kind)
                self.assertNotIn("City Hospital", synth.call_args.args[0])
                self.assertEqual(synth.call_args.kwargs, JENNY_CALL)

    def test_name_fallback_stays_in_jenny(self):
        self.save(voice_accent="jenny", announce_restaurant_name=True, voice_pronunciation_text="City Hospital")

        def engine(text, *a, **k):
            if text.startswith("City Hospital"):
                raise neerja_tts.SynthesisError("name failed")
            return _jenny_samples()
        res, synth, win = self.get("called", synth=engine, windows=True)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(synth.call_args_list, [mock.call(f"City Hospital. {PLAIN}", **JENNY_CALL), mock.call(PLAIN, **JENNY_CALL)])
        win.assert_not_called()

    def test_uncached_jenny_failure_is_404_even_with_a_neerja_copy(self):
        self.save(voice_accent="indian")
        self.assertEqual(self.get()[0].status_code, 200)                          # Neerja copy cached
        self.save(voice_accent="jenny")
        res, synth, win = self.get(synth=lambda *a, **k: (_ for _ in ()).throw(neerja_tts.SynthesisError("offline")), windows=True)
        self.assertEqual(res.status_code, 404)
        win.assert_not_called()
        self.assertTrue(va.clip_path("990001", PLAIN).exists())
        self.assertFalse(va.clip_path("990001", PLAIN, JENNY).exists())

    def test_switching_voice_changes_version_and_audio(self):
        self.save(voice_accent="indian")
        neerja_version = store.resolve_for_vendor(self.vendor)["version"]
        neerja_audio = self.get()[0].content
        self.save(voice_accent="jenny")
        jenny_version = store.resolve_for_vendor(self.vendor)["version"]
        self.assertNotEqual(jenny_version, neerja_version)                         # the page's voice URL `v`
        self.assertEqual(public.push_settings_fields(self.vendor)["calling_settings_version"], jenny_version)
        res = self.client.get(reverse("hospital_calling_settings"), {"vendor_id": "990001"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["version"], jenny_version)
        self.assertNotIn("voice_accent", res.json()["calling_settings"])
        jenny_audio = self.get()[0].content
        self.assertNotEqual(jenny_audio, neerja_audio)
        self.save(voice_accent="indian")                                           # back: the cached Neerja audio
        self.assertEqual(store.resolve_for_vendor(self.vendor)["version"], neerja_version)
        self.assertEqual(self.get()[0].content, neerja_audio)

    def test_nothing_saved_plays_neerja(self):
        res, synth, _ = self.get()
        self.assertEqual(res.status_code, 200)
        synth.assert_called_once_with(PLAIN)


# ── Cross-flavour ───────────────────────────────────────────────────────────

class HospitalFlavourValidationTests(SimpleTestCase):
    def test_jenny_flavours(self):
        self.assertEqual(store.JENNY_FLAVOURS, ("dine_flash", "dine_flash_buffet", "hospital_flash"))
        for project in store.JENNY_FLAVOURS:
            with self.subTest(project=project), override_settings(PROJECT_NAME=project):
                self.assertEqual(store.validate_settings({"voice_accent": "jenny"})["voice_accent"], JENNY)
                self.assertEqual(store.validate_settings({"voice_accent": "indian"})["voice_accent"], NEERJA)

    def test_other_flavours_still_neerja_only(self):
        for project in ("food_flash", "cms", "airline_flash", ""):
            with self.subTest(project=project), override_settings(PROJECT_NAME=project):
                with self.assertRaises(store.CallingSettingsError) as ctx:
                    store.validate_settings({"voice_accent": "jenny"})
                self.assertEqual(ctx.exception.errors["voice_accent"], "only Indian Female (Neerja) is available")

    def test_builtin_default_is_neerja(self):
        self.assertEqual(store.BUILTIN_DEFAULTS["voice_accent"], NEERJA)


# ── Settings UI (Stage 4) ───────────────────────────────────────────────────

@override_settings(PROJECT_NAME="hospital_flash")
class HospitalJennySettingsUiTests(TestCase):
    API = "company:hospital_calling_settings_api"

    def setUp(self):
        self.user, self.company, (self.v1, self.v2) = make_company("hui", [970001, 970002])
        self.api = APIClient()
        self.api.force_authenticate(self.user)

    def get(self):
        res = self.api.get(reverse(self.API))
        self.assertEqual(res.status_code, 200)
        return res.data

    def post(self, body):
        return self.api.post(reverse(self.API), body, format="json")

    def test_jenny_offered_after_neerja(self):
        self.assertEqual(self.get()["voice_options"], [
            {"value": "indian", "label": "Indian Female (Neerja)"},
            {"value": "jenny", "label": "US Female (Jenny)"},
        ])

    def test_neerja_remains_the_default(self):
        data = self.get()
        self.assertEqual((data["company_default"]["source"], data["company_default"]["settings"]["voice_accent"]), ("builtin", NEERJA))
        self.assertEqual({o["effective"]["settings"]["voice_accent"] for o in data["outlets"]}, {NEERJA})

    def test_save_and_retrieve_jenny_for_company_and_outlet(self):
        self.assertEqual(self.post({"action": "save_company", "settings": {"voice_accent": "jenny"}}).status_code, 200)
        self.assertEqual(self.post({"action": "save_outlet", "vendor": self.v2.pk, "settings": {"voice_accent": "indian"}}).status_code, 200)
        data = self.get()                                                       # page reopened
        self.assertEqual(data["company_default"]["settings"]["voice_accent"], JENNY)
        rows = {o["vendor_id"]: o["effective"]["settings"]["voice_accent"] for o in data["outlets"]}
        self.assertEqual(rows, {970001: JENNY, 970002: NEERJA})
        self.assertEqual(store.resolve_for_vendor(self.v1)["settings"]["voice_accent"], JENNY)

    def test_unknown_voice_rejected(self):
        res = self.post({"action": "save_company", "settings": {"voice_accent": "foreign"}})
        self.assertEqual(res.status_code, 400)
        self.assertIn("voice_accent", res.data["errors"])

    def test_voice_selection_changes_the_settings_version(self):
        neerja = self.post({"action": "save_company", "settings": {"voice_accent": "indian"}}).data["result"]["version"]
        jenny = self.post({"action": "save_company", "settings": {"voice_accent": "jenny"}}).data["result"]["version"]
        self.assertNotEqual(neerja, jenny)
        self.assertEqual(self.get()["company_default"]["version"], jenny)
        self.assertEqual({o["effective"]["version"] for o in self.get()["outlets"]}, {jenny})
        public_res = self.client.get(reverse("hospital_calling_settings"), {"vendor_id": "970001"}).json()
        self.assertEqual(public_res["version"], jenny)                          # the page's voice URL `v`
        self.assertNotIn("voice_accent", public_res["calling_settings"])
        self.assertEqual(self.post({"action": "save_company", "settings": {"voice_accent": "indian"}}).data["result"]["version"], neerja)

    def test_page_privacy_note_and_voice_select(self):
        client = self.client_class()
        client.force_login(self.user)
        res = client.get(reverse("company:hospital_calling_settings"))
        self.assertEqual(res.status_code, 200)
        self.assertContains(res, 'id="dcs-voice-accent"')
        self.assertContains(res, "Microsoft Edge TTS")
        self.assertContains(res, "Neerja (Indian English) or Jenny (US English)")
        self.assertContains(res, "never the patient's name")  # static template text: not escaped
        self.assertContains(res, "Jenny announcements play the bell instead")
        self.assertNotContains(res, "spoken with Microsoft's online Neerja voice")
        # The hospital-name note is voice-neutral and unchanged.
        self.assertContains(res, 'is spoken as part of the "called" sentence, so it is sent to Microsoft')

    def test_script_shows_the_saved_voice_like_dine_flash_and_buffet(self):
        root = Path(__file__).resolve().parent.parent / "company/static/company/js"
        helper = 'const VOICE_NAMES = { indian: "Neerja", jenny: "Jenny" };'
        for flavour in ("hospital_flash", "dine_flash", "dine_flash_buffet"):
            src = (root / f"{flavour}/callingSettings.js").read_text(encoding="utf-8")
            with self.subTest(flavour=flavour):
                self.assertIn(helper, src)
                self.assertIn('${s.voice_enabled ? escapeHtml(voiceName(s.voice_accent)) : "Bell only"}', src)
                self.assertNotIn('${s.voice_enabled ? "Neerja" : "Bell only"}', src)

    def test_other_flavours_unaffected(self):
        from company import buffet_calling_settings_views, calling_settings_views

        with override_settings(PROJECT_NAME="food_flash"):
            self.assertEqual(self.api.get(reverse(self.API)).status_code, 404)
            with self.assertRaises(store.CallingSettingsError):
                store.validate_settings({"voice_accent": "jenny"})
        for project in ("dine_flash", "dine_flash_buffet"):
            with override_settings(PROJECT_NAME=project):
                self.assertEqual(self.api.get(reverse(self.API)).status_code, 404)   # Hospital API is Hospital-only
        both = [{"value": "indian", "label": "Indian Female (Neerja)"}, {"value": "jenny", "label": "US Female (Jenny)"}]
        self.assertEqual(calling_settings_views.VOICE_OPTIONS, both)
        self.assertEqual(buffet_calling_settings_views.VOICE_OPTIONS, both)
