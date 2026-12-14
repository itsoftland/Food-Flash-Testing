"""
Company Admin views and APIs for CMS Phase 1 configuration:
- Products (branch-specific, linked to branch departments)
- Product Components / Subparts
- Complaint Types (company-level)

Departments are existing branch-owned `Utility` rows managed through the shared
Utilities screens. Configuration records are deactivated, never deleted.
"""

import logging

from django.conf import settings
from django.contrib.auth.decorators import login_required
from django.db import IntegrityError, transaction
from django.db.models import Count, Q
from django.http import Http404
from django.shortcuts import render
from rest_framework import status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from vendors.models import (
    CMSComplaintType,
    CMSProduct,
    CMSProductComponent,
    Utility,
    Vendor,
)
from .cms_serializers import (
    CMSComplaintTypeSerializer,
    CMSProductComponentSerializer,
    CMSProductSerializer,
)

logger = logging.getLogger(__name__)
LOGIN_URL = getattr(settings, "LOGIN_URL", "/login/")


# ---------------------------------------------------------------------------
# Shared Helpers
# ---------------------------------------------------------------------------


def _is_cms_flavour() -> bool:
    return (getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "cms"


def _require_cms_api():
    if not _is_cms_flavour():
        return Response(
            {"error": "CMS configuration is only available in the CMS flavour."},
            status=status.HTTP_404_NOT_FOUND,
        )
    return None


def _require_admin_outlet(user):
    admin_outlet = getattr(user, "admin_outlet", None)
    if not admin_outlet:
        return None, Response(
            {"error": "Admin outlet not found for this user."},
            status=status.HTTP_403_FORBIDDEN,
        )
    return admin_outlet, None


def _parse_bool(value, default=True):
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("true", "1", "yes"):
            return True
        if lowered in ("false", "0", "no"):
            return False
    return bool(value)


def _products_for(admin_outlet):
    return CMSProduct.objects.filter(vendor__admin_outlet=admin_outlet)


def _components_for(admin_outlet):
    return CMSProductComponent.objects.filter(product__vendor__admin_outlet=admin_outlet)


def _complaint_types_for(admin_outlet):
    return CMSComplaintType.objects.filter(admin_outlet=admin_outlet)


def _resolve_vendor_for_admin(admin_outlet, raw_vendor_id):
    """
    Resolve the required Branch (Vendor) belonging to `admin_outlet`.
    Accepts Vendor.vendor_id (business ID).
    """
    if raw_vendor_id in (None, "", "null"):
        return None, Response(
            {"error": "Branch is required."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    try:
        vendor_id_int = int(raw_vendor_id)
    except (TypeError, ValueError):
        return None, Response(
            {"error": "Invalid branch identifier."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    vendor = Vendor.objects.filter(
        admin_outlet=admin_outlet,
        vendor_id=vendor_id_int,
    ).first()
    if not vendor:
        return None, Response(
            {"error": "Selected branch was not found for this company."},
            status=status.HTTP_404_NOT_FOUND,
        )
    return vendor, None


def _resolve_departments(vendor, raw_department_ids):
    """
    Resolve department (Utility) IDs that must all belong to `vendor`.
    Accepts a list or a comma-separated string; an empty value clears the list.
    """
    if raw_department_ids in (None, ""):
        return [], None
    if isinstance(raw_department_ids, str):
        raw_department_ids = [part for part in raw_department_ids.split(",") if part.strip()]
    if not isinstance(raw_department_ids, (list, tuple)):
        return None, Response(
            {"error": "department_ids must be a list."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    try:
        department_ids = {int(raw_id) for raw_id in raw_department_ids}
    except (TypeError, ValueError):
        return None, Response(
            {"error": "Invalid department identifier."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    departments = list(Utility.objects.filter(id__in=department_ids, vendor=vendor))
    if len(departments) != len(department_ids):
        return None, Response(
            {"error": "One or more selected departments do not belong to this branch."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    return departments, None


def _apply_common_filters(qs, request, *, vendor_field="vendor"):
    vendor_param = (request.query_params.get("vendor_id") or "").strip()
    if vendor_param:
        try:
            vendor_id_int = int(vendor_param)
        except ValueError:
            return None, Response(
                {"error": "Invalid vendor_id filter."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        qs = qs.filter(**{f"{vendor_field}__vendor_id": vendor_id_int})

    status_param = (request.query_params.get("status") or "").strip().lower()
    if status_param == "active":
        qs = qs.filter(is_active=True)
    elif status_param == "inactive":
        qs = qs.filter(is_active=False)

    search = (request.query_params.get("search") or "").strip()
    if search:
        qs = qs.filter(
            Q(name__icontains=search)
            | Q(code__icontains=search)
            | Q(description__icontains=search)
        )
    return qs, None


def _clean_text_fields(data, *, name_required=True):
    name = (data.get("name") or "").strip() if "name" in data else None
    code = (data.get("code") or "").strip() if "code" in data else None
    description = (data.get("description") or "").strip() if "description" in data else None
    if name_required and not name:
        return None, None, None, Response(
            {"error": "Name is required."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    return name, code, description, None


def _duplicate_name_response(label, scope):
    return Response(
        {"error": f"A {label} with this name already exists for this {scope}."},
        status=status.HTTP_400_BAD_REQUEST,
    )


def _toggle_model_status(request, scope_fn, pk, label):
    flavour_err = _require_cms_api()
    if flavour_err:
        return flavour_err
    admin_outlet, auth_err = _require_admin_outlet(request.user)
    if auth_err:
        return auth_err

    instance = scope_fn(admin_outlet).filter(id=pk).first()
    if not instance:
        return Response({"error": f"{label} not found."}, status=status.HTTP_404_NOT_FOUND)

    if "is_active" in request.data and request.data.get("is_active") is not None:
        instance.is_active = _parse_bool(request.data.get("is_active"), default=instance.is_active)
    else:
        instance.is_active = not instance.is_active
    instance.save(update_fields=["is_active", "updated_at"])

    return Response(
        {
            "success": True,
            "message": f"{label} {'activated' if instance.is_active else 'deactivated'} successfully.",
            "id": instance.id,
            "is_active": instance.is_active,
        },
        status=status.HTTP_200_OK,
    )


# ---------------------------------------------------------------------------
# Company Admin Template Views
# ---------------------------------------------------------------------------


@login_required(login_url=LOGIN_URL)
def cms_products_page(request):
    if not _is_cms_flavour():
        raise Http404()
    return render(
        request,
        "company/cms/products.html",
        {
            "cms_entity": "products",
            "cms_page_title": "Products",
            "cms_add_label": "Add Product",
            "cms_show_vendor_filter": True,
        },
    )


@login_required(login_url=LOGIN_URL)
def cms_components_page(request):
    if not _is_cms_flavour():
        raise Http404()
    return render(
        request,
        "company/cms/components.html",
        {
            "cms_entity": "components",
            "cms_page_title": "Components / Subparts",
            "cms_add_label": "Add Component",
            "cms_show_vendor_filter": True,
            "cms_show_product_filter": True,
        },
    )


@login_required(login_url=LOGIN_URL)
def cms_complaint_types_page(request):
    if not _is_cms_flavour():
        raise Http404()
    return render(
        request,
        "company/cms/complaint_types.html",
        {
            "cms_entity": "complaint_types",
            "cms_page_title": "Complaint Types",
            "cms_add_label": "Add Complaint Type",
        },
    )


# ---------------------------------------------------------------------------
# 1. Products API
# ---------------------------------------------------------------------------


def _product_queryset(admin_outlet):
    return (
        _products_for(admin_outlet)
        .select_related("vendor")
        .prefetch_related("departments")
        .annotate(components_count=Count("components"))
    )


@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def cms_products_collection(request):
    flavour_err = _require_cms_api()
    if flavour_err:
        return flavour_err
    admin_outlet, auth_err = _require_admin_outlet(request.user)
    if auth_err:
        return auth_err

    if request.method == "GET":
        qs, filter_err = _apply_common_filters(_product_queryset(admin_outlet), request)
        if filter_err:
            return filter_err
        serializer = CMSProductSerializer(qs, many=True)
        return Response(
            {"success": True, "products": serializer.data, "count": len(serializer.data)},
            status=status.HTTP_200_OK,
        )

    name, code, description, text_err = _clean_text_fields(request.data, name_required=True)
    if text_err:
        return text_err

    vendor, vendor_err = _resolve_vendor_for_admin(admin_outlet, request.data.get("vendor_id"))
    if vendor_err:
        return vendor_err

    departments, dept_err = _resolve_departments(vendor, request.data.get("department_ids"))
    if dept_err:
        return dept_err

    if CMSProduct.objects.filter(vendor=vendor, name__iexact=name).exists():
        return _duplicate_name_response("product", "branch")

    try:
        with transaction.atomic():
            product = CMSProduct.objects.create(
                vendor=vendor,
                name=name,
                code=code or "",
                description=description or "",
                is_active=_parse_bool(request.data.get("is_active"), default=True),
            )
            product.departments.set(departments)
    except IntegrityError:
        return _duplicate_name_response("product", "branch")

    product = _product_queryset(admin_outlet).get(pk=product.pk)
    return Response(
        {
            "success": True,
            "message": "Product created successfully.",
            "product": CMSProductSerializer(product).data,
        },
        status=status.HTTP_201_CREATED,
    )


@api_view(["PATCH", "PUT"])
@permission_classes([IsAuthenticated])
def cms_product_detail(request, pk):
    flavour_err = _require_cms_api()
    if flavour_err:
        return flavour_err
    admin_outlet, auth_err = _require_admin_outlet(request.user)
    if auth_err:
        return auth_err

    product = _products_for(admin_outlet).select_related("vendor").filter(id=pk).first()
    if not product:
        return Response({"error": "Product not found."}, status=status.HTTP_404_NOT_FOUND)

    raw_vendor_id = request.data.get("vendor_id")
    if raw_vendor_id not in (None, "") and str(raw_vendor_id) != str(product.vendor.vendor_id):
        return Response(
            {"error": "A product's branch cannot be changed."},
            status=status.HTTP_400_BAD_REQUEST,
        )

    name, code, description, text_err = _clean_text_fields(
        request.data, name_required=("name" in request.data)
    )
    if text_err:
        return text_err

    departments = None
    if "department_ids" in request.data:
        departments, dept_err = _resolve_departments(product.vendor, request.data.get("department_ids"))
        if dept_err:
            return dept_err

    new_name = name if name is not None else product.name
    if (
        CMSProduct.objects.filter(vendor=product.vendor, name__iexact=new_name)
        .exclude(id=product.id)
        .exists()
    ):
        return _duplicate_name_response("product", "branch")

    product.name = new_name
    if code is not None:
        product.code = code
    if description is not None:
        product.description = description
    if "is_active" in request.data:
        product.is_active = _parse_bool(request.data.get("is_active"), default=product.is_active)

    try:
        with transaction.atomic():
            product.save()
            if departments is not None:
                product.departments.set(departments)
    except IntegrityError:
        return _duplicate_name_response("product", "branch")

    product = _product_queryset(admin_outlet).get(pk=product.pk)
    return Response(
        {
            "success": True,
            "message": "Product updated successfully.",
            "product": CMSProductSerializer(product).data,
        },
        status=status.HTTP_200_OK,
    )


@api_view(["PATCH"])
@permission_classes([IsAuthenticated])
def cms_product_toggle_status(request, pk):
    return _toggle_model_status(request, _products_for, pk, "Product")


# ---------------------------------------------------------------------------
# 2. Product Components / Subparts API
# ---------------------------------------------------------------------------


def _resolve_product_for_admin(admin_outlet, raw_product_id):
    if raw_product_id in (None, ""):
        return None, Response({"error": "Product is required."}, status=status.HTTP_400_BAD_REQUEST)
    try:
        product_id_int = int(raw_product_id)
    except (TypeError, ValueError):
        return None, Response({"error": "Invalid product_id."}, status=status.HTTP_400_BAD_REQUEST)
    product = _products_for(admin_outlet).select_related("vendor").filter(id=product_id_int).first()
    if not product:
        return None, Response(
            {"error": "Selected product was not found for this company."},
            status=status.HTTP_404_NOT_FOUND,
        )
    return product, None


@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def cms_components_collection(request):
    flavour_err = _require_cms_api()
    if flavour_err:
        return flavour_err
    admin_outlet, auth_err = _require_admin_outlet(request.user)
    if auth_err:
        return auth_err

    if request.method == "GET":
        qs = _components_for(admin_outlet).select_related("product", "product__vendor")
        product_param = (request.query_params.get("product_id") or "").strip()
        if product_param:
            try:
                qs = qs.filter(product_id=int(product_param))
            except ValueError:
                return Response(
                    {"error": "Invalid product_id filter."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        qs, filter_err = _apply_common_filters(qs, request, vendor_field="product__vendor")
        if filter_err:
            return filter_err

        serializer = CMSProductComponentSerializer(qs, many=True)
        return Response(
            {"success": True, "components": serializer.data, "count": len(serializer.data)},
            status=status.HTTP_200_OK,
        )

    name, code, description, text_err = _clean_text_fields(request.data, name_required=True)
    if text_err:
        return text_err

    product, product_err = _resolve_product_for_admin(
        admin_outlet, request.data.get("product_id") or request.data.get("product")
    )
    if product_err:
        return product_err

    if CMSProductComponent.objects.filter(product=product, name__iexact=name).exists():
        return _duplicate_name_response("component", "product")

    try:
        with transaction.atomic():
            component = CMSProductComponent.objects.create(
                product=product,
                name=name,
                code=code or "",
                description=description or "",
                is_active=_parse_bool(request.data.get("is_active"), default=True),
            )
    except IntegrityError:
        return _duplicate_name_response("component", "product")

    return Response(
        {
            "success": True,
            "message": "Component created successfully.",
            "component": CMSProductComponentSerializer(component).data,
        },
        status=status.HTTP_201_CREATED,
    )


@api_view(["PATCH", "PUT"])
@permission_classes([IsAuthenticated])
def cms_component_detail(request, pk):
    flavour_err = _require_cms_api()
    if flavour_err:
        return flavour_err
    admin_outlet, auth_err = _require_admin_outlet(request.user)
    if auth_err:
        return auth_err

    component = (
        _components_for(admin_outlet)
        .select_related("product", "product__vendor")
        .filter(id=pk)
        .first()
    )
    if not component:
        return Response({"error": "Component not found."}, status=status.HTTP_404_NOT_FOUND)

    name, code, description, text_err = _clean_text_fields(
        request.data, name_required=("name" in request.data)
    )
    if text_err:
        return text_err

    new_product = component.product
    if "product_id" in request.data or "product" in request.data:
        new_product, product_err = _resolve_product_for_admin(
            admin_outlet, request.data.get("product_id") or request.data.get("product")
        )
        if product_err:
            return product_err
        if new_product.vendor_id != component.product.vendor_id:
            return Response(
                {"error": "A component can only be moved to a product of the same branch."},
                status=status.HTTP_400_BAD_REQUEST,
            )

    new_name = name if name is not None else component.name
    if (
        CMSProductComponent.objects.filter(product=new_product, name__iexact=new_name)
        .exclude(id=component.id)
        .exists()
    ):
        return _duplicate_name_response("component", "product")

    component.product = new_product
    component.name = new_name
    if code is not None:
        component.code = code
    if description is not None:
        component.description = description
    if "is_active" in request.data:
        component.is_active = _parse_bool(request.data.get("is_active"), default=component.is_active)

    try:
        with transaction.atomic():
            component.save()
    except IntegrityError:
        return _duplicate_name_response("component", "product")

    return Response(
        {
            "success": True,
            "message": "Component updated successfully.",
            "component": CMSProductComponentSerializer(component).data,
        },
        status=status.HTTP_200_OK,
    )


@api_view(["PATCH"])
@permission_classes([IsAuthenticated])
def cms_component_toggle_status(request, pk):
    return _toggle_model_status(request, _components_for, pk, "Component")


# ---------------------------------------------------------------------------
# 3. Complaint Types API (company-level)
# ---------------------------------------------------------------------------


@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def cms_complaint_types_collection(request):
    flavour_err = _require_cms_api()
    if flavour_err:
        return flavour_err
    admin_outlet, auth_err = _require_admin_outlet(request.user)
    if auth_err:
        return auth_err

    if request.method == "GET":
        qs, filter_err = _apply_common_filters(_complaint_types_for(admin_outlet), request)
        if filter_err:
            return filter_err
        serializer = CMSComplaintTypeSerializer(qs, many=True)
        return Response(
            {"success": True, "complaint_types": serializer.data, "count": len(serializer.data)},
            status=status.HTTP_200_OK,
        )

    name, code, description, text_err = _clean_text_fields(request.data, name_required=True)
    if text_err:
        return text_err

    if _complaint_types_for(admin_outlet).filter(name__iexact=name).exists():
        return _duplicate_name_response("complaint type", "company")

    try:
        with transaction.atomic():
            complaint_type = CMSComplaintType.objects.create(
                admin_outlet=admin_outlet,
                name=name,
                code=code or "",
                description=description or "",
                is_active=_parse_bool(request.data.get("is_active"), default=True),
            )
    except IntegrityError:
        return _duplicate_name_response("complaint type", "company")

    return Response(
        {
            "success": True,
            "message": "Complaint type created successfully.",
            "complaint_type": CMSComplaintTypeSerializer(complaint_type).data,
        },
        status=status.HTTP_201_CREATED,
    )


@api_view(["PATCH", "PUT"])
@permission_classes([IsAuthenticated])
def cms_complaint_type_detail(request, pk):
    flavour_err = _require_cms_api()
    if flavour_err:
        return flavour_err
    admin_outlet, auth_err = _require_admin_outlet(request.user)
    if auth_err:
        return auth_err

    complaint_type = _complaint_types_for(admin_outlet).filter(id=pk).first()
    if not complaint_type:
        return Response({"error": "Complaint type not found."}, status=status.HTTP_404_NOT_FOUND)

    name, code, description, text_err = _clean_text_fields(
        request.data, name_required=("name" in request.data)
    )
    if text_err:
        return text_err

    new_name = name if name is not None else complaint_type.name
    if (
        _complaint_types_for(admin_outlet)
        .filter(name__iexact=new_name)
        .exclude(id=complaint_type.id)
        .exists()
    ):
        return _duplicate_name_response("complaint type", "company")

    complaint_type.name = new_name
    if code is not None:
        complaint_type.code = code
    if description is not None:
        complaint_type.description = description
    if "is_active" in request.data:
        complaint_type.is_active = _parse_bool(
            request.data.get("is_active"), default=complaint_type.is_active
        )

    try:
        with transaction.atomic():
            complaint_type.save()
    except IntegrityError:
        return _duplicate_name_response("complaint type", "company")

    return Response(
        {
            "success": True,
            "message": "Complaint type updated successfully.",
            "complaint_type": CMSComplaintTypeSerializer(complaint_type).data,
        },
        status=status.HTTP_200_OK,
    )


@api_view(["PATCH"])
@permission_classes([IsAuthenticated])
def cms_complaint_type_toggle_status(request, pk):
    return _toggle_model_status(request, _complaint_types_for, pk, "Complaint type")
