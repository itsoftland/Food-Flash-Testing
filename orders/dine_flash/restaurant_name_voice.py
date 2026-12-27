"""
Dine Flash ONLY — spoken restaurant name for "…your table is ready at <Restaurant>."

The name is synthesized with the Neerja voice (neerja_tts) and cached per outlet in
MEDIA_ROOT/dine_flash/voice_names/<vendor_id>/<key>.wav. The key hashes the spoken text,
voice, rate and pipeline version, so renaming the outlet or changing the pronunciation
text simply misses the cache and produces a new file; older files of that outlet are
removed after a successful write.

A missing clip is synthesized when the announcement is requested (`ensure_clip`): Neerja
first, then the Windows speech fallback (orders.buffet.windows_speech_fallback: one Heera
PowerShell call), each with its own timeout. One synthesis per outlet at a time; a failure is
logged and the announcement plays without the name. Saving the settings still pre-generates in
the background (`prepare_for_vendors`). `cached_clip` never synthesizes in the caller.
Privacy: the spoken text (outlet name or pronunciation text) is sent to Microsoft's online TTS
service (Neerja) or spoken by the server's own Windows voice.

Voices (orders.dine_flash.voice_profiles): the outlet's saved voice speaks its name. Neerja keeps
the folder, key and Windows fallback above unchanged. Jenny is cached separately in
MEDIA_ROOT/dine_flash/voice_names_jenny/<vendor_id>/ with its own key and lock, so writing (and
cleaning up after) one voice's name never touches the other's. Jenny has no Windows fallback:
when the online service fails, the announcement plays without the name.
"""
from __future__ import annotations

import hashlib
import logging
import threading
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from django.conf import settings

from orders.buffet import windows_speech_fallback  # flavour-agnostic: needs only neerja_tts

from . import neerja_tts, voice_profiles

logger = logging.getLogger(__name__)

MAX_TEXT = 120

_executor: ThreadPoolExecutor | None = None
_lock = threading.Lock()
_vendor_locks: dict[str, threading.Lock] = {}
_clip_cache: dict[str, tuple] = {}


def cache_root() -> Path:
    return Path(settings.MEDIA_ROOT) / "dine_flash" / "voice_names"


def cache_root_for(voice: str = voice_profiles.DEFAULT_VOICE) -> Path:
    """Name cache of one voice; Neerja's is cache_root() itself."""
    if voice_profiles.check(voice) == voice_profiles.NEERJA:
        return cache_root()
    return cache_root().parent / voice_profiles.NAME_CACHE_DIR_NAMES[voice]


def _vendor_key(vendor_id) -> str:
    text = str(vendor_id or "").strip()
    return text if text.isdigit() else ""


def spoken_text(vendor, values: dict) -> str:
    """Pronunciation text if set, else the outlet's display name ("" if neither)."""
    text = values.get("voice_pronunciation_text") or getattr(vendor, "alias_name", "") or getattr(vendor, "name", "")
    text = " ".join(str(text or "").split())
    text = "".join(ch for ch in text if ch.isprintable())[:MAX_TEXT].strip(" .,;:")
    return f"{text}." if text else ""


def clip_key(text: str, voice: str = voice_profiles.DEFAULT_VOICE) -> str:
    tts_voice, rate = voice_profiles.tts_params(voice)  # Neerja: neerja_tts.VOICE / RATE, as always
    blob = "|".join((neerja_tts.PIPELINE_VERSION, tts_voice, rate, text))
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()[:16]


def clip_path(vendor_id, text: str, voice: str = voice_profiles.DEFAULT_VOICE) -> Path | None:
    vid = _vendor_key(vendor_id)
    if not vid or not text:
        return None
    return cache_root_for(voice) / vid / f"{clip_key(text, voice)}.wav"


def wants_name(values: dict) -> bool:
    return bool(values.get("voice_enabled")) and bool(values.get("announce_restaurant_name"))


def _read(path: Path):
    key = str(path)
    cached = _clip_cache.get(key)
    if cached is not None:
        return cached
    with wave.open(key, "rb") as wf:
        entry = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.readframes(wf.getnframes()))
    with _lock:
        if len(_clip_cache) > 64:
            _clip_cache.clear()
        _clip_cache[key] = entry
    return entry


def cached_clip(vendor, values: dict):
    """
    (channels, sample_width, rate, frames) of the outlet's name, or None.
    Never synthesizes: a miss queues background generation and returns None.
    """
    if vendor is None or not wants_name(values):
        return None
    voice = voice_profiles.of_settings(values)
    text = spoken_text(vendor, values)
    path = clip_path(vendor.vendor_id, text, voice)
    if path is None:
        return None
    try:
        if path.is_file():
            return _read(path)
    except Exception:
        logger.warning("[dine_flash] restaurant name clip unreadable | vendor=%s", vendor.vendor_id, exc_info=True)
        return None
    schedule(vendor.vendor_id, text, voice)
    return None


