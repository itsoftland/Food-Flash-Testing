"""
Hospital Flash web push Topic (vendors.utils.hospital_push_topic / notify_web_push).

A Topic lets the push service replace a still-undelivered push for the same department order
with the newer one (e.g. while the phone dozes). Status and pre-announcement pushes use
separate per-order Topics; staff messages, the keypad call and every other flavour send none.

Run: venv/bin/python manage.py test vendors.tests_hospital_push_topic
"""

import re
from types import SimpleNamespace
from unittest import mock

from django.test import SimpleTestCase, override_settings

from vendors import utils as vendor_utils

TOPIC_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")  # RFC 8030 §5.4: URL-safe base64 alphabet, ≤ 32


class HospitalPushTopicTests(SimpleTestCase):
    def setUp(self):
        self.order = SimpleNamespace(pk=905)

    def topic(self, payload, flavour="hospital_flash", order=None):
        return vendor_utils.hospital_push_topic(order or self.order, payload, flavour)

    def test_status_and_pre_announcement_topics(self):
        for status in ("registered", "waiting", "called", "completed", "cancelled"):
            with self.subTest(status):
                self.assertEqual(self.topic({"type": "hospitalstatus", "status": status}), "hfs-905")
        self.assertEqual(self.topic({"type": "hospital_pre_announcement", "status": "waiting"}), "hfp-905")
        self.assertEqual(self.topic({"type": " HospitalStatus "}), "hfs-905")

    def test_no_topic_for_messages_keypad_and_other_types(self):
        for payload in (
            {"type": "hospital_manager", "status": "Room 4", "message_id": 9},
            {"type": "foodstatus", "status": "ready"},
            {"type": "offers"},
            {},
            "not a dict",
        ):
            with self.subTest(payload=payload):
                self.assertIsNone(self.topic(payload))

    def test_other_flavours_never_get_a_topic(self):
        for flavour in ("dine_flash", "dine_flash_buffet", "food_flash", "airline_flash", "cms"):
            with self.subTest(flavour):
                self.assertIsNone(self.topic({"type": "hospitalstatus", "status": "called"}, flavour))

    def test_topic_is_valid_and_bounded(self):
        long_pk = SimpleNamespace(pk=int("9" * 40))
        for order in (self.order, long_pk, SimpleNamespace(pk="12-ab;34")):
            topic = self.topic({"type": "hospitalstatus"}, order=order)
            self.assertRegex(topic, TOPIC_RE)
        self.assertEqual(self.topic({"type": "hospitalstatus"}, order=SimpleNamespace(pk="12-ab;34")), "hfs-1234")
        self.assertIsNone(self.topic({"type": "hospitalstatus"}, order=SimpleNamespace(pk=None)))

    def test_defaults_to_deployment_flavour(self):
        with mock.patch.object(vendor_utils, "project_name", "hospital_flash"):
            self.assertEqual(vendor_utils.hospital_push_topic(self.order, {"type": "hospitalstatus"}), "hfs-905")
        with mock.patch.object(vendor_utils, "project_name", "dine_flash"):
            self.assertIsNone(vendor_utils.hospital_push_topic(self.order, {"type": "hospitalstatus"}))


@override_settings(VAPID_PRIVATE_KEY="test-key", VAPID_ADMIN_EMAIL="ops@example.com",
                   WEB_PUSH_TIMEOUT_SECONDS=5)
class HospitalNotifyWebPushTopicTests(SimpleTestCase):
    """notify_web_push sends the Topic with the existing high urgency; payload and VAPID unchanged."""

    def _send(self, payload, flavour="hospital_flash"):
        sub = SimpleNamespace(id=1, browser_id="b", endpoint="https://fcm.googleapis.com/fcm/send/x",
                              p256dh="p", auth="a", mark_as_success=mock.Mock())
        model = mock.MagicMock()
        model.objects.filter.return_value.exclude.return_value.order_by.return_value.distinct.return_value = [sub]
        with mock.patch.object(vendor_utils, "project_name", flavour), \
                mock.patch.object(vendor_utils, "PushSubscription", model), \
                mock.patch.object(vendor_utils, "save_server_chat_message"), \
                mock.patch("orders.hospital.calling_settings_public.add_push_settings"), \
                mock.patch.object(vendor_utils, "webpush") as webpush:
            errors = vendor_utils.notify_web_push(SimpleNamespace(pk=905, token_no=7),
                                                  SimpleNamespace(id=20, name="City"), dict(payload))
        self.assertEqual(errors, [])
        return webpush.call_args.kwargs

    def test_status_push_headers(self):
        kwargs = self._send({"type": "hospitalstatus", "status": "called", "booking_id": 905})
        self.assertEqual(kwargs["headers"], {"Urgency": "high", "Topic": "hfs-905"})
        self.assertEqual(kwargs["ttl"], 1800)
        self.assertEqual(kwargs["vapid_claims"], {"sub": "mailto:ops@example.com"})
        self.assertEqual(kwargs["vapid_private_key"], "test-key")

    def test_manager_message_has_no_topic(self):
        kwargs = self._send({"type": "hospital_manager", "status": "Room 4", "message_id": 3})
        self.assertEqual(kwargs["headers"], {"Urgency": "high"})

    def test_other_flavour_unchanged(self):
        # (Dine Flash has its own booking Topic: vendors.tests_dine_push_topic.)
        kwargs = self._send({"type": "cms_status", "status": "resolved"}, flavour="cms")
        self.assertEqual(kwargs["headers"], {"Urgency": "high"})
