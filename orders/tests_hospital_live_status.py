"""
Hospital Flash api/hospital-live-status/ (orders/hospital/live_status.py): the read-only status
read used by the patient page's background poll.

Covers: flavour gate, validation, the per-department payload (identical to the status push:
same builder, calling settings and `project`), status age from the status history, and that
it writes nothing and never notifies the managers (unlike api/check-status/).

Run: venv/bin/python manage.py test orders.tests_hospital_live_status
"""

from datetime import timedelta
from types import SimpleNamespace
from unittest import mock
from uuid import uuid4

from django.test import SimpleTestCase, override_settings
from django.urls import resolve
from django.utils import timezone
from rest_framework.test import APIRequestFactory

from orders.hospital import live_status

NOW = timezone.now()


def _vendor():
    return SimpleNamespace(
        id=1, name="City Hospital", alias_name="City", vendor_id=101, location_id="L1",
        config=SimpleNamespace(vibration_pattern="alert_strong", vibration_duration=3),
    )


def _order(vendor, pk, status, batch_id, dept, updated_at=None):
    order = mock.MagicMock()
    order.id = order.pk = pk
    order.status = status
    order.token_no = 7
    order.table_booking_no = f"{dept[:3].upper()}-{pk}"
    order.customer_name = "Patient A"
    order.counter_no = 1
    order.registration_batch_id = batch_id
    order.utility = SimpleNamespace(id=pk, display_name=dept)
    order.vendor = vendor
    order.updated_at = updated_at
    return order


@override_settings(PROJECT_NAME="hospital_flash")
class HospitalLiveStatusTests(SimpleTestCase):
    def setUp(self):
        self.factory = APIRequestFactory()
        self.vendor = _vendor()
        self.batch = uuid4()
        self.orders = [
            _order(self.vendor, 41, "called", self.batch, "Lab", updated_at=NOW - timedelta(seconds=500)),
            _order(self.vendor, 42, "waiting", self.batch, "X-Ray", updated_at=NOW - timedelta(seconds=80)),
            _order(self.vendor, 43, "completed", self.batch, "Dental", updated_at=None),
        ]
        # History (newest first per order): Lab entered "called" 6 s ago; X-Ray's newest entry
        # is for another status (falls back to updated_at); Dental has none.
        self.history = [
            (41, "called", NOW - timedelta(seconds=6)),
            (41, "waiting", NOW - timedelta(seconds=300)),
            (42, "registered", NOW - timedelta(seconds=900)),
        ]
        patches = {
            "order_model": mock.patch("vendors.models.Order"),
            "history_model": mock.patch("vendors.models.OrderStatusHistory"),
            "logo": mock.patch("manager.hospital_views.VendorLogoSerializer"),
            "templates": mock.patch("manager.hospital_views.get_vendor_announcement_templates", return_value={"called": "x"}),
            "settings": mock.patch(
                "orders.hospital.calling_settings_public.add_push_settings",
                side_effect=lambda payload, vendor: payload.update({"calling_settings": {"voice": "jenny"}}),
            ),
            "now": mock.patch.object(live_status.timezone, "now", return_value=NOW),
            "chat": mock.patch("orders.views.ChatMessage.objects.create"),
            "managers": mock.patch("orders.views._send_to_managers_async"),
            "push": mock.patch("vendors.utils.notify_web_push"),
        }
        self.m = {name: p.start() for name, p in patches.items()}
        for p in patches.values():
            self.addCleanup(p.stop)
        self.m["logo"].return_value.data = {"logo_url": "https://h.test/logo.png"}
        chain = self.m["order_model"].objects.filter.return_value.select_related.return_value.order_by.return_value
        chain.__getitem__.return_value = self.orders
        (self.m["history_model"].objects.filter.return_value.order_by.return_value
         .values_list.return_value) = self.history

    def _get(self, params):
        return live_status.hospital_live_status(self.factory.get("/hospital_flash/api/hospital-live-status/", params))

    def test_route(self):
        match = resolve("/api/hospital-live-status/", urlconf="orders.urls")
        self.assertEqual(match.url_name, "hospital_live_status")

    @override_settings(PROJECT_NAME="dine_flash")
    def test_other_flavours_get_404(self):
        self.assertEqual(self._get({"vendor_id": "101", "booking_id": "41"}).status_code, 404)

    def test_validation(self):
        for params in (
            {},
            {"vendor_id": "abc", "booking_id": "41"},
            {"vendor_id": "101"},
            {"vendor_id": "101", "registration_batch_id": "not-a-uuid"},
            {"vendor_id": "101", "booking_id": "0"},
            {"vendor_id": "101", "booking_id": "x1"},
            {"vendor_id": "²", "booking_id": "41"},
            {"vendor_id": "101", "booking_id": "²"},
            {"vendor_id": "9" * 13, "booking_id": "41"},
        ):
            with self.subTest(params=params):
                self.assertEqual(self._get(params).status_code, 400)
        self.m["order_model"].objects.filter.assert_not_called()

    def test_batch_rows_carry_the_push_payload_and_status_age(self):
        resp = self._get({"vendor_id": "101", "registration_batch_id": str(self.batch)})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp["Cache-Control"], "no-store")
        self.m["order_model"].objects.filter.assert_called_once_with(
            vendor__vendor_id=101, registration_batch_id=self.batch
        )
        data = resp.data
        self.assertTrue(data["found"])
        rows = {row["booking_id"]: row for row in data["departments"]}
        self.assertEqual(rows[41]["status"], "called")
        self.assertEqual(rows[41]["status_age_seconds"], 6, "from the matching status history entry")
        self.assertEqual(rows[42]["status_age_seconds"], 80, "history for another status → updated_at")
        self.assertIsNone(rows[43]["status_age_seconds"], "unknown age")

        from manager.hospital_views import build_hospital_department_status_payload

        expected = build_hospital_department_status_payload(None, self.orders[0], "called")
        expected.update({"calling_settings": {"voice": "jenny"}, "project": "hospital_flash"})
        self.assertEqual(rows[41]["payload"], expected, "same payload the status push sends")
        self.assertEqual(rows[41]["payload"]["type"], "hospitalstatus")
        self.assertEqual(rows[41]["payload"]["utility_name"], "Lab")
        self.assertEqual(rows[41]["payload"]["announcement_templates"], {"called": "x"})

    def test_single_booking_filter(self):
        resp = self._get({"vendor_id": "101", "booking_id": "41"})
        self.assertEqual(resp.status_code, 200)
        self.m["order_model"].objects.filter.assert_called_once_with(vendor__vendor_id=101, id=41)

    def test_not_found(self):
        chain = self.m["order_model"].objects.filter.return_value.select_related.return_value.order_by.return_value
        chain.__getitem__.return_value = []
        resp = self._get({"vendor_id": "101", "booking_id": "99"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.data, {"found": False, "departments": []})

    def test_read_only_no_manager_notification(self):
        self._get({"vendor_id": "101", "registration_batch_id": str(self.batch)})
        for order in self.orders:
            order.save.assert_not_called()
        self.m["chat"].assert_not_called()
        self.m["managers"].assert_not_called()
        self.m["push"].assert_not_called()

    def test_calling_settings_failure_keeps_the_row(self):
        self.m["settings"].side_effect = RuntimeError("settings store down")
        with self.assertLogs(live_status.logger, level="ERROR"):
            resp = self._get({"vendor_id": "101", "booking_id": "41"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.data["departments"][0]["payload"]["project"], "hospital_flash")
