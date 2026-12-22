"""Dine Flash Buffet recorded announcements, Voice Calling Settings (shared CallingSettings store), push fields and flavour isolation."""
import io
import json
import wave
from unittest import mock

from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from orders.buffet import calling_settings_public as public
from orders.buffet import voice_announcement as va
from orders.dine_flash import calling_settings as store  # shared settings store (Buffet reuses it)
from orders.models import CallingSettings
from orders.tests_dine_flash_calling_settings import make_company
from vendors.models import Order, VendorConfig

FIELDS = {"calling_settings", "calling_settings_source", "calling_settings_version"}


def _seconds(wav_bytes):
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        return wf.getnframes() / wf.getframerate(), (wf.getnchannels(), wf.getsampwidth(), wf.getframerate())


class BuffetAnnouncementSequenceTests(SimpleTestCase):
    def test_token_numbers(self):
        self.assertEqual(va.token_to_clips("12"), ["12"])
        self.assertEqual(va.token_to_clips("105"), ["1", "hundred", "5"])
        self.assertEqual(va.token_to_clips(" 1052 "), ["1", "thousand", "50", "2"])
        self.assertEqual(va.token_to_clips("012"), ["0", "1", "2"])  # nothing dropped
        for bad in ("", "VIP-3", "12a", "1" * 13, "١٢"):
            with self.assertRaises(va.UnsupportedBookingReference):
                va.token_to_clips(bad)

    def test_kinds(self):
        tail = lambda kind: va.announcement_sequence("12", kind)[2:]  # noqa: E731  (after bell + gap)
        attention = ["attention_please", ("silence", va.AFTER_ATTENTION_MS)]
        self.assertEqual(tail("order_ready"), attention + ["order", "12", "is_ready_please_collect"])
        self.assertEqual(tail("manager_message"), attention + ["new_message_regarding_order", "12"])
        self.assertEqual(tail("cancelled"), attention + ["order", "12", "has_been_cancelled"])
        self.assertEqual(tail("item_cancelled"), attention + ["an_item_in_order", "12", "has_been_cancelled"])
        self.assertEqual(tail("delivered"), attention + ["order", "12", "has_been_delivered"])
        self.assertEqual(tail("item_delivered"), attention + ["order", "12", "enjoy_your_meal"])
        self.assertEqual(va.announcement_sequence("12", "order_ready")[:2], ["__bell__", ("silence", va.AFTER_BELL_MS)])
        with self.assertRaises(ValueError):
            va.announcement_sequence("12", "table_ready")  # Dine Flash kinds are not Buffet kinds

    def test_every_required_clip_is_shipped(self):
        self.assertEqual(va.missing_clips(), [])
        self.assertEqual(va.missing_clips([va.NAME_JOIN_CLIP]), [])
        # Buffet phrases come from the Buffet folder, shared clips from the Dine Flash recordings.
        self.assertEqual(va._clip_path("order").parent, va.BUFFET_VOICE_DIR)
        self.assertEqual(va._clip_path("attention_please").parent, va.SHARED_VOICE_DIR)

    def test_real_clips_build_one_wav_per_kind(self):
        bell_s, params = _seconds(va.build_announcement_wav("12", "order_ready", voice_enabled=False))
        self.assertEqual(params, (1, 2, 22050))
        for kind in va.ANNOUNCEMENT_KINDS:
            seconds, kparams = _seconds(va.build_announcement_wav("12", kind, 900))
            self.assertEqual(kparams, params, kind)
            self.assertGreater(seconds, bell_s + 2, f"{kind}: spoken announcement after the bell")
        no_tail, _ = _seconds(va.build_announcement_wav("12", "order_ready", 0))
        tail, _ = _seconds(va.build_announcement_wav("12", "order_ready", 900))
        self.assertAlmostEqual(tail - no_tail, 0.9, places=2)
        capped, _ = _seconds(va.build_announcement_wav("12", "order_ready", 999999))
        self.assertAlmostEqual(capped - no_tail, va.MAX_TAIL_MS / 1000, places=2)

    def test_restaurant_name_only_when_usable(self):
        with_name = va.build_announcement_wav("12", "order_ready", restaurant_name_clip=(1, 2, 22050, b"\x01\x00" * 22050))
        plain = va.build_announcement_wav("12", "order_ready")
        self.assertNotEqual(_seconds(with_name)[0], _seconds(plain)[0])
        wrong_format = va.build_announcement_wav("12", "order_ready", restaurant_name_clip=(2, 2, 44100, b"\x01\x00" * 100))
        self.assertEqual(wrong_format, plain)

    def test_missing_clip_never_gives_a_partial_announcement(self):
        real = va._clip_path
        with mock.patch.object(va, "_clip_path", side_effect=lambda n: real(n).with_name("absent.wav") if n == "order" else real(n)):
            va._CLIP_CACHE.pop("order", None)
            with self.assertRaises(va.MissingVoiceClips) as ctx:
                va.build_announcement_wav("12", "order_ready")
        self.assertEqual(ctx.exception.missing, ["order"])


