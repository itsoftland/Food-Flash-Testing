"""
Web push delivery: in Dine Flash, Buffet, Hospital Flash and CMS every customer status
notification and manager / staff message goes out with "Urgency: high" and a 30-minute
TTL (Food Flash's settings). Other pushes ("routine": the offers broadcast, and every
push of Food / Airline Flash) keep their existing delivery. Only Hospital Flash department
status and pre-announcement pushes also carry a per-order Topic (send_push_notification,
which has no order, never sends one).

Background: a Dine Flash cancellation push sent without an Urgency header (normal
priority, ttl=60) was held ~55 s by Android while the phone was locked (2026-12-28).

Covers every notify_web_push() / send_push_notification() call site's payload type per
flavour, the flavour gate, payload preservation, and the real pywebpush 2.0.3 request
(headers on the wire) for both senders. No database is used.

Run: venv/bin/python manage.py test vendors.tests_push_delivery_urgency
"""

import base64
import json
import os
from types import SimpleNamespace
from unittest import mock

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from django.test import SimpleTestCase, override_settings
from py_vapid import Vapid02

from vendors import utils as vendor_utils

HIGH = {"ttl": 1800, "headers": {"Urgency": "high"}}

# notify_web_push order pk used by the delivery tests below.
ORDER_PK = 905


def _expected_topic(flavour, payload):
    """
    Per-order Topic: Hospital Flash status / pre-announcement pushes, Dine Flash booking status
    pushes (dinestatus incl. the table transfer, thankyou) and Dine Flash Buffet item /
    order status and pre-announcement pushes; nothing else.
    """
    if flavour == "hospital_flash":
        return {"hospitalstatus": f"hfs-{ORDER_PK}", "hospital_pre_announcement": f"hfp-{ORDER_PK}"}.get(payload.get("type"))
    if flavour == "dine_flash":
        return {"dinestatus": f"dfs-{ORDER_PK}", "thankyou": f"dfs-{ORDER_PK}"}.get(payload.get("type"))
    if flavour == "dine_flash_buffet":
        # Item status / pre-announcement: per item (when the payload names it); order-level
        # status: per order.
        push_type = payload.get("type", "")
        item_id = payload.get("item_id")
        if push_type.startswith("item_"):
            return f"dbi-{item_id}" if item_id is not None else None
        if push_type == "buffet_pre_announcement":
            return f"dbp-{item_id}" if item_id is not None else None
        if push_type in ("buffet_item_ready", "buffet_item_preparing", "order_delivered"):
            return f"dbo-{ORDER_PK}"
    return None

