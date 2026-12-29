from django.conf import settings
from django.db import models


class DineFlashQrSession(models.Model):
    """
    Opaque tokens from dine_flash_qr_exchange, validated on home/table_booking/book_table.

    Stored in the database (not LocMemCache) so every app process shares the same rows;
    otherwise multi-worker deployments break concurrent customers (session written on one
    worker, validated on another → false "QR expired").
    """

    token = models.CharField(max_length=64, unique=True, db_index=True)
    vendor_id = models.IntegerField()
    expires_at = models.DateTimeField(db_index=True)
    created_at = models.DateTimeField(auto_now_add=True)


class CallingSettings(models.Model):
    """
    Dine Flash Voice Calling Settings for one company (vendor = NULL: the company default)
    or one of its outlets (vendor set: an override that replaces the default for it).

    Rows are written only through orders.dine_flash.calling_settings, which validates the
    values and keeps `scope_key` in step with `vendor`. `scope_key` exists because MySQL
    ignores conditional unique constraints: ("default" | "vendor:<pk>") per company is a
    plain unique pair on every database.
    """

    # Which values a deployment may save is decided by orders.dine_flash.calling_settings
    # (Jenny: Dine Flash only); the choices list every value any flavour can store.
    VOICE_ACCENT_CHOICES = [("indian", "Indian Female (Neerja)"), ("jenny", "US Female (Jenny)")]
    VOICE_CALL_MODE_CHOICES = [("continuous", "Continuous until OK / Snooze"), ("limited", "Limited")]

    admin_outlet = models.ForeignKey(
        "vendors.AdminOutlet", on_delete=models.CASCADE, related_name="calling_settings"
    )
    vendor = models.ForeignKey(
        "vendors.Vendor", on_delete=models.CASCADE, null=True, blank=True, related_name="calling_settings"
    )
    scope_key = models.CharField(max_length=32, editable=False)

    voice_enabled = models.BooleanField(default=True)
    voice_accent = models.CharField(max_length=16, choices=VOICE_ACCENT_CHOICES, default="indian")
    announce_restaurant_name = models.BooleanField(default=False)
    voice_pronunciation_text = models.CharField(max_length=120, blank=True, default="")
    voice_call_mode = models.CharField(max_length=16, choices=VOICE_CALL_MODE_CHOICES, default="continuous")
    voice_repeat_count = models.PositiveSmallIntegerField(default=3)
    voice_interval_sec = models.PositiveSmallIntegerField(default=1)
    locked_repeat_enabled = models.BooleanField(default=True)
    locked_repeat_interval_sec = models.PositiveSmallIntegerField(default=60)
    locked_repeat_max = models.PositiveSmallIntegerField(default=10)

    updated_at = models.DateTimeField(auto_now=True)
    updated_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True, related_name="+"
    )

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["admin_outlet", "scope_key"], name="uniq_calling_settings_scope"),
        ]

    def save(self, *args, **kwargs):
        self.scope_key = f"vendor:{self.vendor_id}" if self.vendor_id else "default"
        super().save(*args, **kwargs)

    def __str__(self):
        return f"CallingSettings({self.admin_outlet_id}, {self.scope_key})"


class BuffetStatusEvent(models.Model):
    """
    Dine Flash Buffet: one customer-visible status change — an item's (item_<status>) or the
    order's (manager order update, booking delivered) — with the push payload it was announced
    with, recorded when that status push is sent (orders.buffet.status_events).

    The reliable status-change timestamp for the customer page's background poll
    (api/buffet-live-status/): it announces only fresh changes it has not heard by push, each
    item separately and exactly as pushed. Manager messages, calls, station summaries and
    pre-announcements are never recorded. Rows older than a couple of days are pruned.
    """

    order = models.ForeignKey("vendors.Order", on_delete=models.CASCADE, related_name="buffet_status_events")
    item = models.ForeignKey(
        "vendors.BuffetOrderItem", on_delete=models.CASCADE, null=True, blank=True, related_name="status_events"
    )
    push_type = models.CharField(max_length=40)
    status = models.CharField(max_length=30)
    payload = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        indexes = [models.Index(fields=["order", "id"], name="buffet_status_event_order")]

    def __str__(self):
        return f"BuffetStatusEvent({self.order_id}, {self.item_id}, {self.push_type}, {self.status})"
