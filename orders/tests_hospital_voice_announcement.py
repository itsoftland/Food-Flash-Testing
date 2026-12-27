"""Hospital Flash server-made announcements, Voice Calling Settings (shared CallingSettings store), push fields and flavour isolation."""
import io
import json
import os
import shutil
import subprocess
import tempfile
import wave
from array import array
from pathlib import Path
from unittest import mock

from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from orders.dine_flash import calling_settings as store  # shared settings store (Hospital reuses it)
from orders.hospital import calling_settings_public as public
from orders.hospital import voice_announcement as va
from orders.models import CallingSettings
from orders.tests_dine_flash_calling_settings import make_company
from vendors.models import Order, Utility, VendorConfig

FIELDS = {"calling_settings", "calling_settings_source", "calling_settings_version"}
ORDERS_ROOT = Path(__file__).resolve().parent
SPOKEN_HARNESS = ORDERS_ROOT / "static/orders/js/hospital/services/test/hospitalSpokenText.harness.mjs"


def _node():
    for candidate in (shutil.which("node"), "/usr/share/cursor/resources/app/resources/helpers/node"):
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _seconds(wav_bytes):
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        return wf.getnframes() / wf.getframerate(), (wf.getnchannels(), wf.getsampwidth(), wf.getframerate())


def _fake_samples(seconds=1.5):
    return array("h", [1000, -1000] * int(22050 * seconds / 2))


class _TempMedia:
    """MEDIA_ROOT in a temp folder; the module's failure / prune memory reset."""

    def setUp(self):
        super().setUp()
        self.media = tempfile.mkdtemp(prefix="hf_voice_")
        self.addCleanup(shutil.rmtree, self.media, True)
        override = override_settings(MEDIA_ROOT=self.media)
        override.enable()
        self.addCleanup(override.disable)
        va._failed_at.clear()
        va._pruned_at.clear()


