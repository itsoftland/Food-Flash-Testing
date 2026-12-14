"""
core/config/labels.py

Centralized label configuration for multi-flavour projects.
Used by context processors to dynamically inject flavour-specific
labels into templates (e.g., Food Flash, Airline Flash).
"""

# ----------------------------
# Default Label Configuration
# ----------------------------
DEFAULT = {
    "sidebar": {
        "dashboard": "Dashboard",
        "company": "Company",
        "register_company": "Register Company",
        "company_list": "Company List",
        "create_outlet": "Create Outlet",
        "outlet_list": "Outlet List",
        "outlet_update":"Outlet Update",
        "order_update": "Order Update",
        "total_orders":"Total Orders",
        "order_details":"Orders Details",
        "configurations":"Configurations",
        "utilities":"Utilities",
        "new_utility":"New Utility"
    },
    "dashboard": {
        "title": "Dashboard",
        "body": "You can manage companies and view analytics from here.",
    },
    "company_dashboard": {
        "title": "Dashboard",
    },
    "outlet_list":{
        "title":"You can manage companies from here."
    },
    "outlet_list_page": {
        "title": "Outlet List",
        "vendor_id": "Vendor ID",
        "name": "Outlet Name",
        "alias_name": "Alias Name",
        "location": "Location",
        "company_name": "Company Name",
        "loading": "Loading outlets…",
        "empty": "No outlets found.",
        "error": "Error loading outlets",
    },
    "company_list_page": {
        "title": "Company List",
        "company_name": "Company Name",
        "empty": "No companies registered yet.",
        "error": "Error loading company data",
    },
    "outlet_update": {
        "outlet_name": "Outlet Name",
        "outlet_alias_name": "Outlet Alias Name",
        "button":"Update Outlet Data"
    },
    "create_user":{
        "outlet":"Outlet",
        "select_outlet":"Select Outlet"
    },
    "registration": {
        "title": "Company Registration",
        "company_name": "Company Name",
        "contact_phone": "Contact Number",
        "email": "Company Email",
        "gst": "GST",
        "contact_person": "Contact Person",
        "contact_phone": "Contact Phone Number",
        "address1": "Company Address 1",
        "address2": "Company Address 2",
        "state": "State",
        "city": "City",
        "username": "Username",
        "password": "Password",
        "submit_button": "Register Company",
    },
}


# ----------------------------
# Food Flash Label Configuration
# ----------------------------
FOOD_FLASH = {
    "sidebar": {
        "dashboard": "Dashboard",
        "company": "Restaurant",
        "register_company": "Register Restaurant",
        "company_list": "Restaurant List",
        "create_outlet": "Create Outlet",
        "outlet_list": "Outlet List",
        "outlet_update":"Update Outlet Data",
        "order_update": "Order Update",
        "total_orders":"Total Orders",
        "order_details":"Orders Details",
        "configurations":"Configurations",
        "utilities":"Utilities",
        "new_utility":"New Utility"
    },
    "dashboard": {
        "title": "Food Flash Dashboard",
        "body": "You can manage companies and view analytics from here.",
    },
    "company_dashboard": {
        "title": "Company Dashboard",
    },
    "outlet_list":{
        "title":"You can manage outlets from here."
    },
    "outlet_update": {
        "outlet_name": "Outlet Name",
        "outlet_alias_name": "Outlet Alias Name",
        "button":"Update Outlet Data"
    },
    "create_user":{
        "outlet":"Outlet",
        "select_outlet":"Select Outlet"
    },
    "registration": {
        "title": "Restaurant Registration",
        "company_name": "Restaurant Name",
        "contact_phone": "Contact Number",
        "email": "Restaurant Email",
        "gst": "GST Number",
        "contact_person": "Manager Name",
        "contact_manager_phone": "Manager Contact Number",
        "address1": "Restaurant Address 1",
        "address2": "Restaurant Address 2",
        "state": "State",
        "city": "City",
        "username": "Username",
        "password": "Password",
        "submit_button": "Register Restaurant",
    },
    "select_outlet_modal": {
        "title": "Select Outlet",
        "instruction": "Please select your outlet to proceed.",
    },

}


