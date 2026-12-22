"""
Dine Flash Buffet ONLY — spoken restaurant name for "…Order 12 is ready at <Restaurant>."

The Buffet counterpart of orders/dine_flash/restaurant_name_voice.py (same text rules, cache
key and Neerja pipeline, imported from there), with its own cache folder
MEDIA_ROOT/dine_flash_buffet/voice_names/<vendor_id>/ and its own worker, so Buffet and Dine
Flash never share or delete each other's name audio. Settings come from the shared
CallingSettings store (orders.dine_flash.calling_settings) in the Buffet database.

Synthesis never runs inside a customer request: a cache miss returns None (the announcement
plays without the name) and queues background generation, one at a time. Privacy: the
spoken text (outlet name or pronunciation text) is sent to Microsoft's online TTS service.
"""
from __future__ import annotations

import logging
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from django.conf import settings

from orders.dine_flash import neerja_tts
from orders.dine_flash.restaurant_name_voice import clip_key, spoken_text, wants_name  # noqa: F401

logger = logging.getLogger(__name__)

RETRY_AFTER_S = 300

_executor: ThreadPoolExecutor | None = None
_lock = threading.Lock()
_inflight: set[tuple[str, str]] = set()
_failed_at: dict[tuple[str, str], float] = {}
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


def schedule(vendor_id, text: str) -> bool:
    """Queue generation unless already cached, in progress, or recently failed."""
    vid = _vendor_key(vendor_id)
    path = clip_path(vid, text)
    if path is None or path.is_file():
        return False
    job = (vid, text)
    with _lock:
        if job in _inflight:
            return False
        failed = _failed_at.get(job)
        if failed is not None and time.monotonic() - failed < RETRY_AFTER_S:
            return False
        _inflight.add(job)
    _get_executor().submit(_generate, vid, text)
    return True


def _generate(vendor_id: str, text: str) -> bool:
    job = (vendor_id, text)
    try:
        path = clip_path(vendor_id, text)
        samples = neerja_tts.synthesize_clip(text)
        neerja_tts.write_wav(path, samples)
        for old in path.parent.glob("*.wav"):  # renamed outlet / changed pronunciation
            if old != path:
                try:
                    old.unlink()
                    _clip_cache.pop(str(old), None)
                except OSError:
                    pass
        with _lock:
            _failed_at.pop(job, None)
        logger.info("[dine_flash_buffet] restaurant name clip ready | vendor=%s", vendor_id)
        return True
    except Exception as exc:
        with _lock:
            _failed_at[job] = time.monotonic()
        logger.warning("[dine_flash_buffet] restaurant name clip failed | vendor=%s | %s", vendor_id, exc)
        return False
    finally:
        with _lock:
            _inflight.discard(job)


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