class HospitalSpokenTextTests(SimpleTestCase):
    templates_custom = {
        "called": {"selected": "custom", "custom_text": "Hello {TOKEN}, go to {department} ."},
        "completed": {"selected": "template_a", "custom_text": ""},
        "cancelled": {"selected": "template_b", "custom_text": ""},
        "pre_announcement": {"selected": "template_a", "custom_text": ""},
        "waiting": {"selected": "custom", "custom_text": "   "},  # empty custom → hardcoded default
    }

    def cases(self):
        out = []
        for templates in ({}, self.templates_custom, {"called": {"selected": "template_b"}}):
            for token, dept in (("LAB-12", "Lab"), ("LAB-12", "-"), ("", "X-Ray"), ("undefined", "null"), ("", "")):
                for status in ("registered", "waiting", "called", "completed", "cancelled"):
                    out.append({"type": "hospitalstatus", "status": status, "booking_no": token, "utility_name": dept,
                                "announcement_templates": templates})
                out.append({"type": "hospital_pre_announcement", "status": "waiting", "booking_no": token,
                            "department_name": dept, "utility_name": dept, "announcement_templates": templates})
                out.append({"type": "hospital_manager", "status": "Please come", "booking_no": token, "utility_name": dept,
                            "announcement_templates": templates})
        return out

    @staticmethod
    def kind_of(payload):
        if payload["type"] == "hospital_manager":
            return "manager_message"
        if payload["type"] == "hospital_pre_announcement":
            return "pre_announcement"
        return {"registered": "waiting"}.get(payload["status"], payload["status"])

    def test_matches_the_page_wording(self):
        node = _node()
        if not node:
            self.skipTest("Node.js executable not found")
        cases = self.cases()
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            json.dump(cases, fh)
        self.addCleanup(os.unlink, fh.name)
        proc = subprocess.run([node, str(SPOKEN_HARNESS), fh.name], capture_output=True, text=True, timeout=120, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        page = json.loads(proc.stdout)
        self.assertEqual(len(page), len(cases))
        for payload, said in zip(cases, page):
            server = va.spoken_text(self.kind_of(payload), payload["booking_no"], payload.get("department_name") or payload["utility_name"],
                                    payload["announcement_templates"])
            self.assertEqual(server, said, payload)

    def test_examples(self):
        self.assertEqual(va.spoken_text("called", "LAB-12", "Lab"),
                         "Token LAB-12. Please proceed to the Lab department. Your token is now being called.")
        self.assertEqual(va.spoken_text("called", "LAB-12", "Lab", self.templates_custom), "Hello LAB-12, go to Lab.")
        self.assertEqual(va.spoken_text("manager_message", "LAB-12", "Lab"), va.MANAGER_MESSAGE)
        with self.assertRaises(ValueError):
            va.spoken_text("ready", "1", "Lab")


class HospitalAnnouncementWavTests(SimpleTestCase):
    def test_bell_sentence_and_gap(self):
        bell_only, params = _seconds(va.build_announcement_wav(None, 0))
        self.assertEqual(params, (1, 2, 22050))
        sentence = (1, 2, 22050, _fake_samples(2.0).tobytes())
        with_voice, _ = _seconds(va.build_announcement_wav(sentence, 0))
        self.assertAlmostEqual(with_voice - bell_only, 2.0 + va.AFTER_BELL_MS / 1000, places=2)
        gap, _ = _seconds(va.build_announcement_wav(sentence, 900))
        self.assertAlmostEqual(gap - with_voice, 0.9, places=2)
        capped, _ = _seconds(va.build_announcement_wav(sentence, 999999))
        self.assertAlmostEqual(capped - with_voice, va.MAX_TAIL_MS / 1000, places=2)
        with self.assertRaises(ValueError):
            va.build_announcement_wav((2, 2, 44100, b"\x00\x00" * 10), 0)


class HospitalClipCacheTests(_TempMedia, SimpleTestCase):
    def test_synthesizes_once_then_reuses(self):
        with mock.patch.object(va.neerja_tts, "synthesize_clip", return_value=_fake_samples()) as synth:
            first = va.ensure_clip(5001, "Token LAB-1. Please proceed.")
            second = va.ensure_clip(5001, "Token LAB-1. Please proceed.")
        self.assertEqual(synth.call_count, 1)
        self.assertEqual(first, second)
        self.assertTrue(first.is_file())
        self.assertEqual(first.parent, Path(self.media) / "hospital_flash" / "voice" / "5001")

    def test_failure_backs_off_and_falls_back(self):
        with mock.patch.object(va.neerja_tts, "synthesize_clip", side_effect=va.neerja_tts.SynthesisError("offline")) as synth, \
                mock.patch.object(va.windows_speech_fallback, "is_supported", return_value=False):
            self.assertIsNone(va.ensure_clip(5001, "Token LAB-2."))
            self.assertIsNone(va.ensure_clip(5001, "Token LAB-2."))
        self.assertEqual(synth.call_count, 1, "no new attempt within the back-off")
        with mock.patch.object(va.neerja_tts, "synthesize_clip", side_effect=va.neerja_tts.SynthesisError("offline")), \
                mock.patch.object(va.windows_speech_fallback, "is_supported", return_value=True), \
                mock.patch.object(va.windows_speech_fallback, "synthesize_clip", return_value=_fake_samples()) as win:
            self.assertIsNotNone(va.ensure_clip(5001, "Token LAB-3."))
        win.assert_called_once()

    def test_bad_vendor(self):
        self.assertIsNone(va.clip_path("abc", "x"))
        self.assertIsNone(va.clip_path(5001, ""))


class HospitalVoiceEndpointTests(SimpleTestCase):
    def get(self, project="hospital_flash", **params):
        with override_settings(PROJECT_NAME=project):
            return self.client.get(reverse("hospital_voice_audio"), params)

    def test_other_flavours_get_404(self):
        for project in ("dine_flash", "dine_flash_buffet", "food_flash", "airline_flash", "cms"):
            res = self.get(project, booking_id="1", booking_no="LAB-1", vendor_id="5001", kind="called")
            self.assertEqual(res.status_code, 404, project)

    def test_bad_input(self):
        ok = {"booking_id": "1", "booking_no": "LAB-1", "vendor_id": "5001", "kind": "called"}
        self.assertEqual(self.get(**{**ok, "kind": "order_ready"}).status_code, 400)
        self.assertEqual(self.get(**{**ok, "booking_id": "1a"}).status_code, 400)
        self.assertEqual(self.get(**{**ok, "vendor_id": ""}).status_code, 400)
        self.assertEqual(self.get(**{**ok, "booking_no": ""}).status_code, 400)
        self.assertEqual(self.get(**{**ok, "booking_no": "X" * 40}).status_code, 400)
        self.assertEqual(self.get(**{**ok, "tail_ms": "x"}).status_code, 400)

    def test_buffet_and_dine_endpoints_stay_closed_on_hospital(self):
        with override_settings(PROJECT_NAME="hospital_flash"):
            self.assertEqual(self.client.get(reverse("buffet_voice_audio"), {"token_no": "12", "kind": "order_ready"}).status_code, 404)
            self.assertEqual(self.client.get(reverse("dine_voice_audio"), {"booking_no": "12", "kind": "table_ready"}).status_code, 404)
            self.assertEqual(self.client.get(reverse("buffet_calling_settings"), {"vendor_id": "1"}).status_code, 404)


@override_settings(PROJECT_NAME="hospital_flash")
class HospitalVoiceAndSettingsTests(_TempMedia, TestCase):
    def setUp(self):
        super().setUp()
        self.user, self.company, (self.vendor, self.other) = make_company("h", [950001, 950002])
        VendorConfig.objects.get_or_create(vendor=self.vendor)
        self.lab = Utility.objects.create(vendor=self.vendor, utility_name="Lab Internal", display_name="Lab",
                                          display_code="LAB", department_type=Utility.DEPARTMENT_TYPE_INDIVIDUAL)
        self.order = Order.objects.create(vendor=self.vendor, utility=self.lab, token_no=7, table_booking_no="LAB-1", status="waiting")

    def voice(self, **params):
        base = {"booking_id": str(self.order.id), "booking_no": "LAB-1", "vendor_id": "950001", "kind": "called", "tail_ms": "900"}
        return self.client.get(reverse("hospital_voice_audio"), {**base, **params})

    def test_voice_reads_the_order_and_templates(self):
        cfg = self.vendor.config
        cfg.announcement_templates = {"called": {"selected": "template_a", "custom_text": ""}}
        cfg.save()
        with mock.patch.object(va.neerja_tts, "synthesize_clip", return_value=_fake_samples()) as synth:
            res = self.voice()
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res["Content-Type"], "audio/wav")
        self.assertIn("no-store", res["Cache-Control"])
        synth.assert_called_once_with("Patient LAB-1, kindly proceed to the Lab.")
        self.assertGreater(_seconds(res.content)[0], 2)

    def test_order_must_match(self):
        with mock.patch.object(va.neerja_tts, "synthesize_clip", return_value=_fake_samples()) as synth:
            self.assertEqual(self.voice(booking_no="LAB-2").status_code, 404)
            self.assertEqual(self.voice(vendor_id="950002").status_code, 404)
            self.assertEqual(self.voice(booking_id="999999").status_code, 404)
        synth.assert_not_called()

    def test_voice_off_is_bell_only_and_synthesis_failure_is_404(self):
        store.save_outlet_override(self.company, self.vendor, {"voice_enabled": False, "voice_interval_sec": 0}, self.user)
        with mock.patch.object(va.neerja_tts, "synthesize_clip") as synth:
            res = self.voice()
        synth.assert_not_called()
        self.assertEqual(res.status_code, 200)
        self.assertLess(_seconds(res.content)[0], 1.5, "lead-in + bell, no gap")
        store.clear_outlet_override(self.company, self.vendor)
        with mock.patch.object(va.neerja_tts, "synthesize_clip", side_effect=va.neerja_tts.SynthesisError("offline")), \
                mock.patch.object(va.windows_speech_fallback, "is_supported", return_value=False):
            self.assertEqual(self.voice(kind="completed").status_code, 404)

    def test_saved_gap_replaces_the_request_gap(self):
        store.save_outlet_override(self.company, self.vendor, {"voice_interval_sec": 5}, self.user)
        with mock.patch.object(va.neerja_tts, "synthesize_clip", return_value=_fake_samples()):
            five, _ = _seconds(self.voice(tail_ms="0").content)
            store.save_outlet_override(self.company, self.vendor, {"voice_interval_sec": 0}, self.user)
            zero, _ = _seconds(self.voice(tail_ms="900").content)
        self.assertAlmostEqual(five - zero, 5.0, places=2)

    def test_public_endpoint(self):
        endpoint = self.client.get(reverse("hospital_calling_settings"), {"vendor_id": "950001"}).json()
        self.assertEqual((endpoint["source"], endpoint["version"]), ("builtin", ""))
        store.save_outlet_override(self.company, self.vendor, {"voice_pronunciation_text": "Secret", "voice_repeat_count": 5}, self.user)
        res = self.client.get(reverse("hospital_calling_settings"), {"vendor_id": "950001"})
        data = res.json()
        self.assertEqual((data["source"], data["version"]), ("outlet", store.resolve_for_vendor(self.vendor)["version"]))
        self.assertEqual(tuple(data["calling_settings"]), public.PUBLIC_FIELDS)
        self.assertNotIn("Secret", res.content.decode())
        self.assertIn("no-store", res["Cache-Control"])
        for project in ("dine_flash", "dine_flash_buffet", "food_flash"):
            with override_settings(PROJECT_NAME=project):
                self.assertEqual(self.client.get(reverse("hospital_calling_settings"), {"vendor_id": "950001"}).status_code, 404, project)

    def test_push_fields_and_size_guard(self):
        store.save_company_default(self.company, {"voice_call_mode": "limited"}, self.user)
        self.assertEqual(set(public.push_settings_fields(self.vendor)), FIELDS)
        payload = public.add_push_settings({"type": "hospitalstatus", "status": "called"}, self.vendor)
        self.assertEqual(payload["calling_settings"]["voice_call_mode"], "limited")
        big = public.add_push_settings({"type": "hospitalstatus", "announcement_templates": {"called": {"custom_text": "x" * 2900}}}, self.vendor)
        self.assertNotIn("calling_settings", big, "large pushes go out unchanged")
        with override_settings(PROJECT_NAME="dine_flash_buffet"):
            self.assertEqual(public.push_settings_fields(self.vendor), {})

    def test_notify_web_push_adds_settings_on_hospital_only(self):
        from vendors import utils as vutils

        for project, expect in (("hospital_flash", True), ("dine_flash", False), ("food_flash", False)):
            payload = {"type": "hospitalstatus", "status": "called", "token_no": 7}
            with mock.patch.object(vutils, "project_name", project):
                vutils.notify_web_push(self.order, self.vendor, payload)
            self.assertEqual("calling_settings" in payload, expect, project)
        payload = {"type": "hospitalstatus", "token_no": 7}
        with mock.patch.object(vutils, "project_name", "hospital_flash"), \
                mock.patch.object(public, "push_settings_fields", side_effect=RuntimeError("db down")):
            vutils.notify_web_push(self.order, self.vendor, payload)
        self.assertNotIn("calling_settings", payload)

    def test_check_status_payload_carries_settings(self):
        from orders import views

        store.save_company_default(self.company, {"voice_repeat_count": 4, "voice_call_mode": "limited"}, self.user)

        class Logo:
            def __init__(self, *a, **k):
                self.data = {"logo_url": ""}

        with mock.patch("orders.views.VendorLogoSerializer", Logo):
            data = views._build_hospital_status_payload(None, [self.order], self.order, "msg")
        self.assertEqual(data["calling_settings"]["voice_repeat_count"], 4)
        self.assertEqual(data["calling_settings_version"], store.resolve_for_vendor(self.vendor)["version"])
        self.assertEqual(data["booking_id"], self.order.id)