# ----------------------------
# Airline Flash Label Configuration
# ----------------------------
AIRLINE_FLASH = {
    "sidebar": {
        "dashboard": "Dashboard",
        "company": "Airline",
        "register_company": "Register Airline",
        "company_list": "Airline List",
        "create_outlet": "Add Airport",
        "outlet_list": "Airport List",
        "outlet_update":"Update Airport Data",
        "order_update": "Flight Update",
        "total_orders":"Total Passengers",
        "order_details":"Passenger Details",
        "configurations":"Configurations",
        "utilities":"Utilities",
        "new_utility":"New Utility"
    },
    "dashboard": {
        "title": "Airline Flash Dashboard",
        "body": "You can manage Airports and view analytics from here.",
    },
    "company_dashboard": {
        "title": "Airline Dashboard",
    },
    "outlet_list":{
        "title":"You can manage airports from here."
    },
    "outlet_update": {
        "outlet_name": "Airport Name",
        "outlet_alias_name": "Airport Alias Name",
        "button":"Update Airport Data"
    },
    "create_user":{
        "outlet":"Airport",
        "select_outlet":"Select Airport"
    },
    "registration": {
        "title": "Airline Registration",
        "company_name": "Airline Name",
        "contact_phone": "Contact Number",
        "email": "Airline Email",
        "gst": "GST / Tax ID",
        "contact_person": "Ground Manager",
        "contact_manager_phone": "Manager Contact Number",
        "address1": "Head Office Address 1",
        "address2": "Head Office Address 2",
        "state": "State",
        "city": "City",
        "username": "Username",
        "password": "Password",
        "submit_button": "Register Airline",
    },
    "select_outlet_modal": {
        "title": "Select Airport",
        "instruction": "Please select your airport to proceed.",
    },
}
# ----------------------------
# Dine Flash Label Configuration
# ----------------------------
DINE_FLASH = {
    "sidebar": {
        "dashboard": "Dashboard",
        "company": "Restaurant",
        "register_company": "Register Restaurant",
        "company_list": "Restaurant List",
        "create_outlet": "Create Outlet",
        "outlet_list": "Outlet List",
        "outlet_update":"Update Outlet Data",
        "order_update": "Table Allot",
        "total_orders":"Total Bookings",
        "order_details":"Booking Details",
        "configurations":"Settings",
        "utilities":"Utilities",
        "new_utility":"New Utility"
    },
    "dashboard": {
        "title": "Dine Flash Dashboard",
        "body": "You can manage restaurants and view analytics from here.",
    },
    "company_dashboard": {
        "title": "Company Dashboard",
    },
    "outlet_list":{
        "title":"You can manage outlets from here."
    },
    "outlet_list_page": {
        "title": "Outlet List",
        "vendor_id": "Vendor ID",
        "name": "Outlet Name",
        "alias_name": "Alias Name",
        "location": "Location",
        "company_name": "Restaurant Name",
        "loading": "Loading outlets…",
        "empty": "No outlets found.",
        "error": "Error loading outlets",
    },
    "company_list_page": {
        "title": "Restaurant List",
        "company_name": "Restaurant Name",
        "empty": "No restaurants registered yet.",
        "error": "Error loading restaurant data",
    },
    "outlet_update": {
        "outlet_name": "Outlet Name",
        "outlet_alias_name": "Outlet Alias Name",
        "button":"Update Outlet Data"
    },
    "create_user":{
        "outlet":"Outlet",
        "select_outlet":"Select Outlet"
    },
    "registration": {
        "title": "Restaurant Registration",
        "company_name": "Restaurant Name",
        "contact_phone": "Contact Number",
        "email": "Restaurant Email",
        "gst": "GST Number",
        "contact_person": "Manager Name",
        "contact_manager_phone": "Manager Contact Number",
        "address1": "Restaurant Address 1",
        "address2": "Restaurant Address 2",
        "state": "State",
        "city": "City",
        "username": "Username",
        "password": "Password",
        "submit_button": "Register Restaurant",
    },
    "create_outlet_page": {
        "company": "Restaurant",
    },
    "select_outlet_modal": {
        "title": "Select Outlet",
        "instruction": "Please select your outlet to proceed.",
    },
}

