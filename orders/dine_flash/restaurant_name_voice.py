"""
Dine Flash ONLY — spoken restaurant name for "…your table is ready at <Restaurant>."

The name is synthesized with the Neerja voice (neerja_tts) and cached per outlet in
MEDIA_ROOT/dine_flash/voice_names/<vendor_id>/<key>.wav. The key hashes the spoken text,
voice, rate and pipeline version, so renaming the outlet or changing the pronunciation
text simply misses the cache and produces a new file; older files of that outlet are
removed after a successful write.

Synthesis never runs inside a customer request: a cache miss returns None (the
announcement plays without the name) and queues background generation, one at a time.
Failures are logged and retried no sooner than RETRY_AFTER_S. Privacy: the spoken text
(outlet name or pronunciation text) is sent to Microsoft's online TTS service.
"""
from __future__ import annotations

import hashlib
import logging
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from django.conf import settings

from . import neerja_tts

logger = logging.getLogger(__name__)

RETRY_AFTER_S = 300
MAX_TEXT = 120

_executor: ThreadPoolExecutor | None = None
_lock = threading.Lock()
_inflight: set[tuple[str, str]] = set()
_failed_at: dict[tuple[str, str], float] = {}
_clip_cache: dict[str, tuple] = {}


def cache_root() -> Path:
    return Path(settings.MEDIA_ROOT) / "dine_flash" / "voice_names"


def _vendor_key(vendor_id) -> str:
    text = str(vendor_id or "").strip()
    return text if text.isdigit() else ""


def spoken_text(vendor, values: dict) -> str:
    """Pronunciation text if set, else the outlet's display name ("" if neither)."""
    text = values.get("voice_pronunciation_text") or getattr(vendor, "alias_name", "") or getattr(vendor, "name", "")
    text = " ".join(str(text or "").split())
    text = "".join(ch for ch in text if ch.isprintable())[:MAX_TEXT].strip(" .,;:")
    return f"{text}." if text else ""


def clip_key(text: str) -> str:
    blob = "|".join((neerja_tts.PIPELINE_VERSION, neerja_tts.VOICE, neerja_tts.RATE, text))
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()[:16]


def clip_path(vendor_id, text: str) -> Path | None:
    vid = _vendor_key(vendor_id)
    if not vid or not text:
        return None
    return cache_root() / vid / f"{clip_key(text)}.wav"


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
    text = spoken_text(vendor, values)
    path = clip_path(vendor.vendor_id, text)
    if path is None:
        return None
    try:
        if path.is_file():
            return _read(path)
    except Exception:
        logger.warning("[dine_flash] restaurant name clip unreadable | vendor=%s", vendor.vendor_id, exc_info=True)
        return None
    schedule(vendor.vendor_id, text)
    return None


def _get_executor() -> ThreadPoolExecutor:
    global _executor
    with _lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="dine-name-tts")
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
        logger.info("[dine_flash] restaurant name clip ready | vendor=%s", vendor_id)
        return True
    except Exception as exc:
        with _lock:
            _failed_at[job] = time.monotonic()
        logger.warning("[dine_flash] restaurant name clip failed | vendor=%s | %s", vendor_id, exc)
        return False
    finally:
        with _lock:
            _inflight.discard(job)


def prepare_for_vendors(vendors) -> int:
    """After settings are saved: queue the name clip for outlets that announce it."""
    from . import calling_settings as store

    queued = 0
    for vendor in vendors:
        values = store.resolve_for_vendor(vendor)["settings"]
        if not wants_name(values):
            continue
        text = spoken_text(vendor, values)
        if text and schedule(vendor.vendor_id, text):
            queued += 1
    return queued
