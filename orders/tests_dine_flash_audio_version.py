"""Dine Flash voice URL `v`: the audio version changes only with what the recording says / sounds like."""
from unittest import mock

from django.test import TestCase, override_settings
from django.urls import reverse

from orders.dine_flash import calling_settings as store
from orders.dine_flash import calling_settings_public as public
from orders.tests_dine_flash_calling_settings import make_company

# Settings that never change the generated WAV (the page applies them itself).
UNRELATED_CHANGES = (
    {"voice_call_mode": "limited"},
    {"voice_repeat_count": 7},
    {"locked_repeat_enabled": False},
    {"locked_repeat_interval_sec": 120},
    {"locked_repeat_max": 3},
)


@override_settings(PROJECT_NAME="dine_flash")
class AudioVersionTests(TestCase):
    def setUp(self):
        self.user, self.company, (self.vendor,) = make_company("a", [910001])
        _, _, (self.unconfigured,) = make_company("b", [920001])  # nothing saved: builtin
        store.save_company_default(self.company, {}, self.user)

    def versions(self):
        fields = public.push_settings_fields(self.vendor)
        return fields["calling_settings_version"], fields["calling_settings_audio_version"]

    def save(self, data):
        store.save_company_default(self.company, data, self.user)

    def test_unrelated_settings_keep_the_audio_version(self):
        for change in UNRELATED_CHANGES:
            with self.subTest(change=change):
                settings_before, audio_before = self.versions()
                self.save(change)
                settings_after, audio_after = self.versions()
                self.assertEqual(audio_after, audio_before, "cached recordings stay valid")
                self.assertNotEqual(settings_after, settings_before, "calling_settings_version still changes")

    def test_audio_settings_change_the_audio_version(self):
        self.save({"announce_restaurant_name": True})
        seen = {self.versions()[1]}
        for change in (
            {"voice_pronunciation_text": "Vy-ga"},
            {"voice_pronunciation_text": "Vai-ga"},
            {"voice_accent": "jenny"},
            {"voice_interval_sec": 4},
            {"announce_restaurant_name": False},
            {"voice_enabled": False},
        ):
            with self.subTest(change=change):
                self.save(change)
                audio = self.versions()[1]
                self.assertNotIn(audio, seen, "a different recording never reuses an old version")
                seen.add(audio)

    def test_spoken_outlet_name_is_part_of_the_audio_version(self):
        self.save({"announce_restaurant_name": True})
        before = self.versions()[1]
        self.vendor.alias_name = "Renamed Outlet"
        self.vendor.save(update_fields=["alias_name"])
        self.assertNotEqual(self.versions()[1], before, "the announced name changed")
        # With a pronunciation text the outlet's name is not spoken, so renaming keeps it.
        self.save({"voice_pronunciation_text": "Vy-ga"})
        before = self.versions()[1]
        self.vendor.alias_name = "Renamed Again"
        self.vendor.save(update_fields=["alias_name"])
        self.assertEqual(self.versions()[1], before)

    def test_name_options_ignored_while_not_spoken(self):
        before = self.versions()[1]
        self.save({"voice_pronunciation_text": "Only when announced"})  # announce_restaurant_name stays off
        self.assertEqual(self.versions()[1], before)
        self.save({"voice_enabled": False})
        off = self.versions()[1]
        self.save({"voice_accent": "jenny", "announce_restaurant_name": True})  # voice off: nothing spoken
        self.assertEqual(self.versions()[1], off)

    def test_calling_settings_version_is_unchanged(self):
        resolved = store.resolve_for_vendor(self.vendor)
        self.assertEqual(self.versions()[0], store.settings_version(resolved["settings"]))
        self.assertEqual(self.versions()[0], resolved["version"])
        self.assertNotIn("audio_version", resolved, "store results keep their shape (Buffet / Hospital use them)")

    def test_builtin_outlet_has_no_versions(self):
        fields = public.push_settings_fields(self.unconfigured)
        self.assertEqual((fields["calling_settings_version"], fields["calling_settings_audio_version"]), ("", ""))

    def test_failure_leaves_the_audio_version_empty(self):
        with mock.patch.object(store, "audio_version", side_effect=RuntimeError("boom")):
            with self.assertLogs("orders.dine_flash.calling_settings_public", level="ERROR"):
                fields = public.push_settings_fields(self.vendor)
        self.assertEqual(fields["calling_settings_audio_version"], "", "page falls back to calling_settings_version")
        self.assertTrue(fields["calling_settings_version"])
        self.assertIn("calling_settings", fields)

    def test_public_endpoint_matches_the_push(self):
        self.save({"announce_restaurant_name": True, "voice_interval_sec": 3})
        data = self.client.get(reverse("dine_calling_settings"), {"vendor_id": "910001"}).json()
        settings_version, audio = self.versions()
        self.assertEqual((data["version"], data["audio_version"]), (settings_version, audio))
        self.assertTrue(audio)
        self.assertNotEqual(audio, settings_version)
        for vid in ("920001", "999999", "abc"):
            data = self.client.get(reverse("dine_calling_settings"), {"vendor_id": vid}).json()
            self.assertEqual((data["version"], data["audio_version"]), ("", ""), vid)

    def test_pure_helper_uses_only_audio_fields(self):
        base = dict(store.BUILTIN_DEFAULTS)
        self.assertEqual(store.audio_version(base), store.audio_version({**base, "voice_repeat_count": 9, "locked_repeat_max": 1}))
        self.assertNotEqual(store.audio_version(base), store.audio_version({**base, "voice_interval_sec": 2}))
        named = {**base, "announce_restaurant_name": True}
        self.assertNotEqual(store.audio_version(named, "A."), store.audio_version(named, "B."))
        self.assertEqual(len(store.audio_version(base)), 10)