# ----------------------------
# Dine Flash Buffet Label Configuration
# ----------------------------
DINE_FLASH_BUFFET = {
    "sidebar": {
        "dashboard": "Dashboard",
        "company": "Restaurant",
        "register_company": "Register Restaurant",
        "company_list": "Restaurant List",
        "create_outlet": "Create Outlet",
        "outlet_list": "Outlet List",
        "outlet_update":"Update Outlet Data",
        "order_update": "Table Allot",
        "total_orders":"Total Orders",
        "order_details":"Order Details",
        "configurations":"Configurations",
        "utilities":"Food / Utility",
        "new_utility":"New Food Counter"
    },
    "dashboard": {
        "title": "Dine Flash Buffet Dashboard",
        "body": "You can manage restaurants and view analytics from here.",
    },
    "company_dashboard": {
        "title": "Company Dashboard",
    },
    "outlet_list":{
        "title":"You can manage outlets from here."
    },
    "outlet_list_page": {
        "title": "Outlet List",
        "vendor_id": "Vendor ID",
        "name": "Outlet Name",
        "alias_name": "Alias Name",
        "location": "Location",
        "company_name": "Restaurant Name",
        "loading": "Loading outlets…",
        "empty": "No outlets found.",
        "error": "Error loading outlets",
    },
    "company_list_page": {
        "title": "Restaurant List",
        "company_name": "Restaurant Name",
        "empty": "No restaurants registered yet.",
        "error": "Error loading restaurant data",
    },
    "outlet_update": {
        "outlet_name": "Outlet Name",
        "outlet_alias_name": "Outlet Alias Name",
        "button":"Update Outlet Data"
    },
    "create_user":{
        "outlet":"Outlet",
        "select_outlet":"Select Outlet"
    },
    "registration": {
        "title": "Restaurant Registration",
        "company_name": "Restaurant Name",
        "contact_phone": "Contact Number",
        "email": "Restaurant Email",
        "gst": "GST Number",
        "contact_person": "Manager Name",
        "contact_manager_phone": "Manager Contact Number",
        "address1": "Restaurant Address 1",
        "address2": "Restaurant Address 2",
        "state": "State",
        "city": "City",
        "username": "Username",
        "password": "Password",
        "submit_button": "Register Restaurant",
    },
    "create_outlet_page": {
        "company": "Restaurant",
    },
    "select_outlet_modal": {
        "title": "Select Outlet",
        "instruction": "Please select your outlet to proceed.",
    },
}

# ----------------------------
# Hospital Flash Label Configuration
# ----------------------------
HOSPITAL_FLASH = {
    "sidebar": {
        "dashboard": "Dashboard",
        "company": "Hospital",
        "register_company": "Register Hospital",
        "company_list": "Hospital List",
        "create_outlet": "Create Branch",
        "outlet_list": "Branch List",
        "outlet_update": "Update Branch Data",
        "order_update": "Queue Update",
        "total_orders": "Total Patients",
        "order_details": "Patient Details",
        "configurations": "Configurations",
        "utilities": "Departments",
        "manage_utilities": "Manage Departments",
        "new_utility": "New Department",
    },
    "dashboard": {
        "title": "Hospital Flash Dashboard",
        "body": "You can manage hospitals and view analytics from here.",
    },
    "company_dashboard": {
        "title": "Hospital Dashboard",
    },
    "outlet_list": {
        "title": "You can manage branches from here.",
    },
    "outlet_list_page": {
        "title": "Branch List",
        "vendor_id": "Vendor ID",
        "name": "Branch Name",
        "alias_name": "Alias Name",
        "location": "Location",
        "company_name": "Hospital Name",
        "loading": "Loading branches…",
        "empty": "No branches found.",
        "error": "Error loading branches",
    },
    "company_list_page": {
        "title": "Hospital List",
        "company_name": "Hospital Name",
        "empty": "No hospitals registered yet.",
        "error": "Error loading hospital data",
    },
    "create_outlet_page": {
        "title": "New Branch",
        "button": "Create Branch",
        "outlet_name": "Branch Name",
        "outlet_alias_name": "Branch Alias Name",
        "company": "Hospital",
        "select_company": "Select Hospital",
    },
    "outlet_update": {
        "outlet_name": "Branch Name",
        "outlet_alias_name": "Branch Alias Name",
        "button": "Update Branch Data",
    },
    "create_user": {
        "outlet": "Branch",
        "select_outlet": "Select Branch",
    },
    "registration": {
        "title": "Hospital Registration",
        "company_name": "Hospital Name",
        "contact_phone": "Contact Number",
        "email": "Hospital Email",
        "gst": "Registration Number",
        "contact_person": "Administrator Name",
        "contact_manager_phone": "Administrator Contact Number",
        "address1": "Hospital Address 1",
        "address2": "Hospital Address 2",
        "state": "State",
        "city": "City",
        "username": "Username",
        "password": "Password",
        "submit_button": "Register Hospital",
    },
    "select_outlet_modal": {
        "title": "Select Outlet",
        "instruction": "Please select your outlet to proceed.",
    },
}

