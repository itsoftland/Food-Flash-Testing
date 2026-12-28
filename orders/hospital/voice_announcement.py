"""
Hospital Flash ONLY — server-made voice announcement WAV for patient alerts.

The patient page plays this file natively on its audio player, also while the page is hidden
or the screen is locked (where the browser's speech synthesis does not work). Unlike Dine
Flash / Buffet, Hospital wording comes from editable templates ({token}, {department}) and free
text department names, so it cannot be joined from recorded phrase clips: the server works out
the exact sentence the page itself would speak (`spoken_text`, a port of utils.js
buildHospitalFlashSpokenMessage — keep the two in step) and synthesizes the whole sentence with
the Dine Flash Neerja pipeline (orders.dine_flash.neerja_tts; Windows speech fallback), cached
on disk by a hash of the text. One call = lead-in silence, the bell, the sentence, then the
trailing gap; the page loops it for the calls of a cycle.

The endpoint reads the order itself (booking_id + booking_no + vendor_id must all match), so
it never speaks arbitrary text. Voice Calling Settings come from the shared CallingSettings
store (orders.dine_flash.calling_settings) in this deployment's own (Hospital) database. When
synthesis fails the endpoint answers 404 and the page falls back (bell while hidden, browser
speech on screen). It answers 404 outside the Hospital Flash flavour.

Voice Calling Settings "announce restaurant name" (shown as the hospital name): "called"
announcements start with the outlet's name or pronunciation text (the Dine Flash text rules,
orders.dine_flash.restaurant_name_voice.spoken_text) — "<Hospital>. Token 12. Please proceed …" —
synthesized together with the sentence, so the wording chosen in Configurations is never edited.
The cache key hashes the whole text, so renaming the outlet or changing the pronunciation simply
misses the cache. The name is optional: when that sentence cannot be made, the sentence without
the name plays. Off (the default) → exactly the sentence as before.

Privacy: the sentence (token and department name, never the patient name; plus the hospital
name when announced) is sent to Microsoft's online TTS service (Neerja) once per distinct
sentence, then stored on this server.

Voices (orders.dine_flash.voice_profiles): the outlet's saved voice speaks the sentence. Neerja
keeps the folder, key and Windows fallback above unchanged. Jenny sentences are cached separately
in MEDIA_ROOT/hospital_flash/voice_jenny/<vendor_id>/ with their own key, so locks, the failure
backoff and pruning never mix voices. Jenny has no offline fallback (Heera would put an Indian
voice in a US announcement): an uncached sentence that cannot be synthesized answers 404 and the
page falls back as above. A Jenny sentence is never served from Neerja's cache, nor the reverse.
"""
from __future__ import annotations

import hashlib
import io
import logging
import re
import threading
import time
import wave
from pathlib import Path

from django.conf import settings
from django.http import HttpResponse, JsonResponse
from django.views.decorators.http import require_GET

from orders.buffet import windows_speech_fallback
from orders.dine_flash import neerja_tts, voice_profiles

logger = logging.getLogger(__name__)

AUDIO_ROOT = Path(__file__).resolve().parent.parent / "static" / "orders" / "audio"
BELL_PATH = AUDIO_ROOT / "dine_flash" / "bell_loud.wav"

LEAD_IN_MS = 450          # phone speaker wake-up with the display off (as in Dine Flash)
AFTER_BELL_MS = 100
MAX_TAIL_MS = 10000
MAX_BOOKING_NO_LENGTH = 32
CACHE_MAX_AGE_S = 3 * 24 * 3600      # sentence clips are per token: old ones are pruned
PRUNE_EVERY_S = 3600
FAILURE_BACKOFF_S = 60               # failed synthesis: answer 404 at once for a while
TEXT_VERSION = "1"                   # bump when spoken_text() changes what a sentence sounds like

# Announcement kinds the page asks for (one per alert type / status).
ANNOUNCEMENT_KINDS = ("called", "waiting", "completed", "cancelled", "pre_announcement", "manager_message")
NAME_KINDS = ("called",)  # the only announcement kind that includes the hospital name

