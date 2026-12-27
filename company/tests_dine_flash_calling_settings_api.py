"""Dine Flash Voice Calling Settings: company admin API, permissions and isolation."""
from unittest import mock

from django.contrib.auth.models import User
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from orders.dine_flash import calling_settings as store
from orders.models import CallingSettings
from orders.tests_dine_flash_calling_settings import make_company

API = "company:calling_settings_api"


@override_settings(PROJECT_NAME="dine_flash")
class CallingSettingsApiTests(TestCase):
    def setUp(self):
        self.user_a, self.company_a, (self.a1, self.a2) = make_company("a", [910001, 910002])
        self.user_b, self.company_b, (self.b1,) = make_company("b", [920001])
        self.client_a = APIClient()
        self.client_a.force_authenticate(self.user_a)
        patcher = mock.patch("company.calling_settings_views._on_settings_saved")
        self.on_saved = patcher.start()
        self.addCleanup(patcher.stop)

    def post(self, body, client=None):
        return (client or self.client_a).post(reverse(API), body, format="json")

    def test_requires_login(self):
        self.assertIn(APIClient().get(reverse(API)).status_code, (401, 403))

    def test_requires_company_admin(self):
        plain = User.objects.create_user(username="plain", password="x")
        client = APIClient()
        client.force_authenticate(plain)
        self.assertEqual(client.get(reverse(API)).status_code, 403)

    @override_settings(PROJECT_NAME="food_flash")
    def test_other_flavours_get_404(self):
        self.assertEqual(self.client_a.get(reverse(API)).status_code, 404)
        self.assertEqual(self.post({"action": "save_company", "settings": {}}).status_code, 404)
        self.assertFalse(CallingSettings.objects.exists())

    def test_get_lists_only_own_outlets_and_both_voices(self):
        res = self.client_a.get(reverse(API))
        self.assertEqual(res.status_code, 200)
        self.assertEqual(sorted(o["vendor_id"] for o in res.data["outlets"]), [910001, 910002])
        self.assertEqual(res.data["voice_options"], [
            {"value": "indian", "label": "Indian Female (Neerja)"},
            {"value": "jenny", "label": "US Female (Jenny)"},
        ])
        self.assertEqual(res.data["company_default"]["source"], "builtin")
        self.assertEqual(res.data["limits"]["voice_repeat_count"], {"min": 1, "max": 10})
        self.assertIn("no-store", res["Cache-Control"])

    def test_save_company_keeps_overrides(self):
        self.assertEqual(self.post({"action": "save_outlet", "vendor": self.a1.pk, "settings": {"voice_repeat_count": 9}}).status_code, 200)
        res = self.post({"action": "save_company", "settings": {"voice_repeat_count": 2}})
        self.assertEqual(res.status_code, 200)
        by_id = {o["id"]: o for o in res.data["outlets"]}
        self.assertEqual(by_id[self.a1.pk]["effective"]["settings"]["voice_repeat_count"], 9)
        self.assertTrue(by_id[self.a1.pk]["has_override"])
        self.assertEqual(by_id[self.a2.pk]["effective"]["settings"]["voice_repeat_count"], 2)
        # Name audio is prepared only for outlets that follow the default.
        self.assertEqual([v.pk for v in self.on_saved.call_args[0][0]], [self.a2.pk])

    def test_cannot_touch_another_companys_outlet(self):
        for action in ("save_outlet", "clear_outlet"):
            with self.subTest(action=action):
                res = self.post({"action": action, "vendor": self.b1.pk, "settings": {"voice_enabled": False}})
                self.assertEqual(res.status_code, 404)
        self.assertFalse(CallingSettings.objects.filter(admin_outlet=self.company_b).exists())
        self.assertFalse(CallingSettings.objects.filter(vendor=self.b1).exists())

    def test_invalid_values_rejected_with_field_errors(self):
        res = self.post({"action": "save_company", "settings": {"voice_repeat_count": 11, "voice_accent": "foreign"}})
        self.assertEqual(res.status_code, 400)
        self.assertIn("voice_repeat_count", res.data["errors"])
        self.assertIn("voice_accent", res.data["errors"])
        self.assertFalse(CallingSettings.objects.exists())

    def test_clear_outlet(self):
        self.post({"action": "save_outlet", "vendor": self.a1.pk, "settings": {"voice_repeat_count": 9}})
        res = self.post({"action": "clear_outlet", "vendor": self.a1.pk})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(store.resolve_for_vendor(self.a1)["source"], "builtin")

    def test_apply_all_needs_confirmation_and_matching_list(self):
        self.post({"action": "save_outlet", "vendor": self.a1.pk, "settings": {"voice_repeat_count": 9}})
        self.post({"action": "save_outlet", "vendor": self.b1.pk, "settings": {}}, client=self._client(self.user_b))
        body = {"action": "apply_all", "settings": {"voice_repeat_count": 4}}
        self.assertEqual(self.post(body).status_code, 400)  # no confirm
        self.assertEqual(self.post({**body, "confirm": "yes", "expected_override_vendors": [self.a1.pk]}).status_code, 400)
        self.assertEqual(self.post({**body, "confirm": True}).status_code, 400)  # no list
        self.assertEqual(self.post({**body, "confirm": True, "expected_override_vendors": []}).status_code, 400)  # stale list
        self.assertEqual(store.resolve_for_vendor(self.a1)["source"], "outlet")

        res = self.post({**body, "confirm": True, "expected_override_vendors": [self.a1.pk]})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(store.resolve_for_vendor(self.a1)["settings"]["voice_repeat_count"], 4)
        self.assertEqual(store.resolve_for_vendor(self.b1)["source"], "outlet")  # company B untouched

    def test_unknown_action(self):
        self.assertEqual(self.post({"action": "delete_everything"}).status_code, 400)

    def test_session_post_requires_csrf(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.user_a)
        res = client.post(reverse(API), {"action": "save_company", "settings": {}}, content_type="application/json")
        self.assertEqual(res.status_code, 403)
        self.assertFalse(CallingSettings.objects.exists())

    def _client(self, user):
        client = APIClient()
        client.force_authenticate(user)
        return client


@override_settings(PROJECT_NAME="dine_flash")
class CallingSettingsPageTests(TestCase):
    def setUp(self):
        self.user_a, self.company_a, _ = make_company("a", [910001])
        self.client.force_login(self.user_a)

    def test_page_renders_with_sidebar_link_and_script(self):
        res = self.client.get(reverse("company:calling_settings"))
        self.assertEqual(res.status_code, 200)
        html = res.content.decode()
        self.assertIn("Voice Calling Settings", html)
        self.assertIn(reverse("company:calling_settings"), html)  # sidebar link
        self.assertIn("company/js/dine_flash/callingSettings.js", html)
        self.assertIn("Microsoft", html)  # name privacy note
        self.assertNotIn("Zira", html)

    def test_login_required(self):
        self.client.logout()
        res = self.client.get(reverse("company:calling_settings"))
        self.assertEqual(res.status_code, 302)

    @override_settings(PROJECT_NAME="food_flash")
    def test_other_flavours_get_404_and_no_sidebar_link(self):
        self.assertEqual(self.client.get(reverse("company:calling_settings")).status_code, 404)
        res = self.client.get(reverse("company:dashboard"))
        self.assertEqual(res.status_code, 200)
        self.assertIn('class="nav-link', res.content.decode())  # the sidebar was rendered
        self.assertNotIn(reverse("company:calling_settings"), res.content.decode())
