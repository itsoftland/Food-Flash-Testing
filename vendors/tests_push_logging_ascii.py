"""
Push / subscription logging must be ASCII-only.

The log FileHandlers (caller_on/settings.py LOGGING) are plain ``logging.FileHandler``s
with no ``encoding=``, so on the Windows server they use the host's legacy code page
(cp1252). A record containing an emoji (or any other character cp1252 cannot encode)
raises UnicodeEncodeError inside the handler and is silently dropped, which hid the
push-failure / stale-subscription / subscription-deletion lines on 2026-12-24.

These tests emulate that environment with a cp1252 ``FileHandler`` attached next to the
existing handlers. No database is used (SimpleTestCase + mocks).

Run: venv/bin/python manage.py test vendors.tests_push_logging_ascii
"""

import ast
import logging
import os
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from django.test import SimpleTestCase, override_settings
from pywebpush import WebPushException
from rest_framework.test import APIRequestFactory

from vendors import utils as vendor_utils
from vendors import views as vendor_views

NON_ASCII_NAME = "Café — \U0001F37D Central"


class _RecordList(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.records = []

    def emit(self, record):
        self.records.append(record)


class _FakeSub:
    def __init__(self, sub_id=57, browser_id="306d1bf5-18b7-43c5-acf6-5c5dc92a91cd"):
        self.id = sub_id
        self.browser_id = browser_id
        self.endpoint = "https://fcm.googleapis.com/fcm/send/abc123"
        self.p256dh = "p256dh"
        self.auth = "auth"
        self.last_push_status = "pending"
        self.last_push_response = None
        self.marked_success = False
        self.marked_stale = False
        self.deleted = False

    def mark_as_success(self):
        self.marked_success = True

    def mark_as_stale(self, response_text=None):
        self.marked_stale = True

    def save(self, *args, **kwargs):
        pass

    def delete(self):
        self.deleted = True
        self.id = None  # Django clears the pk on delete


class _Cp1252LogCapture:
    """cp1252 FileHandler (Windows default) + record list on one logger."""

    def __init__(self, logger):
        self.logger = logger
        self.tmpdir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmpdir.name, "capture.log")
        self.file_handler = logging.FileHandler(self.path, encoding="cp1252")
        self.file_handler.setFormatter(
            logging.Formatter("[{asctime}] {levelname} {name} {message}", style="{")
        )
        self.file_handler.setLevel(logging.DEBUG)
        self.handle_error_calls = []
        self.file_handler.handleError = lambda record: self.handle_error_calls.append(record)
        self.records = _RecordList()
        self._old_level = logger.level

    def __enter__(self):
        self.logger.addHandler(self.file_handler)
        self.logger.addHandler(self.records)
        self.logger.setLevel(logging.DEBUG)
        return self

    def __exit__(self, *exc):
        self.logger.removeHandler(self.file_handler)
        self.logger.removeHandler(self.records)
        self.logger.setLevel(self._old_level)
        self.file_handler.close()
        self.tmpdir.cleanup()

    def file_text(self):
        self.file_handler.flush()
        with open(self.path, "rb") as fh:
            return fh.read().decode("cp1252")

    def messages(self):
        return [r.getMessage() for r in self.records.records]


def _make_subscription_chain(subs):
    model = mock.MagicMock()
    chain = model.objects.filter.return_value.exclude.return_value.order_by.return_value
    chain.distinct.return_value = subs
    return model