# utils.js HOSPITAL_TTS_STATUS_SUMMARY
STATUS_SUMMARY = "Your registration status has been updated. Please review the details on your mobile."
MANAGER_MESSAGE = "You have a new message from the hospital staff. Please check your mobile."

_lock = threading.Lock()
_key_locks: dict[str, threading.Lock] = {}
_failed_at: dict[str, float] = {}
_pruned_at: dict[str, float] = {}
_bell_cache: tuple | None = None


def is_hospital_project() -> bool:
    return str(getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "hospital_flash"


# ── Spoken text (port of orders/static/orders/js/utils.js) ──────────────────

def speech_value(value) -> str:
    """utils.js hospitalSpeechValue: "" for values that would produce broken speech."""
    if value is None:
        return ""
    text = str(value).strip()
    if not text:
        return ""
    if text.lower() in ("undefined", "null", "n/a") or text in ("-", "--"):
        return ""
    return text


def apply_placeholders(template, token: str, department: str) -> str:
    """utils.js applyHospitalAnnouncementPlaceholders."""
    if template is None:
        return ""
    text = str(template)
    text = re.sub(r"\{token\}", lambda _m: token or "", text, flags=re.IGNORECASE)
    text = re.sub(r"\{department\}", lambda _m: department or "", text, flags=re.IGNORECASE)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"\s+([.,!?])", r"\1", text)
    return text.strip()


def resolve_configured_template(templates, announcement_type: str, token: str, department: str):
    """utils.js resolveHospitalConfiguredTemplate: None when Default / missing config."""
    from vendors.hospital_announcement_templates import resolve_builtin_template

    if not isinstance(templates, dict) or not announcement_type:
        return None
    entry = templates.get(announcement_type)
    if not isinstance(entry, dict):
        return None
    selected = str(entry.get("selected") or "default").strip().lower()
    if not selected or selected == "default":
        return None
    if selected == "custom":
        template = str(entry.get("custom_text")).strip() if entry.get("custom_text") is not None else ""
        if not template:
            return None
    elif selected in ("template_a", "template_b"):
        template = resolve_builtin_template(announcement_type, selected)
        if not template:
            return None
    else:
        return None
    return apply_placeholders(template, token, department) or None


def spoken_text(kind: str, token, department, templates=None) -> str:
    """
    The sentence utils.js buildHospitalFlashSpokenMessage speaks for a single-department update
    (batch snapshots are never announced with a recording).
    """
    token = speech_value(token)
    department = speech_value(department)
    if kind == "manager_message":
        return MANAGER_MESSAGE
    if kind == "pre_announcement":
        configured = resolve_configured_template(templates, "pre_announcement", token, department)
        if configured:
            return configured
        if token and department:
            return (f"Token {token}. Your turn is approaching. "
                    f"Please be ready to proceed to the {department} department.")
        if token:
            return f"Token {token}. Your turn is approaching. Please be ready."
        if department:
            return f"Your turn is approaching. Please be ready to proceed to the {department} department."
        return "Your turn is approaching. Please review the details on your mobile."
    if kind not in ("waiting", "called", "completed", "cancelled"):
        raise ValueError(f"Unknown announcement kind: {kind}")

    configured = resolve_configured_template(templates, kind, token, department)
    if configured:
        return configured

    if kind == "waiting":
        if token and department:
            return (f"Token {token}. You are waiting for the {department} department. "
                    "We will notify you when your turn is near.")
        if token:
            return f"Token {token}. You are waiting in the queue. We will notify you when your turn is near."
        if department:
            return f"You are waiting for the {department} department. We will notify you when your turn is near."
        return STATUS_SUMMARY
    if kind == "called":
        if token and department:
            return (f"Token {token}. Please proceed to the {department} department. "
                    "Your token is now being called.")
        if token:
            return f"Token {token}. Your token is now being called. Please proceed."
        if department:
            return f"Please proceed to the {department} department. Your token is now being called."
        return STATUS_SUMMARY
    if kind == "completed":
        if token:
            return f"Token {token}. Your consultation is complete. Thank you."
        return "Your consultation is complete. Thank you."
    # cancelled
    if token:
        return (f"Token {token}. This visit has been cancelled. "
                "Please contact the hospital staff for assistance.")
    return "This visit has been cancelled. Please contact the hospital staff for assistance."