class BuffetVoiceEndpointTests(SimpleTestCase):
    url = "/dine_flash_buffet/api/buffet-voice-audio/"

    def get(self, project="dine_flash_buffet", **params):
        with override_settings(PROJECT_NAME=project):
            return self.client.get(reverse("buffet_voice_audio"), params)

    def test_returns_uncached_wav(self):
        res = self.get(token_no="12", kind="order_ready", tail_ms="900")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res["Content-Type"], "audio/wav")
        self.assertIn("no-store", res["Cache-Control"])
        self.assertGreater(_seconds(res.content)[0], 4)

    def test_other_flavours_get_404(self):
        for project in ("dine_flash", "food_flash", "hospital_flash", "airline_flash", "cms"):
            self.assertEqual(self.get(project, token_no="12", kind="order_ready").status_code, 404, project)

    def test_bad_input(self):
        self.assertEqual(self.get(token_no="12", kind="table_ready").status_code, 400)
        self.assertEqual(self.get(token_no="VIP-3", kind="order_ready").status_code, 400)
        self.assertEqual(self.get(token_no="12", kind="order_ready", tail_ms="x").status_code, 400)
        self.assertEqual(self.get(token_no="12", kind="order_ready", vendor_id="12ab").status_code, 400)

    def test_dine_flash_endpoint_stays_dine_only(self):
        with override_settings(PROJECT_NAME="dine_flash_buffet"):
            res = self.client.get(reverse("dine_voice_audio"), {"booking_no": "12", "kind": "table_ready"})
        self.assertEqual(res.status_code, 404)


