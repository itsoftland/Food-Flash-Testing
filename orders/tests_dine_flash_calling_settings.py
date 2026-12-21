"""Dine Flash Voice Calling Settings: validation, company/outlet inheritance and isolation."""
from django.contrib.auth.models import User
from django.db import IntegrityError, transaction
from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import reverse

from orders.dine_flash import calling_settings as cs
from orders.models import CallingSettings
from vendors.models import AdminOutlet, Vendor


class ValidationTests(SimpleTestCase):
    def test_defaults_keep_todays_behaviour(self):
        self.assertEqual(cs.BUILTIN_DEFAULTS["voice_accent"], "indian")
        self.assertFalse(cs.BUILTIN_DEFAULTS["announce_restaurant_name"])
        self.assertEqual(cs.BUILTIN_DEFAULTS["voice_call_mode"], "continuous")
        self.assertEqual(cs.builtin_settings()["source"], "builtin")
        self.assertEqual(cs.builtin_settings()["version"], "")

    def test_partial_update_keeps_base_values(self):
        out = cs.validate_settings({"voice_repeat_count": "5"}, cs.BUILTIN_DEFAULTS)
        self.assertEqual(out["voice_repeat_count"], 5)
        self.assertEqual(out["voice_interval_sec"], cs.BUILTIN_DEFAULTS["voice_interval_sec"])

    def test_limits_are_enforced_not_clamped(self):
        cases = {
            "voice_repeat_count": (0, 11),
            "voice_interval_sec": (-1, 11),
            "locked_repeat_interval_sec": (14, 301),
            "locked_repeat_max": (0, 31),
        }
        for field, (low, high) in cases.items():
            for value in (low, high):
                with self.subTest(field=field, value=value):
                    with self.assertRaises(cs.CallingSettingsError) as ctx:
                        cs.validate_settings({field: value})
                    self.assertIn(field, ctx.exception.errors)
        out = cs.validate_settings({"voice_repeat_count": 10, "voice_interval_sec": 0})
        self.assertEqual((out["voice_repeat_count"], out["voice_interval_sec"]), (10, 0))

    def test_non_integers_rejected(self):
        for value in ("abc", 2.5, True, None):
            with self.subTest(value=value), self.assertRaises(cs.CallingSettingsError):
                cs.validate_settings({"voice_repeat_count": value})

    def test_only_neerja_is_selectable(self):
        with self.assertRaises(cs.CallingSettingsError) as ctx:
            cs.validate_settings({"voice_accent": "foreign"})
        self.assertIn("voice_accent", ctx.exception.errors)
        self.assertEqual(cs.validate_settings({"voice_accent": "INDIAN"})["voice_accent"], "indian")

    def test_mode_and_booleans(self):
        out = cs.validate_settings({"voice_call_mode": "Limited", "voice_enabled": "false", "announce_restaurant_name": 1})
        self.assertEqual(out["voice_call_mode"], "limited")
        self.assertFalse(out["voice_enabled"])
        self.assertTrue(out["announce_restaurant_name"])
        for bad in ({"voice_call_mode": "forever"}, {"voice_enabled": "maybe"}):
            with self.subTest(bad=bad), self.assertRaises(cs.CallingSettingsError):
                cs.validate_settings(bad)

    def test_pronunciation_is_cleaned_and_limited(self):
        out = cs.validate_settings({"voice_pronunciation_text": "  Vaiga's \n\t  Oottupura "})
        self.assertEqual(out["voice_pronunciation_text"], "Vaiga's Oottupura")
        with self.assertRaises(cs.CallingSettingsError):
            cs.validate_settings({"voice_pronunciation_text": "x" * 121})

    def test_payload_must_be_an_object(self):
        with self.assertRaises(cs.CallingSettingsError):
            cs.validate_settings(["voice_enabled"])

    def test_version_changes_with_any_value(self):
        a = cs.settings_version(cs.BUILTIN_DEFAULTS)
        self.assertEqual(a, cs.settings_version(dict(cs.BUILTIN_DEFAULTS)))
        self.assertNotEqual(a, cs.settings_version({**cs.BUILTIN_DEFAULTS, "voice_interval_sec": 2}))


def make_company(name, vendor_ids):
    admin_user = User.objects.create_user(username=f"admin_{name}", password="x")
    company = AdminOutlet.objects.create(user=admin_user, customer_name=name)
    vendors = []
    for vid in vendor_ids:
        vendor_user = User.objects.create_user(username=f"vendor_{vid}", password="x")
        vendors.append(
            Vendor.objects.create(user=vendor_user, admin_outlet=company, name=f"Outlet {vid}", vendor_id=vid, location_id="LM01")
        )
    return admin_user, company, vendors


