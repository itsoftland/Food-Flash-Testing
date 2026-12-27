"""Hospital Flash "announce restaurant name" (shown as the hospital name): setting storage via the Hospital admin API, the spoken "called" sentence and the browser speech fallback."""
import json
import os
import subprocess
import tempfile
from types import SimpleNamespace
from unittest import mock

from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from orders.dine_flash import calling_settings as store  # shared settings store (Hospital reuses it)
from orders.dine_flash import restaurant_name_voice as rnv
from orders.hospital import calling_settings_public as public
from orders.hospital import voice_announcement as va
from orders.tests_dine_flash_calling_settings import make_company
from orders.tests_hospital_voice_announcement import SPOKEN_HARNESS, _TempMedia, _fake_samples, _node, _seconds
from vendors.models import Order, Utility, VendorConfig

API = "company:hospital_calling_settings_api"
PLAIN = "Token LAB-1. Please proceed to the Lab department. Your token is now being called."
OTHER_FIELDS = ("voice_enabled", "voice_accent", "voice_call_mode", "voice_repeat_count", "voice_interval_sec",
                "locked_repeat_enabled", "locked_repeat_interval_sec", "locked_repeat_max")


class HospitalNameTextTests(SimpleTestCase):
    def test_name_goes_first_and_the_sentence_is_unchanged(self):
        self.assertEqual(va.with_hospital_name(PLAIN, "City Hospital."), f"City Hospital. {PLAIN}")
        self.assertEqual(va.with_hospital_name(PLAIN, ""), PLAIN)
        self.assertEqual(va.NAME_KINDS, ("called",))


@override_settings(PROJECT_NAME="hospital_flash")
class HospitalNameSettingTests(TestCase):
    def setUp(self):
        self.user, self.company, (self.v1, self.v2) = make_company("hn", [980001, 980002])
        self.client_a = APIClient()
        self.client_a.force_authenticate(self.user)

    def get(self):
        return self.client_a.get(reverse(API)).data

    def post(self, body):
        res = self.client_a.post(reverse(API), body, format="json")
        self.assertEqual(res.status_code, 200, getattr(res, "data", None))
        return res.data

    def outlet(self, data, vendor):
        return {o["id"]: o for o in data["outlets"]}[vendor.pk]

    def test_default_is_off(self):
        data = self.get()
        self.assertFalse(store.BUILTIN_DEFAULTS["announce_restaurant_name"])
        self.assertFalse(data["company_default"]["settings"]["announce_restaurant_name"])
        self.assertEqual(data["company_default"]["settings"]["voice_pronunciation_text"], "")
        self.assertFalse(self.outlet(data, self.v1)["effective"]["settings"]["announce_restaurant_name"])

    def test_save_on_and_off_then_reload(self):
        on = {"announce_restaurant_name": True, "voice_pronunciation_text": "City Hospital"}
        self.post({"action": "save_company", "settings": on})
        data = self.get()  # page reopened
        self.assertTrue(data["company_default"]["settings"]["announce_restaurant_name"])
        self.assertEqual(data["company_default"]["settings"]["voice_pronunciation_text"], "City Hospital")
        self.assertTrue(self.outlet(data, self.v1)["effective"]["settings"]["announce_restaurant_name"])

        self.post({"action": "save_outlet", "vendor": self.v2.pk, "settings": {"announce_restaurant_name": False}})
        data = self.get()
        self.assertFalse(self.outlet(data, self.v2)["effective"]["settings"]["announce_restaurant_name"])
        self.assertTrue(self.outlet(data, self.v1)["effective"]["settings"]["announce_restaurant_name"], "company default kept")

        self.post({"action": "save_company", "settings": {"announce_restaurant_name": False}})
        self.assertFalse(self.get()["company_default"]["settings"]["announce_restaurant_name"])

    def test_other_settings_unaffected(self):
        self.post({"action": "save_company", "settings": {"voice_call_mode": "limited", "voice_repeat_count": 4, "voice_interval_sec": 3}})
        before = self.get()["company_default"]["settings"]
        self.post({"action": "save_company", "settings": {**before, "announce_restaurant_name": True}})
        after = self.get()["company_default"]["settings"]
        self.assertEqual({f: after[f] for f in OTHER_FIELDS}, {f: before[f] for f in OTHER_FIELDS})
        self.assertNotEqual(store.settings_version(before), store.settings_version(after), "page fetches a fresh WAV")


