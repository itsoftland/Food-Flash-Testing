"""
Tests for CMS Phase 1: Company Admin configuration foundation.

- Departments are existing branch-owned `Utility` rows.
- Products are branch-specific and linked to departments of the same branch.
- Components belong to products; complaint types are company-level.
- Configuration records are deactivated, never deleted.
"""

from django.contrib.auth.models import User
from django.db import IntegrityError, transaction
from django.test import TestCase, override_settings
from django.urls import NoReverseMatch, reverse
from rest_framework import status
from rest_framework.test import APIClient

from vendors.models import (
    AdminOutlet,
    CMSComplaintType,
    CMSProduct,
    CMSProductComponent,
    UserProfile,
    Utility,
    Vendor,
    VendorConfig,
)


class _CMSTestMixin:
    def setUp(self):
        self.user_a = User.objects.create_user(username="cms-admin-a", password="pass1234")
        self.admin_a = AdminOutlet.objects.create(
            user=self.user_a,
            customer_name="CMS Company A",
            customer_id=95001,
            authentication_status="Approve",
        )
        self.vendor_a1 = self._make_vendor(self.admin_a, "Branch A1", 950001)
        self.vendor_a2 = self._make_vendor(self.admin_a, "Branch A2", 950003)

        self.user_b = User.objects.create_user(username="cms-admin-b", password="pass1234")
        self.admin_b = AdminOutlet.objects.create(
            user=self.user_b,
            customer_name="CMS Company B",
            customer_id=95002,
            authentication_status="Approve",
        )
        self.vendor_b1 = self._make_vendor(self.admin_b, "Branch B1", 950002)

        self.dept_a1_software = self._make_department(self.vendor_a1, "Software", "SW")
        self.dept_a1_testing = self._make_department(self.vendor_a1, "Testing", "TST")
        self.dept_a2_software = self._make_department(self.vendor_a2, "Software", "SW")
        self.dept_b1_service = self._make_department(self.vendor_b1, "Service", "SRV")

        self.non_company_user = User.objects.create_user(username="plain-user", password="pass1234")

        self.client = APIClient()
        self.client.login(username="cms-admin-a", password="pass1234")

    @staticmethod
    def _make_vendor(admin_outlet, name, vendor_id):
        vendor = Vendor.objects.create(
            admin_outlet=admin_outlet,
            name=name,
            alias_name=name,
            location="City",
            place_id=f"place-{vendor_id}",
            vendor_id=vendor_id,
            location_id=f"LOC{vendor_id}",
            menus="[]",
        )
        VendorConfig.objects.create(vendor=vendor)
        return vendor

    @staticmethod
    def _make_department(vendor, name, code):
        return Utility.objects.create(
            vendor=vendor,
            utility_name=name,
            display_name=name,
            display_code=code,
        )


@override_settings(PROJECT_NAME="dine_flash_buffet")
class CMSFlavourGateTests(_CMSTestMixin, TestCase):
    def test_cms_endpoints_return_404_on_non_cms_flavour(self):
        for url_name in ("company:cms_products_api", "company:cms_components_api", "company:cms_complaint_types_api"):
            resp = self.client.get(reverse(url_name))
            self.assertEqual(resp.status_code, status.HTTP_404_NOT_FOUND)

        page_resp = self.client.get(reverse("company:cms_products"))
        self.assertEqual(page_resp.status_code, status.HTTP_404_NOT_FOUND)


