"""
Dine Flash ONLY — recorded voice announcement WAV for background booking alerts.

Adapted from the Food Flash recorded-voice alert (orders/views.py `_build_voice_wav_bytes`
/ `ready_voice_audio` in the Food Flash package): the server joins recorded clips into one
WAV — lead-in silence, the bell, the spoken announcement, then a trailing gap — and the
page loops that file natively on its background audio player (no speech synthesis while
the page is hidden).

The endpoint is stateless: it only turns a booking reference + announcement kind into
audio and never reads booking data. It answers 404 outside the Dine Flash flavour.

Each voice (orders.dine_flash.voice_profiles) has its own clip folder: Neerja voice/,
Jenny voice_jenny/. The outlet's saved voice picks the folder; only the bell is shared.
A clip missing from that voice's folder is reported (404) — never borrowed from another voice.
"""
from __future__ import annotations

import io
import logging
import re
import wave
from pathlib import Path

from django.conf import settings
from django.http import HttpResponse, JsonResponse
from django.views.decorators.http import require_GET

from . import voice_profiles

logger = logging.getLogger(__name__)

AUDIO_DIR = Path(__file__).resolve().parent.parent / "static" / "orders" / "audio" / "dine_flash"
VOICE_DIR = AUDIO_DIR / "voice"                                                  # Neerja
JENNY_VOICE_DIR = AUDIO_DIR / voice_profiles.CLIP_DIR_NAMES[voice_profiles.JENNY]
BELL_PATH = AUDIO_DIR / "bell_loud.wav"

LEAD_IN_MS = 450          # phone speaker wake-up with the display off (as in Food Flash)
AFTER_BELL_MS = 100
AFTER_ATTENTION_MS = 250
MAX_TAIL_MS = 10000
MAX_REFERENCE_LENGTH = 20

# Announcement kinds → clip sequence around the spoken booking reference.
#   table_ready      "Attention please. Booking <ref>, your table is ready."
#   manager_message  "Attention please. You have a new message from the restaurant regarding booking <ref>."
#   cancelled        "Attention please. Booking <ref> has been cancelled."
#   closed           "Attention please. Booking <ref> is now closed."
#   occupied         "Attention please. Booking <ref>, enjoy your meal."
ANNOUNCEMENT_KINDS = ("table_ready", "manager_message", "cancelled", "closed", "occupied")

PHRASE_CLIPS = (
    "attention_please",
    "booking",
    "your_table_is_ready",
    "new_message_regarding_booking",
    "has_been_cancelled",
    "is_now_closed",
    "enjoy_your_meal",
)
NUMBER_CLIPS = tuple(str(n) for n in range(21)) + tuple(str(n) for n in range(30, 100, 10)) + ("hundred", "thousand")
LETTER_CLIPS = tuple(f"letter_{chr(c)}" for c in range(ord("a"), ord("z") + 1))
REQUIRED_CLIPS = PHRASE_CLIPS + NUMBER_CLIPS + LETTER_CLIPS

# Optional (Voice Calling Settings "announce restaurant name"): never required, so a
# missing clip or name only drops the name — the announcement above still plays.
NAME_JOIN_CLIP = "your_table_is_ready_at"   # "your table is ready at" (pitch stays up)
RESTAURANT_NAME = "__restaurant_name__"     # the outlet's generated name clip
NAME_KIND = "table_ready"  # the only announcement kind that includes the name
BEFORE_NAME_MS = 60

_CLIP_CACHE: dict[tuple[str, str], tuple] = {}   # (voice, clip name) -> clip


class UnsupportedBookingReference(ValueError):
    """The booking reference holds characters that cannot be spoken safely."""


class MissingVoiceClips(RuntimeError):
    def __init__(self, missing):
        self.missing = sorted(set(missing))
        super().__init__(f"Missing Dine Flash voice clips: {', '.join(self.missing)}")


def is_dine_flash_project() -> bool:
    return str(getattr(settings, "PROJECT_NAME", "") or "").strip().lower() == "dine_flash"


