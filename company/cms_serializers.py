"""
Serializers for CMS Phase 1 Company Admin configuration entities.

Departments are existing branch-owned `Utility` rows; products reference them
through `CMSProduct.departments`.
"""

from rest_framework import serializers

from vendors.models import (
    CMSComplaintType,
    CMSProduct,
    CMSProductComponent,
)


def _vendor_payload(vendor):
    return {
        "id": vendor.id,
        "vendor_id": vendor.vendor_id,
        "name": vendor.name,
        "location": vendor.location or "",
    }


class CMSProductSerializer(serializers.ModelSerializer):
    vendor_id = serializers.IntegerField(source="vendor.vendor_id", read_only=True)
    vendor_name = serializers.CharField(source="vendor.name", read_only=True)
    vendor_info = serializers.SerializerMethodField()
    departments = serializers.SerializerMethodField()
    components_count = serializers.IntegerField(read_only=True, default=0)

    class Meta:
        model = CMSProduct
        fields = [
            "id",
            "name",
            "code",
            "description",
            "is_active",
            "vendor_id",
            "vendor_name",
            "vendor_info",
            "departments",
            "components_count",
            "created_at",
            "updated_at",
        ]
        read_only_fields = fields

    def get_vendor_info(self, obj):
        return _vendor_payload(obj.vendor)

    def get_departments(self, obj):
        return [
            {
                "id": utility.id,
                "name": utility.display_name or utility.utility_name,
                "is_active": utility.is_active,
            }
            for utility in obj.departments.all()
        ]


class CMSProductComponentSerializer(serializers.ModelSerializer):
    product_id = serializers.IntegerField(source="product.id", read_only=True)
    product_name = serializers.CharField(source="product.name", read_only=True)
    vendor_id = serializers.IntegerField(source="product.vendor.vendor_id", read_only=True)
    vendor_name = serializers.CharField(source="product.vendor.name", read_only=True)

    class Meta:
        model = CMSProductComponent
        fields = [
            "id",
            "product_id",
            "product_name",
            "vendor_id",
            "vendor_name",
            "name",
            "code",
            "description",
            "is_active",
            "created_at",
            "updated_at",
        ]
        read_only_fields = fields


class CMSComplaintTypeSerializer(serializers.ModelSerializer):
    class Meta:
        model = CMSComplaintType
        fields = [
            "id",
            "name",
            "code",
            "description",
            "is_active",
            "created_at",
            "updated_at",
        ]
        read_only_fields = fields
