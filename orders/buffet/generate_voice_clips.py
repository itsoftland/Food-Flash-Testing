"""
Dine Flash Buffet ONLY — generate MISSING Buffet announcement phrase clips with the Neerja voice.

Uses the same voice, rate and processing as the Dine Flash clips (orders/dine_flash/neerja_tts.py),
so a Buffet announcement can join these phrases with the shared number clips. Writes only into
static/orders/audio/dine_flash_buffet/voice/; existing clips are never touched unless named with
--force. The shared clips (numbers, "Attention please.", bell …) are not generated here.

    python -m orders.buffet.generate_voice_clips --list
    python -m orders.buffet.generate_voice_clips                 # write missing clips only
    python -m orders.buffet.generate_voice_clips --force NAME    # rewrite that one clip

Run from the project root. Needs internet access: the texts are sent to Microsoft's TTS
service. Then run collectstatic.
"""
from __future__ import annotations

import argparse
import sys

from orders.dine_flash import neerja_tts

from .voice_announcement import BUFFET_VOICE_DIR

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


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Generate missing Dine Flash Buffet Neerja voice clips.")
    parser.add_argument("--list", action="store_true", help="show which clips exist / are missing")
    parser.add_argument("--force", action="append", default=[], metavar="NAME",
                        help="rewrite this existing clip (repeatable); nothing else is overwritten")
    args = parser.parse_args(argv)

    unknown = [n for n in args.force if n not in CLIPS]
    if unknown:
        parser.error(f"unknown clip name(s): {', '.join(unknown)}")

    if args.list:
        for name in CLIPS:
            print(f"{'exists ' if (BUFFET_VOICE_DIR / f'{name}.wav').is_file() else 'MISSING'}  {name}")
        return 0

    failures = 0
    for name, text in CLIPS.items():
        path = BUFFET_VOICE_DIR / f"{name}.wav"
        if path.is_file() and name not in args.force:
            continue
        try:
            neerja_tts.write_wav(path, neerja_tts.synthesize_clip(text))
            print(f"wrote  {name}")
        except neerja_tts.SynthesisError as exc:
            failures += 1
            print(f"FAILED {name}: {exc}", file=sys.stderr)
    print(f"Done. Output: {BUFFET_VOICE_DIR}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
