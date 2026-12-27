"""
Company Admin page + API for Dine Flash Buffet Voice Calling Settings.

The Buffet counterpart of company/calling_settings_views.py (same API contract, so the page
script is the same), backed by the shared CallingSettings store
(orders.dine_flash.calling_settings) in the Buffet deployment's own database. Only the Dine
Flash Buffet flavour serves these (404 elsewhere). A company admin (a user with an
AdminOutlet) sees and changes only its own company default and its own outlets.
Saving the company default never overwrites outlet overrides; replacing them is the
separate `apply_all` action, which must carry the confirmed list of overrides.

Voices: Neerja (the default) and Jenny. Jenny is offered — and a Jenny save accepted — only
when this server has every clip a Buffet Jenny announcement uses: the six Buffet Jenny phrases
(including the restaurant-name join) and the shared Dine Flash Jenny clips.
"""

import logging

from django.conf import settings
from django.contrib.auth.decorators import login_required
from django.http import Http404
from django.shortcuts import render
from django.views.decorators.cache import never_cache
from rest_framework import status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from orders.dine_flash import calling_settings as store
from orders.dine_flash import voice_profiles
from vendors.models import Vendor

logger = logging.getLogger(__name__)

VOICE_OPTIONS = [
    {"value": voice_profiles.NEERJA, "label": "Indian Female (Neerja)"},
    {"value": voice_profiles.JENNY, "label": "US Female (Jenny)"},
]


def _is_buffet() -> bool:
    return (getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "dine_flash_buffet"


def _admin_outlet(user):
    return getattr(user, "admin_outlet", None)


def _on_settings_saved(vendors):
    """Prepare restaurant-name audio for outlets whose effective settings changed."""
    try:
        from orders.buffet import restaurant_name_voice

        restaurant_name_voice.prepare_for_vendors(vendors)
    except Exception:
        logger.exception("[dine_flash_buffet] calling settings: name audio preparation failed")


def _voice_available(voice) -> bool:
    if voice == voice_profiles.NEERJA:
        return True
    from orders.buffet import voice_announcement

    return not voice_announcement.missing_clips((*voice_announcement.REQUIRED_CLIPS, voice_announcement.NAME_JOIN_CLIP), voice=voice)


def _voice_options():
    return [op for op in VOICE_OPTIONS if _voice_available(op["value"])]


@login_required
def buffet_calling_settings_page(request):
    if not _is_buffet():
        raise Http404
    return render(request, "company/dine_flash_buffet/calling_settings.html")


def _outlet_rows(admin_outlet):
    vendors = list(Vendor.objects.filter(admin_outlet=admin_outlet).order_by("id"))
    overrides = set(store.override_vendor_pks(admin_outlet))
    rows = []
    for vendor in vendors:
        rows.append({
            "id": vendor.pk,
            "vendor_id": vendor.vendor_id,
            "name": vendor.name,
            "alias_name": vendor.alias_name or vendor.name,
            "location": vendor.location or "",
            "has_override": vendor.pk in overrides,
            "effective": store.resolve_for_vendor(vendor),
        })
    return rows


def _company_payload(admin_outlet):
    return {
        "company_default": store.company_default(admin_outlet),
        "outlets": _outlet_rows(admin_outlet),
        "voice_options": _voice_options(),
        "limits": {field: {"min": lo, "max": hi} for field, (lo, hi) in store.INT_LIMITS.items()},
        "pronunciation_max": store.PRONUNCIATION_MAX,
    }


def _bad_request(exc: store.CallingSettingsError):
    return Response({"error": "Please correct the highlighted values.", "errors": exc.errors}, status=status.HTTP_400_BAD_REQUEST)


@never_cache
@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def buffet_calling_settings_api(request):
    if not _is_buffet():
        return Response({"error": "Calling Settings are only available in Dine Flash Buffet."}, status=status.HTTP_404_NOT_FOUND)
    admin_outlet = _admin_outlet(request.user)
    if admin_outlet is None:
        return Response({"error": "Admin outlet not found for this user."}, status=status.HTTP_403_FORBIDDEN)

    if request.method == "GET":
        return Response(_company_payload(admin_outlet), status=status.HTTP_200_OK)

    data = request.data if isinstance(request.data, dict) else {}
    action = str(data.get("action") or "").strip()
    values = data.get("settings", {})
    if isinstance(values, dict) and action in {"save_company", "save_outlet", "apply_all"}:
        accent = str(values.get("voice_accent") or "").strip().lower()
        if accent in voice_profiles.VOICES and not _voice_available(accent):
            return _bad_request(store.CallingSettingsError(
                {"voice_accent": "this voice's recordings are not installed on this server"}
            ))

    vendor = None
    if action in {"save_outlet", "clear_outlet"}:
        try:
            vendor = Vendor.objects.get(pk=int(data.get("vendor")), admin_outlet=admin_outlet)
        except (TypeError, ValueError, Vendor.DoesNotExist):
            # Same answer for "not yours" and "does not exist".
            return Response({"error": "Selected outlet not found."}, status=status.HTTP_404_NOT_FOUND)

    try:
        if action == "save_company":
            result = store.save_company_default(admin_outlet, values, request.user)
            message = "Company default saved. Outlets with their own settings are unchanged."
            overridden = set(store.override_vendor_pks(admin_outlet))
            changed = [v for v in Vendor.objects.filter(admin_outlet=admin_outlet) if v.pk not in overridden]
        elif action == "save_outlet":
            result = store.save_outlet_override(admin_outlet, vendor, values, request.user)
            message = f"Settings saved for {vendor.alias_name or vendor.name}."
            changed = [vendor]
        elif action == "clear_outlet":
            store.clear_outlet_override(admin_outlet, vendor)
            result = store.resolve_for_vendor(vendor)
            message = f"{vendor.alias_name or vendor.name} now uses the company default."
            changed = [vendor]
        elif action == "apply_all":
            if data.get("confirm") is not True:
                return Response({"error": "Applying to all outlets must be confirmed."}, status=status.HTTP_400_BAD_REQUEST)
            expected = data.get("expected_override_vendors")
            if not isinstance(expected, list):
                return Response({"error": "Confirmed outlet list is missing."}, status=status.HTTP_400_BAD_REQUEST)
            try:
                expected = [int(x) for x in expected]
            except (TypeError, ValueError):
                return Response({"error": "Confirmed outlet list is invalid."}, status=status.HTTP_400_BAD_REQUEST)
            result = store.apply_to_all_outlets(admin_outlet, values, request.user, expected_override_pks=expected)
            cleared = len(result.get("cleared_override_vendor_pks", []))
            message = f"Settings applied to all outlets ({cleared} outlet override(s) removed)."
            changed = list(Vendor.objects.filter(admin_outlet=admin_outlet))
        else:
            return Response({"error": "Unknown action."}, status=status.HTTP_400_BAD_REQUEST)
    except store.CallingSettingsError as exc:
        return _bad_request(exc)

    _on_settings_saved(changed)
    payload = _company_payload(admin_outlet)
    payload.update({"status": True, "message": message, "result": result})
    return Response(payload, status=status.HTTP_200_OK)