# (description, flavour, payload): every notification type each in-scope call site sends,
# with each status it carries. All of them go out with high urgency and TTL 1800.
TIME_SENSITIVE_CASES = [
    # Dine Flash: manager/views.py manager_booking_update + manager message
    ("dine allocated", "dine_flash", {"type": "dinestatus", "status": "allocated"}),
    ("dine occupied", "dine_flash", {"type": "dinestatus", "status": "occupied"}),
    ("dine utility transfer", "dine_flash", {"type": "dinestatus", "status": "utility_transfer"}),
    ("dine booking cancelled", "dine_flash", {"type": "dinestatus", "status": "booking_cancelled"}),
    ("dine operation closed", "dine_flash", {"type": "thankyou", "status": "operation_closed"}),
    ("dine manager message", "dine_flash", {"type": "dine_manager", "status": "Please come to the desk"}),
    # Dine Flash Buffet: manager/views.py manager_order_update
    ("buffet order ready", "dine_flash_buffet", {"type": "buffet_item_ready", "status": "ready"}),
    ("buffet order delivered", "dine_flash_buffet", {"type": "buffet_item_ready", "status": "delivered"}),
    ("buffet order cancelled", "dine_flash_buffet", {"type": "buffet_item_ready", "status": "cancelled"}),
    ("buffet order preparing", "dine_flash_buffet", {"type": "buffet_item_preparing", "status": "preparing"}),
    ("buffet manager message", "dine_flash_buffet", {"type": "buffet_manager", "status": "Hello"}),
    # Buffet: manager/buffet_views.py item update, booking delivered, station summary
    ("buffet item preparing", "dine_flash_buffet", {"type": "item_preparing", "status": "preparing", "item_id": 77}),
    ("buffet item ready", "dine_flash_buffet", {"type": "item_ready", "status": "ready", "item_id": 77}),
    ("buffet item cancelled", "dine_flash_buffet", {"type": "item_cancelled", "status": "cancelled", "item_id": 77}),
    ("buffet item delivered", "dine_flash_buffet", {"type": "item_delivered", "status": "delivered", "item_id": 77}),
    ("buffet item operation closed", "dine_flash_buffet",
     {"type": "item_operation_closed", "status": "operation_closed", "item_id": 77}),
    ("buffet booking delivered", "dine_flash_buffet", {"type": "order_delivered"}),
    ("buffet station summary", "dine_flash_buffet", {"type": "buffet_utilities_status", "utilities": []}),
    # Buffet: manager/buffet_pre_announcement.py
    ("buffet pre-announcement", "dine_flash_buffet", {"type": "buffet_pre_announcement", "status": "preparing", "item_id": 77}),
    # Hospital Flash: manager/hospital_views.py status + manager message
    ("hospital registered", "hospital_flash", {"type": "hospitalstatus", "status": "registered"}),
    ("hospital waiting", "hospital_flash", {"type": "hospitalstatus", "status": "waiting"}),
    ("hospital called", "hospital_flash", {"type": "hospitalstatus", "status": "called"}),
    ("hospital completed", "hospital_flash", {"type": "hospitalstatus", "status": "completed"}),
    ("hospital cancelled", "hospital_flash", {"type": "hospitalstatus", "status": "cancelled"}),
    ("hospital manager message", "hospital_flash", {"type": "hospital_manager", "status": "Room 4"}),
    # Hospital: manager/hospital_pre_announcement.py
    ("hospital pre-announcement", "hospital_flash", {"type": "hospital_pre_announcement", "status": "waiting"}),
    # CMS: orders/cms/complaints.py
    ("cms received", "cms", {"type": "cms_status", "status": "received"}),
    ("cms in processing", "cms", {"type": "cms_status", "status": "in_processing"}),
    ("cms resolved", "cms", {"type": "cms_status", "status": "resolved"}),
    ("cms closed", "cms", {"type": "cms_status", "status": "closed"}),
    ("cms staff message", "cms", {"type": "cms_message", "message": "We are on it"}),
] + [
    # Keypad / Manager APK token call (vendors/views.py update_order, manager/views.py
    # device_call): routed in every deployment.
    (f"{flavour} device call ready", flavour, {"type": "foodstatus", "status": "ready"})
    for flavour in ("dine_flash", "dine_flash_buffet", "hospital_flash", "cms")
]

ROUTINE_CASES = [
    # Marketing broadcast (vendors/views.py send_offers): delivery unchanged everywhere.
    ("dine offers broadcast", "dine_flash", {"type": "offers", "title": "50% off"}),
    ("buffet offers broadcast", "dine_flash_buffet", {"type": "offers", "title": "50% off"}),
    ("hospital offers broadcast", "hospital_flash", {"type": "offers", "title": "Camp"}),
    ("cms offers broadcast", "cms", {"type": "offers", "title": "News"}),
    # Out of scope: Food Flash / Airline Flash in this codebase keep their delivery.
    ("food ready", "food_flash", {"type": "foodstatus", "status": "ready"}),
    ("food cancelled", "food_flash", {"type": "foodstatus", "status": "cancelled"}),
    ("food manager message", "food_flash", {"type": "manager", "status": "Hi"}),
    ("airline status", "airline_flash", {"type": "flightstatus", "status": "boarding_announced"}),
    # Another flavour's type never leaks across the flavour gate.
    ("dine cancel under food flavour", "food_flash", {"type": "dinestatus", "status": "booking_cancelled"}),
    ("hospital called under dine flavour", "dine_flash", {"type": "hospitalstatus", "status": "called"}),
    ("cms status under buffet flavour", "dine_flash_buffet", {"type": "cms_status", "status": "resolved"}),
    ("buffet item under hospital flavour", "hospital_flash", {"type": "item_ready", "status": "ready"}),
]


