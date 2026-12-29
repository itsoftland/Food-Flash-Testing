from django.urls import path
from .import views
from . import buffet_views
from . import hospital_views
from . import password_recovery
from .dine_flash import voice_announcement as dine_voice_announcement
from .dine_flash import calling_settings_public as dine_calling_settings_public
from .dine_flash import live_status as dine_live_status
from .buffet import voice_announcement as buffet_voice_announcement
from .buffet import calling_settings_public as buffet_calling_settings_public
from .buffet import live_status as buffet_live_status
from .hospital import voice_announcement as hospital_voice_announcement
from .hospital import calling_settings_public as hospital_calling_settings_public
from .hospital import live_status as hospital_live_status
from django.urls import path
from rest_framework_simplejwt.views import (
    TokenRefreshView       # For refreshing access token
)

urlpatterns = [
    path('home/', views.home, name='home'),
    path('vibration_test/', views.vibration_test, name='vibration_test'),
    # path('token_display/',views.token_display,name='token_display'),
    # path('api/get_recent_orders/',views.get_recent_ready_orders,name='get_recent_orders'),
    path('', views.outlet_selection, name="outlet_selection"),
    path('check-status/', views.check_status, name='check_status'),
    path('api/outlets/', views.get_outlets, name="get_outlets"),
    path('api/get_vendor_logos/', views.get_vendor_logos, name='get_vendor_logos'),
    path('api/get_vendor_ads/', views.get_vendor_ads, name='get_vendor_ads'),
    path('api/get_banners/', views.get_banners, name='get_banners'),
    path('api/menus/', views.get_vendor_menus, name='get_vendor_menu'),
    path('api/submit_feedback/', views.submit_feedback, name='submit-feedback'),
    path('api/token/refresh/', TokenRefreshView.as_view(), name='token_refresh'),
    path('api/login/', views.login_api_view, name='login_api_view'), 
    path('api/logout/', views.logout_api_view, name='logout_api_view'),
    path('login/', views.login_view, name='login_view'),
    path('logout/', views.logout_view, name='logout'),
    # Forgot Password (Dine Flash / Buffet / Hospital Flash only; gated in the views)
    path('forgot-password/', password_recovery.forgot_password_view, name='forgot_password'),
    path('reset-password/', password_recovery.reset_password_view, name='reset_password'),
    path('outlet_dashboard/', views.outlet_dashboard, name='outlet_dashboard'),
    path('api/company-update/', views.update_admin_outlet, name='company_update_api'),
    path('api/webchat-messages/', views.webchat_messages, name='webchat_messages_api'),  # New endpoint for webchat messages
    path('api/webchat-messages-create/', views.webchat_message_create, name='webchat_message_create'),  # New endpoint to create message
    path('api/mark-messages-read/<int:vendor_id>/', views.mark_webchat_messages_read, name='mark_webchat_messages_read'),  # New endpoint to mark messages as read
    path("manifest.json", views.manifest, name="manifest"),
    # AirlineFlash-specific-urls
    path('public_register/',views.public_register,name='public_register'),
    path('api/public_create_passenger/',views.public_create_passenger,name='public_create_passenger'),
    # path('api/decode_boarding_pass/', views.decode_boarding_pass, name='decode_boarding_pass'),
    # DineFlash-specific-urls
    path('table_booking/',views.table_booking,name='table_booking'),
    path('api/dine_flash_qr_exchange/', views.dine_flash_qr_exchange, name='dine_flash_qr_exchange'),
    path(
        'api/dine_flash/resolve_booking/',
        views.resolve_booking,
        name='dine_flash_resolve_booking'
    ),
    path(
        'api/dine_flash/resolve_order_lookup/',
        views.resolve_order_lookup,
        name='dine_flash_resolve_order_lookup',
    ),
    path('api/book_table/',views.book_table,name='book_table'),
    # Dine Flash only (404 elsewhere): recorded bell + booking announcement WAV for background alerts.
    path('api/dine-voice-audio/', dine_voice_announcement.dine_voice_audio, name='dine_voice_audio'),
    # Dine Flash only (404 elsewhere): an outlet's effective Voice Calling Settings (playback values).
    path('api/dine-calling-settings/', dine_calling_settings_public.dine_calling_settings, name='dine_calling_settings'),
    # Dine Flash only (404 elsewhere): read-only booking status for the page's background poll.
    path('api/dine-live-status/', dine_live_status.dine_live_status, name='dine_live_status'),
    # Dine Flash Buffet only (404 elsewhere): recorded bell + order announcement WAV, and an
    # outlet's effective Buffet Voice Calling Settings (playback values).
    path('api/buffet-voice-audio/', buffet_voice_announcement.buffet_voice_audio, name='buffet_voice_audio'),
    path('api/buffet-calling-settings/', buffet_calling_settings_public.buffet_calling_settings, name='buffet_calling_settings'),
    # Dine Flash Buffet only (404 elsewhere): read-only order status changes for the background poll.
    path('api/buffet-live-status/', buffet_live_status.buffet_live_status, name='buffet_live_status'),
    # Hospital Flash only (404 elsewhere): bell + spoken patient announcement WAV, and an
    # outlet's effective Hospital Voice Calling Settings (playback values).
    path('api/hospital-voice-audio/', hospital_voice_announcement.hospital_voice_audio, name='hospital_voice_audio'),
    path('api/hospital-calling-settings/', hospital_calling_settings_public.hospital_calling_settings, name='hospital_calling_settings'),
    path('api/hospital-live-status/', hospital_live_status.hospital_live_status, name='hospital_live_status'),
    path('api/utility_list/',views.utility_list,name='utility_list'),
    # ⚠️ TEMP DIAGNOSTIC (iOS push-delivery chain). Remove with the `[diag]` logs.
    path('api/dine_flash_client_diag/', views.dine_flash_client_diag, name='dine_flash_client_diag'),
    # Hospital Flash Called-flow diagnostic breadcrumbs → orders.log (HF only).
    path(
        'api/hospital_flash_client_diag/',
        views.hospital_flash_client_diag,
        name='hospital_flash_client_diag',
    ),
    # DineFlash Buffet System URLs
    path('api/buffet_submit_order/', buffet_views.buffet_submit_order, name='buffet_submit_order'),
    path(
        'api/buffet/resolve_order_lookup/',
        buffet_views.resolve_order_lookup,
        name='buffet_resolve_order_lookup',
    ),
    path(
        'api/buffet/active_orders/',
        buffet_views.list_active_orders,
        name='buffet_active_orders',
    ),
    path(
        'api/dine_flash/active_bookings/',
        views.list_active_dine_flash_bookings,
        name='dine_flash_active_bookings',
    ),
    path('api/buffet/utility-login/', buffet_views.buffet_utility_login, name='buffet_utility_login'),
    path(
        'api/buffet/outlet-manager-login/',
        buffet_views.buffet_outlet_manager_login,
        name='buffet_outlet_manager_login',
    ),
    path('buffet/table_booking/', buffet_views.buffet_table_booking, name='buffet_table_booking'),
    path('buffet/utility_selection/', buffet_views.buffet_utility_selection, name='buffet_utility_selection'),
    path('buffet/combined_options/', buffet_views.buffet_combined_options, name='buffet_combined_options'),
    path('buffet/order_confirmation/', buffet_views.buffet_order_confirmation, name='buffet_order_confirmation'),
    # Hospital Flash URLs
    path(
        'hospital/patient_registration/',
        hospital_views.hospital_patient_registration,
        name='hospital_patient_registration',
    ),
    path(
        'hospital/department_selection/',
        hospital_views.hospital_department_selection,
        name='hospital_department_selection',
    ),
    path(
        'hospital/registration_confirmation/',
        hospital_views.hospital_registration_confirmation,
        name='hospital_registration_confirmation',
    ),
    path(
        'api/hospital_patient_submit/',
        hospital_views.hospital_patient_submit,
        name='hospital_patient_submit',
    ),
]