@override_settings(PROJECT_NAME="dine_flash_buffet")
class BuffetSettingsTests(TestCase):
    def setUp(self):
        self.user, self.company, (self.vendor, self.other) = make_company("a", [930001, 930002])

    def test_builtin_matches_dine_flash_defaults(self):
        resolved = store.resolve_for_vendor(self.vendor)
        self.assertEqual(resolved["source"], "builtin")
        self.assertEqual(resolved["settings"], store.BUILTIN_DEFAULTS)
        endpoint = self.client.get(reverse("buffet_calling_settings"), {"vendor_id": "930001"}).json()
        self.assertEqual((endpoint["source"], endpoint["version"]), ("builtin", ""))

    def test_buffet_reads_calling_settings_rows(self):
        # A CallingSettings row in this (Buffet) database is what every Buffet reader sees.
        CallingSettings.objects.create(admin_outlet=self.company, vendor=self.vendor, voice_repeat_count=5, voice_call_mode="limited")
        self.assertEqual(public.push_settings_fields(self.vendor)["calling_settings"]["voice_repeat_count"], 5)
        endpoint = self.client.get(reverse("buffet_calling_settings"), {"vendor_id": "930001"}).json()
        self.assertEqual((endpoint["source"], endpoint["calling_settings"]["voice_repeat_count"]), ("outlet", 5))
        self.assertEqual(endpoint["version"], store.resolve_for_vendor(self.vendor)["version"])
        self.assertEqual(self.client.get(reverse("buffet_calling_settings"), {"vendor_id": "930002"}).json()["source"], "builtin")

    def test_inheritance_and_validation(self):
        store.save_company_default(self.company, {"voice_call_mode": "limited", "voice_repeat_count": 2}, self.user)
        self.assertEqual(store.resolve_for_vendor(self.other)["source"], "company")
        store.save_outlet_override(self.company, self.vendor, {"voice_interval_sec": 4}, self.user)
        resolved = store.resolve_for_vendor(self.vendor)
        self.assertEqual((resolved["source"], resolved["settings"]["voice_repeat_count"]), ("outlet", 2))
        with self.assertRaises(store.CallingSettingsError):
            store.save_company_default(self.company, {"voice_repeat_count": 99}, self.user)
        self.assertTrue(store.clear_outlet_override(self.company, self.vendor))
        self.assertEqual(store.resolve_for_vendor(self.vendor)["source"], "company")

    def test_public_endpoint(self):
        store.save_outlet_override(self.company, self.vendor, {"voice_pronunciation_text": "Secret"}, self.user)
        res = self.client.get(reverse("buffet_calling_settings"), {"vendor_id": "930001"})
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual((data["source"], data["version"]), ("outlet", store.resolve_for_vendor(self.vendor)["version"]))
        self.assertEqual(tuple(data["calling_settings"]), public.PUBLIC_FIELDS)
        self.assertNotIn("Secret", res.content.decode())
        with override_settings(PROJECT_NAME="dine_flash"):
            self.assertEqual(self.client.get(reverse("buffet_calling_settings"), {"vendor_id": "930001"}).status_code, 404)
        # The Dine Flash endpoint never serves Buffet.
        self.assertEqual(self.client.get(reverse("dine_calling_settings"), {"vendor_id": "930001"}).status_code, 404)

    def test_voice_uses_outlet_settings(self):
        store.save_outlet_override(self.company, self.vendor, {"voice_enabled": False, "voice_interval_sec": 0}, self.user)
        off = self.client.get(reverse("buffet_voice_audio"), {"token_no": "12", "kind": "order_ready", "tail_ms": "900", "vendor_id": "930001"})
        on = self.client.get(reverse("buffet_voice_audio"), {"token_no": "12", "kind": "order_ready", "tail_ms": "900", "vendor_id": "930002"})
        self.assertEqual(off.status_code, 200)
        self.assertLess(_seconds(off.content)[0], 3, "voice off: bell only, no gap")
        self.assertGreater(_seconds(on.content)[0], _seconds(off.content)[0] + 3)

    def test_push_fields_and_size_guard(self):
        store.save_company_default(self.company, {"voice_call_mode": "limited"}, self.user)
        fields = public.push_settings_fields(self.vendor)
        self.assertEqual(set(fields), FIELDS)
        payload = public.add_push_settings({"type": "item_ready", "token_no": 12}, self.vendor)
        self.assertEqual(payload["calling_settings"]["voice_call_mode"], "limited")
        big = public.add_push_settings({"type": "buffet_utilities_status", "utilities": ["x" * 3000]}, self.vendor)
        self.assertNotIn("calling_settings", big, "large pushes go out unchanged")
        with override_settings(PROJECT_NAME="dine_flash"):
            self.assertEqual(public.push_settings_fields(self.vendor), {})
            self.assertNotIn("calling_settings", public.add_push_settings({"type": "dinestatus"}, self.vendor))

    def test_notify_web_push_adds_settings_on_buffet_only(self):
        from vendors import utils as vutils

        order = Order.objects.create(vendor=self.vendor, token_no=12, status="preparing")
        for project, expect in (("dine_flash_buffet", True), ("dine_flash", False), ("food_flash", False)):
            payload = {"type": "item_ready", "token_no": 12}
            with mock.patch.object(vutils, "project_name", project):
                vutils.notify_web_push(order, self.vendor, payload)
            self.assertEqual("calling_settings" in payload, expect, project)

    def test_notify_web_push_survives_settings_failure(self):
        from vendors import utils as vutils

        order = Order.objects.create(vendor=self.vendor, token_no=13, status="preparing")
        payload = {"type": "item_ready", "token_no": 13}
        with mock.patch.object(vutils, "project_name", "dine_flash_buffet"), \
                mock.patch.object(public, "push_settings_fields", side_effect=RuntimeError("db down")):
            vutils.notify_web_push(order, self.vendor, payload)
        self.assertNotIn("calling_settings", payload)

    def test_check_status_carries_settings_on_buffet(self):
        VendorConfig.objects.get_or_create(vendor=self.vendor)
        Order.objects.create(vendor=self.vendor, token_no=21, status="preparing")
        store.save_company_default(self.company, {"voice_repeat_count": 4, "voice_call_mode": "limited"}, self.user)

        class Logo:
            def __init__(self, *a, **k):
                self.data = {"logo_url": ""}

        with mock.patch("orders.views.project_name", "dine_flash_buffet"), mock.patch("orders.views.VendorLogoSerializer", Logo):
            res = self.client.post(reverse("check_status"), {"vendor_id": "930001", "token_no": "21"}, content_type="application/json")
        self.assertEqual(res.status_code, 200, res.content[:300])
        data = res.json()
        self.assertEqual(data["calling_settings"]["voice_repeat_count"], 4)
        self.assertEqual(data["calling_settings_version"], store.resolve_for_vendor(self.vendor)["version"])


