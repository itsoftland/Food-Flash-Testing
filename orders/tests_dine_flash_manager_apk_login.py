"""Dine Flash Manager APK login (role "manager"): pre-1ba5db0 role acceptance with company-scoped lookup."""

from django.contrib.auth.models import User
from django.test import TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from rest_framework import status
from rest_framework.test import APIClient

from vendors.dine_flash_staff_username import build_dine_flash_internal_username
from vendors.models import AdminOutlet, UserProfile, Vendor, VendorConfig

STAFF_ROLE_DISPLAY = {
    "admin_manager": "Admin Manager",
    "outlet_manager": "Outlet Manager",
    "outlet_staff": "Outlet Staff",
    "utility_user": "Utility User",
    "airport_manager": "airport_manager",
}


@override_settings(PROJECT_NAME="dine_flash")
class DineFlashManagerApkLoginTests(TestCase):
    MAC_ADDRESS = "87b030fcb68cea20"

    def setUp(self):
        self.client = APIClient()
        self.login_url = reverse("login_api_view")

        self.outlet = AdminOutlet.objects.create(
            user=User.objects.create_user(username="df_admin", password="pass1234", is_staff=True),
            customer_name="Dine Co",
            customer_id=682,
            authentication_status="Approve",
            product_to_date=timezone.now() + timezone.timedelta(days=30),
        )
        self.vendor = Vendor.objects.create(
            admin_outlet=self.outlet,
            name="Dine Branch",
            alias_name="DB",
            location="Floor 1",
            vendor_id=682001,
            location_id="L-682",
            menus="[]",
        )
        VendorConfig.objects.create(vendor=self.vendor)

        self.other_outlet = AdminOutlet.objects.create(
            user=User.objects.create_user(username="df_admin_other", password="pass1234", is_staff=True),
            customer_name="Other Co",
            customer_id=683,
        )

    def _create_profile(self, username, role, password="secret123", outlet=None):
        outlet = outlet or self.outlet
        user = User.objects.create_user(
            username=build_dine_flash_internal_username(outlet.id, username),
            password=password,
        )
        return UserProfile.objects.create(
            user=user,
            name=f"Staff {username}",
            role=role,
            admin_outlet=outlet,
            vendor=self.vendor if outlet == self.outlet else None,
        )

    def _apk_login(self, username, password="secret123", customer_id=682, role="manager"):
        return self.client.post(
            self.login_url,
            {
                "username": username,
                "password": password,
                "role": role,
                "customer_id": customer_id,
                "mac_address": self.MAC_ADDRESS,
            },
            format="json",
        )

    def test_manager_login_accepts_all_pre_1ba5db0_staff_roles(self):
        for role, display in STAFF_ROLE_DISPLAY.items():
            with self.subTest(role=role):
                username = f"user_{role}"
                profile = self._create_profile(username, role)
                resp = self._apk_login(username)
                self.assertEqual(resp.status_code, status.HTTP_200_OK, resp.content)
                body = resp.json()
                self.assertIn("access", body)
                self.assertEqual(body["user"]["role"], display)
                self.assertEqual(body["user"]["username"], username)
                self.assertEqual(body["user"]["customer_id"], 682)
                self.assertEqual(body["user"]["manager_id"], profile.id)

    def test_non_staff_profile_role_not_resolved(self):
        # "manager"/"web_user" profiles were outside STAFF_PROFILE_ROLES before 1ba5db0 too.
        for role in ("manager", "web_user"):
            with self.subTest(role=role):
                self._create_profile(f"legacy_{role}", role)
                resp = self._apk_login(f"legacy_{role}")
                self.assertEqual(resp.status_code, status.HTTP_401_UNAUTHORIZED)

    def test_profile_from_other_company_not_resolved(self):
        self._create_profile("ram", "outlet_manager", outlet=self.other_outlet)
        resp = self._apk_login("ram", customer_id=682)
        self.assertEqual(resp.status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(resp.json()["error"], "Invalid username or password.")

    def test_same_username_resolves_per_customer_id(self):
        own = self._create_profile("ram", "outlet_manager", password="own-pass")
        other = self._create_profile("ram", "admin_manager", password="other-pass", outlet=self.other_outlet)

        resp_own = self._apk_login("ram", password="own-pass", customer_id=682)
        self.assertEqual(resp_own.status_code, status.HTTP_200_OK)
        self.assertEqual(resp_own.json()["user"]["manager_id"], own.id)

        resp_other = self._apk_login("ram", password="other-pass", customer_id=683)
        self.assertEqual(resp_other.status_code, status.HTTP_200_OK)
        self.assertEqual(resp_other.json()["user"]["manager_id"], other.id)

        # Another company's password must not work under this customer_id.
        self.assertEqual(
            self._apk_login("ram", password="other-pass", customer_id=682).status_code,
            status.HTTP_401_UNAUTHORIZED,
        )

    def test_unknown_customer_id_rejected(self):
        self._create_profile("ram", "outlet_manager")
        resp = self._apk_login("ram", customer_id=999999)
        self.assertEqual(resp.status_code, status.HTTP_404_NOT_FOUND)
        self.assertEqual(resp.json()["error"], "Invalid customer_id.")

    def test_non_numeric_customer_id_rejected(self):
        self._create_profile("ram", "outlet_manager")
        resp = self._apk_login("ram", customer_id="abc")
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)

    def test_wrong_password_rejected(self):
        self._create_profile("ram", "outlet_manager")
        resp = self._apk_login("ram", password="wrong-pass")
        self.assertEqual(resp.status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(resp.json()["error"], "Invalid username or password.")

    def test_unknown_username_rejected(self):
        self._create_profile("ram", "outlet_manager")
        resp = self._apk_login("nobody")
        self.assertEqual(resp.status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(resp.json()["error"], "Invalid username or password.")


@override_settings(PROJECT_NAME="food_flash")
class FoodFlashManagerLoginUnchangedTests(TestCase):
    def test_food_flash_manager_login_still_uses_legacy_path(self):
        admin = User.objects.create_user(username="ff_admin", password="pass1234", is_staff=True)
        outlet = AdminOutlet.objects.create(user=admin, customer_name="Food Co", customer_id=700)
        user = User.objects.create_user(username="ff_manager", password="secret123")
        UserProfile.objects.create(user=user, name="FF Manager", role="outlet_manager", admin_outlet=outlet)

        resp = APIClient().post(
            reverse("login_api_view"),
            {"username": "ff_manager", "password": "secret123", "role": "manager"},
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_200_OK, resp.content)
        self.assertEqual(resp.json()["user"]["username"], "ff_manager")
        self.assertEqual(resp.json()["user"]["role"], "Outlet Manager")
