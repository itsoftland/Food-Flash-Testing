"""
Dine Flash ONLY — the announcement voices and where each one's audio lives.

Every voice has its own recorded clips and its own restaurant-name cache, so audio of two
voices is never joined into one announcement. Neerja ("indian") is the default and keeps the
paths, clip keys and Windows speech fallback it always had; Jenny ("jenny") has no offline
fallback (Heera would put an Indian voice inside a US announcement).

`saved value -> (edge-tts voice, rate)` is read at call time for Neerja, so neerja_tts stays
the single source of its constants. No Django imports: the clip generator uses this module.
"""
from __future__ import annotations

from . import neerja_tts

NEERJA = "indian"
JENNY = "jenny"
VOICES = (NEERJA, JENNY)
DEFAULT_VOICE = NEERJA

JENNY_TTS_VOICE = "en-US-JennyNeural"
JENNY_RATE = "-6%"

# Folder names next to Neerja's: static/orders/audio/dine_flash/<clip dir>/ and
# MEDIA_ROOT/dine_flash/<name cache dir>/<vendor_id>/.
CLIP_DIR_NAMES = {NEERJA: "voice", JENNY: "voice_jenny"}
NAME_CACHE_DIR_NAMES = {NEERJA: "voice_names", JENNY: "voice_names_jenny"}


def check(voice) -> str:
    """The voice itself; ValueError for anything that is not a Dine Flash voice."""
    if voice not in VOICES:
        raise ValueError(f"Unknown Dine Flash voice: {voice!r}")
    return voice


def of_settings(values) -> str:
    """Voice of resolved settings; anything unknown or missing -> Neerja (as before)."""
    voice = (values or {}).get("voice_accent")
    return voice if voice in VOICES else DEFAULT_VOICE


def tts_params(voice) -> tuple[str, str]:
    """(edge-tts voice name, rate) used to synthesize this voice."""
    if check(voice) == NEERJA:
        return neerja_tts.VOICE, neerja_tts.RATE
    return JENNY_TTS_VOICE, JENNY_RATE


def has_windows_fallback(voice) -> bool:
    """Only Neerja may fall back to the Windows Heera voice (same accent)."""
    return check(voice) == NEERJA