@override_settings(PROJECT_NAME="cms")
class CMSPhase1ConfigurationTests(_CMSTestMixin, TestCase):
    def test_non_company_admin_gets_403(self):
        client = APIClient()
        client.login(username="plain-user", password="pass1234")
        resp = client.get(reverse("company:cms_products_api"))
        self.assertEqual(resp.status_code, status.HTTP_403_FORBIDDEN)

    def test_cms_department_routes_are_removed(self):
        for url_name in ("company:cms_departments", "company:cms_departments_api"):
            with self.assertRaises(NoReverseMatch):
                reverse(url_name)

    # ---------------------------------------------------------------- products

    def test_product_requires_branch_of_own_company(self):
        url = reverse("company:cms_products_api")
        no_branch = self.client.post(url, {"name": "Product A"}, format="json")
        self.assertEqual(no_branch.status_code, status.HTTP_400_BAD_REQUEST)

        company_wide = self.client.post(url, {"name": "Product A", "vendor_id": "company_wide"}, format="json")
        self.assertEqual(company_wide.status_code, status.HTTP_400_BAD_REQUEST)

        other_company = self.client.post(
            url, {"name": "Product A", "vendor_id": self.vendor_b1.vendor_id}, format="json"
        )
        self.assertEqual(other_company.status_code, status.HTTP_404_NOT_FOUND)
        self.assertFalse(CMSProduct.objects.exists())

    def test_product_links_multiple_departments_of_same_branch(self):
        url = reverse("company:cms_products_api")
        resp = self.client.post(
            url,
            {
                "name": "Product A",
                "code": "PA",
                "vendor_id": self.vendor_a1.vendor_id,
                "department_ids": [self.dept_a1_software.id, self.dept_a1_testing.id],
            },
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        product = CMSProduct.objects.get(id=resp.data["product"]["id"])
        self.assertEqual(product.vendor, self.vendor_a1)
        self.assertEqual(
            set(product.departments.values_list("id", flat=True)),
            {self.dept_a1_software.id, self.dept_a1_testing.id},
        )
        self.assertEqual(
            {d["name"] for d in resp.data["product"]["departments"]},
            {"Software", "Testing"},
        )

    def test_product_rejects_departments_from_other_branch_or_company(self):
        url = reverse("company:cms_products_api")
        for foreign_dept in (self.dept_a2_software, self.dept_b1_service):
            resp = self.client.post(
                url,
                {
                    "name": f"Product {foreign_dept.id}",
                    "vendor_id": self.vendor_a1.vendor_id,
                    "department_ids": [self.dept_a1_software.id, foreign_dept.id],
                },
                format="json",
            )
            self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertFalse(CMSProduct.objects.exists())

    def test_product_update_departments_and_branch_is_immutable(self):
        product = CMSProduct.objects.create(vendor=self.vendor_a1, name="Product A")
        url = reverse("company:cms_product_detail_api", kwargs={"pk": product.id})

        moved = self.client.patch(url, {"vendor_id": self.vendor_a2.vendor_id}, format="json")
        self.assertEqual(moved.status_code, status.HTTP_400_BAD_REQUEST)
        product.refresh_from_db()
        self.assertEqual(product.vendor, self.vendor_a1)

        same_branch = self.client.patch(
            url,
            {"vendor_id": self.vendor_a1.vendor_id, "department_ids": [self.dept_a1_testing.id]},
            format="json",
        )
        self.assertEqual(same_branch.status_code, status.HTTP_200_OK)
        self.assertEqual(list(product.departments.values_list("id", flat=True)), [self.dept_a1_testing.id])

        cross_branch = self.client.patch(url, {"department_ids": [self.dept_a2_software.id]}, format="json")
        self.assertEqual(cross_branch.status_code, status.HTTP_400_BAD_REQUEST)

        cleared = self.client.patch(url, {"department_ids": []}, format="json")
        self.assertEqual(cleared.status_code, status.HTTP_200_OK)
        self.assertEqual(product.departments.count(), 0)

    def test_product_names_unique_per_branch_only(self):
        url = reverse("company:cms_products_api")
        first = self.client.post(url, {"name": "Product A", "vendor_id": self.vendor_a1.vendor_id}, format="json")
        self.assertEqual(first.status_code, status.HTTP_201_CREATED)

        duplicate = self.client.post(url, {"name": "product a", "vendor_id": self.vendor_a1.vendor_id}, format="json")
        self.assertEqual(duplicate.status_code, status.HTTP_400_BAD_REQUEST)

        other_branch = self.client.post(url, {"name": "Product A", "vendor_id": self.vendor_a2.vendor_id}, format="json")
        self.assertEqual(other_branch.status_code, status.HTTP_201_CREATED)

    def test_product_list_is_company_scoped_and_filterable_by_branch(self):
        CMSProduct.objects.create(vendor=self.vendor_a1, name="A1 Product")
        CMSProduct.objects.create(vendor=self.vendor_a2, name="A2 Product")
        CMSProduct.objects.create(vendor=self.vendor_b1, name="B1 Product")

        url = reverse("company:cms_products_api")
        all_resp = self.client.get(url)
        self.assertEqual({p["name"] for p in all_resp.data["products"]}, {"A1 Product", "A2 Product"})

        filtered = self.client.get(f"{url}?vendor_id={self.vendor_a2.vendor_id}")
        self.assertEqual([p["name"] for p in filtered.data["products"]], ["A2 Product"])

    def test_product_deactivate_only_no_delete(self):
        product = CMSProduct.objects.create(vendor=self.vendor_a1, name="Product A")
        detail_url = reverse("company:cms_product_detail_api", kwargs={"pk": product.id})
        self.assertEqual(self.client.delete(detail_url).status_code, status.HTTP_405_METHOD_NOT_ALLOWED)

        toggle_url = reverse("company:cms_product_toggle_api", kwargs={"pk": product.id})
        resp = self.client.patch(toggle_url, {}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertFalse(resp.data["is_active"])
        self.assertTrue(CMSProduct.objects.filter(id=product.id).exists())

    def test_other_company_cannot_access_product(self):
        product = CMSProduct.objects.create(vendor=self.vendor_b1, name="B Product")
        for url in (
            reverse("company:cms_product_detail_api", kwargs={"pk": product.id}),
            reverse("company:cms_product_toggle_api", kwargs={"pk": product.id}),
        ):
            resp = self.client.patch(url, {"name": "Hijack"}, format="json")
            self.assertEqual(resp.status_code, status.HTTP_404_NOT_FOUND)

    # -------------------------------------------------------------- components

    def test_components_belong_to_products_and_stay_in_branch(self):
        product_a1 = CMSProduct.objects.create(vendor=self.vendor_a1, name="Product A")
        product_a1_b = CMSProduct.objects.create(vendor=self.vendor_a1, name="Product B")
        product_a2 = CMSProduct.objects.create(vendor=self.vendor_a2, name="Product C")
        product_b1 = CMSProduct.objects.create(vendor=self.vendor_b1, name="B Product")
        url = reverse("company:cms_components_api")

        created = self.client.post(url, {"name": "Component A1", "product_id": product_a1.id}, format="json")
        self.assertEqual(created.status_code, status.HTTP_201_CREATED)
        self.assertEqual(created.data["component"]["vendor_id"], self.vendor_a1.vendor_id)

        duplicate = self.client.post(url, {"name": "component a1", "product_id": product_a1.id}, format="json")
        self.assertEqual(duplicate.status_code, status.HTTP_400_BAD_REQUEST)

        foreign = self.client.post(url, {"name": "X", "product_id": product_b1.id}, format="json")
        self.assertEqual(foreign.status_code, status.HTTP_404_NOT_FOUND)

        detail_url = reverse("company:cms_component_detail_api", kwargs={"pk": created.data["component"]["id"]})
        cross_branch = self.client.patch(detail_url, {"product_id": product_a2.id}, format="json")
        self.assertEqual(cross_branch.status_code, status.HTTP_400_BAD_REQUEST)

        same_branch = self.client.patch(detail_url, {"product_id": product_a1_b.id}, format="json")
        self.assertEqual(same_branch.status_code, status.HTTP_200_OK)
        self.assertEqual(CMSProductComponent.objects.get().product, product_a1_b)

        self.assertEqual(self.client.delete(detail_url).status_code, status.HTTP_405_METHOD_NOT_ALLOWED)

    def test_component_list_filters_by_branch_and_product(self):
        product_a1 = CMSProduct.objects.create(vendor=self.vendor_a1, name="Product A")
        product_a2 = CMSProduct.objects.create(vendor=self.vendor_a2, name="Product C")
        CMSProductComponent.objects.create(product=product_a1, name="A1-1")
        CMSProductComponent.objects.create(product=product_a2, name="A2-1")
        CMSProductComponent.objects.create(
            product=CMSProduct.objects.create(vendor=self.vendor_b1, name="B"), name="B-1"
        )

        url = reverse("company:cms_components_api")
        self.assertEqual({c["name"] for c in self.client.get(url).data["components"]}, {"A1-1", "A2-1"})
        by_branch = self.client.get(f"{url}?vendor_id={self.vendor_a2.vendor_id}")
        self.assertEqual([c["name"] for c in by_branch.data["components"]], ["A2-1"])
        by_product = self.client.get(f"{url}?product_id={product_a1.id}")
        self.assertEqual([c["name"] for c in by_product.data["components"]], ["A1-1"])

    # --------------------------------------------------------- complaint types

    def test_complaint_types_are_company_level(self):
        url = reverse("company:cms_complaint_types_api")
        created = self.client.post(
            url,
            {"name": "Not Working", "code": "NW", "vendor_id": self.vendor_a1.vendor_id},
            format="json",
        )
        self.assertEqual(created.status_code, status.HTTP_201_CREATED)
        self.assertNotIn("vendor_id", created.data["complaint_type"])
        self.assertNotIn("default_department", created.data["complaint_type"])
        self.assertEqual(CMSComplaintType.objects.get().admin_outlet, self.admin_a)

        duplicate = self.client.post(url, {"name": "not working"}, format="json")
        self.assertEqual(duplicate.status_code, status.HTTP_400_BAD_REQUEST)

        client_b = APIClient()
        client_b.login(username="cms-admin-b", password="pass1234")
        other_company = client_b.post(url, {"name": "Not Working"}, format="json")
        self.assertEqual(other_company.status_code, status.HTTP_201_CREATED)
        self.assertEqual(len(self.client.get(url).data["complaint_types"]), 1)

        detail_url = reverse("company:cms_complaint_type_detail_api", kwargs={"pk": created.data["complaint_type"]["id"]})
        self.assertEqual(self.client.delete(detail_url).status_code, status.HTTP_405_METHOD_NOT_ALLOWED)
        toggle_url = reverse("company:cms_complaint_type_toggle_api", kwargs={"pk": created.data["complaint_type"]["id"]})
        self.assertFalse(self.client.patch(toggle_url, {}, format="json").data["is_active"])

    # --------------------------------------------------------- db constraints

    def test_database_uniqueness_constraints(self):
        CMSProduct.objects.create(vendor=self.vendor_a1, name="Product A")
        with self.assertRaises(IntegrityError), transaction.atomic():
            CMSProduct.objects.create(vendor=self.vendor_a1, name="Product A")

        product = CMSProduct.objects.create(vendor=self.vendor_a1, name="Product B")
        CMSProductComponent.objects.create(product=product, name="Charger")
        with self.assertRaises(IntegrityError), transaction.atomic():
            CMSProductComponent.objects.create(product=product, name="Charger")

        CMSComplaintType.objects.create(admin_outlet=self.admin_a, name="Damage")
        with self.assertRaises(IntegrityError), transaction.atomic():
            CMSComplaintType.objects.create(admin_outlet=self.admin_a, name="Damage")

    # ------------------------------------------------------------------ pages

    def test_cms_company_admin_pages_render(self):
        for url_name in (
            "company:cms_products",
            "company:cms_components",
            "company:cms_complaint_types",
        ):
            resp = self.client.get(reverse(url_name))
            self.assertEqual(resp.status_code, status.HTTP_200_OK)
            self.assertContains(resp, "CMS CONFIGURATION")
            self.assertNotContains(resp, "Company-wide")


@override_settings(PROJECT_NAME="cms")
class CMSUtilityDepartmentTests(_CMSTestMixin, TestCase):
    """Departments are created through the shared Utility API with a CMS branch."""

    def test_cms_department_create_without_queue_fields(self):
        resp = self.client.post(
            reverse("company:create_utility"),
            {
                "vendor_id": self.vendor_a1.vendor_id,
                "utility_name": "Technical Support",
                "display_name": "Technical Support",
                "is_active": True,
            },
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED, resp.data)
        utility = Utility.objects.get(id=resp.data["utility"]["id"])
        self.assertEqual(utility.vendor, self.vendor_a1)
        self.assertEqual(utility.display_code, "TECHNICALS")
        self.assertIsNone(utility.prefix)
        self.assertEqual(utility.token_mode, Utility.TOKEN_MODE_CONTINUOUS)

    def test_cms_department_display_code_is_unique_per_branch(self):
        url = reverse("company:create_utility")
        first = self.client.post(
            url,
            {"vendor_id": self.vendor_a1.vendor_id, "utility_name": "Support A", "display_name": "Support A", "is_active": True},
            format="json",
        )
        second = self.client.post(
            url,
            {"vendor_id": self.vendor_a1.vendor_id, "utility_name": "Support-A", "display_name": "Support-A 2", "is_active": True},
            format="json",
        )
        self.assertEqual(first.status_code, status.HTTP_201_CREATED, first.data)
        self.assertEqual(second.status_code, status.HTTP_201_CREATED, second.data)
        self.assertEqual(first.data["utility"]["display_code"], "SUPPORTA")
        self.assertEqual(second.data["utility"]["display_code"], "SUPPORTA2")

    def test_cms_department_create_rejects_other_company_branch(self):
        resp = self.client.post(
            reverse("company:create_utility"),
            {
                "vendor_id": self.vendor_b1.vendor_id,
                "utility_name": "Intruder",
                "display_name": "Intruder",
                "is_active": True,
            },
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_404_NOT_FOUND)
        self.assertFalse(Utility.objects.filter(utility_name="Intruder").exists())

    def test_cms_department_update_without_prefix(self):
        resp = self.client.patch(
            reverse("company:update_utility"),
            {
                "utility_id": self.dept_a1_software.id,
                "utility_name": "Software Team",
                "display_name": "Software Team",
            },
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_200_OK, resp.data)
        self.dept_a1_software.refresh_from_db()
        self.assertEqual(self.dept_a1_software.utility_name, "Software Team")
        self.assertEqual(self.dept_a1_software.display_code, "SW")


@override_settings(PROJECT_NAME="hospital_flash")
class HospitalUtilityRegressionTests(_CMSTestMixin, TestCase):
    """Hospital Flash keeps its existing prefix / use_utilities requirements."""

    def test_hospital_department_still_requires_prefix(self):
        VendorConfig.objects.filter(vendor=self.vendor_a1).update(use_utilities=True)
        resp = self.client.post(
            reverse("company:create_utility"),
            {
                "vendor_id": self.vendor_a1.vendor_id,
                "utility_name": "Laboratory",
                "display_name": "Laboratory",
                "display_code": "LAB",
                "token_mode": "continuous",
                "is_active": True,
            },
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(resp.data["error"], "prefix is required")

    def test_hospital_department_still_requires_utilities_enabled(self):
        resp = self.client.post(
            reverse("company:create_utility"),
            {
                "vendor_id": self.vendor_a1.vendor_id,
                "utility_name": "Laboratory",
                "display_name": "Laboratory",
                "display_code": "LAB",
                "token_mode": "continuous",
                "prefix": "LB",
                "is_active": True,
            },
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(resp.data["error"], "Utilities feature is disabled for this vendor")


class CMSStaffCreationTests(_CMSTestMixin, TestCase):
    def _payload(self, **overrides):
        payload = {
            "username": "cms-staff-1",
            "password": "Pass@12345",
            "confirm_password": "Pass@12345",
            "name": "Staff One",
            "role": "outlet_staff",
            "vendor_id": self.vendor_a1.id,
        }
        payload.update(overrides)
        return payload

    @override_settings(PROJECT_NAME="cms")
    def test_cms_staff_created_in_own_company_branch(self):
        resp = self.client.post(
            reverse("company:create_user"),
            self._payload(customer_id=self.admin_b.customer_id),
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED, resp.data)
        profile = UserProfile.objects.get(user__username="cms-staff-1")
        self.assertEqual(profile.admin_outlet, self.admin_a)
        self.assertEqual(profile.vendor, self.vendor_a1)
        self.assertEqual(profile.role, "outlet_staff")

    @override_settings(PROJECT_NAME="cms")
    def test_cms_staff_rejects_other_company_branch_missing_branch_and_role(self):
        url = reverse("company:create_user")
        cases = [
            self._payload(vendor_id=self.vendor_b1.id),
            self._payload(vendor_id=None),
            self._payload(role="admin_manager"),
            self._payload(role="utility_user"),
        ]
        for index, payload in enumerate(cases):
            payload["username"] = f"cms-bad-{index}"
            resp = self.client.post(url, payload, format="json")
            self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST, payload)
        self.assertFalse(UserProfile.objects.filter(user__username__startswith="cms-bad-").exists())

    @override_settings(PROJECT_NAME="cms")
    def test_cms_branch_manager_created(self):
        resp = self.client.post(
            reverse("company:create_user"),
            self._payload(username="cms-manager-1", role="outlet_manager"),
            format="json",
        )
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED, resp.data)


class SidebarFlavourRegressionTests(_CMSTestMixin, TestCase):
    """The CMS sidebar change must not alter other flavours' menus."""

    def _sidebar(self):
        resp = self.client.get(reverse("company:outlets"))
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        return resp.content.decode()

    def test_cms_sidebar(self):
        with self.settings(PROJECT_NAME="cms"):
            html = self._sidebar()
        self.assertIn(reverse("company:total_orders"), html)
        self.assertIn(reverse("company:utilities_management"), html)
        self.assertIn(reverse("company:cms_products"), html)
        self.assertIn("Manage Departments", html)
        for hidden in ("company:manager_devices", "company:keypad_devices", "company:android_tvs", "company:banners"):
            self.assertNotIn(reverse(hidden), html)
        self.assertNotIn("Analytics(Dev)", html)

    def test_other_flavour_sidebars_unchanged(self):
        expectations = {
            "hospital_flash": ["company:manager_devices", "company:android_tvs", "company:banners", "company:total_orders"],
            "dine_flash": ["company:manager_devices", "company:android_tvs", "company:banners", "company:total_orders"],
            "dine_flash_buffet": ["company:utility_user_devices", "company:manager_devices", "company:banners", "company:total_orders"],
            "food_flash": ["company:manager_devices", "company:keypad_devices", "company:android_tvs", "company:banners", "company:total_orders"],
        }
        for flavour, url_names in expectations.items():
            with self.settings(PROJECT_NAME=flavour):
                html = self._sidebar()
            for url_name in url_names:
                self.assertIn(reverse(url_name), html, f"{flavour}: {url_name}")
            self.assertNotIn(reverse("company:cms_products"), html, flavour)