# ── Sentence clip cache ─────────────────────────────────────────────────────

def cache_root() -> Path:
    return Path(settings.MEDIA_ROOT) / "hospital_flash" / "voice"


def cache_root_for(voice: str = voice_profiles.DEFAULT_VOICE) -> Path:
    """Sentence cache of one voice; Neerja's is cache_root() itself."""
    if voice_profiles.check(voice) == voice_profiles.NEERJA:
        return cache_root()
    return cache_root().parent / voice_profiles.CLIP_DIR_NAMES[voice]


def clip_key(text: str, voice: str = voice_profiles.DEFAULT_VOICE) -> str:
    tts_voice, rate = voice_profiles.tts_params(voice)  # Neerja: neerja_tts.VOICE / RATE, as always
    blob = f"{TEXT_VERSION}|{neerja_tts.PIPELINE_VERSION}|{tts_voice}|{rate}|{text}"
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()[:24]


def clip_path(vendor_id, text: str, voice: str = voice_profiles.DEFAULT_VOICE) -> Path | None:
    vid = str(vendor_id or "").strip()
    if not vid.isdigit() or not text:
        return None
    return cache_root_for(voice) / vid / f"{clip_key(text, voice)}.wav"


def _key_lock(key: str) -> threading.Lock:
    with _lock:
        if len(_key_locks) > 256:
            for k in [k for k, lk in _key_locks.items() if not lk.locked()]:
                _key_locks.pop(k, None)
        return _key_locks.setdefault(key, threading.Lock())


def _synthesize(text: str, voice: str = voice_profiles.DEFAULT_VOICE):
    """
    Neerja first, then the Windows speech fallback; None when every engine failed (logged).
    Jenny: the online service only (no Windows voice matches it, and never Neerja).
    """
    if voice_profiles.check(voice) != voice_profiles.NEERJA:
        tts_voice, rate = voice_profiles.tts_params(voice)
        try:
            return neerja_tts.synthesize_clip(text, voice=tts_voice, rate=rate)
        except Exception as exc:
            logger.warning("[hospital_flash] voice %s synthesis failed | %s: %s", voice, type(exc).__name__, exc)
            return None
    try:
        return neerja_tts.synthesize_clip(text)
    except Exception as exc:
        logger.warning("[hospital_flash] voice Neerja synthesis failed | %s: %s", type(exc).__name__, exc)
    if not windows_speech_fallback.is_supported():
        return None
    try:
        samples = windows_speech_fallback.synthesize_clip(text)
        logger.info("[hospital_flash] voice clip made by the Windows speech fallback")
        return samples
    except Exception as exc:
        logger.warning("[hospital_flash] voice Windows speech fallback failed | %s", exc)
        return None


def _prune(directory: Path) -> None:
    key = str(directory)
    now = time.time()
    with _lock:
        if now - _pruned_at.get(key, 0) < PRUNE_EVERY_S:
            return
        _pruned_at[key] = now
    try:
        for old in directory.glob("*.wav"):
            try:
                if now - old.stat().st_mtime > CACHE_MAX_AGE_S:
                    old.unlink()
            except OSError:
                pass
    except OSError:
        pass


