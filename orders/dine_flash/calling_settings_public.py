"""
Dine Flash ONLY — public read of one outlet's effective Voice Calling Settings.

The customer page needs them before an announcement starts (plays per cycle, cycles,
time between cycles). Only playback values are returned: no company data, no
pronunciation text. Unknown outlets get the built-in settings (source "builtin"), and
the page then keeps today's announcement behaviour exactly.
"""
import logging

from django.conf import settings
from django.http import JsonResponse
from django.views.decorators.http import require_GET

from . import calling_settings as store

logger = logging.getLogger(__name__)

PUBLIC_FIELDS = (
    "voice_enabled",
    "voice_call_mode",
    "voice_repeat_count",
    "voice_interval_sec",
    "locked_repeat_enabled",
    "locked_repeat_interval_sec",
    "locked_repeat_max",
)


def _is_dine_flash() -> bool:
    return (getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "dine_flash"


def playback_settings(resolved: dict) -> dict:
    """The customer-visible part of resolved settings (never pronunciation text)."""
    return {k: resolved["settings"][k] for k in PUBLIC_FIELDS}


def audio_version_for(vendor, resolved: dict) -> str:
    """
    Voice URL `v`: changes only with what the recording says or sounds like
    (store.audio_version). "" when not configured (builtin), without a vendor, or on any
    failure: the page then keeps using calling_settings_version, as before.
    """
    if vendor is None or not resolved.get("version"):
        return ""
    try:
        from .restaurant_name_voice import spoken_text

        values = resolved["settings"]
        return store.audio_version(values, spoken_text(vendor, values))
    except Exception:
        logger.exception("[dine_flash] audio version failed | vendor=%s", getattr(vendor, "vendor_id", None))
        return ""


def push_settings_fields(vendor) -> dict:
    """
    Fields added to Dine Flash customer pushes and the check_status response, so the page
    has the outlet's playback settings the moment an update arrives (no fetch race):
        calling_settings (PUBLIC_FIELDS), calling_settings_source, calling_settings_version,
        calling_settings_audio_version
    The versions are the same values the public endpoint returns (voice URL `v` is the
    audio version, else the settings version). Outside
    Dine Flash, without a vendor, or on any failure: {} — the push / response goes out
    unchanged and the page falls back to its cache or the settings endpoint.
    """
    if vendor is None or not _is_dine_flash():
        return {}
    try:
        resolved = store.resolve_for_vendor(vendor)
        return {
            "calling_settings": playback_settings(resolved),
            "calling_settings_source": resolved["source"],
            "calling_settings_version": resolved["version"],
            "calling_settings_audio_version": audio_version_for(vendor, resolved),
        }
    except Exception:
        logger.exception("[dine_flash] calling settings for push failed | vendor=%s", getattr(vendor, "vendor_id", None))
        return {}


def _public_audio_version(vendor_id: str, resolved: dict) -> str:
    """audio_version_for the public vendor_id (its name is part of the announcement); "" on failure."""
    if not resolved.get("version"):
        return ""
    try:
        from vendors.models import Vendor

        vendor = Vendor.objects.filter(vendor_id=int(vendor_id)).only("pk", "vendor_id", "name", "alias_name").first()
    except Exception:
        logger.exception("[dine_flash] audio version vendor lookup failed")
        return ""
    return audio_version_for(vendor, resolved)


@require_GET
def dine_calling_settings(request):
    """GET api/dine-calling-settings/?vendor_id=123456 → {vendor_id, source, version, audio_version, calling_settings}."""
    if not _is_dine_flash():
        return JsonResponse({"error": "not_found"}, status=404)
    vendor_id = (request.GET.get("vendor_id") or "").strip()
    try:
        resolved = store.resolve_for_public_vendor_id(vendor_id)
    except Exception:
        logger.exception("[dine_flash] calling settings read failed; using built-in settings")
        resolved = store.builtin_settings()
    resp = JsonResponse({
        "vendor_id": vendor_id if vendor_id.isdigit() else "",
        "source": resolved["source"],
        "version": resolved["version"],
        "audio_version": _public_audio_version(vendor_id, resolved),
        "calling_settings": playback_settings(resolved),
    })
    resp["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return resp