def _get_executor() -> ThreadPoolExecutor:
    global _executor
    with _lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="dine-name-tts")
        return _executor


def _vendor_lock(vid: str, voice: str = voice_profiles.DEFAULT_VOICE) -> threading.Lock:
    key = vid if voice == voice_profiles.NEERJA else f"{voice}:{vid}"
    with _lock:
        return _vendor_locks.setdefault(key, threading.Lock())


def _synthesize(text: str, voice: str = voice_profiles.DEFAULT_VOICE):
    """
    Neerja first, then the Windows speech fallback (Food Flash's Heera path), each with
    its own fixed timeout. int16 samples at 22050 Hz mono, or None when every engine failed
    (each failure is logged). Jenny: the online service only (no Windows voice matches it).
    """
    if voice_profiles.check(voice) != voice_profiles.NEERJA:
        tts_voice, rate = voice_profiles.tts_params(voice)
        try:
            return neerja_tts.synthesize_clip(text, voice=tts_voice, rate=rate)
        except Exception as exc:
            logger.warning("[dine_flash] restaurant name %s synthesis failed | %s: %s", voice, type(exc).__name__, exc)
            return None
    try:
        return neerja_tts.synthesize_clip(text)
    except Exception as exc:
        logger.warning("[dine_flash] restaurant name Neerja synthesis failed | %s: %s", type(exc).__name__, exc)
    if not windows_speech_fallback.is_supported():
        return None
    try:
        samples = windows_speech_fallback.synthesize_clip(text)
        logger.info("[dine_flash] restaurant name clip made by the Windows speech fallback")
        return samples
    except Exception as exc:
        logger.warning("[dine_flash] restaurant name Windows speech fallback failed | %s", exc)
        return None


def generate(vendor_id, text: str, voice: str = voice_profiles.DEFAULT_VOICE) -> bool:
    """
    Make and store the clip for (vendor, text, voice); True when the file exists afterwards.
    The Buffet page asks for every announcement kind of an order at once, so concurrent requests
    for one outlet are normal: the first synthesizes, the others wait for it and use its file
    (or, if it failed, play without the name instead of each trying again).
    """
    vid = _vendor_key(vendor_id)
    path = clip_path(vid, text, voice)
    if path is None:
        return False
    lock = _vendor_lock(vid, voice)
    if not lock.acquire(blocking=False):
        with lock:
            return path.is_file()
    try:
        if path.is_file():
            return True
        try:
            samples = _synthesize(text, voice)
            if samples is None:
                return False
            neerja_tts.write_wav(path, samples)  # atomic: temp file + replace
        except Exception as exc:
            logger.warning("[dine_flash] restaurant name clip failed | vendor=%s | %s: %s", vid, type(exc).__name__, exc)
            return False
        for old in path.parent.glob("*.wav"):  # renamed outlet / changed pronunciation (this voice only)
            if old != path:
                try:
                    old.unlink()
                    _clip_cache.pop(str(old), None)
                except OSError:
                    pass
        logger.info("[dine_flash] restaurant name clip ready | vendor=%s voice=%s", vid, voice)
        return True
    finally:
        lock.release()


def ensure_clip(vendor, values: dict):
    """
    Like cached_clip, but a missing clip is synthesized now, inside the request (as Food Flash
    does). A failure returns None and the announcement plays without the name.
    """
    if vendor is None or not wants_name(values):
        return None
    voice = voice_profiles.of_settings(values)
    text = spoken_text(vendor, values)
    path = clip_path(vendor.vendor_id, text, voice)
    if path is None:
        return None
    try:
        if not path.is_file() and not generate(vendor.vendor_id, text, voice):
            return None
        return _read(path)
    except Exception:
        logger.warning("[dine_flash] restaurant name clip unreadable | vendor=%s", vendor.vendor_id, exc_info=True)
        return None


def schedule(vendor_id, text: str, voice: str = voice_profiles.DEFAULT_VOICE) -> bool:
    """Queue generation in the background (settings saved) unless the clip is already stored."""
    vid = _vendor_key(vendor_id)
    path = clip_path(vid, text, voice)
    if path is None or path.is_file():
        return False
    if voice == voice_profiles.NEERJA:
        _get_executor().submit(generate, vid, text)
    else:
        _get_executor().submit(generate, vid, text, voice)
    return True


def prepare_for_vendors(vendors) -> int:
    """After settings are saved: queue the name clip for outlets that announce it."""
    from . import calling_settings as store

    queued = 0
    for vendor in vendors:
        values = store.resolve_for_vendor(vendor)["settings"]
        if not wants_name(values):
            continue
        text = spoken_text(vendor, values)
        if text and schedule(vendor.vendor_id, text, voice_profiles.of_settings(values)):
            queued += 1
    return queued