class InheritanceTests(TestCase):
    def setUp(self):
        self.user_a, self.company_a, (self.a1, self.a2) = make_company("a", [910001, 910002])
        self.user_b, self.company_b, (self.b1,) = make_company("b", [920001])

    def test_unsaved_outlet_uses_builtin(self):
        resolved = cs.resolve_for_vendor(self.a1)
        self.assertEqual(resolved["source"], "builtin")
        self.assertEqual(resolved["settings"], cs.BUILTIN_DEFAULTS)

    def test_company_default_applies_to_outlets_without_override(self):
        cs.save_company_default(self.company_a, {"voice_call_mode": "limited", "voice_repeat_count": 2}, self.user_a)
        resolved = cs.resolve_for_vendor(self.a1)
        self.assertEqual(resolved["source"], "company")
        self.assertEqual(resolved["settings"]["voice_repeat_count"], 2)
        self.assertTrue(resolved["version"])

    def test_company_save_never_overwrites_outlet_override(self):
        cs.save_outlet_override(self.company_a, self.a1, {"voice_interval_sec": 7}, self.user_a)
        cs.save_company_default(self.company_a, {"voice_interval_sec": 2, "voice_enabled": False}, self.user_a)
        a1 = cs.resolve_for_vendor(self.a1)
        self.assertEqual(a1["source"], "outlet")
        self.assertEqual(a1["settings"]["voice_interval_sec"], 7)
        self.assertTrue(a1["settings"]["voice_enabled"])
        self.assertEqual(cs.resolve_for_vendor(self.a2)["settings"]["voice_interval_sec"], 2)

    def test_new_override_starts_from_current_effective_settings(self):
        cs.save_company_default(self.company_a, {"voice_repeat_count": 4}, self.user_a)
        saved = cs.save_outlet_override(self.company_a, self.a1, {"voice_interval_sec": 3}, self.user_a)
        self.assertEqual(saved["settings"]["voice_repeat_count"], 4)
        self.assertEqual(saved["settings"]["voice_interval_sec"], 3)

    def test_clear_override_returns_to_company_default(self):
        cs.save_company_default(self.company_a, {"voice_repeat_count": 4}, self.user_a)
        cs.save_outlet_override(self.company_a, self.a1, {"voice_repeat_count": 9}, self.user_a)
        self.assertTrue(cs.clear_outlet_override(self.company_a, self.a1))
        self.assertEqual(cs.resolve_for_vendor(self.a1)["settings"]["voice_repeat_count"], 4)
        self.assertFalse(cs.clear_outlet_override(self.company_a, self.a1))

    def test_companies_are_isolated(self):
        cs.save_company_default(self.company_a, {"voice_enabled": False}, self.user_a)
        self.assertEqual(cs.resolve_for_vendor(self.b1)["source"], "builtin")
        with self.assertRaises(PermissionError):
            cs.save_outlet_override(self.company_a, self.b1, {"voice_enabled": False}, self.user_a)
        with self.assertRaises(PermissionError):
            cs.clear_outlet_override(self.company_a, self.b1)
        self.assertFalse(CallingSettings.objects.filter(vendor=self.b1).exists())

    def test_apply_to_all_requires_matching_confirmation(self):
        cs.save_outlet_override(self.company_a, self.a1, {"voice_repeat_count": 9}, self.user_a)
        cs.save_outlet_override(self.company_b, self.b1, {"voice_repeat_count": 8}, self.user_b)
        with self.assertRaises(cs.CallingSettingsError):
            cs.apply_to_all_outlets(self.company_a, {"voice_repeat_count": 5}, self.user_a, expected_override_pks=[])
        self.assertEqual(cs.resolve_for_vendor(self.a1)["settings"]["voice_repeat_count"], 9)

        result = cs.apply_to_all_outlets(self.company_a, {"voice_repeat_count": 5}, self.user_a, expected_override_pks=[self.a1.pk])
        self.assertEqual(result["cleared_override_vendor_pks"], [self.a1.pk])
        self.assertEqual(cs.resolve_for_vendor(self.a1)["source"], "company")
        self.assertEqual(cs.resolve_for_vendor(self.a1)["settings"]["voice_repeat_count"], 5)
        # Other companies are never touched.
        self.assertEqual(cs.resolve_for_vendor(self.b1)["settings"]["voice_repeat_count"], 8)

    def test_apply_to_all_with_invalid_values_changes_nothing(self):
        cs.save_outlet_override(self.company_a, self.a1, {"voice_repeat_count": 9}, self.user_a)
        with self.assertRaises(cs.CallingSettingsError):
            cs.apply_to_all_outlets(self.company_a, {"voice_repeat_count": 99}, self.user_a, expected_override_pks=[self.a1.pk])
        self.assertEqual(cs.resolve_for_vendor(self.a1)["source"], "outlet")

    def test_one_row_per_company_scope(self):
        cs.save_company_default(self.company_a, {}, self.user_a)
        cs.save_company_default(self.company_a, {"voice_repeat_count": 2}, self.user_a)
        self.assertEqual(CallingSettings.objects.filter(admin_outlet=self.company_a, vendor__isnull=True).count(), 1)
        with self.assertRaises(IntegrityError), transaction.atomic():
            CallingSettings.objects.create(admin_outlet=self.company_a, vendor=None)
        cs.save_outlet_override(self.company_a, self.a1, {}, self.user_a)
        with self.assertRaises(IntegrityError), transaction.atomic():
            CallingSettings.objects.create(admin_outlet=self.company_a, vendor=self.a1)

    def test_updated_by_and_updated_at_recorded(self):
        saved = cs.save_company_default(self.company_a, {}, self.user_a)
        row = CallingSettings.objects.get(admin_outlet=self.company_a, vendor__isnull=True)
        self.assertEqual(row.updated_by, self.user_a)
        self.assertTrue(saved["updated_at"])

    def test_public_vendor_id_lookup(self):
        cs.save_company_default(self.company_a, {"voice_interval_sec": 4}, self.user_a)
        self.assertEqual(cs.resolve_for_public_vendor_id("910001")["settings"]["voice_interval_sec"], 4)
        for bad in ("", "abc", "999999", "1; DROP", "9" * 20):
            with self.subTest(bad=bad):
                self.assertEqual(cs.resolve_for_public_vendor_id(bad)["source"], "builtin")

    def test_rows_follow_deleted_outlet(self):
        cs.save_outlet_override(self.company_a, self.a2, {}, self.user_a)
        self.a2.delete()
        self.assertFalse(CallingSettings.objects.filter(scope_key=f"vendor:{self.a2.pk}").exists())


