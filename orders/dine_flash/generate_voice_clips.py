"""
Dine Flash ONLY — generate MISSING recorded announcement clips with the Neerja voice.

The committed clips were made with en-IN-NeerjaNeural at rate -6%; this uses the same
voice, rate and processing (orders/dine_flash/neerja_tts.py), so a new clip matches them.
Existing clips are never touched unless named explicitly with --force.

    python -m orders.dine_flash.generate_voice_clips --list
    python -m orders.dine_flash.generate_voice_clips                 # write missing clips only
    python -m orders.dine_flash.generate_voice_clips --force NAME    # rewrite that one clip

Run from the project root. Needs internet access: the texts are sent to Microsoft's TTS
service. Then run collectstatic.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from orders.dine_flash import neerja_tts

VOICE_DIR = Path(__file__).resolve().parent.parent / "static" / "orders" / "audio" / "dine_flash" / "voice"

NUMBER_WORDS = {
    0: "zero", 1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven",
    8: "eight", 9: "nine", 10: "ten", 11: "eleven", 12: "twelve", 13: "thirteen", 14: "fourteen",
    15: "fifteen", 16: "sixteen", 17: "seventeen", 18: "eighteen", 19: "nineteen", 20: "twenty",
    30: "thirty", 40: "forty", 50: "fifty", 60: "sixty", 70: "seventy", 80: "eighty", 90: "ninety",
}

# Clip name -> text. Names must match voice_announcement.py.
CLIPS = {
    "attention_please": "Attention please.",
    "booking": "Booking",
    "your_table_is_ready": "your table is ready.",
    # No final punctuation: the pitch stays up, leading into the spoken restaurant name.
    "your_table_is_ready_at": "your table is ready at",
    "new_message_regarding_booking": "You have a new message from the restaurant regarding booking",
    "has_been_cancelled": "has been cancelled.",
    "is_now_closed": "is now closed.",
    "enjoy_your_meal": "enjoy your meal.",
    "hundred": "hundred",
    "thousand": "thousand",
    **{str(n): word for n, word in NUMBER_WORDS.items()},
    **{f"letter_{chr(c)}": chr(c).upper() for c in range(ord("a"), ord("z") + 1)},
}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Generate missing Dine Flash Neerja voice clips.")
    parser.add_argument("--list", action="store_true", help="show which clips exist / are missing")
    parser.add_argument("--force", action="append", default=[], metavar="NAME",
                        help="rewrite this existing clip (repeatable); nothing else is overwritten")
    args = parser.parse_args(argv)

    unknown = [n for n in args.force if n not in CLIPS]
    if unknown:
        parser.error(f"unknown clip name(s): {', '.join(unknown)}")

    if args.list:
        for name in CLIPS:
            print(f"{'exists ' if (VOICE_DIR / f'{name}.wav').is_file() else 'MISSING'}  {name}")
        return 0

    failures = 0
    for name, text in CLIPS.items():
        path = VOICE_DIR / f"{name}.wav"
        if path.is_file() and name not in args.force:
            continue
        try:
            neerja_tts.write_wav(path, neerja_tts.synthesize_clip(text))
            print(f"wrote  {name}")
        except neerja_tts.SynthesisError as exc:
            failures += 1
            print(f"FAILED {name}: {exc}", file=sys.stderr)
    print(f"Done. Output: {VOICE_DIR}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