def number_to_clips(digits: str) -> list[str]:
    """
    Spoken clips for one run of ASCII digits (Food Flash `_number_to_voice_clips` rules):
    0–9999 read as a number ("105" → one hundred five). Leading zeros or longer runs are
    read digit by digit so nothing in the reference is dropped.
    """
    if not digits or not digits.isascii() or not digits.isdigit():
        raise UnsupportedBookingReference(digits)
    if (len(digits) > 1 and digits.startswith("0")) or int(digits) > 9999:
        return list(digits)
    num = int(digits)
    if num == 0:
        return ["0"]
    clips: list[str] = []
    thousands, rem = divmod(num, 1000)
    if thousands:
        clips.extend([str(thousands), "thousand"])
    hundreds, rem = divmod(rem, 100)
    if hundreds:
        clips.extend([str(hundreds), "hundred"])
    if rem >= 20:
        tens, ones = divmod(rem, 10)
        clips.append(str(tens * 10))
        if ones:
            clips.append(str(ones))
    elif rem > 0:
        clips.append(str(rem))
    return clips


_REFERENCE_PARTS = re.compile(r"[A-Za-z]+|[0-9]+|.", re.DOTALL)


def booking_reference_to_clips(reference) -> list[str]:
    """
    "VIP-3" → V I P three; "AB-105" → A B one hundred five; "T-24" → T twenty-four.
    Letters are spelled (case-insensitive), digit runs become numbers, hyphens are ignored.
    Any other character raises UnsupportedBookingReference instead of being dropped.
    """
    text = str(reference or "").strip()
    if not text or len(text) > MAX_REFERENCE_LENGTH:
        raise UnsupportedBookingReference(text)
    clips: list[str] = []
    for part in _REFERENCE_PARTS.findall(text):
        if part == "-":
            continue
        if part.isascii() and part.isalpha():
            clips.extend(f"letter_{ch.lower()}" for ch in part)
        elif part.isascii() and part.isdigit():
            clips.extend(number_to_clips(part))
        else:
            raise UnsupportedBookingReference(text)
    if not clips:
        raise UnsupportedBookingReference(text)
    return clips


def announcement_sequence(reference, kind, with_restaurant_name: bool = False) -> list:
    """
    Bell + spoken announcement, as clip names and ("silence", ms) gaps.
    `with_restaurant_name` (table_ready only): "…your table is ready at <Restaurant>.",
    where RESTAURANT_NAME stands for the outlet's generated name clip.
    """
    if kind not in ANNOUNCEMENT_KINDS:
        raise ValueError(f"Unknown announcement kind: {kind}")
    ref = booking_reference_to_clips(reference)
    attention = ["attention_please", ("silence", AFTER_ATTENTION_MS)]
    if kind == "table_ready" and with_restaurant_name:
        spoken = attention + ["booking", *ref, NAME_JOIN_CLIP, ("silence", BEFORE_NAME_MS), RESTAURANT_NAME]
    elif kind == "table_ready":
        spoken = attention + ["booking", *ref, "your_table_is_ready"]
    elif kind == "manager_message":
        spoken = attention + ["new_message_regarding_booking", *ref]
    elif kind == "cancelled":
        spoken = attention + ["booking", *ref, "has_been_cancelled"]
    elif kind == "occupied":
        spoken = attention + ["booking", *ref, "enjoy_your_meal"]
    else:
        spoken = attention + ["booking", *ref, "is_now_closed"]
    return ["__bell__", ("silence", AFTER_BELL_MS), *spoken]


def voice_dir(voice: str = voice_profiles.DEFAULT_VOICE) -> Path:
    """Recorded clips of one voice (read at call time, so tests can point it elsewhere)."""
    return VOICE_DIR if voice_profiles.check(voice) == voice_profiles.NEERJA else JENNY_VOICE_DIR


