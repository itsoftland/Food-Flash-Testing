"""
Dine Flash Buffet ONLY — record customer-visible status changes for the background poll.

Called right after each existing Buffet status push is sent (the payload is then exactly what
was pushed, `project` and calling settings included):
  • manager.buffet_views._notify_item_update      → item_<status>, one per item;
  • manager.views.manager_order_update             → buffet_item_ready / buffet_item_preparing;
  • manager.buffet_views.mark_booking_delivered    → order_delivered.

Manager messages, the Call button, station summaries and pre-announcements are never
recorded: the poll only ever re-delivers a status change the customer would have been pushed.
Recording never affects the status update or its push (failures are logged and swallowed).
"""

from __future__ import annotations

import copy
import logging
from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.utils import timezone

logger = logging.getLogger(__name__)

# Push types that carry a customer status change (see vendors.utils TIME_SENSITIVE_PUSHES).
STATUS_EVENT_PUSH_TYPES = frozenset({
    "item_preparing",
    "item_ready",
    "item_cancelled",
    "item_delivered",
    "item_operation_closed",
    "buffet_item_ready",
    "buffet_item_preparing",
    "order_delivered",
})
RETENTION = timedelta(days=2)


def _is_buffet():
    return (getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "dine_flash_buffet"


def record_status_event(order, payload, item=None):
    """Store one status change with its push payload. Returns the event, or None."""
    if not _is_buffet() or order is None or getattr(order, "pk", None) is None or not isinstance(payload, dict):
        return None
    push_type = str(payload.get("type") or "").strip().lower()
    if push_type not in STATUS_EVENT_PUSH_TYPES:
        return None
    try:
        from orders.models import BuffetStatusEvent

        # Savepoint: a failure here never breaks the caller's transaction (item updates run
        # inside one).
        with transaction.atomic():
            event = BuffetStatusEvent.objects.create(
                order=order,
                item=item if getattr(item, "pk", None) is not None else None,
                push_type=push_type,
                status=str(payload.get("status") or "").strip().lower()[:30],
                payload=copy.deepcopy(payload),
            )
            BuffetStatusEvent.objects.filter(created_at__lt=timezone.now() - RETENTION).delete()
        return event
    except Exception:
        logger.exception(
            "[dine_flash_buffet] status event not recorded | order_id=%s type=%s",
            getattr(order, "pk", None), push_type,
        )
        return None
