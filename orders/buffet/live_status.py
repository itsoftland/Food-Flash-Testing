"""
Dine Flash Buffet ONLY — read-only order status changes for the customer page's background poll.

GET api/buffet-live-status/?vendor_id=<public id>&booking_id=<order pk>

Supplements web push (Food Flash's api/live-order-status/; Hospital Flash's
api/hospital-live-status/): while the page monitors its orders it polls this endpoint, so a
status change still reaches the page — and is announced over the background keep-alive — when
Android holds the push while the phone dozes. Unlike api/check-status/ it writes nothing and
never notifies the managers ("Customer X is tracking their buffet items" on every call), so it
is safe to call every few seconds.

Returns the order's recent status-change events (orders.models.BuffetStatusEvent, recorded
when each status push is sent), oldest first:
  • event_id — increasing; the page announces each event at most once;
  • item_id — the item for item_<status> events (each item is announced separately), else null;
  • payload — the exact push payload of that change (same wording, calling settings, tag);
  • age_seconds — seconds since the change (server clock), so the page announces only fresh
    changes and never replays an old one.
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

MAX_EVENTS = 30  # an order has a handful of items, each with a few status changes
FINAL_ORDER_STATUSES = ("delivered", "cancelled", "operation_closed")
# ASCII digits only: str.isdigit() also accepts e.g. "²", which int() rejects (→ HTTP 500).
_ID_RE = re.compile(r"[0-9]{1,12}")


def _is_buffet():
    return (getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "dine_flash_buffet"


def _no_store(response):
    response["Cache-Control"] = "no-store"
    return response


@api_view(["GET"])
@permission_classes([AllowAny])
def buffet_live_status(request):
    if not _is_buffet():
        return Response({"error": "not_found"}, status=status.HTTP_404_NOT_FOUND)

    from orders.models import BuffetStatusEvent
    from vendors.models import Order

    vendor_raw = (request.GET.get("vendor_id") or "").strip()
    booking_raw = (request.GET.get("booking_id") or "").strip()
    if not _ID_RE.fullmatch(vendor_raw):
        return Response({"error": "vendor_id is required."}, status=status.HTTP_400_BAD_REQUEST)
    if not _ID_RE.fullmatch(booking_raw) or int(booking_raw) <= 0:
        return Response({"error": "booking_id is required."}, status=status.HTTP_400_BAD_REQUEST)

    order = (
        Order.objects.filter(id=int(booking_raw), vendor__vendor_id=int(vendor_raw))
        .only("id", "status", "token_no")
        .first()
    )
    if not order:
        return _no_store(Response({"found": False, "events": []}, status=status.HTTP_200_OK))

    now = timezone.now()
    rows = list(
        BuffetStatusEvent.objects.filter(order_id=order.id)
        .order_by("-id")
        .values("id", "item_id", "push_type", "status", "payload", "created_at")[:MAX_EVENTS]
    )
    events = [
        {
            "event_id": row["id"],
            "item_id": row["item_id"],
            "type": row["push_type"],
            "status": row["status"],
            "age_seconds": max(0, int((now - row["created_at"]).total_seconds())) if row["created_at"] else None,
            "payload": row["payload"] if isinstance(row["payload"], dict) else None,
        }
        for row in reversed(rows)
    ]
    order_status = (order.status or "").strip().lower()
    return _no_store(Response({
        "found": True,
        "booking_id": order.id,
        "token_no": order.token_no,
        "order_status": order_status,
        "final": order_status in FINAL_ORDER_STATUSES,
        "events": events,
    }, status=status.HTTP_200_OK))
