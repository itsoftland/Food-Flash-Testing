# Dine Flash Buffet recorded announcements & Voice Calling Settings — deployment notes

Buffet now plays recorded order announcements (foreground, and on the background audio
player while the page is hidden or the screen is locked), with the same repeat rules as
Dine Flash. Everything below is Dine Flash Buffet only: every new page and endpoint answers
404 in other flavours. Settings use the same model, table and store as Dine Flash
(`orders.models.CallingSettings`, `orders/dine_flash/calling_settings.py`); Dine Flash and
Dine Flash Buffet run on separate databases, so each server only reads and writes its own
flavour's rows. Buffet adds only thin `PROJECT_NAME == "dine_flash_buffet"` wrappers
(`orders/buffet/calling_settings_public.py`, `company/buffet_calling_settings_views.py`).

## Announcements

`GET /dine_flash_buffet/api/buffet-voice-audio/?token_no=12&kind=…&tail_ms=900[&vendor_id=…&v=…]`

| kind | Spoken after the bell | Used for |
|---|---|---|
| `order_ready` | "Attention please. Order 12 is ready. Please collect it." (name on: "…is ready at &lt;Restaurant&gt;.") | item / station / order ready |
| `manager_message` | "…You have a new message from the restaurant regarding order 12." | `buffet_manager` |
| `cancelled` | "…Order 12 has been cancelled." | order-level cancellation |
| `item_cancelled` | "…An item in order 12 has been cancelled." | item cancellation |
| `delivered` | "…Order 12 has been delivered. Thank you." | `order_delivered` |
| `item_delivered` | "…Order 12, enjoy your meal." | item delivered |

Preparing, "almost your turn" and other updates ring the bell only (no repeat), as Dine Flash
does for statuses without a recording.

Clips: Buffet phrases in `orders/static/orders/audio/dine_flash_buffet/voice/` (generated with
`python -m orders.buffet.generate_voice_clips`, same Neerja voice/rate as Dine Flash); numbers,
"Attention please.", "has been cancelled.", "enjoy your meal." and the bell are the Dine Flash
recordings of the same voice.

## Repeat behaviour (same as Dine Flash)

Without saved settings: 3 calls per cycle, 0.9 s gap, a new cycle every 60 s **until OK or
Snooze** (no cycle limit). Only updates with a recorded announcement repeat. Snooze stops
the cycles; the Snooze reminder is skipped once the order has ended; there is no Snooze for
a final order state (order delivered / order cancelled). Company admins can change this at
**Company → Voice Calling Settings** (`/dine_flash_buffet/company/buffet_calling_settings/`):
same fields, limits, validation and inheritance as Dine Flash (company default + outlet
overrides) — it is the Dine Flash settings store, served by Buffet-only endpoints.

## Deployment

1. **No new migration.** The Buffet database needs the existing `orders/0002_callingsettings`
   (table `orders_callingsettings`), applied by the normal `python manage.py migrate` of the
   release that introduced it; check with `python manage.py showmigrations orders` on the
   Buffet server. The table starts empty there: every outlet uses the built-in defaults until
   a Buffet company admin saves settings. Never point a Dine Flash and a Buffet server at the
   same database — they would then share these settings rows.
2. `collectstatic` (new clips, Buffet audio services, settings page script), then restart.
3. Restaurant name (optional): same requirements as Dine Flash (`edge-tts`, outbound access to
   `speech.platform.bing.com:443`, write access to `MEDIA_ROOT/dine_flash_buffet/voice_names/`).
   The name text is sent to Microsoft's TTS service once per outlet; customer devices never are.
4. Buffet pushes carry `calling_settings`, `calling_settings_source`, `calling_settings_version`
   (added in `notify_web_push`, skipped for payloads that would exceed ~3 KB) and so does the
   Buffet `check_status` response; the page otherwise reads `api/buffet-calling-settings/`.
