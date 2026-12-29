"""
Dine Flash Buffet background poll: status-change events (orders.buffet.status_events) and the
read-only api/buffet-live-status/ (orders/buffet/live_status.py).

Covers: an event per item status push (each item separately) and per order-level status push
(manager order update, booking delivered), with the exact pushed payload; nothing for manager
messages, the Call button, station summaries or pre-announcements; recording never breaks the
status update; the endpoint's flavour gate, validation, ages and read-only behaviour (unlike
api/check-status/, it never notifies the managers).

Run: venv/bin/python manage.py test orders.tests_buffet_live_status
"""

import json
from datetime import timedelta
from unittest import mock

from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import resolve, reverse
from django.utils import timezone
from rest_framework.test import APIClient, APIRequestFactory

from orders.buffet import live_status, status_events


class BuffetLiveStatusRequestTests(SimpleTestCase):
    def setUp(self):
        self.factory = APIRequestFactory()

    def get(self, params):
        return live_status.buffet_live_status(self.factory.get("/dine_flash_buffet/api/buffet-live-status/", params))

    def test_route(self):
        self.assertIs(resolve(reverse("buffet_live_status")).func, live_status.buffet_live_status)

    def test_other_flavours_get_404(self):
        for flavour in ("dine_flash", "hospital_flash", "food_flash", "cms"):
            with self.subTest(flavour), override_settings(PROJECT_NAME=flavour):
                self.assertEqual(self.get({"vendor_id": "1", "booking_id": "2"}).status_code, 404)

    @override_settings(PROJECT_NAME="dine_flash_buffet")
    def test_validation(self):
        for params in (
            {},
            {"vendor_id": "1"},
            {"vendor_id": "x", "booking_id": "2"},
            {"vendor_id": "1", "booking_id": "0"},
            {"vendor_id": "1", "booking_id": "²"},
        ):
            with self.subTest(params=params):
                self.assertEqual(self.get(params).status_code, 400)

    def test_record_is_buffet_only_and_status_pushes_only(self):
        order = mock.Mock(pk=5)
        with override_settings(PROJECT_NAME="dine_flash"):
            self.assertIsNone(status_events.record_status_event(order, {"type": "item_ready", "status": "ready"}))
        with override_settings(PROJECT_NAME="dine_flash_buffet"):
            for payload in (
                {"type": "buffet_manager", "status": "Hello"},
                {"type": "buffet_utilities_status"},
                {"type": "buffet_pre_announcement", "status": "preparing"},
                {"type": "foodstatus", "status": "ready"},
                "not a dict",
            ):
                with self.subTest(payload=payload):
                    self.assertIsNone(status_events.record_status_event(order, payload))


class _LogoSerializer:
    def __init__(self, *args, **kwargs):
        self.data = {"logo_url": "https://x.test/logo.png"}