def _clip_path(name: str, voice: str = voice_profiles.DEFAULT_VOICE) -> Path:
    return BELL_PATH if name == "__bell__" else voice_dir(voice) / f"{name}.wav"


def _read_clip(name: str, voice: str = voice_profiles.DEFAULT_VOICE):
    key = (voice_profiles.DEFAULT_VOICE if name == "__bell__" else voice, name)  # the bell has no voice
    cached = _CLIP_CACHE.get(key)
    if cached is not None:
        return cached
    path = _clip_path(name, voice)
    if not path.is_file():
        return None
    with wave.open(str(path), "rb") as wf:
        entry = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.readframes(wf.getnframes()))
    _CLIP_CACHE[key] = entry
    return entry


def missing_clips(names=None, voice: str = voice_profiles.DEFAULT_VOICE) -> list[str]:
    names = REQUIRED_CLIPS if names is None else names
    return sorted({n for n in names if not isinstance(n, tuple) and not _clip_path(n, voice).is_file()})


def _name_usable(restaurant_name_clip, params, voice: str = voice_profiles.DEFAULT_VOICE) -> bool:
    """The generated name and its joining phrase exist and match the bell's format."""
    if not restaurant_name_clip or restaurant_name_clip[:3] != params or not restaurant_name_clip[3]:
        return False
    join = _read_clip(NAME_JOIN_CLIP, voice)
    return bool(join) and join[:3] == params


def build_announcement_wav(
    reference,
    kind,
    tail_ms: int = 0,
    *,
    voice_enabled: bool = True,
    restaurant_name_clip=None,
    voice: str = voice_profiles.DEFAULT_VOICE,
) -> bytes:
    """
    One call of the alert: lead-in silence, bell, announcement, trailing gap.
    The page loops this file natively, so every call repeats bell + announcement + gap.
    Raises MissingVoiceClips when any required clip is absent (never a partial announcement).

    voice_enabled=False → lead-in, bell, gap only (Voice Calling Settings: voice off).
    restaurant_name_clip  → (channels, width, rate, frames) of the outlet's name; used for
    table_ready when it and the joining phrase match the bell, otherwise silently left out.
    It must be a clip of `voice`: every spoken clip comes from that voice's folder only.
    """
    voice_profiles.check(voice)
    sequence = announcement_sequence(reference, kind)  # validates kind and reference

    bell = _read_clip("__bell__")
    if bell is None:
        raise MissingVoiceClips(["__bell__"])
    params = bell[:3]
    channels, sample_width, rate = params

    if not voice_enabled:
        sequence = ["__bell__"]
    elif kind == "table_ready" and _name_usable(restaurant_name_clip, params, voice):
        sequence = announcement_sequence(reference, kind, with_restaurant_name=True)

    clip_names = [item for item in sequence if not isinstance(item, tuple) and item != RESTAURANT_NAME]
    absent = missing_clips(clip_names, voice)
    if absent:
        raise MissingVoiceClips(absent)

    def silence(ms):
        return b"\x00" * (int(rate * ms / 1000.0) * channels * sample_width)

    chunks = [silence(LEAD_IN_MS)]
    for item in sequence:
        if isinstance(item, tuple):
            chunks.append(silence(item[1]))
            continue
        if item == RESTAURANT_NAME:
            chunks.append(restaurant_name_clip[3])
            continue
        clip = _read_clip(item, voice)
        if clip[:3] != params:
            # Mixed formats would play as noise: refuse rather than skip a word.
            raise MissingVoiceClips([f"{item} (format {clip[0]}ch/{clip[1] * 8}bit/{clip[2]}Hz)"])
        chunks.append(clip[3])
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


def _outlet_voice_options(vendor_id: str, tail_ms: int, kind: str):
    """Voice Calling Settings of the outlet → (tail_ms, voice_enabled, restaurant_name_clip)."""
    return _outlet_voice_settings(vendor_id, tail_ms, kind)[:3]


