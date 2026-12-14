"""
core/config/icons.py

Centralized icon configuration for multi-flavour projects.
Used by context processors to dynamically inject flavour-specific
icons into templates (e.g., Food Flash, Airline Flash).
"""

# ----------------------------
# Default Icon Configuration
# ----------------------------
DEFAULT = {
    "sidebar": {
        "outlet_list": "fas fa-store",
        "configurations": "fas fa-cogs",
        "utilities": "fas fa-wrench",
    }
}

# ----------------------------
# Food Flash Icon Configuration
# ----------------------------
FOOD_FLASH = {
    "sidebar": {
        "outlet_list": "fas fa-store",
        "configurations": "fas fa-cogs",
        "utilities": "fas fa-wrench",
    }
}

# ----------------------------
# Airline Flash Icon Configuration
# ----------------------------
AIRLINE_FLASH = {
    "sidebar": {
        "outlet_list": "fas fa-plane-departure",
        "configurations": "fas fa-cogs",
        "utilities": "fas fa-wrench",
    }
}


# ----------------------------
# DINE Flash Icon Configuration
# ----------------------------
DINE_FLASH = {
    "sidebar": {
        "outlet_list": "fas fa-store",
        "configurations": "fas fa-cogs",
        "utilities": "fas fa-wrench",
    }
}

# ----------------------------
# Hospital Flash Icon Configuration
# ----------------------------
HOSPITAL_FLASH = {
    "sidebar": {
        "outlet_list": "fas fa-hospital",
        "configurations": "fas fa-cogs",
        "utilities": "fas fa-stethoscope",
    }
}

# ----------------------------
# CMS Icon Configuration
# ----------------------------
CMS = {
    "sidebar": {
        "outlet_list": "fas fa-building",
        "configurations": "fas fa-cogs",
        "utilities": "fas fa-sitemap",
        "cms_products": "fas fa-box-open",
        "cms_components": "fas fa-puzzle-piece",
        "cms_complaint_types": "fas fa-tags",
    }
}

# ----------------------------
# Mapping of Project Key → Icon Sets
# ----------------------------
ICONS = {
    "default": DEFAULT,
    "food_flash": FOOD_FLASH,
    "airline_flash": AIRLINE_FLASH,
    "dine_flash": DINE_FLASH,
    "hospital_flash": HOSPITAL_FLASH,
    "cms": CMS,
}