@override_settings(PROJECT_NAME="dine_flash_buffet")
class BuffetStatusEventTests(TestCase):
    def setUp(self):
        from manager.tests_buffet_status_sync import _add_item, _create_manager, _create_vendor, _today_order
        from vendors.models import Utility

        self.outlet, self.vendor = _create_vendor("bls", 88901, 889001)
        self.station_a = Utility.objects.create(vendor=self.vendor, utility_name="A", display_name="Pasta", display_code="PA")
        self.station_b = Utility.objects.create(vendor=self.vendor, utility_name="B", display_name="Grill", display_code="GR")
        self.user, _ = _create_manager(self.outlet, self.vendor, "bls_mgr")
        self.api = APIClient()
        self.api.force_authenticate(user=self.user)
        self.order = _today_order(self.vendor, 12, order_status="preparing")
        self.item_a = _add_item(self.order, self.station_a, "preparing")
        self.item_b = _add_item(self.order, self.station_b, "preparing")
        self.pushes = []

        def capture(order, vendor, payload, *a, **k):
            payload.setdefault("project", "dine_flash_buffet")  # as notify_web_push does
            self.pushes.append(json.loads(json.dumps(payload)))
            return []

        now = timezone.now()
        for target, value in {
            "manager.buffet_views.notify_web_push": capture,
            "manager.views.notify_web_push": capture,
            "manager.buffet_views.send_order_update": lambda *a, **k: True,
            "manager.buffet_views.process_buffet_pre_announcements": lambda *a, **k: None,
            "manager.buffet_views.get_vendor_business_day_range": lambda v: (now - timedelta(hours=12), now + timedelta(hours=12)),
            "manager.views.get_vendor_business_day_range": lambda v: (now - timedelta(hours=12), now + timedelta(hours=12)),
            "manager.views.VendorLogoSerializer": _LogoSerializer,
            "manager.views.project_name": "dine_flash_buffet",
        }.items():
            p = mock.patch(target, value)
            p.start()
            self.addCleanup(p.stop)

    def item_status(self, item, new_status):
        res = self.api.post(reverse("manager:buffet_update_item_status"), {"item_id": item.id, "status": new_status}, format="json")
        self.assertEqual(res.status_code, 200, getattr(res, "data", res))

    def order_update(self, action, status_value=None):
        from vendors.models import Order

        Order.objects.filter(pk=self.order.pk).update(notified_at=None)  # past the push cooldown
        res = self.api.patch(reverse("manager:manager_order_update"),
                             {"token_no": 12, "status": status_value or action, "action": action}, format="json")
        self.assertEqual(res.status_code, 200, getattr(res, "data", res))
        return res

    def poll(self, **params):
        return self.client.get(reverse("buffet_live_status"), {"vendor_id": "889001", "booking_id": self.order.pk, **params})

    def events(self):
        from orders.models import BuffetStatusEvent

        return list(BuffetStatusEvent.objects.filter(order=self.order).order_by("id"))

    def test_each_item_status_push_is_one_event_with_its_exact_payload(self):
        self.item_status(self.item_a, "ready")
        self.item_status(self.item_b, "ready")
        events = self.events()
        self.assertEqual([(e.item_id, e.push_type, e.status) for e in events],
                         [(self.item_a.id, "item_ready", "ready"), (self.item_b.id, "item_ready", "ready")])
        res = self.poll()
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res["Cache-Control"], "no-store")
        body = res.json()
        self.assertEqual(body["order_status"], "ready")
        self.assertFalse(body["final"])
        self.assertEqual([e["payload"] for e in body["events"]], self.pushes, "exactly the pushed payloads, in order")
        self.assertEqual([e["item_id"] for e in body["events"]], [self.item_a.id, self.item_b.id])
        self.assertTrue(all(0 <= e["age_seconds"] <= 5 for e in body["events"]))
        self.assertLess(body["events"][0]["event_id"], body["events"][1]["event_id"])

    def test_order_level_updates_and_booking_delivered(self):
        # (No push → no event: a "ready" inside the push cooldown records nothing.)
        self.order_update("ready")
        self.assertEqual(self.pushes[-1]["type"], "buffet_item_ready")
        self.order_update("preparing")
        self.assertEqual(self.pushes[-1]["type"], "buffet_item_preparing")
        self.order_update("ready")
        res = self.api.post(reverse("manager:buffet_mark_booking_delivered"), {"booking_id": self.order.pk}, format="json")
        self.assertEqual(res.status_code, 200, getattr(res, "data", res))
        self.assertEqual([(e.item_id, e.push_type) for e in self.events()],
                         [(None, "buffet_item_ready"), (None, "buffet_item_preparing"), (None, "buffet_item_ready"), (None, "order_delivered")])
        body = self.poll().json()
        self.assertEqual([e["payload"] for e in body["events"]], self.pushes)
        self.assertTrue(body["final"], "delivered order: the page stops polling it")

    def test_messages_call_and_station_summary_are_never_events(self):
        self.order_update("message", "Your plate is at counter 2")
        res = self.api.patch(reverse("manager:manager_order_update"),
                             {"token_no": 12, "status": "call", "action": "call"}, format="json")
        self.assertEqual(res.status_code, 200)
        self.order.refresh_from_db()
        self.assertEqual(self.order.call_count, 1, "Call button unchanged")
        res = self.api.post(reverse("manager:buffet_utilities_orders_summary"),
                            {"utility_ids": [self.station_a.id], "token_no": 12}, format="json")
        self.assertEqual(res.status_code, 200, getattr(res, "data", res))
        self.assertEqual(self.events(), [])

    def test_recording_failure_never_breaks_the_status_update(self):
        with mock.patch("orders.models.BuffetStatusEvent.objects.create", side_effect=RuntimeError("db")):
            with self.assertLogs("orders.buffet.status_events", level="ERROR"):
                self.item_status(self.item_a, "ready")
        self.item_a.refresh_from_db()
        self.assertEqual(self.item_a.status, "ready")
        self.assertEqual(len(self.pushes), 1, "push sent as before")

    def test_old_events_are_pruned(self):
        from orders.models import BuffetStatusEvent

        old = BuffetStatusEvent.objects.create(order=self.order, push_type="item_ready", status="ready", payload={})
        BuffetStatusEvent.objects.filter(pk=old.pk).update(created_at=timezone.now() - timedelta(days=3))
        self.item_status(self.item_a, "ready")
        self.assertFalse(BuffetStatusEvent.objects.filter(pk=old.pk).exists())
        self.assertEqual(len(self.events()), 1)

    def test_endpoint_is_read_only_and_never_notifies_managers(self):
        from orders.models import BuffetStatusEvent
        from vendors.models import ChatMessage, Order, OrderStatusHistory

        self.item_status(self.item_a, "ready")
        counts = (Order.objects.count(), OrderStatusHistory.objects.count(), ChatMessage.objects.count(), BuffetStatusEvent.objects.count())
        with mock.patch("orders.views._send_to_managers_async") as managers, \
                mock.patch("orders.utils.send_to_managers") as send, \
                mock.patch("vendors.utils.notify_web_push") as push:
            for _ in range(3):
                self.assertEqual(self.poll().status_code, 200)
        self.assertEqual((Order.objects.count(), OrderStatusHistory.objects.count(), ChatMessage.objects.count(), BuffetStatusEvent.objects.count()), counts)
        managers.assert_not_called()
        send.assert_not_called()
        push.assert_not_called()

    def test_other_vendor_or_unknown_order_not_found(self):
        self.assertEqual(self.poll(vendor_id="889099").json(), {"found": False, "events": []})
        self.assertEqual(self.poll(booking_id=999999).json(), {"found": False, "events": []})