@override_settings(VAPID_PRIVATE_KEY="test-key", VAPID_ADMIN_EMAIL="ops@example.com")
class NotifyWebPushLoggingTests(SimpleTestCase):
    def setUp(self):
        self.order = SimpleNamespace(pk=1263, token_no=1)
        self.vendor = SimpleNamespace(id=1, vendor_id=800706, name=NON_ASCII_NAME)
        self.payload = {
            "type": "item_ready",
            "token_no": 1,
            "booking_id": 1263,
            "message": "Dosa — ready \U0001F37D",
        }
        patches = [
            mock.patch.object(vendor_utils, "project_name", "food_flash"),
            mock.patch.object(vendor_utils, "save_server_chat_message"),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def _run(self, subs, webpush_side_effect=None, **kwargs):
        model = _make_subscription_chain(subs)
        with _Cp1252LogCapture(vendor_utils.logger) as cap, \
                mock.patch.object(vendor_utils, "PushSubscription", model), \
                mock.patch.object(vendor_utils, "webpush", side_effect=webpush_side_effect):
            errors = vendor_utils.notify_web_push(
                self.order, self.vendor, self.payload, **kwargs
            )
            return errors, cap.messages(), cap.file_text(), list(cap.handle_error_calls), \
                list(cap.records.records)

    def _assert_clean(self, messages, file_text, handle_errors, records):
        self.assertEqual(handle_errors, [], "a log record failed to write under cp1252")
        for message in messages:
            self.assertTrue(message.isascii(), "non-ASCII log message: %r" % message)
        # Formatted output (incl. any exception text) must be cp1252-encodable.
        formatter = logging.Formatter("[{asctime}] {levelname} {name} {message}", style="{")
        for record in records:
            formatter.format(record).encode("cp1252")
        file_text.encode("ascii")

    def test_success_flow_events_are_ascii_and_written(self):
        sub = _FakeSub()
        errors, messages, file_text, handle_errors, records = self._run([sub])
        self.assertEqual(errors, [])
        self.assertTrue(sub.marked_success)
        self._assert_clean(messages, file_text, handle_errors, records)
        for event in (
            "BUFFET_PUSH_STARTED",
            "BUFFET_PUSH_SUBSCRIPTION_LOOKUP",
            "BUFFET_PUSH_ATTEMPT",
            "BUFFET_PUSH_SUCCESS",
            "BUFFET_PUSH_COMPLETED",
        ):
            self.assertIn(event, file_text)
        self.assertIn("subscription_ids=[57]", file_text)
        self.assertIn("order_id=1263", file_text)
        self.assertIn("vendor_id=1", file_text)
        self.assertIn("success=1 failed=0", file_text)
        # Non-ASCII vendor name is escaped, not dropped.
        self.assertIn("\\xe9", file_text)

    def test_stale_410_logs_stale_and_deleted_and_still_deletes(self):
        sub = _FakeSub()
        exc = WebPushException("Push failed: 410 Gone", response=mock.Mock(status_code=410, text="gone — expired"))
        errors, messages, file_text, handle_errors, records = self._run([sub], webpush_side_effect=exc)
        self._assert_clean(messages, file_text, handle_errors, records)
        self.assertIn("BUFFET_SUBSCRIPTION_STALE", file_text)
        self.assertIn("BUFFET_SUBSCRIPTION_MARKED_STALE subscription_id=57 "
                      "browser_id=306d1bf5-18b7-43c5-acf6-5c5dc92a91cd status_code=410", file_text)
        self.assertLess(file_text.index("BUFFET_SUBSCRIPTION_MARKED_STALE"),
                        file_text.index("BUFFET_SUBSCRIPTION_DELETED"))
        self.assertIn("BUFFET_SUBSCRIPTION_DELETED", file_text)
        self.assertIn("subscription_id=57", file_text)
        self.assertIn("status_code=410", file_text)
        self.assertIn("reason=stale_push_endpoint", file_text)
        self.assertIn("order_id=1263", file_text)
        self.assertIn("vendor_id=1", file_text)
        self.assertIn("success=0 failed=1", file_text)
        # Behaviour unchanged: marked stale, deleted, error string returned to callers as before.
        self.assertTrue(sub.marked_stale)
        self.assertTrue(sub.deleted)
        self.assertEqual(len(errors), 1)
        self.assertIn("Stale subscription detected (status 410)", errors[0])

    def test_stale_without_auto_delete_keeps_subscription(self):
        sub = _FakeSub()
        exc = WebPushException("gone", response=mock.Mock(status_code=404, text="not found"))
        errors, messages, file_text, handle_errors, records = self._run(
            [sub], webpush_side_effect=exc, auto_delete_stale=False
        )
        self._assert_clean(messages, file_text, handle_errors, records)
        self.assertIn("BUFFET_SUBSCRIPTION_STALE", file_text)
        self.assertIn("auto_delete=False", file_text)
        self.assertIn("BUFFET_SUBSCRIPTION_MARKED_STALE", file_text)
        self.assertNotIn("BUFFET_SUBSCRIPTION_DELETED", file_text)
        self.assertTrue(sub.marked_stale)
        self.assertFalse(sub.deleted)

    def test_mark_as_stale_failure_keeps_existing_behaviour_and_logs_no_marked_line(self):
        class _FailingMarkSub(_FakeSub):
            def mark_as_stale(self, response_text=None):
                raise RuntimeError("db write failed")

        sub = _FailingMarkSub()
        exc = WebPushException("gone", response=mock.Mock(status_code=410, text="gone"))
        model = _make_subscription_chain([sub])
        with _Cp1252LogCapture(vendor_utils.logger) as cap, \
                mock.patch.object(vendor_utils, "PushSubscription", model), \
                mock.patch.object(vendor_utils, "webpush", side_effect=exc):
            # Unchanged: the error from mark_as_stale propagates out of notify_web_push.
            with self.assertRaisesRegex(RuntimeError, "db write failed"):
                vendor_utils.notify_web_push(self.order, self.vendor, self.payload)
            file_text = cap.file_text()
            handle_errors = list(cap.handle_error_calls)
        self.assertEqual(handle_errors, [])
        self.assertIn("BUFFET_SUBSCRIPTION_STALE", file_text)
        self.assertNotIn("BUFFET_SUBSCRIPTION_MARKED_STALE", file_text)
        self.assertNotIn("BUFFET_SUBSCRIPTION_DELETED", file_text)
        self.assertFalse(sub.deleted)

    def test_push_failure_logs_status_and_reason(self):
        sub = _FakeSub()
        exc = WebPushException("Push failed: 500 — server error", response=mock.Mock(status_code=500, text="boom"))
        errors, messages, file_text, handle_errors, records = self._run([sub], webpush_side_effect=exc)
        self._assert_clean(messages, file_text, handle_errors, records)
        self.assertIn("BUFFET_PUSH_FAILED", file_text)
        self.assertIn("status_code=500", file_text)
        self.assertIn("reason=", file_text)
        self.assertIn("\\u2014", file_text)
        self.assertNotIn("BUFFET_SUBSCRIPTION_DELETED", file_text)
        self.assertFalse(sub.deleted)
        self.assertEqual(sub.last_push_status, "failed")
        self.assertIn("Push failed (status=500)", errors[0])

    def test_unexpected_exception_is_ascii_with_traceback(self):
        sub = _FakeSub()
        exc = RuntimeError("socket — \U0001F4A5 reset")
        errors, messages, file_text, handle_errors, records = self._run([sub], webpush_side_effect=exc)
        self._assert_clean(messages, file_text, handle_errors, records)
        self.assertIn("BUFFET_PUSH_EXCEPTION", file_text)
        self.assertIn("error_type=RuntimeError", file_text)
        self.assertIn("Traceback", file_text)
        self.assertIn("subscription_id=57", file_text)
        self.assertFalse(sub.deleted)
        self.assertIn("Unexpected error sending push", errors[0])

    def test_no_subscriptions_still_logs_lookup_and_returns_message(self):
        errors, messages, file_text, handle_errors, records = self._run([])
        self._assert_clean(messages, file_text, handle_errors, records)
        self.assertIn("BUFFET_PUSH_SUBSCRIPTION_LOOKUP", file_text)
        self.assertIn("subscription_count=0", file_text)
        self.assertEqual(errors, ["No push subscriptions found for token_no=1, vendor_id=1"])
        self.assertIn("No push subscriptions found for token_no=1, vendor_id=1", file_text)

    def test_configured_formatter_output_is_cp1252_encodable(self):
        """Records emitted through the real configured handlers' formatter encode cleanly."""
        sub = _FakeSub()
        exc = WebPushException("gone", response=mock.Mock(status_code=410, text="gone"))
        configured = [h for h in vendor_utils.logger.handlers if isinstance(h, logging.FileHandler)
                      and not h.baseFilename.endswith("capture.log")]
        errors, messages, file_text, handle_errors, records = self._run([sub], webpush_side_effect=exc)
        for handler in configured:
            formatter = handler.formatter or logging.Formatter()
            for record in records:
                formatter.format(record).encode("cp1252")


class SaveSubscriptionLoggingTests(SimpleTestCase):
    def _post(self, data):
        request = APIRequestFactory().post("/vendors/api/save-subscription/", data, format="json")
        return vendor_views.save_subscription(request)

    def test_missing_fields_event_is_ascii_and_written(self):
        with _Cp1252LogCapture(vendor_views.logger) as cap:
            response = self._post({"endpoint": "https://e/—", "browser_id": "", "vendor_id": 800706})
            file_text, handle_errors, messages = cap.file_text(), list(cap.handle_error_calls), cap.messages()
        self.assertEqual(response.status_code, 400)
        self.assertEqual(handle_errors, [])
        self.assertTrue(all(m.isascii() for m in messages), messages)
        self.assertIn("SAVE_SUBSCRIPTION_RECEIVED", file_text)
        self.assertIn("SAVE_SUBSCRIPTION_MISSING_FIELDS", file_text)

    def test_vendor_not_found_event_is_ascii_and_written(self):
        fake_vendor_model = mock.MagicMock()
        fake_vendor_model.DoesNotExist = vendor_views.Vendor.DoesNotExist
        fake_vendor_model.objects.get.side_effect = vendor_views.Vendor.DoesNotExist
        with _Cp1252LogCapture(vendor_views.logger) as cap, \
                mock.patch.object(vendor_views, "Vendor", fake_vendor_model):
            response = self._post(
                {"endpoint": "https://e/x", "browser_id": "b-1", "vendor_id": 800706,
                 "keys": {"p256dh": "a", "auth": "b"}}
            )
            file_text, handle_errors, messages = cap.file_text(), list(cap.handle_error_calls), cap.messages()
        self.assertEqual(response.status_code, 404)
        self.assertEqual(handle_errors, [])
        self.assertTrue(all(m.isascii() for m in messages), messages)
        self.assertIn("SAVE_SUBSCRIPTION_VENDOR_NOT_FOUND vendor_id=800706", file_text)

    def test_unhandled_exception_event_is_ascii_with_traceback(self):
        fake_vendor_model = mock.MagicMock()
        fake_vendor_model.DoesNotExist = vendor_views.Vendor.DoesNotExist
        fake_vendor_model.objects.get.side_effect = RuntimeError("db \u2014 \U0001F4A5 down")
        with _Cp1252LogCapture(vendor_views.logger) as cap, \
                mock.patch.object(vendor_views, "Vendor", fake_vendor_model):
            response = self._post(
                {"endpoint": "https://e/x", "browser_id": "b-1", "vendor_id": 800706,
                 "keys": {"p256dh": "a", "auth": "b"}}
            )
            file_text, handle_errors, messages = cap.file_text(), list(cap.handle_error_calls), cap.messages()
        self.assertEqual(response.status_code, 500)
        self.assertEqual(handle_errors, [])
        self.assertTrue(all(m.isascii() for m in messages), messages)
        self.assertIn("SAVE_SUBSCRIPTION_EXCEPTION", file_text)
        self.assertIn("error_type=RuntimeError", file_text)
        self.assertIn("Traceback", file_text)


class SourceLoggingAsciiGuardTests(SimpleTestCase):
    """Static guard: no non-ASCII literal in logger calls of the critical functions."""

    LOG_METHODS = {"debug", "info", "warning", "error", "exception", "critical"}

    def _non_ascii_logger_literals(self, path, function_names):
        tree = ast.parse(Path(path).read_text(encoding="utf-8"))
        bad = []
        for func in ast.walk(tree):
            if not (isinstance(func, ast.FunctionDef) and func.name in function_names):
                continue
            for node in ast.walk(func):
                if not (
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute)
                    and node.func.attr in self.LOG_METHODS
                    and isinstance(node.func.value, ast.Name)
                    and node.func.value.id == "logger"
                ):
                    continue
                for const in ast.walk(node):
                    if isinstance(const, ast.Constant) and isinstance(const.value, str) \
                            and not const.value.isascii():
                        bad.append((func.name, node.lineno, const.value))
        return bad

    def test_notify_web_push_logger_calls_are_ascii(self):
        self.assertEqual(
            self._non_ascii_logger_literals(vendor_utils.__file__, {"notify_web_push"}), []
        )

    def test_save_subscription_logger_calls_are_ascii(self):
        self.assertEqual(
            self._non_ascii_logger_literals(vendor_views.__file__, {"save_subscription"}), []
        )
