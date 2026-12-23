"""Static integration checks for Dine Flash multi-booking restore wiring."""
import re
from pathlib import Path

from django.test import SimpleTestCase

_JS = Path(__file__).resolve().parent / "static/orders/js"
_DINE_SERVICES = _JS / "dineflash/services"


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _function_body(source: str, name: str) -> str:
    start = source.index(f"function {name}(")
    nxt = re.search(r"\n(?:async )?function \w+\(|\nexport ", source[start + 1:])
    return source[start: start + 1 + nxt.start()] if nxt else source[start:]


class DineFlashMultiBookingRestoreIntegrationTests(SimpleTestCase):
    def test_home_init_falls_back_only_on_confirmed_inactive(self):
        scripts = (
            Path(__file__).resolve().parent / "static/orders/js/scripts.js"
        ).read_text(encoding="utf-8")
        self.assertIn("restoreResult.reason !== \"selected_not_active\"", scripts)
        self.assertIn("__dineFlashApplySelectedBookingHomeView", scripts)

    def test_lookup_resume_waits_for_multi_booking_restore(self):
        resume = (
            Path(__file__).resolve().parent
            / "static/orders/js/dineflash/services/bookingLookupResumeService.js"
        ).read_text(encoding="utf-8")
        self.assertIn("whenRestoreSettled", resume)
        self.assertIn("tryMultiBookingSelectedResume", resume)
        self.assertIn("handledBySelected", resume)

    def test_page_reload_never_restores_from_latest_lookup(self):
        """Ended selected booking stays the chat (history only); no Latest fallback."""
        scripts = _read(_JS / "scripts.js")
        self.assertNotIn("resolveBookingLookupForRelaunch", scripts)
        self.assertNotIn("applyLatestBookingIdentity", scripts)
        self.assertIn("{ conversationOnly: true }", scripts)
        self.assertIn("if (conversationOnly) return null;", scripts)

    def test_in_session_lifecycle_never_uses_latest_lookup(self):
        restore = _read(_DINE_SERVICES / "selectedBookingRestoreService.js")
        body = _function_body(restore, "reactIfSelectedBookingInactive")
        self.assertNotIn("bookingLookupService", body)
        self.assertNotIn("resolveBookingLookupForRelaunch", body)
        self.assertNotIn("__dineFlashApplySelectedBookingHomeView", body)
        self.assertIn('"selected_inactive_kept"', body)
        self.assertNotIn("applyLatestBookingIdentity", restore)

    def test_resume_keeps_ended_selected_booking(self):
        resume = _read(_DINE_SERVICES / "bookingLookupResumeService.js")
        body = _function_body(resume, "tryMultiBookingSelectedResume")
        block = body[body.index('restoreResult.reason === "selected_not_active"'):]
        self.assertRegex(block, r"^[^}]*\)\s*\{[^}]*return true;")

    def test_usercheck_does_not_reannounce_ended_booking(self):
        scripts = _read(_JS / "scripts.js")
        self.assertRegex(
            scripts,
            r"if \(!dineBookingEnded\) \{\s*await DineFlashBackgroundAlertUi\.remind\(data, 'usercheck'\);",
        )
        self.assertIn('dineEntryStatus === "booking_cancelled"', scripts)
        self.assertIn('dineEntryStatus === "operation_closed"', scripts)
        # Buffet order entry keeps its own announcement path.
        self.assertIn("await BuffetAlertUi.remind(data, 'usercheck');", scripts)

    def test_buffet_restore_untouched(self):
        buffet_restore = _read(_JS / "buffet/services/selectedOrderRestoreService.js")
        self.assertIn("resolveOrderLookupForRelaunch", buffet_restore)
        self.assertIn("fell_back_to_latest", buffet_restore)

    def test_buffet_modules_untouched_in_diff_scope(self):
        buffet_views = (
            Path(__file__).resolve().parent / "buffet_views.py"
        ).read_text(encoding="utf-8")
        self.assertNotIn("DineFlashActiveBooking", buffet_views)
