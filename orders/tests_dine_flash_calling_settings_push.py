"""Dine Flash Voice Calling Settings carried by customer pushes and the check_status response."""
import json
from datetime import timedelta
from unittest import mock

from django.contrib.auth.models import User
from django.test import TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from orders.dine_flash import calling_settings as store
from orders.dine_flash import calling_settings_public as public
from orders.tests_dine_flash_calling_settings import make_company
from vendors.models import Order, UserProfile, Utility, VendorConfig

FIELDS = {"calling_settings", "calling_settings_source", "calling_settings_version", "calling_settings_audio_version"}


@override_settings(PROJECT_NAME="dine_flash")
class PushSettingsFieldsTests(TestCase):
    def setUp(self):
        self.user, self.company, (self.vendor, self.other) = make_company("a", [910001, 910002])

    def test_configured_outlet_fields_match_the_public_endpoint(self):
        store.save_outlet_override(
            self.company, self.vendor,
            {"voice_call_mode": "limited", "voice_repeat_count": 2, "voice_pronunciation_text": "Secret Name",
             "announce_restaurant_name": True}, self.user,
        )
        fields = public.push_settings_fields(self.vendor)
        self.assertEqual(set(fields), FIELDS)
        self.assertEqual(tuple(fields["calling_settings"]), public.PUBLIC_FIELDS)
        self.assertEqual(fields["calling_settings"]["voice_repeat_count"], 2)
        self.assertEqual(fields["calling_settings_source"], "outlet")
        # Exactly the version the public endpoint (and so the voice URL `v`) uses.
        endpoint = self.client.get(reverse("dine_calling_settings"), {"vendor_id": "910001"}).json()
        self.assertEqual(fields["calling_settings_version"], endpoint["version"])
        self.assertEqual(fields["calling_settings"], endpoint["calling_settings"])
        self.assertEqual(fields["calling_settings_version"], store.resolve_for_vendor(self.vendor)["version"])
        blob = json.dumps(fields)
        self.assertNotIn("Secret Name", blob)
        for private in ("voice_pronunciation_text", "announce_restaurant_name", "voice_accent", "updated_by", "admin_outlet"):
            self.assertNotIn(private, blob)
        self.assertLess(len(blob), 400, "small addition to a Web Push payload")

    def test_version_changes_when_name_options_change(self):
        store.save_company_default(self.company, {}, self.user)
        before = public.push_settings_fields(self.vendor)["calling_settings_version"]
        store.save_company_default(self.company, {"voice_pronunciation_text": "Vy-ga"}, self.user)
        self.assertNotEqual(public.push_settings_fields(self.vendor)["calling_settings_version"], before)

    def test_unconfigured_outlet_is_builtin(self):
        fields = public.push_settings_fields(self.other)
        self.assertEqual((fields["calling_settings_source"], fields["calling_settings_version"]), ("builtin", ""))
        self.assertEqual(fields["calling_settings"], {k: store.BUILTIN_DEFAULTS[k] for k in public.PUBLIC_FIELDS})

    def test_failure_returns_nothing(self):
        with mock.patch.object(store, "resolve_for_vendor", side_effect=RuntimeError("db down")):
            with self.assertLogs("orders.dine_flash.calling_settings_public", level="ERROR"):
                self.assertEqual(public.push_settings_fields(self.vendor), {})
        self.assertEqual(public.push_settings_fields(None), {})

    @override_settings(PROJECT_NAME="dine_flash_buffet")
    def test_other_flavours_get_nothing(self):
        self.assertEqual(public.push_settings_fields(self.vendor), {})


class _LogoSerializer:
    def __init__(self, *args, **kwargs):
        self.data = {"logo_url": "https://x.test/logo.png"}


