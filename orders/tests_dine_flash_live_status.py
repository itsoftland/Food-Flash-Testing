"""
Dine Flash api/dine-live-status/ (orders/dine_flash/live_status.py): the read-only booking
status read used by the customer page's background poll.

Covers: flavour gate, validation, status age from the status history (only a real transition
counts), the payload being identical to the manager's status push for every pushed status
(same builder), and that it writes nothing and never notifies the managers (unlike
api/check-status/, which moves created → waiting and notifies them).

Run: venv/bin/python manage.py test orders.tests_dine_flash_live_status
"""

import json
from datetime import timedelta
from unittest import mock

from django.contrib.auth.models import User
from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import resolve, reverse
from django.utils import timezone
from rest_framework.test import APIClient, APIRequestFactory

from orders.dine_flash import live_status
from orders.dine_flash.booking_status_payload import ANNOUNCED_STATUSES, build_current_status_payload


class DineLiveStatusRequestTests(SimpleTestCase):
    def setUp(self):
        self.factory = APIRequestFactory()

    def get(self, params):
        return live_status.dine_live_status(self.factory.get("/dine_flash/api/dine-live-status/", params))

    def test_route(self):
        self.assertIs(resolve(reverse("dine_live_status")).func, live_status.dine_live_status)

    def test_other_flavours_get_404(self):
        for flavour in ("dine_flash_buffet", "hospital_flash", "food_flash", "cms"):
            with self.subTest(flavour), override_settings(PROJECT_NAME=flavour):
                self.assertEqual(self.get({"vendor_id": "1", "booking_id": "2"}).status_code, 404)

    @override_settings(PROJECT_NAME="dine_flash")
    def test_validation(self):
        for params in (
            {},
            {"vendor_id": "1"},
            {"vendor_id": "abc", "booking_id": "2"},
            {"vendor_id": "1", "booking_id": "0"},
            {"vendor_id": "1", "booking_id": "²"},
            {"vendor_id": "1", "booking_id": "1" * 13},
        ):
            with self.subTest(params=params):
                self.assertEqual(self.get(params).status_code, 400)


class _LogoSerializer:
    def __init__(self, *args, **kwargs):
        self.data = {"logo_url": "https://x.test/logo.png"}