class PushClassificationTests(SimpleTestCase):
    def test_time_sensitive_call_site_payloads(self):
        for name, flavour, payload in TIME_SENSITIVE_CASES:
            with self.subTest(name):
                self.assertTrue(vendor_utils.is_time_sensitive_push(payload, flavour))
                self.assertEqual(vendor_utils.time_sensitive_push_options(payload, flavour), HIGH)

    def test_routine_call_site_payloads(self):
        for name, flavour, payload in ROUTINE_CASES:
            with self.subTest(name):
                self.assertFalse(vendor_utils.is_time_sensitive_push(payload, flavour))
                self.assertEqual(vendor_utils.time_sensitive_push_options(payload, flavour), {})

    def test_type_matching_is_case_and_space_insensitive(self):
        payload = {"type": " DineStatus ", "status": "Booking_Cancelled "}
        self.assertTrue(vendor_utils.is_time_sensitive_push(payload, " Dine_Flash "))

    def test_every_buffet_item_action_is_covered(self):
        # manager/buffet_views.py sends type "item_<action>" for each allowed item action.
        from manager.buffet_views import _BUFFET_ITEM_STATUS_UPDATE_ACTIONS

        for action in sorted(_BUFFET_ITEM_STATUS_UPDATE_ACTIONS):
            with self.subTest(action):
                payload = {"type": f"item_{action}", "status": action}
                self.assertTrue(vendor_utils.is_time_sensitive_push(payload, "dine_flash_buffet"))

    def test_defaults_to_deployment_flavour(self):
        payload = {"type": "dinestatus", "status": "booking_cancelled"}
        with mock.patch.object(vendor_utils, "project_name", "dine_flash"):
            self.assertTrue(vendor_utils.is_time_sensitive_push(payload))
        with mock.patch.object(vendor_utils, "project_name", "food_flash"):
            self.assertFalse(vendor_utils.is_time_sensitive_push(payload))

    def test_non_dict_and_untyped_payloads_are_routine(self):
        for payload in (None, "text", ["dinestatus"], {}, {"status": "booking_cancelled"},
                        {"type": None}, {"type": ""}, {"type": "unknown_type"}):
            with self.subTest(payload=payload):
                self.assertFalse(vendor_utils.is_time_sensitive_push(payload, "dine_flash"))

    def test_options_are_fresh_per_call(self):
        payload = {"type": "dinestatus", "status": "booking_cancelled"}
        first = vendor_utils.time_sensitive_push_options(payload, "dine_flash")
        first["headers"]["Urgency"] = "low"
        first.pop("ttl")
        self.assertEqual(vendor_utils.time_sensitive_push_options(payload, "dine_flash"), HIGH)


