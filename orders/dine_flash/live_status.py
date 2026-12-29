"""
Dine Flash ONLY — read-only booking status for the customer page's background poll.

GET api/dine-live-status/?vendor_id=<public id>&booking_id=<order pk>

Supplements web push (Food Flash's api/live-order-status/; Hospital Flash's
api/hospital-live-status/): while the page monitors its bookings it polls this endpoint, so a
status change still reaches the page — and is announced over the background keep-alive — when
Android holds the push while the phone dozes. Unlike api/check-status/ it writes nothing (no
created → waiting transition, no chat row) and never notifies the managers, so it is safe to
call every few seconds.

The booking row carries:
  • payload — the exact customer push payload manager_booking_update sends for the booking's
    current status (orders.dine_flash.booking_status_payload, with the calling settings and
    `project`), or null for a status that is never pushed (created / waiting);
  • status_age_seconds — seconds since the booking ENTERED that status (server clock), from
    its status history, so the page announces only fresh changes and never replays an old one.
    null when unknown (the page then treats the change as stale).
"""

from __future__ import annotations

import logging
import re

from django.conf import settings
from django.utils import timezone
from rest_framework import status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny
from rest_framework.response import Response

logger = logging.getLogger(__name__)

# ASCII digits only: str.isdigit() also accepts e.g. "²", which int() rejects (→ HTTP 500).
_ID_RE = re.compile(r"[0-9]{1,12}")


def _is_dine_flash():
    return (getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "dine_flash"


def status_age_seconds(order, now):
    """
    Seconds since the order entered its current status, else None.

    The status history also gets rows that do not change the status (a table transfer, the
    notified_at save after each push, an updated_by change …). Only a real transition into
    the current status counts: the newest row whose new_status is the current status and whose
    previous_status differs (or is empty: the creation row).
    """
    from vendors.models import OrderStatusHistory

    current = (order.status or "").strip().lower()
    if not current:
        return None
    rows = (
        OrderStatusHistory.objects.filter(order=order)
        .order_by("-changed_at")
        .values_list("previous_status", "new_status", "changed_at")[:50]
    )
    for previous, new, at in rows:
        if (new or "").strip().lower() != current:
            continue
        if (previous or "").strip().lower() == current:
            continue  # same-status row: not when the status changed
        return max(0, int((now - at).total_seconds())) if at else None
    return None


def _logo_url(request, vendor):
    from orders.serializers import VendorLogoSerializer

    try:
        return VendorLogoSerializer(vendor, context={"request": request}).data.get("logo_url", "") or ""
    except Exception:
        logger.exception("[dine_flash] live status: vendor logo unavailable")
        return ""


@api_view(["GET"])
@permission_classes([AllowAny])
def dine_live_status(request):
    if not _is_dine_flash():
        return Response({"error": "not_found"}, status=status.HTTP_404_NOT_FOUND)

    from orders.dine_flash.booking_status_payload import build_current_status_payload
    from vendors.models import Order

    vendor_raw = (request.GET.get("vendor_id") or "").strip()
    booking_raw = (request.GET.get("booking_id") or "").strip()
    if not _ID_RE.fullmatch(vendor_raw):
        return Response({"error": "vendor_id is required."}, status=status.HTTP_400_BAD_REQUEST)
    if not _ID_RE.fullmatch(booking_raw) or int(booking_raw) <= 0:
        return Response({"error": "booking_id is required."}, status=status.HTTP_400_BAD_REQUEST)

    order = (
        Order.objects.filter(id=int(booking_raw), vendor__vendor_id=int(vendor_raw))
        .select_related("utility", "vendor", "vendor__config")
        .first()
    )
    if not order:
        response = Response({"found": False, "bookings": []}, status=status.HTTP_200_OK)
        response["Cache-Control"] = "no-store"
        return response

    payload = None
    try:
        payload = build_current_status_payload(order, order.vendor, _logo_url(request, order.vendor))
    except Exception:
        logger.exception("[dine_flash] live status payload failed | booking_id=%s", order.id)
    row = {
        "booking_id": order.id,
        "status": (order.status or "").strip().lower(),
        "status_age_seconds": status_age_seconds(order, timezone.now()),
        "payload": payload,
    }
    response = Response({"found": True, "bookings": [row]}, status=status.HTTP_200_OK)
    response["Cache-Control"] = "no-store"
    return response