@override_settings(PROJECT_NAME="dine_flash")
class PublicSettingsEndpointTests(TestCase):
    def setUp(self):
        self.user_a, self.company_a, (self.a1, self.a2) = make_company("a", [910001, 910002])
        self.user_b, self.company_b, (self.b1,) = make_company("b", [920001])

    def get(self, vendor_id):
        return self.client.get(reverse("dine_calling_settings"), {"vendor_id": vendor_id})

    def test_unknown_outlet_gets_builtin_without_version(self):
        res = self.get("999999")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(data["source"], "builtin")
        self.assertEqual(data["version"], "")
        self.assertEqual(data["calling_settings"]["voice_call_mode"], "continuous")
        self.assertIn("no-store", res["Cache-Control"])

    def test_returns_only_playback_values_of_that_outlet(self):
        cs.save_company_default(self.company_a, {"voice_interval_sec": 4, "voice_pronunciation_text": "Secret"}, self.user_a)
        cs.save_outlet_override(self.company_b, self.b1, {"voice_interval_sec": 9}, self.user_b)
        data = self.get("910001").json()
        self.assertEqual(data["source"], "company")
        self.assertEqual(data["calling_settings"]["voice_interval_sec"], 4)
        self.assertNotIn("voice_pronunciation_text", data["calling_settings"])
        self.assertNotIn("Secret", str(data))
        self.assertEqual(self.get("920001").json()["calling_settings"]["voice_interval_sec"], 9)

    def test_bad_vendor_id_is_builtin(self):
        for bad in ("", "abc", "<script>"):
            with self.subTest(bad=bad):
                data = self.get(bad).json()
                self.assertEqual((data["source"], data["vendor_id"]), ("builtin", ""))

    def test_post_not_allowed(self):
        self.assertEqual(self.client.post(reverse("dine_calling_settings")).status_code, 405)

    @override_settings(PROJECT_NAME="food_flash")
    def test_other_flavours_get_404(self):
        self.assertEqual(self.get("910001").status_code, 404)