@override_settings(PROJECT_NAME="dine_flash")
class ManagerBookingUpdatePushTests(TestCase):
    """Every Dine customer push built from the shared payload carries the settings."""

    def setUp(self):
        self.user, self.company, (self.vendor,) = make_company("a", [910001])
        VendorConfig.objects.get_or_create(vendor=self.vendor)
        self.utility = Utility.objects.create(vendor=self.vendor, utility_name="T1", display_name="Table 1")
        self.manager_user = User.objects.create_user(username="mgr", password="x")
        UserProfile.objects.create(user=self.manager_user, name="Mgr", role="manager", admin_outlet=self.company, vendor=self.vendor)
        self.booking = Order.objects.create(
            vendor=self.vendor, token_no=5, table_booking_no="VIP-5", status="waiting", utility=self.utility,
        )
        store.save_company_default(self.company, {"voice_enabled": False, "voice_interval_sec": 4}, self.user)
        self.client = APIClient()
        self.client.force_authenticate(self.manager_user)
        self.pushes = []

        def set_status(booking, new_status, manager):
            booking.status = new_status
            booking.save()
            return booking

        class SyncThread:
            def __init__(self, target=None, args=(), kwargs=None, **_):
                self.target, self.args, self.kwargs = target, args, kwargs or {}

            def start(self):
                self.target(*self.args, **self.kwargs)

        now = timezone.now()
        patches = {
            "project_name": "dine_flash",
            "VendorLogoSerializer": _LogoSerializer,
            "notify_web_push": lambda order, vendor, payload, *a, **k: self.pushes.append(json.loads(json.dumps(payload))) or [],
            "update_booking_status_by_dinemanager": set_status,
            "_sync_dine_flash_registry_after_lifecycle": lambda *a, **k: None,
            "should_notify_dine_flash_booking_status_transition": lambda *a, **k: True,
            "schedule_dine_flash_booking_status_fcm": lambda *a, **k: None,
            "schedule_dine_flash_manager_booking_tv_fcm": lambda *a, **k: None,
            "dine_flash_fcm_scope_applies": lambda *a, **k: False,
            "notify_android_tv": lambda *a, **k: (True, None),
            "send_order_update": lambda *a, **k: None,
            "get_azure_devices": lambda *a, **k: [],
            "get_vendor_business_day_range": lambda vendor: (now - timedelta(days=1), now + timedelta(days=1)),
        }
        for name, value in patches.items():
            p = mock.patch(f"manager.views.{name}", value, create=False)
            p.start()
            self.addCleanup(p.stop)
        thread = mock.patch("manager.views.threading.Thread", SyncThread)
        thread.start()
        self.addCleanup(thread.stop)

    def update(self, action, status_value="x"):
        Order.objects.filter(pk=self.booking.pk).update(notified_at=None)
        return self.client.patch(
            reverse("manager:manager_booking_update"),
            {"booking_id": self.booking.pk, "status": status_value, "action": action, "utility_id": self.utility.pk},
            format="json",
        )

    def test_every_customer_push_type_carries_the_settings(self):
        expected = public.push_settings_fields(self.vendor)
        self.assertFalse(expected["calling_settings"]["voice_enabled"])
        for action, status_value in (
            ("allocated", "allocated"),
            ("utility_transfer", "allocated"),
            ("message", "Please come"),
            ("occupied", "occupied"),
            ("booking_cancelled", "booking_cancelled"),
            ("operation_closed", "operation_closed"),
        ):
            with self.subTest(action=action):
                before = len(self.pushes)
                res = self.update(action, status_value)
                self.assertEqual(res.status_code, 200, getattr(res, "data", res))
                self.assertEqual(len(self.pushes), before + 1, f"{action}: one customer push")
                push = self.pushes[-1]
                for field in FIELDS:
                    self.assertEqual(push[field], expected[field], f"{action}: {field}")
                self.assertNotIn("voice_pronunciation_text", json.dumps(push))
        self.assertEqual({p["type"] for p in self.pushes}, {"dinestatus", "dine_manager", "thankyou"})

    def test_every_real_payload_gets_high_urgency(self):
        """Every customer status push and manager message: Urgency high + 30-minute TTL."""
        from vendors.utils import is_time_sensitive_push

        for action, status_value in (
            ("allocated", "allocated"),
            ("utility_transfer", "allocated"),
            ("message", "Please come"),
            ("occupied", "occupied"),
            ("booking_cancelled", "booking_cancelled"),
            ("operation_closed", "operation_closed"),
        ):
            with self.subTest(action=action):
                res = self.update(action, status_value)
                self.assertEqual(res.status_code, 200, getattr(res, "data", res))
                self.assertTrue(is_time_sensitive_push(self.pushes[-1], "dine_flash"))

    def test_push_still_sent_when_settings_fail(self):
        with mock.patch.object(store, "resolve_for_vendor", side_effect=RuntimeError("db down")):
            res = self.update("message", "Hello")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(len(self.pushes), 1)
        self.assertFalse(FIELDS & set(self.pushes[0]), "no settings fields, push unchanged")
        self.assertEqual(self.pushes[0]["booking_no"], "VIP-5")


@override_settings(PROJECT_NAME="dine_flash")
class CheckStatusSettingsTests(TestCase):
    def setUp(self):
        self.user, self.company, (self.vendor,) = make_company("a", [910001])
        VendorConfig.objects.get_or_create(vendor=self.vendor)
        self.booking = Order.objects.create(vendor=self.vendor, token_no=7, table_booking_no="VIP-7", status="waiting")
        for name, value in {"VendorLogoSerializer": _LogoSerializer}.items():
            p = mock.patch(f"orders.views.{name}", value)
            p.start()
            self.addCleanup(p.stop)

    def check(self, project="dine_flash"):
        with mock.patch("orders.views.project_name", project):
            return self.client.post(
                reverse("check_status"), {"vendor_id": "910001", "booking_id": self.booking.pk}, content_type="application/json"
            )

    def test_dine_response_carries_the_settings(self):
        store.save_company_default(self.company, {"voice_call_mode": "limited", "voice_repeat_count": 4}, self.user)
        res = self.check()
        self.assertEqual(res.status_code, 200)
        data = res.json()
        expected = public.push_settings_fields(self.vendor)
        for field in FIELDS:
            self.assertEqual(data[field], expected[field])
        self.assertEqual(data["calling_settings"]["voice_repeat_count"], 4)
        self.assertEqual(data["booking_no"], "VIP-7")

    def test_response_unchanged_when_settings_fail(self):
        with mock.patch.object(store, "resolve_for_vendor", side_effect=RuntimeError("db down")):
            res = self.check()
        self.assertEqual(res.status_code, 200)
        self.assertFalse(FIELDS & set(res.json()))
        self.assertEqual(res.json()["booking_no"], "VIP-7")