def ensure_clip(vendor_id, text: str, voice: str = voice_profiles.DEFAULT_VOICE) -> Path | None:
    """
    Path of the stored sentence clip, synthesizing it now when missing. Concurrent requests for
    the same sentence (preload + alert) wait for the first one instead of synthesizing twice.
    None when synthesis failed (then for FAILURE_BACKOFF_S without trying again).
    Each voice has its own file (path), so its own lock, failure backoff and pruning.
    """
    path = clip_path(vendor_id, text, voice)
    if path is None:
        return None
    if path.is_file():
        return path
    key = str(path)
    if time.time() - _failed_at.get(key, 0) < FAILURE_BACKOFF_S:
        return None
    lock = _key_lock(key)
    with lock:
        if path.is_file():
            return path
        if time.time() - _failed_at.get(key, 0) < FAILURE_BACKOFF_S:
            return None
        samples = None
        try:
            samples = _synthesize(text, voice)
            if samples is not None:
                neerja_tts.write_wav(path, samples)  # atomic: temp file + replace
        except Exception as exc:
            logger.warning("[hospital_flash] voice clip write failed | %s: %s", type(exc).__name__, exc)
            samples = None
        if samples is None or not path.is_file():
            with _lock:
                if len(_failed_at) > 512:
                    _failed_at.clear()
                _failed_at[key] = time.time()
            return None
        _failed_at.pop(key, None)
    _prune(path.parent)
    return path


def _read_wav(path: Path):
    with wave.open(str(path), "rb") as wf:
        return wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.readframes(wf.getnframes())


def _bell():
    global _bell_cache
    if _bell_cache is None and BELL_PATH.is_file():
        _bell_cache = _read_wav(BELL_PATH)
    return _bell_cache


def build_announcement_wav(sentence_clip, tail_ms: int = 0) -> bytes:
    """
    One call of the alert: lead-in silence, bell, sentence (None → bell only), trailing gap.
    Raises FileNotFoundError when the bell is missing, ValueError on a format mismatch.
    """
    bell = _bell()
    if bell is None:
        raise FileNotFoundError(str(BELL_PATH))
    channels, sample_width, rate = bell[:3]

    def silence(ms):
        return b"\x00" * (int(rate * ms / 1000.0) * channels * sample_width)

    chunks = [silence(LEAD_IN_MS), bell[3]]
    if sentence_clip is not None:
        if tuple(sentence_clip[:3]) != (channels, sample_width, rate):
            raise ValueError("sentence clip format differs from the bell")
        chunks += [silence(AFTER_BELL_MS), sentence_clip[3]]
    tail = max(0, min(MAX_TAIL_MS, int(tail_ms or 0)))
    if tail:
        chunks.append(silence(tail))

    buf = io.BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(channels)
        out.setsampwidth(sample_width)
        out.setframerate(rate)
        out.writeframes(b"".join(chunks))
    return buf.getvalue()


# ── Endpoint ────────────────────────────────────────────────────────────────

def _order_for(booking_id: str, booking_no: str, vendor_id: str):
    from vendors.models import Order

    return (
        Order.objects.select_related("utility", "vendor", "vendor__config")
        .filter(id=int(booking_id), vendor__vendor_id=int(vendor_id), table_booking_no=booking_no)
        .first()
    )


def with_hospital_name(sentence: str, name_text: str) -> str:
    """"<Hospital>. <sentence>" — name_text is restaurant_name_voice.spoken_text (ends with ".")."""
    return f"{name_text} {sentence}" if name_text and sentence else sentence


def _voice_options(vendor, tail_ms: int):
    """Voice Calling Settings → (tail_ms, voice_enabled, hospital name text or "")."""
    return _voice_settings(vendor, tail_ms)[:3]


def _voice_settings(vendor, tail_ms: int):
    """
    Voice Calling Settings → (tail_ms, voice_enabled, hospital name text or "", voice).
    Nothing saved → request's tail, voice on, no name, Neerja.
    """
    neerja = voice_profiles.DEFAULT_VOICE
    try:
        from orders.dine_flash import calling_settings
        from orders.dine_flash.restaurant_name_voice import spoken_text as name_text, wants_name

        resolved = calling_settings.resolve_for_vendor(vendor)
        if resolved["source"] == "builtin":
            return tail_ms, True, "", neerja
        values = resolved["settings"]
        name = name_text(vendor, values) if wants_name(values) else ""
        return int(values["voice_interval_sec"]) * 1000, bool(values["voice_enabled"]), name, voice_profiles.of_settings(values)
    except Exception:
        logger.exception("[hospital_flash] calling settings unavailable for voice | vendor_id=%s", getattr(vendor, "vendor_id", None))
        return tail_ms, True, "", neerja