class HospitalPayloadBuilderTests(SimpleTestCase):
    """The real manager/hospital_views.py builders produce payloads classified as intended."""

    def setUp(self):
        from manager import hospital_views

        self.views = hospital_views
        vendor = SimpleNamespace(
            name="City Hospital", alias_name="CH", vendor_id=700001, location_id="L1",
            config=SimpleNamespace(vibration_pattern="alert_strong", vibration_duration=5),
        )
        self.order = SimpleNamespace(
            id=42, vendor=vendor, utility=SimpleNamespace(display_name="Radiology"),
            registration_batch_id=None, table_booking_no="R-7", customer_name="Asha",
            token_no=7, counter_no=1,
        )
        logo = mock.Mock()
        logo.return_value.data = {"logo_url": ""}
        for name, value in (("VendorLogoSerializer", logo),
                            ("get_vendor_announcement_templates", mock.Mock(return_value={}))):
            patcher = mock.patch.object(hospital_views, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_department_status_payloads(self):
        for status in ("registered", "waiting", "called", "completed", "cancelled"):
            with self.subTest(status):
                payload = self.views.build_hospital_department_status_payload(None, self.order, status)
                self.assertTrue(vendor_utils.is_time_sensitive_push(payload, "hospital_flash"))

    def test_manager_chat_payload(self):
        payload = self.views.build_hospital_manager_chat_payload(None, self.order, "Room 4", 9)
        self.assertTrue(vendor_utils.is_time_sensitive_push(payload, "hospital_flash"))


def _make_subscription_chain(subs):
    model = mock.MagicMock()
    chain = model.objects.filter.return_value.exclude.return_value.order_by.return_value
    chain.distinct.return_value = subs
    return model


def _fake_sub(sub_id=141):
    return SimpleNamespace(
        id=sub_id,
        browser_id="309ad41c-1fcc-4579-98df-75a6be223b0b",
        endpoint="https://fcm.googleapis.com/fcm/send/abc123",
        p256dh="p256dh",
        auth="auth",
        mark_as_success=mock.Mock(),
    )


@override_settings(VAPID_PRIVATE_KEY="test-key", VAPID_ADMIN_EMAIL="ops@example.com",
                   WEB_PUSH_TIMEOUT_SECONDS=5)
class NotifyWebPushDeliveryTests(SimpleTestCase):
    def setUp(self):
        self.order = SimpleNamespace(pk=ORDER_PK, token_no=632)
        self.vendor = SimpleNamespace(id=20, vendor_id=841164, name="Central Branch")
        patcher = mock.patch.object(vendor_utils, "save_server_chat_message")
        patcher.start()
        self.addCleanup(patcher.stop)

    def _send(self, flavour, payload, subs=None):
        subs = subs if subs is not None else [_fake_sub()]
        with mock.patch.object(vendor_utils, "project_name", flavour), \
                mock.patch.object(vendor_utils, "PushSubscription", _make_subscription_chain(subs)), \
                mock.patch("orders.buffet.calling_settings_public.add_push_settings"), \
                mock.patch("orders.hospital.calling_settings_public.add_push_settings"), \
                mock.patch.object(vendor_utils, "webpush") as webpush, \
                self.assertLogs(vendor_utils.logger, level="INFO") as logs:
            errors = vendor_utils.notify_web_push(self.order, self.vendor, dict(payload))
        return errors, webpush, logs.output

    def test_time_sensitive_pushes_use_high_urgency_and_ttl_1800(self):
        for name, flavour, payload in TIME_SENSITIVE_CASES:
            with self.subTest(name):
                errors, webpush, logs = self._send(flavour, payload)
                self.assertEqual(errors, [])
                kwargs = webpush.call_args.kwargs
                self.assertEqual(kwargs["ttl"], 1800)
                topic = _expected_topic(flavour, payload)
                expected = {"Urgency": "high", **({"Topic": topic} if topic else {})}
                self.assertEqual(kwargs["headers"], expected)
                self.assertEqual(kwargs["timeout"], 5)
                self.assertTrue(any("urgency=high ttl=1800" in line for line in logs), logs)
                self.assertEqual(any(" topic=" in line for line in logs), bool(topic), logs)

    def test_routine_pushes_keep_ttl_60_and_no_headers(self):
        for name, flavour, payload in ROUTINE_CASES:
            with self.subTest(name):
                errors, webpush, logs = self._send(flavour, payload)
                self.assertEqual(errors, [])
                kwargs = webpush.call_args.kwargs
                self.assertEqual(kwargs["ttl"], 60)
                self.assertNotIn("headers", kwargs)
                self.assertTrue(any("urgency=normal ttl=60" in line for line in logs), logs)

    def test_payload_and_subscription_targeting_unchanged(self):
        payload = {"type": "dinestatus", "status": "booking_cancelled", "booking_id": 905,
                   "booking_no": "Non-8", "calling_settings": {"voice_call_mode": "limited"}}
        subs = [_fake_sub(141), _fake_sub(142)]
        errors, webpush, _ = self._send("dine_flash", payload, subs=subs)
        self.assertEqual(errors, [])
        self.assertEqual(webpush.call_count, 2)
        sent = [json.loads(c.kwargs["data"]) for c in webpush.call_args_list]
        self.assertEqual(sent, [{**payload, "project": "dine_flash"}] * 2)
        self.assertEqual(
            sorted(c.kwargs["subscription_info"]["endpoint"] for c in webpush.call_args_list),
            [subs[0].endpoint, subs[1].endpoint],
        )
        self.assertEqual(
            webpush.call_args.kwargs["vapid_claims"], {"sub": "mailto:ops@example.com"}
        )
        for sub in subs:
            sub.mark_as_success.assert_called_once_with()

    def test_json_string_payload_is_classified_after_parsing(self):
        payload = json.dumps({"type": "hospitalstatus", "status": "called"})
        with mock.patch.object(vendor_utils, "project_name", "hospital_flash"), \
                mock.patch.object(vendor_utils, "PushSubscription", _make_subscription_chain([_fake_sub()])), \
                mock.patch("orders.hospital.calling_settings_public.add_push_settings"), \
                mock.patch.object(vendor_utils, "webpush") as webpush:
            vendor_utils.notify_web_push(self.order, self.vendor, payload)
        self.assertEqual(webpush.call_args.kwargs["headers"], {"Urgency": "high", "Topic": "hfs-905"})
        self.assertEqual(webpush.call_args.kwargs["ttl"], 1800)

    def test_no_subscriptions_sends_nothing(self):
        errors, webpush, _ = self._send(
            "dine_flash", {"type": "dinestatus", "status": "booking_cancelled"}, subs=[]
        )
        self.assertEqual(len(errors), 1)
        webpush.assert_not_called()


@override_settings(VAPID_PRIVATE_KEY="test-key")
class SendPushNotificationDeliveryTests(SimpleTestCase):
    SUBSCRIPTION = {"endpoint": "https://fcm.googleapis.com/fcm/send/xyz",
                    "keys": {"p256dh": "p", "auth": "a"}}

    def _send(self, flavour, payload):
        with mock.patch.object(vendor_utils, "project_name", flavour), \
                mock.patch.object(vendor_utils, "webpush") as webpush:
            ok = vendor_utils.send_push_notification(self.SUBSCRIPTION, dict(payload))
        self.assertTrue(ok)
        return webpush.call_args.kwargs

    def test_offers_broadcast_delivery_unchanged(self):
        # vendors/views.py send_offers -> the only current caller.
        kwargs = self._send("dine_flash", {"type": "offers", "title": "50% off", "body": "Today"})
        self.assertEqual(kwargs["headers"], {"Content-Type": "application/json"})
        self.assertNotIn("ttl", kwargs)

    def test_time_sensitive_payload_gets_high_urgency_and_ttl(self):
        for name, flavour, payload in TIME_SENSITIVE_CASES:
            with self.subTest(name):
                kwargs = self._send(flavour, payload)
                self.assertEqual(
                    kwargs["headers"],
                    {"Content-Type": "application/json", "Urgency": "high"},
                )
                self.assertEqual(kwargs["ttl"], 1800)

    def test_payload_unchanged(self):
        payload = {"type": "dinestatus", "status": "booking_cancelled", "booking_id": 905}
        kwargs = self._send("dine_flash", payload)
        self.assertEqual(json.loads(kwargs["data"]), {**payload, "project": "dine_flash"})


def _b64url(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


class PywebpushWireCompatibilityTests(SimpleTestCase):
    """Real pywebpush 2.0.3 encryption + VAPID: only the HTTP POST is intercepted."""

    def setUp(self):
        receiver = ec.generate_private_key(ec.SECP256R1())
        public = receiver.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        self.sub = SimpleNamespace(
            id=141,
            browser_id="b",
            endpoint="https://fcm.googleapis.com/fcm/send/wire-test",
            p256dh=_b64url(public),
            auth=_b64url(os.urandom(16)),
            mark_as_success=mock.Mock(),
        )
        vapid = Vapid02()
        vapid.generate_keys()
        self.vapid = vapid
        for patcher in (mock.patch.object(vendor_utils, "save_server_chat_message"),
                        mock.patch("orders.buffet.calling_settings_public.add_push_settings"),
                        mock.patch("orders.hospital.calling_settings_public.add_push_settings")):
            patcher.start()
            self.addCleanup(patcher.stop)

    def _wire_headers(self, flavour, payload):
        response = SimpleNamespace(status_code=201, text="")
        with override_settings(VAPID_PRIVATE_KEY=self.vapid, VAPID_ADMIN_EMAIL="ops@example.com"), \
                mock.patch.object(vendor_utils, "project_name", flavour), \
                mock.patch.object(vendor_utils, "PushSubscription", _make_subscription_chain([self.sub])), \
                mock.patch("requests.post", return_value=response) as post:
            errors = vendor_utils.notify_web_push(
                SimpleNamespace(pk=905, token_no=632), SimpleNamespace(id=20, name="x"), payload
            )
        self.assertEqual(errors, [])
        post.assert_called_once()
        self.assertEqual(post.call_args.args[0], self.sub.endpoint)
        return {k.lower(): v for k, v in post.call_args.kwargs["headers"].items()}

    def test_time_sensitive_request_carries_urgency_and_ttl(self):
        headers = self._wire_headers("dine_flash", {"type": "dinestatus", "status": "booking_cancelled"})
        self.assertEqual(headers["urgency"], "high")
        self.assertEqual(headers["ttl"], "1800")
        self.assertEqual(headers["content-encoding"], "aes128gcm")
        self.assertTrue(headers["authorization"].startswith("vapid "))

    def test_every_covered_type_request_carries_urgency_and_ttl(self):
        for name, flavour, payload in TIME_SENSITIVE_CASES:
            with self.subTest(name):
                self.sub.mark_as_success.reset_mock()
                headers = self._wire_headers(flavour, dict(payload))
                self.assertEqual(headers["urgency"], "high")
                self.assertEqual(headers["ttl"], "1800")
                self.assertEqual(headers.get("topic"), _expected_topic(flavour, payload))

    def _send_push_notification_wire_headers(self, flavour, payload):
        info = {"endpoint": self.sub.endpoint, "keys": {"p256dh": self.sub.p256dh, "auth": self.sub.auth}}
        response = SimpleNamespace(status_code=201, text="")
        with override_settings(VAPID_PRIVATE_KEY=self.vapid), \
                mock.patch.object(vendor_utils, "project_name", flavour), \
                mock.patch("requests.post", return_value=response) as post:
            self.assertTrue(vendor_utils.send_push_notification(info, payload))
        post.assert_called_once()
        return {k.lower(): v for k, v in post.call_args.kwargs["headers"].items()}

    def test_send_push_notification_status_request_carries_urgency_and_ttl(self):
        for name, flavour, payload in TIME_SENSITIVE_CASES:
            with self.subTest(name):
                headers = self._send_push_notification_wire_headers(flavour, dict(payload))
                self.assertEqual(headers["urgency"], "high")
                self.assertEqual(headers["ttl"], "1800")
                self.assertNotIn("topic", headers)

    def test_send_push_notification_offers_request_unchanged(self):
        headers = self._send_push_notification_wire_headers(
            "dine_flash", {"type": "offers", "title": "50% off", "body": "Today"}
        )
        self.assertNotIn("urgency", headers)
        self.assertNotIn("topic", headers)
        self.assertEqual(headers["ttl"], "0")  # pywebpush default: this sender never set one

    def test_routine_request_has_no_urgency_and_ttl_60(self):
        headers = self._wire_headers("dine_flash", {"type": "offers", "title": "50% off"})
        self.assertNotIn("urgency", headers)
        self.assertNotIn("topic", headers)
        self.assertEqual(headers["ttl"], "60")
        self.assertTrue(headers["authorization"].startswith("vapid "))
