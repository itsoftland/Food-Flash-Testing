"""
Dine Flash Buffet ONLY — generate MISSING Buffet announcement phrase clips with the Neerja voice.

Uses the same voice, rate and processing as the Dine Flash clips (orders/dine_flash/neerja_tts.py),
so a Buffet announcement can join these phrases with the shared number clips. Writes only into
static/orders/audio/dine_flash_buffet/voice/; existing clips are never touched unless named with
--force. The shared clips (numbers, "Attention please.", bell …) are not generated here.

    python -m orders.buffet.generate_voice_clips --list
    python -m orders.buffet.generate_voice_clips                 # write missing clips only
    python -m orders.buffet.generate_voice_clips --force NAME    # rewrite that one clip

Another voice (orders/dine_flash/voice_profiles.py) writes to its own Buffet folder only, e.g. Jenny:
    python -m orders.buffet.generate_voice_clips --voice jenny                # dine_flash_buffet/voice_jenny/
    python -m orders.buffet.generate_voice_clips --voice jenny --only order --out DIR
`--only` limits the run to the named clips; `--out` writes to another folder (an audition)
instead of the voice's Buffet folder. The shared clips of each voice come from the Dine Flash
generator (orders.dine_flash.generate_voice_clips --voice …).

Run from the project root. Needs internet access: the texts are sent to Microsoft's TTS
service. Then run collectstatic.
"""
from __future__ import annotations

import argparse
import sys

from pathlib import Path

from orders.dine_flash import neerja_tts, voice_profiles

from . import voice_announcement
from .voice_announcement import BUFFET_VOICE_DIR  # noqa: F401  (Neerja folder; kept for callers)

# Clip name -> text. Names must match orders/buffet/voice_announcement.py.
CLIPS = {
    "order": "Order",
    "is_ready_please_collect": "is ready. Please collect it.",
    # No final punctuation: the pitch stays up, leading into the spoken restaurant name.
    "is_ready_at": "is ready at",
    "new_message_regarding_order": "You have a new message from the restaurant regarding order",
    "an_item_in_order": "An item in order",
    "has_been_delivered": "has been delivered. Thank you.",
}


def voice_dir(voice: str) -> Path:
    """Buffet clip folder of one voice (read at call time from voice_announcement)."""
    if voice_profiles.check(voice) == voice_profiles.NEERJA:
        return voice_announcement.BUFFET_VOICE_DIR
    return voice_announcement.BUFFET_JENNY_VOICE_DIR


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Generate missing Dine Flash Buffet voice clips (Neerja unless --voice).")
    parser.add_argument("--voice", choices=voice_profiles.VOICES, default=voice_profiles.DEFAULT_VOICE,
                        help="voice to generate (default: indian = Neerja)")
    parser.add_argument("--only", action="append", default=[], metavar="NAME",
                        help="generate only this clip (repeatable)")
    parser.add_argument("--out", metavar="DIR", help="write to this folder instead of the voice's Buffet folder")
    parser.add_argument("--list", action="store_true", help="show which clips exist / are missing")
    parser.add_argument("--force", action="append", default=[], metavar="NAME",
                        help="rewrite this existing clip (repeatable); nothing else is overwritten")
    args = parser.parse_args(argv)

    unknown = [n for n in args.force + args.only if n not in CLIPS]
    if unknown:
        parser.error(f"unknown clip name(s): {', '.join(unknown)}")

    out_dir = Path(args.out) if args.out else voice_dir(args.voice)
    clips = {n: t for n, t in CLIPS.items() if not args.only or n in args.only}
    tts_voice, rate = voice_profiles.tts_params(args.voice)

    if args.list:
        for name in clips:
            print(f"{'exists ' if (out_dir / f'{name}.wav').is_file() else 'MISSING'}  {name}")
        return 0

    failures = 0
    for name, text in clips.items():
        path = out_dir / f"{name}.wav"
        if path.is_file() and name not in args.force:
            continue
        try:
            neerja_tts.write_wav(path, neerja_tts.synthesize_clip(text, voice=tts_voice, rate=rate))
            print(f"wrote  {name}")
        except neerja_tts.SynthesisError as exc:
            failures += 1
            print(f"FAILED {name}: {exc}", file=sys.stderr)
    print(f"Done. Voice: {tts_voice} {rate}. Output: {out_dir}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
