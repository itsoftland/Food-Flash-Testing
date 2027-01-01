"""
Dine Flash ONLY — Voice Calling Settings: validation, company/outlet inheritance, storage.

Layers, first match wins: outlet override row → company default row → BUILTIN_DEFAULTS.
Rows are complete copies (no per-field inheritance). Saving the company default never
touches outlet overrides; replacing them is the separate, confirmed `apply_to_all_outlets`.

`source` in a resolved result says which layer answered. "builtin" means nobody has saved
settings for that outlet, and callers keep today's announcement behaviour exactly.
"""
from __future__ import annotations

import hashlib
import json

from django.conf import settings
from django.db import transaction

from orders.models import CallingSettings

VOICE_ACCENTS = ("indian",)               # any other flavour (Food Flash, CMS …): Neerja only
DINE_FLASH_VOICE_ACCENTS = ("indian", "jenny")  # orders.dine_flash.voice_profiles.VOICES
JENNY_FLAVOURS = ("dine_flash", "dine_flash_buffet", "hospital_flash")  # have a Jenny pipeline
VOICE_CALL_MODES = ("continuous", "limited")

# field -> (min, max) for integers
INT_LIMITS = {
    "voice_repeat_count": (1, 10),
    "voice_interval_sec": (0, 10),        # the gap is recorded into the WAV (MAX_TAIL_MS = 10 s)
    "locked_repeat_interval_sec": (15, 300),
    "locked_repeat_max": (1, 30),
}
BOOL_FIELDS = ("voice_enabled", "announce_restaurant_name", "locked_repeat_enabled")
PRONUNCIATION_MAX = 120

BUILTIN_DEFAULTS = {
    "voice_enabled": True,
    "voice_accent": "indian",
    "announce_restaurant_name": False,
    "voice_pronunciation_text": "",
    "voice_call_mode": "continuous",
    "voice_repeat_count": 3,
    "voice_interval_sec": 1,
    "locked_repeat_enabled": True,
    "locked_repeat_interval_sec": 60,
    "locked_repeat_max": 10,
}
SETTING_FIELDS = tuple(BUILTIN_DEFAULTS)


class CallingSettingsError(ValueError):
    """Invalid values; `errors` maps field -> message."""

    def __init__(self, errors: dict):
        super().__init__("; ".join(f"{k}: {v}" for k, v in errors.items()))
        self.errors = errors


