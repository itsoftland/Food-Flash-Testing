"""
Dine Flash web push Topic (vendors.utils.dine_push_topic / notify_web_push).

One Topic per table booking for its status pushes (dinestatus — allocated, occupied, table
transfer, cancelled — and the closing thankyou), so the push service replaces a still
undelivered status push for that booking with the newer one (e.g. a table transfer replaces a
pending allocation while the phone dozes). Manager messages, the keypad call and every other
flavour send none.

Run: venv/bin/python manage.py test vendors.tests_dine_push_topic
"""

import re
from types import SimpleNamespace
from unittest import mock

from django.test import SimpleTestCase, override_settings

from vendors import utils as vendor_utils

TOPIC_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")  # RFC 8030 §5.4: URL-safe base64 alphabet, ≤ 32


class DinePushTopicTests(SimpleTestCase):
    def setUp(self):
        self.order = SimpleNamespace(pk=905)

    def topic(self, payload, flavour="dine_flash", order=None):
        return vendor_utils.dine_push_topic(order or self.order, payload, flavour)

    def test_every_booking_status_push_shares_the_booking_topic(self):
        for status in ("allocated", "occupied", "utility_transfer", "booking_cancelled"):
            with self.subTest(status):
                self.assertEqual(self.topic({"type": "dinestatus", "status": status}), "dfs-905")
        self.assertEqual(self.topic({"type": "thankyou", "status": "operation_closed"}), "dfs-905")
        self.assertEqual(self.topic({"type": " DineStatus "}), "dfs-905")

    def test_transfer_replaces_a_pending_allocation(self):
        allocated = self.topic({"type": "dinestatus", "status": "allocated"})
        transfer = self.topic({"type": "dinestatus", "status": "utility_transfer"})
        self.assertEqual(allocated, transfer)
        self.assertNotEqual(allocated, self.topic({"type": "dinestatus"}, order=SimpleNamespace(pk=906)),
                            "another booking never replaces it")

    def test_no_topic_for_messages_keypad_and_other_types(self):
        for payload in (
            {"type": "dine_manager", "status": "Table 4 is ready", "message_id": 9},
            {"type": "foodstatus", "status": "ready"},
            {"type": "offers"},
            {},
            "not a dict",
        ):
            with self.subTest(payload=payload):
                self.assertIsNone(self.topic(payload))

    def test_other_flavours_never_get_a_dine_topic(self):
        for flavour in ("dine_flash_buffet", "hospital_flash", "food_flash", "airline_flash", "cms"):
            with self.subTest(flavour):
                self.assertIsNone(self.topic({"type": "dinestatus", "status": "allocated"}, flavour))

    def test_topic_is_valid_and_bounded(self):
        for order in (self.order, SimpleNamespace(pk=int("9" * 40)), SimpleNamespace(pk="12-ab;34")):
            self.assertRegex(self.topic({"type": "dinestatus"}, order=order), TOPIC_RE)
        self.assertEqual(self.topic({"type": "dinestatus"}, order=SimpleNamespace(pk="12-ab;34")), "dfs-1234")
        self.assertIsNone(self.topic({"type": "dinestatus"}, order=SimpleNamespace(pk=None)))

    def test_dispatcher_is_flavour_gated(self):
        with mock.patch.object(vendor_utils, "project_name", "dine_flash"):
            self.assertEqual(vendor_utils.push_topic_for(self.order, {"type": "dinestatus"}), "dfs-905")
            self.assertIsNone(vendor_utils.push_topic_for(self.order, {"type": "hospitalstatus"}))
        with mock.patch.object(vendor_utils, "project_name", "hospital_flash"):
            self.assertEqual(vendor_utils.push_topic_for(self.order, {"type": "hospitalstatus"}), "hfs-905")
            self.assertIsNone(vendor_utils.push_topic_for(self.order, {"type": "dinestatus"}))


@override_settings(VAPID_PRIVATE_KEY="test-key", VAPID_ADMIN_EMAIL="ops@example.com",
                   WEB_PUSH_TIMEOUT_SECONDS=5)
class DineNotifyWebPushTopicTests(SimpleTestCase):
    """notify_web_push sends the Topic with the existing high urgency; payload and VAPID unchanged."""

    def _send(self, payload, flavour="dine_flash"):
        sub = SimpleNamespace(id=1, browser_id="b", endpoint="https://fcm.googleapis.com/fcm/send/x",
                              p256dh="p", auth="a", mark_as_success=mock.Mock())
        model = mock.MagicMock()
        model.objects.filter.return_value.exclude.return_value.order_by.return_value.distinct.return_value = [sub]
        with mock.patch.object(vendor_utils, "project_name", flavour), \
                mock.patch.object(vendor_utils, "PushSubscription", model), \
                mock.patch.object(vendor_utils, "save_server_chat_message"), \
                mock.patch("orders.buffet.calling_settings_public.add_push_settings"), \
                mock.patch.object(vendor_utils, "webpush") as webpush:
            errors = vendor_utils.notify_web_push(SimpleNamespace(pk=905, token_no=7),
                                                  SimpleNamespace(id=20, name="Grill"), dict(payload))
        self.assertEqual(errors, [])
        return webpush.call_args.kwargs

    def test_status_push_headers(self):
        kwargs = self._send({"type": "dinestatus", "status": "allocated", "booking_id": 905})
        self.assertEqual(kwargs["headers"], {"Urgency": "high", "Topic": "dfs-905"})
        self.assertEqual(kwargs["ttl"], 1800)
        self.assertEqual(kwargs["vapid_claims"], {"sub": "mailto:ops@example.com"})

    def test_manager_message_has_no_topic(self):
        kwargs = self._send({"type": "dine_manager", "status": "Table ready", "message_id": 3})
        self.assertEqual(kwargs["headers"], {"Urgency": "high"})
