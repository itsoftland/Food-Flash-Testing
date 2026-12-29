"""
Dine Flash ONLY — the customer push payload for a table-booking status update.

One builder for both deliveries of the same update, so they are identical:
  • the manager's status push (manager.views.manager_booking_update), and
  • the read-only background poll (orders.dine_flash.live_status), which rebuilds the push
    payload for the booking's current status.

`build_booking_push_payload` is the base payload manager_booking_update has always built
(moved here unchanged); `build_current_status_payload` adds the per-status values that
manager_booking_update's branches set before they push (title, type, closing note).
"""

from __future__ import annotations


def _body_for(action_type, booking_no, status_to_update):
    if action_type == "allocated":
        return f"Your Booking {booking_no} status: {status_to_update}"
    if action_type == "message":
        return f"Your Booking {booking_no} has an update from the manager."
    if action_type == "occupied":
        return f"Your Booking {booking_no} has been marked occupied."
    if action_type == "operation_closed":
        return f"Your Booking {booking_no} operation has been closed."
    if action_type == "utility_transfer":
        return f"Your Booking {booking_no} has been transferred."
    return f"Your Booking {booking_no} has been cancelled."


def build_booking_push_payload(booking, vendor, booking_id, logo_url, action_type, status_to_update,
                               include_calling_settings=False):
    """Base customer push payload for one manager action on a booking (unchanged shape)."""
    booking_no = booking.table_booking_no
    utility_display = booking.utility.display_name if booking.utility else "-"
    payload = {
        "title": "Booking Update by Manager",
        "body": _body_for(action_type, booking_no, status_to_update),
        "token_no": booking.token_no,
        "status": status_to_update.lower(),
        "counter_no": booking.counter_no,
        "name": (vendor.alias_name or "").strip() or vendor.name,
        "alias_name": vendor.alias_name,
        "vendor_id": vendor.vendor_id,
        "location_id": vendor.location_id,
        "logo_url": logo_url,
        "type": "dinestatus" if action_type in ["allocated", "occupied", "operation_closed", "booking_cancelled"] else "dine_manager",
        "message_id": None,
        "booking_id": booking_id,
        "booking_no": booking_no,
        "customer_name": booking.customer_name,
        "no_of_packs": booking.no_of_packs,
        "seat_no": booking.seat_no,
        "table_number": booking.seat_no,
        "utility_name": utility_display,
        "vibration_pattern": vendor.config.vibration_pattern,
        "vibration_duration": vendor.config.vibration_duration
    }
    if include_calling_settings:
        # Voice Calling Settings travel with every customer push built from this payload
        # (fail-safe: {} on error), so the first announcement already uses them.
        from orders.dine_flash.calling_settings_public import push_settings_fields
        payload.update(push_settings_fields(vendor))
    return payload


# Booking statuses a manager action pushes to the customer, and that the background poll may
# therefore announce. (A table transfer keeps the booking's status: it is push-only.)
ANNOUNCED_STATUSES = ("allocated", "occupied", "booking_cancelled", "operation_closed")


def build_current_status_payload(booking, vendor, logo_url):
    """
    The push payload manager_booking_update sends for the booking's current status, or None
    when that status is never pushed (created / waiting …).
    """
    status = (booking.status or "").strip().lower()
    if status not in ANNOUNCED_STATUSES:
        return None
    payload = build_booking_push_payload(
        booking, vendor, booking.id, logo_url, status, status, include_calling_settings=True,
    )
    payload["project"] = "dine_flash"  # notify_web_push adds it to every push
    if status == "allocated":
        payload["type"] = "dinestatus"
    elif status == "occupied":
        payload["title"] = "Table Occupied"
    elif status == "booking_cancelled":
        payload["title"] = f"Order {status.capitalize()}"
    elif status == "operation_closed":
        config = getattr(vendor, "config", None)
        if config:
            payload["thank_you_note"] = config.closing_message
        payload["title"] = "Operation Closed"
        payload["type"] = "thankyou"
    return payload