def _parse_bool(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    text = str(value).strip().lower()
    if text in {"1", "true", "yes", "on"}:
        return True
    if text in {"0", "false", "no", "off"}:
        return False
    raise ValueError("must be true or false")


def allowed_voice_accents() -> tuple:
    """
    Voices this deployment may save. The store is shared by Dine Flash, Buffet and Hospital
    Flash, which all have a Jenny pipeline (recorded clips, or Hospital's whole-sentence
    synthesis); every other flavour stays Neerja only.
    """
    project = str(getattr(settings, "PROJECT_NAME", "") or "").strip().lower()
    return DINE_FLASH_VOICE_ACCENTS if project in JENNY_FLAVOURS else VOICE_ACCENTS


def _clean_text(value) -> str:
    text = " ".join(str(value or "").split())
    return "".join(ch for ch in text if ch.isprintable())


def validate_settings(data, base: dict | None = None) -> dict:
    """
    Strict validation for saves: unknown values are rejected (never silently clamped).
    Fields missing from `data` keep their value from `base` (or the built-in default).
    """
    if not isinstance(data, dict):
        raise CallingSettingsError({"non_field": "settings must be an object"})
    out = dict(base or BUILTIN_DEFAULTS)
    errors = {}
    for field in BOOL_FIELDS:
        if field in data:
            try:
                out[field] = _parse_bool(data[field])
            except ValueError as exc:
                errors[field] = str(exc)
    for field, (lo, hi) in INT_LIMITS.items():
        if field in data:
            raw = data[field]
            try:
                if isinstance(raw, bool) or float(raw) != int(float(raw)):
                    raise ValueError
                num = int(float(raw))
            except (TypeError, ValueError):
                errors[field] = "must be a whole number"
                continue
            if not lo <= num <= hi:
                errors[field] = f"must be between {lo} and {hi}"
            else:
                out[field] = num
    if "voice_accent" in data:
        accent = str(data["voice_accent"] or "").strip().lower()
        allowed = allowed_voice_accents()
        if accent not in allowed:
            errors["voice_accent"] = (
                "only Indian Female (Neerja) is available" if allowed == VOICE_ACCENTS
                else f"must be one of: {', '.join(allowed)}"
            )
        else:
            out["voice_accent"] = accent
    if "voice_call_mode" in data:
        mode = str(data["voice_call_mode"] or "").strip().lower()
        if mode not in VOICE_CALL_MODES:
            errors["voice_call_mode"] = "must be continuous or limited"
        else:
            out["voice_call_mode"] = mode
    if "voice_pronunciation_text" in data:
        text = _clean_text(data["voice_pronunciation_text"])
        if len(text) > PRONUNCIATION_MAX:
            errors["voice_pronunciation_text"] = f"must be at most {PRONUNCIATION_MAX} characters"
        else:
            out["voice_pronunciation_text"] = text
    if errors:
        raise CallingSettingsError(errors)
    return out


def _row_values(row: CallingSettings) -> dict:
    return {field: getattr(row, field) for field in SETTING_FIELDS}


def settings_version(values: dict) -> str:
    """Short stable hash of the values: changes whenever any setting changes."""
    blob = json.dumps({k: values.get(k) for k in SETTING_FIELDS}, sort_keys=True)
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()[:10]


def audio_version(values: dict, spoken_name: str = "") -> str:
    """
    Short stable hash of only what the generated announcement WAV depends on (voice URL `v`):
    voice on/off and the gap always; the voice only while it speaks; the spoken restaurant
    name (pronunciation text, else the outlet's name) only while it is announced. Changing
    anything else (call mode, repeat counts, locked repeats) keeps the cached recordings.
    """
    voice_on = bool(values.get("voice_enabled"))
    parts = {"voice_enabled": voice_on, "voice_interval_sec": values.get("voice_interval_sec")}
    if voice_on:
        parts["voice_accent"] = values.get("voice_accent")
        if values.get("announce_restaurant_name"):
            parts["name"] = spoken_name or ""
    blob = json.dumps(parts, sort_keys=True)
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()[:10]


def _resolved(values: dict, source: str, row: CallingSettings | None = None) -> dict:
    return {
        "settings": dict(values),
        "source": source,
        "version": settings_version(values) if source != "builtin" else "",
        "updated_at": row.updated_at.isoformat() if row is not None and row.updated_at else "",
    }


def builtin_settings() -> dict:
    return _resolved(BUILTIN_DEFAULTS, "builtin")


def company_default(admin_outlet) -> dict:
    row = CallingSettings.objects.filter(admin_outlet=admin_outlet, vendor__isnull=True).first()
    if row is None:
        return builtin_settings()
    return _resolved(_row_values(row), "company", row)


def resolve_for_vendor(vendor) -> dict:
    """Effective settings of one outlet (a vendors.Vendor instance)."""
    rows = {
        r.scope_key: r
        for r in CallingSettings.objects.filter(admin_outlet_id=vendor.admin_outlet_id).filter(
            scope_key__in=("default", f"vendor:{vendor.pk}")
        )
    }
    override = rows.get(f"vendor:{vendor.pk}")
    if override is not None:
        return _resolved(_row_values(override), "outlet", override)
    default = rows.get("default")
    if default is not None:
        return _resolved(_row_values(default), "company", default)
    return builtin_settings()


def resolve_for_public_vendor_id(vendor_id) -> dict:
    """Effective settings for a public vendor_id (digits only); built-in when unknown."""
    from vendors.models import Vendor

    text = str(vendor_id or "").strip()
    if not text.isdigit() or len(text) > 12:
        return builtin_settings()
    vendor = Vendor.objects.filter(vendor_id=int(text)).only("pk", "admin_outlet_id").first()
    if vendor is None:
        return builtin_settings()
    return resolve_for_vendor(vendor)


def _check_vendor_owned(admin_outlet, vendor):
    if vendor.admin_outlet_id != admin_outlet.pk:
        raise PermissionError("outlet does not belong to this company")


def save_company_default(admin_outlet, data, user=None) -> dict:
    """Validate and save the company default. Outlet overrides are left untouched."""
    with transaction.atomic():
        row = (
            CallingSettings.objects.select_for_update()
            .filter(admin_outlet=admin_outlet, vendor__isnull=True)
            .first()
        )
        base = _row_values(row) if row is not None else BUILTIN_DEFAULTS
        values = validate_settings(data, base)
        row = row or CallingSettings(admin_outlet=admin_outlet, vendor=None)
        for field, value in values.items():
            setattr(row, field, value)
        row.updated_by = user if getattr(user, "pk", None) else None
        row.save()
    return _resolved(values, "company", row)


def save_outlet_override(admin_outlet, vendor, data, user=None) -> dict:
    """
    Validate and save one outlet's override. A new override starts as a copy of what the
    outlet currently uses (company default or built-in), then `data` is applied.
    """
    _check_vendor_owned(admin_outlet, vendor)
    with transaction.atomic():
        row = CallingSettings.objects.select_for_update().filter(
            admin_outlet=admin_outlet, scope_key=f"vendor:{vendor.pk}"
        ).first()
        base = _row_values(row) if row is not None else resolve_for_vendor(vendor)["settings"]
        values = validate_settings(data, base)
        row = row or CallingSettings(admin_outlet=admin_outlet, vendor=vendor)
        for field, value in values.items():
            setattr(row, field, value)
        row.updated_by = user if getattr(user, "pk", None) else None
        row.save()
    return _resolved(values, "outlet", row)


def clear_outlet_override(admin_outlet, vendor) -> bool:
    """Outlet goes back to the company default. Returns whether an override existed."""
    _check_vendor_owned(admin_outlet, vendor)
    deleted, _ = CallingSettings.objects.filter(admin_outlet=admin_outlet, scope_key=f"vendor:{vendor.pk}").delete()
    return bool(deleted)


def override_vendor_pks(admin_outlet) -> list[int]:
    return sorted(
        CallingSettings.objects.filter(admin_outlet=admin_outlet, vendor__isnull=False).values_list("vendor_id", flat=True)
    )


def apply_to_all_outlets(admin_outlet, data, user=None, expected_override_pks=None) -> dict:
    """
    Explicit, confirmed action: save `data` as the company default AND remove every outlet
    override, so all outlets use it. `expected_override_pks` is the list the user confirmed;
    if the overrides changed since (another admin saved one), nothing is changed.
    """
    with transaction.atomic():
        current = list(
            CallingSettings.objects.select_for_update()
            .filter(admin_outlet=admin_outlet, vendor__isnull=False)
            .values_list("vendor_id", flat=True)
        )
        if expected_override_pks is not None and sorted(int(x) for x in expected_override_pks) != sorted(current):
            raise CallingSettingsError({"confirm": "outlet overrides changed since confirmation; reload and retry"})
        result = save_company_default(admin_outlet, data, user)
        CallingSettings.objects.filter(admin_outlet=admin_outlet, vendor__isnull=False).delete()
    result["cleared_override_vendor_pks"] = sorted(current)
    return result
