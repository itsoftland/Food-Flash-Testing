"""
Dine Flash Buffet ONLY — spoken restaurant name for "…Order 12 is ready at <Restaurant>."

The Buffet counterpart of orders/dine_flash/restaurant_name_voice.py (same text rules, cache
key and Neerja pipeline, imported from there), with its own cache folder
MEDIA_ROOT/dine_flash_buffet/voice_names/<vendor_id>/ and its own worker, so Buffet and Dine
Flash never share or delete each other's name audio. Settings come from the shared
CallingSettings store (orders.dine_flash.calling_settings) in the Buffet database.

A missing clip is synthesized when the announcement is requested (`ensure_clip`, as Food Flash
does): Neerja first, then the Windows speech fallback (orders.buffet.windows_speech_fallback),
each with its own timeout. One synthesis per outlet at a time; a failure is logged and the
announcement plays without the name. Saving
the settings still pre-generates in the background (`prepare_for_vendors`). `cached_clip` never
synthesizes in the caller. Privacy: the spoken text (outlet name or pronunciation text) is sent
to Microsoft's online TTS service (Neerja) or spoken by the server's own Windows voice.
"""
from __future__ import annotations

import logging
import threading
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from django.conf import settings

from orders.buffet import windows_speech_fallback
from orders.dine_flash import neerja_tts
from orders.dine_flash.restaurant_name_voice import clip_key, spoken_text, wants_name  # noqa: F401

logger = logging.getLogger(__name__)

_executor: ThreadPoolExecutor | None = None
_lock = threading.Lock()
_vendor_locks: dict[str, threading.Lock] = {}
_clip_cache: dict[str, tuple] = {}


def cache_root() -> Path:
    return Path(settings.MEDIA_ROOT) / "dine_flash_buffet" / "voice_names"


def _vendor_key(vendor_id) -> str:
    text = str(vendor_id or "").strip()
    return text if text.isdigit() else ""


def clip_path(vendor_id, text: str) -> Path | None:
    vid = _vendor_key(vendor_id)
    if not vid or not text:
        return None
    return cache_root() / vid / f"{clip_key(text)}.wav"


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
    """(channels, sample_width, rate, frames) of the outlet's name, or None (never synthesizes)."""
    if vendor is None or not wants_name(values):
        return None
    text = spoken_text(vendor, values)
    path = clip_path(vendor.vendor_id, text)
    if path is None:
        return None
    try:
        if path.is_file():
            return _read(path)
    except Exception:
        logger.warning("[dine_flash_buffet] restaurant name clip unreadable | vendor=%s", vendor.vendor_id, exc_info=True)
        return None
    schedule(vendor.vendor_id, text)
    return None


def _get_executor() -> ThreadPoolExecutor:
    global _executor
    with _lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="buffet-name-tts")
        return _executor


def _vendor_lock(vid: str) -> threading.Lock:
    with _lock:
        return _vendor_locks.setdefault(vid, threading.Lock())


def _synthesize(text: str):
    """
    Neerja first, then the Windows speech fallback (Food Flash's Heera path), each with
    its own fixed timeout. int16 samples at 22050 Hz mono, or None when every engine failed
    (each failure is logged).
    """
    try:
        return neerja_tts.synthesize_clip(text)
    except Exception as exc:
        logger.warning("[dine_flash_buffet] restaurant name Neerja synthesis failed | %s: %s", type(exc).__name__, exc)
    if not windows_speech_fallback.is_supported():
        return None
    try:
        samples = windows_speech_fallback.synthesize_clip(text)
        logger.info("[dine_flash_buffet] restaurant name clip made by the Windows speech fallback")
        return samples
    except Exception as exc:
        logger.warning("[dine_flash_buffet] restaurant name Windows speech fallback failed | %s", exc)
        return None


def generate(vendor_id, text: str) -> bool:
    """
    Make and store the clip for (vendor, text); True when the file exists afterwards.
    The Buffet page asks for every announcement kind of an order at once, so concurrent requests
    for one outlet are normal: the first synthesizes, the others wait for it and use its file
    (or, if it failed, play without the name instead of each trying again).
    """
    vid = _vendor_key(vendor_id)
    path = clip_path(vid, text)
    if path is None:
        return False
    lock = _vendor_lock(vid)
    if not lock.acquire(blocking=False):
        with lock:
            return path.is_file()
    try:
        if path.is_file():
            return True
        try:
            samples = _synthesize(text)
            if samples is None:
                return False
            neerja_tts.write_wav(path, samples)  # atomic: temp file + replace
        except Exception as exc:
            logger.warning("[dine_flash_buffet] restaurant name clip failed | vendor=%s | %s: %s", vid, type(exc).__name__, exc)
            return False
        for old in path.parent.glob("*.wav"):  # renamed outlet / changed pronunciation
            if old != path:
                try:
                    old.unlink()
                    _clip_cache.pop(str(old), None)
                except OSError:
                    pass
        logger.info("[dine_flash_buffet] restaurant name clip ready | vendor=%s", vid)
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
    text = spoken_text(vendor, values)
    path = clip_path(vendor.vendor_id, text)
    if path is None:
        return None
    try:
        if not path.is_file() and not generate(vendor.vendor_id, text):
            return None
        return _read(path)
    except Exception:
        logger.warning("[dine_flash_buffet] restaurant name clip unreadable | vendor=%s", vendor.vendor_id, exc_info=True)
        return None


def schedule(vendor_id, text: str) -> bool:
    """Queue generation in the background (settings saved) unless the clip is already stored."""
    vid = _vendor_key(vendor_id)
    path = clip_path(vid, text)
    if path is None or path.is_file():
        return False
    _get_executor().submit(generate, vid, text)
    return True


def prepare_for_vendors(vendors) -> int:
    """After Buffet settings are saved: queue the name clip for outlets that announce it."""
    from orders.dine_flash import calling_settings as store

    queued = 0
    for vendor in vendors:
        values = store.resolve_for_vendor(vendor)["settings"]
        if not wants_name(values):
            continue
        text = spoken_text(vendor, values)
        if text and schedule(vendor.vendor_id, text):
            queued += 1
    return queued
