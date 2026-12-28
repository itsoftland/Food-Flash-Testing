"""
Hospital Flash ONLY — read-only department status for the patient page's background poll.

GET api/hospital-live-status/?vendor_id=<public id>&registration_batch_id=<uuid>
GET api/hospital-live-status/?vendor_id=<public id>&booking_id=<order pk>

Supplements web push (Food Flash's api/live-order-status/): while the patient page monitors
its department visits it polls this endpoint, so a status change still reaches the page when
Android holds the push. Unlike api/check-status/ it writes nothing and never notifies the
managers, so it is safe to call every few seconds.

Each department row carries:
  • payload — the exact `hospitalstatus` push payload for that order's current status
    (manager/hospital_views.build_hospital_department_status_payload, plus the calling
    settings and `project` that notify_web_push adds), so the page announces it with the same
    wording, voice and settings as the push;
  • status_age_seconds — seconds since the order entered that status (server clock), so the
    page announces only fresh changes and never replays an old one.
"""

from __future__ import annotations

import logging
import re
import uuid

from django.conf import settings
from django.utils import timezone
from rest_framework import status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny
from rest_framework.response import Response

logger = logging.getLogger(__name__)

MAX_ROWS = 20  # a registration batch is a handful of departments
# ASCII digits only: str.isdigit() also accepts e.g. "²", which int() rejects (→ HTTP 500).
_ID_RE = re.compile(r"[0-9]{1,12}")


def _is_hospital():
    return (getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "hospital_flash"


def _status_ages(orders, now):
    """order pk -> seconds since the order entered its current status (None when unknown)."""
    from vendors.models import OrderStatusHistory

    changed_at = {}
    history = (
        OrderStatusHistory.objects.filter(order__in=orders)
        .order_by("order_id", "-changed_at")
        .values_list("order_id", "new_status", "changed_at")
    )
    current = {order.pk: (order.status or "").strip().lower() for order in orders}
    for order_id, new_status, at in history:
        if order_id in changed_at:
            continue
        if (new_status or "").strip().lower() == current.get(order_id):
            changed_at[order_id] = at
    ages = {}
    for order in orders:
        at = changed_at.get(order.pk) or getattr(order, "updated_at", None)
        ages[order.pk] = max(0, int((now - at).total_seconds())) if at else None
    return ages


def _row_payload(request, order):
    from manager.hospital_views import build_hospital_department_status_payload
    from orders.hospital.calling_settings_public import add_push_settings

    payload = build_hospital_department_status_payload(request, order, (order.status or "").strip().lower())
    try:
        add_push_settings(payload, order.vendor)
    except Exception:
        logger.exception("[hospital_flash] calling settings not added to live status")
    payload["project"] = "hospital_flash"
    return payload


@api_view(["GET"])
@permission_classes([AllowAny])
def hospital_live_status(request):
    if not _is_hospital():
        return Response({"error": "not_found"}, status=status.HTTP_404_NOT_FOUND)

    from vendors.models import Order

    vendor_raw = (request.GET.get("vendor_id") or "").strip()
    batch_raw = (request.GET.get("registration_batch_id") or "").strip()
    booking_raw = (request.GET.get("booking_id") or "").strip()
    if not _ID_RE.fullmatch(vendor_raw):
        return Response({"error": "vendor_id is required."}, status=status.HTTP_400_BAD_REQUEST)

    filters = {"vendor__vendor_id": int(vendor_raw)}
    if batch_raw:
        try:
            filters["registration_batch_id"] = uuid.UUID(batch_raw)
        except (TypeError, ValueError, AttributeError):
            return Response({"error": "Invalid registration_batch_id."}, status=status.HTTP_400_BAD_REQUEST)
    elif _ID_RE.fullmatch(booking_raw) and int(booking_raw) > 0:
        filters["id"] = int(booking_raw)
    else:
        return Response(
            {"error": "registration_batch_id or booking_id is required."},
            status=status.HTTP_400_BAD_REQUEST,
        )

    orders = list(
        Order.objects.filter(**filters)
        .select_related("utility", "vendor", "vendor__config")
        .order_by("id")[:MAX_ROWS]
    )
    if not orders:
        return Response({"found": False, "departments": []}, status=status.HTTP_200_OK)

    ages = _status_ages(orders, timezone.now())
    departments = [
        {
            "booking_id": order.id,
            "status": (order.status or "").strip().lower(),
            "status_age_seconds": ages.get(order.pk),
            "payload": _row_payload(request, order),
        }
        for order in orders
    ]
    response = Response({"found": True, "departments": departments}, status=status.HTTP_200_OK)
    response["Cache-Control"] = "no-store"
    return response