def _wav_response(wav_bytes: bytes) -> HttpResponse:
    resp = HttpResponse(wav_bytes, content_type="audio/wav")
    resp["Content-Length"] = str(len(wav_bytes))
    # As in Dine Flash: some Android browsers reuse a cached clip for the same path and ignore
    # the query, which would speak another token. The page keeps its own in-memory copy.
    resp["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    resp["Pragma"] = "no-cache"
    resp["Expires"] = "0"
    return resp


@require_GET
def hospital_voice_audio(request):
    """
    GET api/hospital-voice-audio/?booking_id=12&booking_no=LAB-3&vendor_id=123456&kind=called
        [&tail_ms=900&v=…] → audio/wav.
    The order decides the token and department; the outlet's announcement templates the wording;
    its Voice Calling Settings the gap, voice on/off, the voice and the hospital name ("called" only). `v` only makes the page fetch a fresh copy.
    """
    if not is_hospital_project():
        return HttpResponse(status=404)

    booking_id = (request.GET.get("booking_id") or "").strip()
    booking_no = (request.GET.get("booking_no") or "").strip()
    vendor_id = (request.GET.get("vendor_id") or "").strip()
    kind = (request.GET.get("kind") or "").strip().lower()
    try:
        tail_ms = int(request.GET.get("tail_ms") or 0)
    except (TypeError, ValueError):
        return JsonResponse({"error": "invalid_tail_ms"}, status=400)
    if kind not in ANNOUNCEMENT_KINDS:
        return JsonResponse({"error": "invalid_kind"}, status=400)
    if not booking_id.isascii() or not booking_id.isdigit() or len(booking_id) > 12:
        return JsonResponse({"error": "invalid_booking_id"}, status=400)
    if not vendor_id.isascii() or not vendor_id.isdigit() or len(vendor_id) > 12:
        return JsonResponse({"error": "invalid_vendor_id"}, status=400)
    if not booking_no or len(booking_no) > MAX_BOOKING_NO_LENGTH:
        return JsonResponse({"error": "invalid_booking_no"}, status=400)

    try:
        order = _order_for(booking_id, booking_no, vendor_id)
    except Exception:
        logger.exception("[hospital_flash] voice order lookup failed | booking_id=%s", booking_id)
        order = None
    if order is None:
        return JsonResponse({"error": "not_found"}, status=404)

    vendor = order.vendor
    tail_ms, voice_enabled, name, voice = _voice_settings(vendor, tail_ms)
    sentence = None
    if voice_enabled:
        from vendors.hospital_announcement_templates import get_vendor_announcement_templates

        try:
            templates = get_vendor_announcement_templates(vendor)
        except Exception:
            templates = {}
        department = order.utility.display_name if order.utility else ""
        token = speech_value(order.table_booking_no) or speech_value(order.token_no)
        text = spoken_text(kind, token, department, templates)
        path = None
        if name and kind in NAME_KINDS:
            path = ensure_clip(vendor.vendor_id, with_hospital_name(text, name), voice)
            if path is None:  # the name is optional: fall back to the sentence without it
                logger.warning("[hospital_flash] hospital name announcement unavailable | booking_id=%s", booking_id)
        if path is None:
            path = ensure_clip(vendor.vendor_id, text, voice)
        if path is None:
            logger.warning("[hospital_flash] voice announcement unavailable | kind=%s voice=%s booking_id=%s", kind, voice, booking_id)
            return JsonResponse({"error": "voice_unavailable"}, status=404)
        try:
            sentence = _read_wav(path)
        except Exception:
            logger.warning("[hospital_flash] voice clip unreadable | %s", path, exc_info=True)
            return JsonResponse({"error": "voice_unavailable"}, status=404)
    try:
        wav_bytes = build_announcement_wav(sentence, tail_ms)
    except (FileNotFoundError, ValueError) as exc:
        logger.warning("[hospital_flash] voice announcement build failed | %s", exc)
        return JsonResponse({"error": "voice_unavailable"}, status=404)
    return _wav_response(wav_bytes)