@override_settings(PROJECT_NAME="hospital_flash")
class HospitalNameVoiceTests(_TempMedia, TestCase):
    def setUp(self):
        super().setUp()
        self.user, self.company, (self.vendor,) = make_company("hv", [990001])
        VendorConfig.objects.get_or_create(vendor=self.vendor)
        lab = Utility.objects.create(vendor=self.vendor, utility_name="Lab Internal", display_name="Lab",
                                     display_code="LAB", department_type=Utility.DEPARTMENT_TYPE_INDIVIDUAL)
        self.order = Order.objects.create(vendor=self.vendor, utility=lab, token_no=7, table_booking_no="LAB-1", status="waiting")

    def voice(self, **params):
        base = {"booking_id": str(self.order.id), "booking_no": "LAB-1", "vendor_id": "990001", "kind": "called", "tail_ms": "0"}
        with mock.patch.object(va.neerja_tts, "synthesize_clip", return_value=_fake_samples()) as synth:
            res = self.client.get(reverse("hospital_voice_audio"), {**base, **params})
        self.assertEqual(res.status_code, 200)
        return synth, res

    def save(self, **values):
        store.save_outlet_override(self.company, self.vendor, values, self.user)

    def test_enabled_called_starts_with_the_pronunciation_or_outlet_name(self):
        self.save(announce_restaurant_name=True, voice_pronunciation_text="City Hospital")
        synth, _ = self.voice()
        synth.assert_called_once_with(f"City Hospital. {PLAIN}")
        self.save(announce_restaurant_name=True, voice_pronunciation_text="")
        synth, _ = self.voice()
        synth.assert_called_once_with(f"Outlet 990001. {PLAIN}")

    def test_enabled_keeps_configured_template_wording(self):
        cfg = self.vendor.config
        cfg.announcement_templates = {"called": {"selected": "template_a", "custom_text": ""}}
        cfg.save()
        self.save(announce_restaurant_name=True, voice_pronunciation_text="City Hospital")
        synth, _ = self.voice()
        synth.assert_called_once_with("City Hospital. Patient LAB-1, kindly proceed to the Lab.")

    def test_disabled_and_default_keep_the_existing_sentence(self):
        synth, _ = self.voice()  # nothing saved (built-in settings)
        synth.assert_called_once_with(PLAIN)
        self.save(announce_restaurant_name=False, voice_pronunciation_text="City Hospital")
        synth, _ = self.voice()
        synth.assert_not_called()  # same sentence → cached clip reused
        self.assertEqual(len(list((va.cache_root() / "990001").glob("*.wav"))), 1)

    def test_only_called_announcements_include_the_name(self):
        self.save(announce_restaurant_name=True, voice_pronunciation_text="City Hospital")
        for kind in ("waiting", "completed", "cancelled", "pre_announcement", "manager_message"):
            synth, _ = self.voice(kind=kind)
            self.assertNotIn("City Hospital", synth.call_args[0][0], kind)

    def test_voice_off_is_still_bell_only(self):
        self.save(announce_restaurant_name=True, voice_enabled=False, voice_interval_sec=0)
        synth, res = self.voice()
        synth.assert_not_called()
        self.assertLess(_seconds(res.content)[0], 1.5)

    def test_name_failure_falls_back_to_the_sentence_without_it(self):
        self.save(announce_restaurant_name=True, voice_pronunciation_text="City Hospital")

        def synth(text):
            if text.startswith("City Hospital."):
                raise va.neerja_tts.SynthesisError("offline")
            return _fake_samples()

        with mock.patch.object(va.neerja_tts, "synthesize_clip", side_effect=synth) as fake, \
                mock.patch.object(va.windows_speech_fallback, "is_supported", return_value=False):
            res = self.client.get(reverse("hospital_voice_audio"), {"booking_id": str(self.order.id), "booking_no": "LAB-1",
                                                                     "vendor_id": "990001", "kind": "called"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual([c[0][0] for c in fake.call_args_list], [f"City Hospital. {PLAIN}", PLAIN])

    def test_renaming_misses_the_cache(self):
        self.save(announce_restaurant_name=True, voice_pronunciation_text="City Hospital")
        self.voice()
        self.save(announce_restaurant_name=True, voice_pronunciation_text="Town Hospital")
        synth, _ = self.voice()
        synth.assert_called_once_with(f"Town Hospital. {PLAIN}")


@override_settings(PROJECT_NAME="hospital_flash")
class HospitalNamePublicSettingsTests(TestCase):
    def setUp(self):
        self.user, self.company, (self.vendor,) = make_company("hp", [985001])

    def test_only_the_flag_is_public(self):
        self.assertIn("announce_restaurant_name", public.PUBLIC_FIELDS)
        self.assertNotIn("voice_pronunciation_text", public.PUBLIC_FIELDS)
        url = reverse("hospital_calling_settings")
        self.assertFalse(self.client.get(url, {"vendor_id": "985001"}).json()["calling_settings"]["announce_restaurant_name"])
        store.save_outlet_override(self.company, self.vendor, {"announce_restaurant_name": True, "voice_pronunciation_text": "Sekret Hospitl"}, self.user)
        res = self.client.get(url, {"vendor_id": "985001"})
        self.assertTrue(res.json()["calling_settings"]["announce_restaurant_name"])
        self.assertNotIn("Sekret", res.content.decode())
        fields = public.push_settings_fields(self.vendor)
        self.assertTrue(fields["calling_settings"]["announce_restaurant_name"])
        self.assertNotIn("voice_pronunciation_text", fields["calling_settings"])


class HospitalBrowserNameTests(SimpleTestCase):
    """utils.js buildHospitalFlashSpokenMessage (browser speech fallback) vs the server wording."""

    ON = {"voice_enabled": True, "announce_restaurant_name": True}

    def speak(self, cases):
        node = _node()
        if not node:
            self.skipTest("Node.js executable not found")
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            json.dump(cases, fh)
        self.addCleanup(os.unlink, fh.name)
        proc = subprocess.run([node, str(SPOKEN_HARNESS), fh.name], capture_output=True, text=True, timeout=120, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    @staticmethod
    def called(**extra):
        return {"type": "hospitalstatus", "status": "called", "booking_no": "LAB-1", "utility_name": "Lab",
                "alias_name": "City Hospital", "name": "Outlet 1", **extra}

    @staticmethod
    def server(kind, alias, name, templates=None, token="LAB-1", department="Lab"):
        vendor = SimpleNamespace(alias_name=alias, name=name)
        return va.with_hospital_name(va.spoken_text(kind, token, department, templates),
                                     rnv.spoken_text(vendor, {"voice_pronunciation_text": ""}))

    def test_enabled_called_matches_the_server_sentence(self):
        template = {"called": {"selected": "template_a", "custom_text": ""}}
        cases = [
            (self.called(calling_settings=self.ON), self.server("called", "City Hospital", "Outlet 1")),
            (self.called(calling_settings=json.dumps(self.ON)), self.server("called", "City Hospital", "Outlet 1")),
            (self.called(alias_name=None, calling_settings=self.ON), self.server("called", None, "Outlet 1")),
            (self.called(alias_name="  City \t Hospital.. ", calling_settings=self.ON), self.server("called", "  City \t Hospital.. ", "")),
            (self.called(calling_settings=self.ON, announcement_templates=template), self.server("called", "City Hospital", "", template)),
        ]
        said = self.speak([c for c, _ in cases])
        for (payload, expected), got in zip(cases, said):
            self.assertEqual(got, expected, payload)
        self.assertEqual(said[0], f"City Hospital. {PLAIN}")
        self.assertEqual(said[3], f"City Hospital. {PLAIN}")

    def test_disabled_or_unavailable_keeps_the_existing_wording(self):
        cases = [
            self.called(),                                                                 # no settings in the update
            self.called(calling_settings={**self.ON, "announce_restaurant_name": False}),
            self.called(calling_settings={"voice_enabled": True}),                         # older server: no flag
            self.called(calling_settings="not json"),
            self.called(calling_settings={**self.ON, "voice_enabled": False}),
            self.called(alias_name="", name="", calling_settings=self.ON),                 # no name to speak
        ]
        self.assertEqual(self.speak(cases), [PLAIN] * len(cases))

    def test_only_single_called_updates_get_the_name(self):
        on = {"calling_settings": self.ON, "alias_name": "City Hospital", "booking_no": "LAB-1", "utility_name": "Lab"}
        cases = [{"type": "hospitalstatus", "status": s, **on} for s in ("waiting", "registered", "completed", "cancelled")]
        cases += [
            {"type": "hospital_pre_announcement", "status": "called", "department_name": "Lab", **on},
            {"type": "hospital_manager", "status": "called", **on},
            {"type": "hospitalstatus", "status": "called", "departments": [{"booking_no": "LAB-1"}], **on},
        ]
        without = [{**c, "calling_settings": None} for c in cases]
        self.assertEqual(self.speak(cases), self.speak(without))
        self.assertFalse(any("City Hospital" in text for text in self.speak(cases)))