@override_settings(PROJECT_NAME="dine_flash")
class DineLiveStatusTests(TestCase):
    def setUp(self):
        from orders.tests_dine_flash_calling_settings import make_company
        from vendors.models import Order, UserProfile, Utility, VendorConfig

        self.user, self.company, (self.vendor,) = make_company("a", [910001])
        config, _ = VendorConfig.objects.get_or_create(vendor=self.vendor)
        config.closing_message = "Thank you for dining with us"
        config.save()
        self.utility = Utility.objects.create(vendor=self.vendor, utility_name="T1", display_name="Table 1")
        self.manager_user = User.objects.create_user(username="mgr", password="x")
        UserProfile.objects.create(user=self.manager_user, name="Mgr", role="manager", admin_outlet=self.company, vendor=self.vendor)
        self.booking = Order.objects.create(
            vendor=self.vendor, token_no=5, table_booking_no="VIP-5", status="waiting", utility=self.utility,
        )
        self.api = APIClient()
        self.api.force_authenticate(self.manager_user)
        self.pushes = []

        def set_status(booking, new_status, manager):
            booking.status = new_status
            booking.save()
            return booking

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
            p = mock.patch(f"manager.views.{name}", value)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch("orders.serializers.VendorLogoSerializer", _LogoSerializer)
        p.start()
        self.addCleanup(p.stop)

    def manager_update(self, action, status_value):
        from vendors.models import Order

        Order.objects.filter(pk=self.booking.pk).update(notified_at=None)
        res = self.api.patch(
            reverse("manager:manager_booking_update"),
            {"booking_id": self.booking.pk, "status": status_value, "action": action, "utility_id": self.utility.pk},
            format="json",
        )
        self.assertEqual(res.status_code, 200, getattr(res, "data", res))
        return self.pushes[-1]

    def poll(self, booking_id=None, vendor_id="910001"):
        return self.client.get(reverse("dine_live_status"), {
            "vendor_id": vendor_id, "booking_id": booking_id or self.booking.pk,
        })

    def test_payload_is_the_status_push_for_every_pushed_status(self):
        for action in ("allocated", "occupied", "booking_cancelled", "operation_closed"):
            with self.subTest(action):
                push = self.manager_update(action, action)
                res = self.poll()
                self.assertEqual(res.status_code, 200)
                self.assertEqual(res["Cache-Control"], "no-store")
                row = res.json()["bookings"][0]
                self.assertEqual(row["status"], action)
                # notify_web_push adds `project` to every push.
                self.assertEqual(row["payload"], {**push, "project": "dine_flash"})
                self.assertIsNotNone(row["status_age_seconds"])
                self.assertLessEqual(row["status_age_seconds"], 5, "fresh: the status just changed")
        self.assertEqual(set(ANNOUNCED_STATUSES), {"allocated", "occupied", "booking_cancelled", "operation_closed"})

    def test_waiting_has_no_payload(self):
        row = self.poll().json()["bookings"][0]
        self.assertEqual(row["status"], "waiting")
        self.assertIsNone(row["payload"])

    def test_status_age_counts_only_a_real_transition(self):
        from vendors.models import Order, OrderStatusHistory

        self.manager_update("allocated", "allocated")
        transition = OrderStatusHistory.objects.filter(order=self.booking, new_status="allocated").exclude(previous_status="allocated").get()
        OrderStatusHistory.objects.filter(pk=transition.pk).update(changed_at=timezone.now() - timedelta(seconds=400))
        # Later rows that keep the status (table transfer, notified_at save) never refresh the age.
        self.manager_update("utility_transfer", "allocated")
        Order.objects.filter(pk=self.booking.pk).update(updated_at=timezone.now() - timedelta(seconds=10))
        booking = Order.objects.get(pk=self.booking.pk)
        booking.updated_by = "manager_x"
        booking.save()
        self.assertTrue(OrderStatusHistory.objects.filter(order=self.booking, previous_status="allocated", new_status="allocated").exists())
        age = self.poll().json()["bookings"][0]["status_age_seconds"]
        self.assertGreaterEqual(age, 399)
        self.assertLess(age, 420)

    def test_unknown_age_without_history(self):
        from vendors.models import OrderStatusHistory

        self.manager_update("occupied", "occupied")
        OrderStatusHistory.objects.filter(order=self.booking).delete()
        self.assertIsNone(self.poll().json()["bookings"][0]["status_age_seconds"])

    def test_read_only_and_never_notifies_managers(self):
        from vendors.models import ChatMessage, Order, OrderStatusHistory

        created = Order.objects.create(vendor=self.vendor, token_no=6, table_booking_no="VIP-6", status="created")
        counts = (Order.objects.count(), OrderStatusHistory.objects.count(), ChatMessage.objects.count())
        with mock.patch("orders.views._send_to_managers_async") as managers, \
                mock.patch("orders.utils.send_to_managers") as send, \
                mock.patch("vendors.utils.notify_web_push") as push:
            for _ in range(3):
                self.assertEqual(self.poll(created.pk).status_code, 200)
        created.refresh_from_db()
        self.assertEqual(created.status, "created", "never moves created → waiting (check-status does)")
        self.assertEqual((Order.objects.count(), OrderStatusHistory.objects.count(), ChatMessage.objects.count()), counts)
        managers.assert_not_called()
        send.assert_not_called()
        push.assert_not_called()

    def test_other_vendor_or_unknown_booking_not_found(self):
        self.assertEqual(self.poll(vendor_id="910099").json(), {"found": False, "bookings": []})
        self.assertEqual(self.poll(booking_id=999999).json(), {"found": False, "bookings": []})

    def test_builder_matches_for_unannounced_statuses(self):
        self.booking.status = "created"
        self.assertIsNone(build_current_status_payload(self.booking, self.vendor, ""))