@override_settings(PROJECT_NAME="dine_flash_buffet")
class BuffetVoiceCallingSettingsAdminTests(TestCase):
    API = "company:buffet_calling_settings_api"

    def setUp(self):
        self.user_a, self.company_a, (self.a1, self.a2) = make_company("a", [930001, 930002])
        self.user_b, self.company_b, (self.b1,) = make_company("b", [940001])
        self.client_a = APIClient()
        self.client_a.force_authenticate(self.user_a)
        patcher = mock.patch("company.buffet_calling_settings_views._on_settings_saved")
        self.on_saved = patcher.start()
        self.addCleanup(patcher.stop)

    def post(self, body):
        return self.client_a.post(reverse(self.API), body, format="json")

    def test_saves_through_calling_settings(self):
        res = self.post({"action": "save_company", "settings": {"voice_repeat_count": 2, "voice_call_mode": "limited"}})
        self.assertEqual(res.status_code, 200)
        row = CallingSettings.objects.get()
        self.assertEqual((row.admin_outlet, row.vendor, row.scope_key, row.voice_repeat_count), (self.company_a, None, "default", 2))
        self.assertEqual(store.resolve_for_vendor(self.a1)["source"], "company")
        self.assertEqual(store.resolve_for_vendor(self.b1)["source"], "builtin", "other company unaffected")
        res = self.post({"action": "save_outlet", "vendor": self.a1.pk, "settings": {"voice_interval_sec": 4}})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(CallingSettings.objects.get(scope_key=f"vendor:{self.a1.pk}").voice_interval_sec, 4)
        by_id = {o["id"]: o for o in res.data["outlets"]}
        self.assertTrue(by_id[self.a1.pk]["has_override"])
        self.assertEqual(by_id[self.a2.pk]["effective"]["settings"]["voice_interval_sec"], 1, "company default still applies")
        res = self.post({"action": "save_company", "settings": {"voice_repeat_count": 99}})
        self.assertEqual(res.status_code, 400, "same validation as Dine Flash")
        self.assertIn("voice_repeat_count", res.data["errors"])
        res = self.post({"action": "clear_outlet", "vendor": self.a1.pk})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(CallingSettings.objects.count(), 1)
        res = self.post({"action": "save_outlet", "vendor": self.b1.pk, "settings": {}})
        self.assertEqual(res.status_code, 404, "another company's outlet")
        self.on_saved.assert_called()

    def test_other_flavours_and_dine_page(self):
        with override_settings(PROJECT_NAME="dine_flash"):
            self.assertEqual(self.client_a.get(reverse(self.API)).status_code, 404)
        with override_settings(PROJECT_NAME="food_flash"):
            self.assertEqual(self.post({"action": "save_company", "settings": {}}).status_code, 404)
        self.assertFalse(CallingSettings.objects.exists(), "nothing saved outside Buffet")
        # The Dine Flash API is not served on Buffet.
        self.assertEqual(self.client_a.get(reverse("company:calling_settings_api")).status_code, 404)

    def test_page(self):
        client = self.client_class()
        client.force_login(self.user_a)
        res = client.get(reverse("company:buffet_calling_settings"))
        self.assertEqual(res.status_code, 200)
        self.assertContains(res, "company/js/dine_flash_buffet/callingSettings.js")
        self.assertContains(res, "Order announcements")
        with override_settings(PROJECT_NAME="dine_flash"):
            self.assertEqual(client.get(reverse("company:buffet_calling_settings")).status_code, 404)


class BuffetAdminScriptTests(SimpleTestCase):
    def test_script_targets_buffet_api_only(self):
        from pathlib import Path

        root = Path(__file__).resolve().parent.parent / "company/static/company/js"
        buffet = (root / "dine_flash_buffet/callingSettings.js").read_text(encoding="utf-8")
        dine = (root / "dine_flash/callingSettings.js").read_text(encoding="utf-8")
        self.assertIn("company/api/buffet_calling_settings/", buffet)
        self.assertNotIn("company/api/calling_settings/", buffet)
        self.assertIn("company/api/calling_settings/", dine)
        self.assertNotIn("buffet", dine.lower())