# ----------------------------
# CMS (Complaint Management System) Label Configuration
# ----------------------------
CMS = {
    "sidebar": {
        "dashboard": "Dashboard",
        "company": "Company",
        "register_company": "Register Company",
        "company_list": "Company List",
        "create_outlet": "Create Branch",
        "outlet_list": "Branch List",
        "outlet_update": "Update Branch Data",
        "order_update": "Complaints",
        "total_orders": "Total Complaints",
        "order_details": "Complaint Details",
        "configurations": "Configurations",
        "utilities": "Departments",
        "manage_utilities": "Manage Departments",
        "new_utility": "New Department",
        "cms_products": "Products",
        "cms_components": "Components / Subparts",
        "cms_complaint_types": "Complaint Types",
    },
    "dashboard": {
        "title": "CMS Dashboard",
        "body": "You can manage companies, branches, and complaint configurations from here.",
    },
    "company_dashboard": {
        "title": "Company Dashboard",
    },
    "outlet_list": {
        "title": "You can manage branches from here.",
    },
    "outlet_list_page": {
        "title": "Branch List",
        "vendor_id": "Branch ID",
        "name": "Branch Name",
        "alias_name": "Alias Name",
        "location": "Location",
        "company_name": "Company Name",
        "loading": "Loading branches…",
        "empty": "No branches found.",
        "error": "Error loading branches",
    },
    "company_list_page": {
        "title": "Company List",
        "company_name": "Company Name",
        "empty": "No companies registered yet.",
        "error": "Error loading company data",
    },
    "create_outlet_page": {
        "title": "New Branch",
        "button": "Create Branch",
        "outlet_name": "Branch Name",
        "outlet_alias_name": "Branch Alias Name",
        "company": "Company",
        "select_company": "Select Company",
    },
    "outlet_update": {
        "outlet_name": "Branch Name",
        "outlet_alias_name": "Branch Alias Name",
        "button": "Update Branch Data",
    },
    "create_user": {
        "outlet": "Branch",
        "select_outlet": "Select Branch",
    },
    "registration": {
        "title": "Company Registration",
        "company_name": "Company Name",
        "contact_phone": "Contact Number",
        "email": "Company Email",
        "gst": "GST / Registration Number",
        "contact_person": "Administrator Name",
        "contact_manager_phone": "Administrator Contact Number",
        "address1": "Company Address 1",
        "address2": "Company Address 2",
        "state": "State",
        "city": "City",
        "username": "Username",
        "password": "Password",
        "submit_button": "Register Company",
    },
    "select_outlet_modal": {
        "title": "Select Branch",
        "instruction": "Please select your branch to proceed.",
    },
}

# ----------------------------
# Mapping of Project Key → Labels
# ----------------------------
LABELS = {
    "default": DEFAULT,
    "food_flash": FOOD_FLASH,
    "airline_flash": AIRLINE_FLASH,
    "dine_flash": DINE_FLASH,
    "dine_flash_buffet": DINE_FLASH_BUFFET,
    "hospital_flash": HOSPITAL_FLASH,
    "cms": CMS,
}
