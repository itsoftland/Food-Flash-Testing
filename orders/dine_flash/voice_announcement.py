"""
Dine Flash ONLY — recorded voice announcement WAV for background booking alerts.

Adapted from the Food Flash recorded-voice alert (orders/views.py `_build_voice_wav_bytes`
/ `ready_voice_audio` in the Food Flash package): the server joins recorded clips into one
WAV — lead-in silence, the bell, the spoken announcement, then a trailing gap — and the
page loops that file natively on its background audio player (no speech synthesis while
the page is hidden).

The endpoint is stateless: it only turns a booking reference + announcement kind into
audio and never reads booking data. It answers 404 outside the Dine Flash flavour.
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

logger = logging.getLogger(__name__)

AUDIO_DIR = Path(__file__).resolve().parent.parent / "static" / "orders" / "audio" / "dine_flash"
VOICE_DIR = AUDIO_DIR / "voice"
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

_CLIP_CACHE: dict[str, tuple] = {}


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


def announcement_sequence(reference, kind) -> list:
    """Bell + spoken announcement, as clip names and ("silence", ms) gaps."""
    if kind not in ANNOUNCEMENT_KINDS:
        raise ValueError(f"Unknown announcement kind: {kind}")
    ref = booking_reference_to_clips(reference)
    attention = ["attention_please", ("silence", AFTER_ATTENTION_MS)]
    if kind == "table_ready":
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


def _clip_path(name: str) -> Path:
    return BELL_PATH if name == "__bell__" else VOICE_DIR / f"{name}.wav"


def _read_clip(name: str):
    cached = _CLIP_CACHE.get(name)
    if cached is not None:
        return cached
    path = _clip_path(name)
    if not path.is_file():
        return None
    with wave.open(str(path), "rb") as wf:
        entry = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.readframes(wf.getnframes()))
    _CLIP_CACHE[name] = entry
    return entry


def missing_clips(names=None) -> list[str]:
    names = REQUIRED_CLIPS if names is None else names
    return sorted({n for n in names if not isinstance(n, tuple) and not _clip_path(n).is_file()})


def build_announcement_wav(reference, kind, tail_ms: int = 0) -> bytes:
    """
    One call of the alert: lead-in silence, bell, announcement, trailing gap.
    The page loops this file natively, so every call repeats bell + announcement + gap.
    Raises MissingVoiceClips when any clip is absent (never plays a partial announcement).
    """
    sequence = announcement_sequence(reference, kind)
    clip_names = [item for item in sequence if not isinstance(item, tuple)]
    absent = missing_clips(clip_names)
    if absent:
        raise MissingVoiceClips(absent)

    bell = _read_clip("__bell__")
    params = bell[:3]
    channels, sample_width, rate = params

    def silence(ms):
        return b"\x00" * (int(rate * ms / 1000.0) * channels * sample_width)

    chunks = [silence(LEAD_IN_MS)]
    for item in sequence:
        if isinstance(item, tuple):
            chunks.append(silence(item[1]))
            continue
        clip = _read_clip(item)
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


@require_GET
def dine_voice_audio(request):
    """GET api/dine-voice-audio/?booking_no=VIP-3&kind=table_ready&tail_ms=900 → audio/wav."""
    if not is_dine_flash_project():
        return HttpResponse(status=404)

    reference = (request.GET.get("booking_no") or "").strip()
    kind = (request.GET.get("kind") or "").strip().lower()
    try:
        tail_ms = int(request.GET.get("tail_ms") or 0)
    except (TypeError, ValueError):
        return JsonResponse({"error": "invalid_tail_ms"}, status=400)

    if kind not in ANNOUNCEMENT_KINDS:
        return JsonResponse({"error": "invalid_kind"}, status=400)
    try:
        wav_bytes = build_announcement_wav(reference, kind, tail_ms)
    except UnsupportedBookingReference:
        return JsonResponse({"error": "unsupported_booking_reference"}, status=400)
    except MissingVoiceClips as exc:
        logger.warning("[dine_flash] voice announcement unavailable | kind=%s missing=%s", kind, exc.missing)
        return JsonResponse({"error": "voice_clips_missing", "missing": exc.missing}, status=404)

    resp = HttpResponse(wav_bytes, content_type="audio/wav")
    resp["Content-Length"] = str(len(wav_bytes))
    # Same as Food Flash: some Android browsers reuse a cached clip for the same path and
    # ignore the query, which would speak another booking. The page keeps its own copy.
    resp["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    resp["Pragma"] = "no-cache"
    resp["Expires"] = "0"
    return resp
