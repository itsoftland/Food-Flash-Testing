# Dine Flash Voice Calling Settings — deployment notes

Company admins configure booking announcements at **Company → Voice Calling Settings**
(`/dine_flash/company/calling_settings/`). Dine Flash flavour only; every new page and
endpoint answers 404 in other flavours.

## What the settings do

| Setting | Effect |
|---|---|
| Spoken announcements (`voice_enabled`) | Off: the server returns a bell-only recording. Bell, vibration, cycles and OK / Snooze are unchanged. |
| Voice (`voice_accent`) | Indian Female (Neerja) only. US Female needs its own full recording set and TTS path first. |
| Announce restaurant name | *table_ready* only: "…Booking 5, your table is ready at &lt;Restaurant&gt;." Off by default. |
| Pronunciation | Text spoken instead of the outlet name (≤ 120 characters). |
| Mode | Continuous: 3 calls per cycle, cycles repeat until OK / Snooze. Limited: calls per cycle (1–10) and maximum cycles (1–30, or one cycle with "Repeat cycles" off). |
| Gap between calls | 0–10 s, recorded into the announcement file. |
| Time between cycles | 15–300 s. |

Settings are stored per company (default) and per outlet (override). Saving the company
default never changes outlets with their own settings; "Apply to all outlets…" replaces
them only after confirmation. Outlets nobody configured keep the previous behaviour
exactly (3 calls, 0.9 s gap, a cycle every 60 s, no name).

## Third-party service and privacy

The restaurant name is synthesized with **Microsoft's online Neerja voice**
(`en-IN-NeerjaNeural`) through the `edge-tts` package. If that fails on a Windows server, the
server makes one attempt with its own Windows **Heera** voice (a local PowerShell call, no
internet; `orders/buffet/windows_speech_fallback.py`, the same module Dine Flash Buffet uses):

- The spoken text (outlet display name, or the pronunciation text) is sent to
  `wss://speech.platform.bing.com/…` (Microsoft) when the name audio is generated —
  once per outlet and text, after settings are saved or, if the audio is still missing, while
  the first announcement is being prepared.
- The resulting audio is stored on this server and reused; customer devices never contact
  Microsoft. No customer or booking data is sent.
- `edge-tts` uses Microsoft's consumer "Read Aloud" endpoint, not a contracted Azure
  Speech subscription: availability and terms can change without notice. If it stops
  working, announcements continue without the restaurant name.
- A name made by the Windows fallback sounds different from the recorded Neerja clips.

The recorded announcement clips were made with the same voice and rate (`-6%`), so the
name matches them.

## Server requirements

1. **Python packages** (requirements.txt): `edge-tts==7.4.2`, `miniaudio==1.71` (MP3
   decoder; Windows / Python 3.11 wheels exist), `certifi`. Corporate CA bundles are read
   from `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` if set.
2. **Outbound internet** from the app server to `speech.platform.bing.com:443` (WebSocket).
   Check before enabling the name for any outlet, for example:
   `python -c "from orders.dine_flash import neerja_tts as t; print(len(t.synthesize_clip('Test.')))"`
3. **Write permission** for the IIS app-pool user on `MEDIA_ROOT/dine_flash/voice_names/`
   (generated name audio, one folder per outlet).
   **Windows fallback (optional):** Windows PowerShell 5.1 on the server's PATH and the Heera
   voice (any Windows voice if Heera is not installed). Test it as the app-pool identity before
   relying on it; without it a Neerja failure simply means no name.
4. **Migration:** `python manage.py migrate orders 0002` (creates `orders_callingsettings`;
   depends only on the committed `vendors/0183`). Roll back with `migrate orders 0001`.
5. **Static files:** `collectstatic` (new clip `voice/your_table_is_ready_at.wav`, the
   settings page script and the audio-service adapter). Bump the
   `backgroundAudioKeepAliveService.js?v=` import in `orders/static/orders/js/scripts.js`
   so browsers fetch the updated service. An old cached service keeps working: it simply
   ignores the settings until refreshed.

## Failure behaviour

- Name not generated yet: the request that needs it makes it first (Neerja, 12 s limit; then
  one Windows Heera call, 12 s limit) and stores it; later announcements reuse the file. Saving
  settings also queues the same generation in the background.
- Both engines fail, or an unexpected audio format: the announcement plays without the name.
  Nothing is remembered, so the next request tries again. Failures are logged as warnings
  (`restaurant name Neerja synthesis failed`, `... Windows speech fallback failed | <PowerShell
  error>`, `restaurant name clip failed | vendor=...`). The `orders.dine_flash.*` loggers have
  no `LOGGING` entry, so these reach stderr only, not the log files.
- One synthesis per outlet at a time: simultaneous requests for the same outlet wait for it
  and use its file (or play without the name if it failed). Files are written atomically.
- An error while making the name never discards the outlet's saved gap or voice on/off
  setting.
- Worst case, a request for an outlet whose name is missing waits about 24 s (12 s + 12 s)
  before the announcement plays without it.
- Settings unreadable: the previous built-in behaviour.
- The name is only part of the *table ready* announcement; other announcements and the browser
  speech fallback are unchanged.

## Regenerating recorded clips

`python -m orders.dine_flash.generate_voice_clips --list` shows the clips. Without
arguments it writes **missing** clips only; an existing clip is rewritten only when named
with `--force NAME`. `generate_voice_clips.ps1` is a Windows wrapper for the same command.