def _outlet_voice_settings(vendor_id: str, tail_ms: int, kind: str):
    """
    Voice Calling Settings of the outlet → (tail_ms, voice_enabled, restaurant_name_clip, voice).
    No vendor_id, an unknown outlet, or no saved settings → the request's tail_ms, voice on,
    no name, Neerja: exactly the announcement played before Voice Calling Settings existed.
    The name clip is always one of the returned voice (restaurant_name_voice keeps them apart).
    """
    neerja = voice_profiles.DEFAULT_VOICE
    if not vendor_id:
        return tail_ms, True, None, neerja
    try:
        from vendors.models import Vendor

        from . import calling_settings, restaurant_name_voice

        vendor = Vendor.objects.filter(vendor_id=int(vendor_id)).only("pk", "vendor_id", "name", "alias_name", "admin_outlet_id").first()
        if vendor is None:
            return tail_ms, True, None, neerja
        resolved = calling_settings.resolve_for_vendor(vendor)
        if resolved["source"] == "builtin":
            return tail_ms, True, None, neerja
        values = resolved["settings"]
        voice = voice_profiles.of_settings(values)
        name_clip = None
        if kind == NAME_KIND:  # only this announcement speaks the name: other kinds never generate it or wait for it
            try:
                name_clip = restaurant_name_voice.ensure_clip(vendor, values)  # synthesizes once if missing
            except Exception:
                logger.exception("[dine_flash] restaurant name audio unavailable | vendor_id=%s", vendor_id)
                name_clip = None  # the name is optional: the saved gap and voice on/off still apply
        return int(values["voice_interval_sec"]) * 1000, bool(values["voice_enabled"]), name_clip, voice
    except Exception:
        logger.exception("[dine_flash] calling settings unavailable for voice | vendor_id=%s", vendor_id)
        return tail_ms, True, None, neerja


@require_GET
def dine_voice_audio(request):
    """
    GET api/dine-voice-audio/?booking_no=VIP-3&kind=table_ready&tail_ms=900[&vendor_id=…&v=…] → audio/wav.
    With vendor_id, the outlet's Voice Calling Settings decide the gap, voice on/off, the voice
    and the restaurant name; `v` (settings version) only makes the page fetch a fresh copy.
    """
    if not is_dine_flash_project():
        return HttpResponse(status=404)

    reference = (request.GET.get("booking_no") or "").strip()
    kind = (request.GET.get("kind") or "").strip().lower()
    vendor_id = (request.GET.get("vendor_id") or "").strip()
    try:
        tail_ms = int(request.GET.get("tail_ms") or 0)
    except (TypeError, ValueError):
        return JsonResponse({"error": "invalid_tail_ms"}, status=400)
    if vendor_id and (not vendor_id.isascii() or not vendor_id.isdigit() or len(vendor_id) > 12):
        return JsonResponse({"error": "invalid_vendor_id"}, status=400)

    if kind not in ANNOUNCEMENT_KINDS:
        return JsonResponse({"error": "invalid_kind"}, status=400)
    tail_ms, voice_enabled, name_clip, voice = _outlet_voice_settings(vendor_id, tail_ms, kind)
    try:
        wav_bytes = build_announcement_wav(
            reference, kind, tail_ms, voice_enabled=voice_enabled, restaurant_name_clip=name_clip, voice=voice
        )
    except UnsupportedBookingReference:
        return JsonResponse({"error": "unsupported_booking_reference"}, status=400)
    except MissingVoiceClips as exc:
        logger.warning("[dine_flash] voice announcement unavailable | kind=%s voice=%s missing=%s", kind, voice, exc.missing)
        return JsonResponse({"error": "voice_clips_missing", "missing": exc.missing}, status=404)

    resp = HttpResponse(wav_bytes, content_type="audio/wav")
    resp["Content-Length"] = str(len(wav_bytes))
    # Same as Food Flash: some Android browsers reuse a cached clip for the same path and
    # ignore the query, which would speak another booking. The page keeps its own copy.
    resp["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    resp["Pragma"] = "no-cache"
    resp["Expires"] = "0"
    return resp
