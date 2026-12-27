"""
Hospital Flash ONLY — public read of one outlet's effective Voice Calling Settings.

The Hospital counterpart of orders/buffet/calling_settings_public.py. Settings are stored and
resolved by the shared Dine Flash infrastructure (orders.models.CallingSettings through
orders.dine_flash.calling_settings); each flavour has its own database, so the Hospital server
only ever sees Hospital rows. This module only adds the Hospital PROJECT_NAME gate. The patient
page needs the playback values before an announcement starts (calls per cycle, cycles, time
between cycles) and whether the hospital name is announced (its browser speech fallback adds
the display name it already has). Only these values are returned: no company data, no
pronunciation text.
Unknown outlets get the built-in settings (source "builtin").
"""
import json
import logging

from django.conf import settings
from django.http import JsonResponse
from django.views.decorators.http import require_GET

from orders.dine_flash import calling_settings as store

logger = logging.getLogger(__name__)

PUBLIC_FIELDS = (
    "voice_enabled",
    "voice_call_mode",
    "voice_repeat_count",
    "voice_interval_sec",
    "locked_repeat_enabled",
    "locked_repeat_interval_sec",
    "locked_repeat_max",
    "announce_restaurant_name",
)
# Web push payloads are limited (~4 KB) and Hospital pushes already carry the announcement
# templates: a payload that would grow past this goes out without the settings (the page then
# uses its cache or the settings endpoint).
MAX_PUSH_PAYLOAD_BYTES = 3000


def _is_hospital() -> bool:
    return (getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "hospital_flash"


def playback_settings(resolved: dict) -> dict:
    return {k: resolved["settings"][k] for k in PUBLIC_FIELDS}


def push_settings_fields(vendor) -> dict:
    """
    calling_settings (PUBLIC_FIELDS), calling_settings_source, calling_settings_version for
    Hospital patient pushes and the Hospital check_status response. Outside Hospital Flash,
    without a vendor, or on any failure: {} — the push / response goes out unchanged.
    """
    if vendor is None or not _is_hospital():
        return {}
    try:
        resolved = store.resolve_for_vendor(vendor)
        return {
            "calling_settings": playback_settings(resolved),
            "calling_settings_source": resolved["source"],
            "calling_settings_version": resolved["version"],
        }
    except Exception:
        logger.exception("[hospital_flash] calling settings for push failed | vendor=%s", getattr(vendor, "vendor_id", None))
        return {}


def add_push_settings(payload, vendor):
    """notify_web_push hook (Hospital only): adds the settings when the payload stays small."""
    if not _is_hospital() or not isinstance(payload, dict) or "calling_settings" in payload:
        return payload
    fields = push_settings_fields(vendor)
    if not fields:
        return payload
    try:
        size = len(json.dumps({**payload, **fields}, default=str))
    except Exception:
        return payload
    if size <= MAX_PUSH_PAYLOAD_BYTES:
        payload.update(fields)
    return payload


@require_GET
def hospital_calling_settings(request):
    """GET api/hospital-calling-settings/?vendor_id=123456 → {vendor_id, source, version, calling_settings}."""
    if not _is_hospital():
        return JsonResponse({"error": "not_found"}, status=404)
    vendor_id = (request.GET.get("vendor_id") or "").strip()
    try:
        resolved = store.resolve_for_public_vendor_id(vendor_id)
    except Exception:
        logger.exception("[hospital_flash] calling settings read failed; using built-in settings")
        resolved = store.builtin_settings()
    resp = JsonResponse({
        "vendor_id": vendor_id if vendor_id.isdigit() else "",
        "source": resolved["source"],
        "version": resolved["version"],
        "calling_settings": playback_settings(resolved),
    })
    resp["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return resp