@override_settings(PROJECT_NAME="hospital_flash")
class HospitalVoiceCallingSettingsAdminTests(TestCase):
    API = "company:hospital_calling_settings_api"

    def setUp(self):
        self.user_a, self.company_a, (self.a1, self.a2) = make_company("a", [960001, 960002])
        self.user_b, self.company_b, (self.b1,) = make_company("b", [970001])
        self.client_a = APIClient()
        self.client_a.force_authenticate(self.user_a)

    def post(self, body):
        return self.client_a.post(reverse(self.API), body, format="json")

    def test_saves_through_calling_settings(self):
        res = self.post({"action": "save_company", "settings": {"voice_repeat_count": 2, "voice_call_mode": "limited"}})
        self.assertEqual(res.status_code, 200)
        row = CallingSettings.objects.get()
        self.assertEqual((row.admin_outlet, row.vendor, row.scope_key, row.voice_repeat_count), (self.company_a, None, "default", 2))
        self.assertEqual(store.resolve_for_vendor(self.b1)["source"], "builtin", "other company unaffected")
        res = self.post({"action": "save_outlet", "vendor": self.a1.pk, "settings": {"voice_interval_sec": 4}})
        self.assertEqual(res.status_code, 200)
        self.assertTrue({o["id"]: o for o in res.data["outlets"]}[self.a1.pk]["has_override"])
        res = self.post({"action": "save_company", "settings": {"voice_repeat_count": 99}})
        self.assertEqual(res.status_code, 400)
        self.assertIn("voice_repeat_count", res.data["errors"])
        self.assertEqual(self.post({"action": "clear_outlet", "vendor": self.a1.pk}).status_code, 200)
        self.assertEqual(CallingSettings.objects.count(), 1)
        self.assertEqual(self.post({"action": "save_outlet", "vendor": self.b1.pk, "settings": {}}).status_code, 404)
        self.assertEqual(self.post({"action": "apply_all", "settings": {}}).status_code, 400, "must be confirmed")
        res = self.post({"action": "apply_all", "confirm": True, "expected_override_vendors": [], "settings": {"voice_repeat_count": 3}})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.post({"action": "nope"}).status_code, 400)

    def test_auth_and_other_flavours(self):
        self.assertIn(APIClient().get(reverse(self.API)).status_code, (401, 403))
        for project in ("dine_flash", "dine_flash_buffet", "food_flash"):
            with override_settings(PROJECT_NAME=project):
                self.assertEqual(self.client_a.get(reverse(self.API)).status_code, 404, project)
        self.assertFalse(CallingSettings.objects.exists())
        # The Dine Flash and Buffet APIs are not served on Hospital.
        self.assertEqual(self.client_a.get(reverse("company:calling_settings_api")).status_code, 404)
        self.assertEqual(self.client_a.get(reverse("company:buffet_calling_settings_api")).status_code, 404)

    def test_page_and_sidebar(self):
        client = self.client_class()
        client.force_login(self.user_a)
        res = client.get(reverse("company:hospital_calling_settings"))
        self.assertEqual(res.status_code, 200)
        self.assertContains(res, "company/js/hospital_flash/callingSettings.js")
        self.assertContains(res, "Patient announcements")
        self.assertContains(res, 'id="dcs-announce-name" data-field="announce_restaurant_name"')
        self.assertContains(res, "Announce hospital name")
        self.assertContains(res, 'id="dcs-pronunciation"')
        self.assertContains(res, reverse("company:hospital_calling_settings"))  # sidebar link
        with override_settings(PROJECT_NAME="dine_flash_buffet"):
            self.assertEqual(client.get(reverse("company:hospital_calling_settings")).status_code, 404)


class HospitalAdminScriptTests(SimpleTestCase):
    def test_script_targets_hospital_api_and_offers_name_fields(self):
        root = ORDERS_ROOT.parent / "company/static/company/js"
        src = (root / "hospital_flash/callingSettings.js").read_text(encoding="utf-8")
        self.assertIn("company/api/hospital_calling_settings/", src)
        self.assertNotIn("buffet_calling_settings", src)
        self.assertNotIn("out.announce_restaurant_name = current.announce_restaurant_name;", src)
        self.assertIn("if (!out.announce_restaurant_name || !out.voice_enabled) out.voice_pronunciation_text = current.voice_pronunciation_text;", src)
        self.assertIn('document.getElementById("dcs-announce-name")', src)
        base = (ORDERS_ROOT.parent / "company/templates/company/layouts/base.html").read_text(encoding="utf-8")
        self.assertIn("{% if PROJECT_NAME == \"hospital_flash\" %}\n            <li class=\"nav-item\">\n              <a href=\"{% url 'company:hospital_calling_settings' %}\"", base)
