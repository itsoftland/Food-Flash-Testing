"""
Dine Flash Buffet web push Topic (vendors.utils.buffet_push_topic / notify_web_push).

Item status pushes get a Topic per ITEM (a newer status of one item replaces its own
undelivered push, never another item's); order-level status pushes one per order;
pre-announcements a separate per-item Topic (never replacing a status). Manager messages,
station summaries, the keypad call and every other flavour send none.

Run: venv/bin/python manage.py test vendors.tests_buffet_push_topic
"""

import re
from types import SimpleNamespace
from unittest import mock

from django.test import SimpleTestCase, override_settings

from vendors import utils as vendor_utils

TOPIC_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")  # RFC 8030 §5.4: URL-safe base64 alphabet, ≤ 32


class BuffetPushTopicTests(SimpleTestCase):
    def setUp(self):
        self.order = SimpleNamespace(pk=905)

    def topic(self, payload, flavour="dine_flash_buffet", order=None):
        return vendor_utils.buffet_push_topic(order or self.order, payload, flavour)

    def test_item_pushes_are_per_item(self):
        for status in ("preparing", "ready", "cancelled", "delivered", "operation_closed"):
            with self.subTest(status):
                self.assertEqual(self.topic({"type": f"item_{status}", "status": status, "item_id": 31}), "dbi-31")
        self.assertNotEqual(self.topic({"type": "item_ready", "item_id": 31}), self.topic({"type": "item_ready", "item_id": 32}),
                            "two items never replace each other")
        self.assertIsNone(self.topic({"type": "item_ready"}), "no item id: no Topic")

    def test_order_level_and_pre_announcement(self):
        for push_type in ("buffet_item_ready", "buffet_item_preparing", "order_delivered"):
            with self.subTest(push_type):
                self.assertEqual(self.topic({"type": push_type, "status": "ready"}), "dbo-905")
        self.assertEqual(self.topic({"type": "buffet_pre_announcement", "item_id": 31}), "dbp-31")
        self.assertNotEqual(self.topic({"type": "buffet_pre_announcement", "item_id": 31}),
                            self.topic({"type": "item_ready", "item_id": 31}), "a pre-announcement never replaces a status")

    def test_no_topic_for_messages_summary_keypad(self):
        for payload in (
            {"type": "buffet_manager", "status": "Hello", "message_id": 3},
            {"type": "buffet_utilities_status", "utilities": []},
            {"type": "foodstatus", "status": "ready"},
            {},
            "not a dict",
        ):
            with self.subTest(payload=payload):
                self.assertIsNone(self.topic(payload))

    def test_other_flavours_never_get_a_buffet_topic(self):
        for flavour in ("dine_flash", "hospital_flash", "food_flash", "airline_flash", "cms"):
            with self.subTest(flavour):
                self.assertIsNone(self.topic({"type": "item_ready", "item_id": 31}, flavour))

    def test_topic_is_valid_and_bounded(self):
        self.assertRegex(self.topic({"type": "item_ready", "item_id": int("9" * 40)}), TOPIC_RE)
        self.assertRegex(self.topic({"type": "order_delivered"}, order=SimpleNamespace(pk=int("9" * 40))), TOPIC_RE)
        self.assertEqual(self.topic({"type": "item_ready", "item_id": "3;1"}), "dbi-31")

    def test_dispatcher(self):
        with mock.patch.object(vendor_utils, "project_name", "dine_flash_buffet"):
            self.assertEqual(vendor_utils.push_topic_for(self.order, {"type": "item_ready", "item_id": 31}), "dbi-31")
            self.assertIsNone(vendor_utils.push_topic_for(self.order, {"type": "dinestatus"}))


@override_settings(VAPID_PRIVATE_KEY="test-key", VAPID_ADMIN_EMAIL="ops@example.com",
                   WEB_PUSH_TIMEOUT_SECONDS=5)
class BuffetNotifyWebPushTopicTests(SimpleTestCase):
    def _send(self, payload):
        sub = SimpleNamespace(id=1, browser_id="b", endpoint="https://fcm.googleapis.com/fcm/send/x",
                              p256dh="p", auth="a", mark_as_success=mock.Mock())
        model = mock.MagicMock()
        model.objects.filter.return_value.exclude.return_value.order_by.return_value.distinct.return_value = [sub]
        with mock.patch.object(vendor_utils, "project_name", "dine_flash_buffet"), \
                mock.patch.object(vendor_utils, "PushSubscription", model), \
                mock.patch.object(vendor_utils, "save_server_chat_message"), \
                mock.patch("orders.buffet.calling_settings_public.add_push_settings"), \
                mock.patch.object(vendor_utils, "webpush") as webpush:
            errors = vendor_utils.notify_web_push(SimpleNamespace(pk=905, token_no=12),
                                                  SimpleNamespace(id=20, name="Buffet"), dict(payload))
        self.assertEqual(errors, [])
        return webpush.call_args.kwargs

    def test_item_push_headers(self):
        kwargs = self._send({"type": "item_ready", "status": "ready", "item_id": 31, "booking_id": 905})
        self.assertEqual(kwargs["headers"], {"Urgency": "high", "Topic": "dbi-31"})
        self.assertEqual(kwargs["ttl"], 1800)

    def test_manager_message_has_no_topic(self):
        kwargs = self._send({"type": "buffet_manager", "status": "Hello", "message_id": 3})
        self.assertEqual(kwargs["headers"], {"Urgency": "high"})
