"""
Centralized role configuration for multi-flavour projects.
This file provides backend → frontend roles mapping.
"""

ROLES = {
    "food_flash": {
        "admin_manager": "Admin Manager",
        "outlet_manager": "Outlet Manager",
        "outlet_staff": "Outlet Staff",
        "web_user": "Web Manager",
    },

    "airline_flash": {
        # "airline_manager": "Airline Manager",
        # "gate_manager": "Gate Manager",
        "airport_manager": "Airport Manager",
        # "web_user": "Airline Web Manager",
    },
    "dine_flash": {
        "admin_manager": "Admin Manager",
        "outlet_manager": "Outlet Manager",
    },
    "dine_flash_buffet": {
        "admin_manager": "Admin Manager",
        "outlet_manager": "Outlet Manager",
        "utility_user": "Kitchen Staff",
    },
    "hospital_flash": {
        "admin_manager": "Admin Manager",
        "outlet_manager": "Outlet Manager",
        "utility_user": "Department User",
    },
    "cms": {
        "outlet_manager": "Branch Manager",
        "outlet_staff": "Staff",
    },
}
