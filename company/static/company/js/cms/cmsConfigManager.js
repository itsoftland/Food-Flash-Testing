document.addEventListener("DOMContentLoaded", async () => {
  if (!window.BASE) {
    throw new Error("window.BASE is not defined");
  }

  const root = document.getElementById("cms-config-root");
  if (!root) return;

  const entity = root.dataset.cmsEntity;
  const authModule = await import(`${window.BASE}static/utils/js/services/authFetchService.js`);
  const apiModule = await import(`${window.BASE}static/utils/js/apiEndpoints.js`);
  const modalModule = await import(`${window.BASE}static/utils/js/services/modalService.js`);

  const fetchWithAutoRefresh = authModule.fetchWithAutoRefresh;
  const API_ENDPOINTS = apiModule.API_ENDPOINTS;
  const ModalService = modalModule.ModalService;

  // Configuration records are deactivated, never deleted.
  const ENTITY_CONFIG = {
    products: {
      singular: "Product",
      listKey: "products",
      listUrl: API_ENDPOINTS.CMS_PRODUCTS,
      detailUrl: API_ENDPOINTS.CMS_PRODUCT_DETAIL,
      toggleUrl: API_ENDPOINTS.CMS_PRODUCT_TOGGLE,
    },
    components: {
      singular: "Component",
      listKey: "components",
      listUrl: API_ENDPOINTS.CMS_COMPONENTS,
      detailUrl: API_ENDPOINTS.CMS_COMPONENT_DETAIL,
      toggleUrl: API_ENDPOINTS.CMS_COMPONENT_TOGGLE,
    },
    complaint_types: {
      singular: "Complaint Type",
      listKey: "complaint_types",
      listUrl: API_ENDPOINTS.CMS_COMPLAINT_TYPES,
      detailUrl: API_ENDPOINTS.CMS_COMPLAINT_TYPE_DETAIL,
      toggleUrl: API_ENDPOINTS.CMS_COMPLAINT_TYPE_TOGGLE,
    },
  };

  const cfg = ENTITY_CONFIG[entity];
  if (!cfg) return;

  const tbody = document.getElementById("cms-tbody");
  const emptyState = document.getElementById("cms-empty-state");
  const vendorFilter = document.getElementById("cms-vendor-filter");
  const productFilter = document.getElementById("cms-product-filter");
  const searchInput = document.getElementById("cms-search-input");
  const statusFilter = document.getElementById("cms-status-filter");
  const addBtn = document.getElementById("cms-add-btn");

  const modalEl = document.getElementById("cmsEntityModal");
  const modalInstance = modalEl ? new bootstrap.Modal(modalEl) : null;
  const modalTitle = document.getElementById("cmsEntityModalLabel");
  const form = document.getElementById("cms-entity-form");
  const formError = document.getElementById("cms-form-error");

  const fieldId = document.getElementById("cms-field-id");
  const fieldVendor = document.getElementById("cms-field-vendor");
  const fieldDepartments = document.getElementById("cms-field-departments");
  const fieldProduct = document.getElementById("cms-field-product");
  const fieldName = document.getElementById("cms-field-name");
  const fieldCode = document.getElementById("cms-field-code");
  const fieldDescription = document.getElementById("cms-field-description");
  const fieldActive = document.getElementById("cms-field-active");

  let itemsCache = [];
  let productsCache = [];

  function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text ?? "";
    return div.innerHTML;
  }

  function showFormError(msg) {
    if (!formError) return;
    formError.textContent = msg;
    formError.classList.remove("d-none");
  }

  function clearFormError() {
    if (!formError) return;
    formError.textContent = "";
    formError.classList.add("d-none");
  }

  async function loadVendors() {
    if (!vendorFilter && !fieldVendor) return;
    try {
      const resp = await fetchWithAutoRefresh(API_ENDPOINTS.GET_VENDORS, { method: "GET" });
      if (!resp.ok) return;
      const data = await resp.json();
      const vendors = data.vendors || data || [];
      vendors.forEach((v) => {
        const label = v.location ? `${v.name} (${v.location})` : v.name;
        [vendorFilter, fieldVendor].forEach((select) => {
          if (!select) return;
          const opt = document.createElement("option");
          opt.value = v.vendor_id;
          opt.textContent = label;
          select.appendChild(opt);
        });
      });
    } catch (err) {
      console.error("Failed to load branches:", err);
    }
  }

  async function loadProductsForDropdown() {
    if (!productFilter && !fieldProduct) return;
    try {
      const resp = await fetchWithAutoRefresh(API_ENDPOINTS.CMS_PRODUCTS, { method: "GET" });
      if (!resp.ok) return;
      const data = await resp.json();
      productsCache = data.products || [];
      renderProductOptions();
    } catch (err) {
      console.error("Failed to load products:", err);
    }
  }

  // Product options follow the branch filter; when editing a component only
  // products of the component's own branch are offered.
  function renderProductOptions(lockedVendorId = null) {
    const filterVendorId = vendorFilter && vendorFilter.value ? Number(vendorFilter.value) : null;
    const fill = (select, placeholder, vendorId) => {
      if (!select) return;
      const current = select.value;
      select.innerHTML = `<option value="">${placeholder}</option>`;
      productsCache
        .filter((p) => vendorId === null || p.vendor_id === vendorId)
        .forEach((p) => {
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = `${p.name} (${p.vendor_name})`;
          select.appendChild(opt);
        });
      select.value = current;
    };
    fill(productFilter, "All Products", filterVendorId);
    fill(fieldProduct, "Select Product", lockedVendorId);
  }

  async function loadDepartmentOptions(vendorId, selectedIds = []) {
    if (!fieldDepartments) return;
    if (!vendorId) {
      fieldDepartments.innerHTML = '<span class="text-muted small">Select a branch to load its departments.</span>';
      return;
    }
    fieldDepartments.innerHTML = '<span class="text-muted small">Loading departments…</span>';
    try {
      const resp = await fetchWithAutoRefresh(
        `${API_ENDPOINTS.GET_UTILITIES}?vendor_id=${encodeURIComponent(vendorId)}`,
        { method: "GET" }
      );
      const data = await resp.json();
      if (!resp.ok) {
        fieldDepartments.innerHTML = `<span class="text-danger small">${escapeHtml(data.error || "Unable to load departments.")}</span>`;
        return;
      }
      const departments = data.utilities || [];
      if (departments.length === 0) {
        fieldDepartments.innerHTML = '<span class="text-muted small">No departments configured for this branch.</span>';
        return;
      }
      const selected = new Set(selectedIds.map(Number));
      fieldDepartments.innerHTML = departments
        .map((d) => {
          const name = d.display_name || d.utility_name;
          const inactive = d.is_active ? "" : ' <span class="text-muted">(inactive)</span>';
          return `
            <div class="form-check">
              <input class="form-check-input cms-department-option" type="checkbox" value="${d.id}" id="cms-dept-${d.id}" ${selected.has(d.id) ? "checked" : ""}>
              <label class="form-check-label" for="cms-dept-${d.id}">${escapeHtml(name)}${inactive}</label>
            </div>
          `;
        })
        .join("");
    } catch (err) {
      console.error("Failed to load departments:", err);
      fieldDepartments.innerHTML = '<span class="text-danger small">Unable to load departments.</span>';
    }
  }

  function selectedDepartmentIds() {
    if (!fieldDepartments) return [];
    return Array.from(fieldDepartments.querySelectorAll(".cms-department-option:checked")).map((el) =>
      Number(el.value)
    );
  }

  function buildQueryUrl() {
    const params = new URLSearchParams();
    if (vendorFilter && vendorFilter.value) params.set("vendor_id", vendorFilter.value);
    if (productFilter && productFilter.value) params.set("product_id", productFilter.value);
    if (statusFilter && statusFilter.value) params.set("status", statusFilter.value);
    if (searchInput && searchInput.value.trim()) params.set("search", searchInput.value.trim());
    const qs = params.toString();
    return qs ? `${cfg.listUrl}?${qs}` : cfg.listUrl;
  }

  function renderStatusBadge(isActive) {
    return isActive
      ? '<span class="badge bg-success">Active</span>'
      : '<span class="badge bg-secondary">Inactive</span>';
  }

  function renderDepartments(item) {
    const departments = item.departments || [];
    if (departments.length === 0) return '<span class="text-muted">—</span>';
    return departments
      .map((d) => `<span class="badge bg-light text-dark border me-1">${escapeHtml(d.name)}</span>`)
      .join("");
  }

  function renderRow(item) {
    const toggleLabel = item.is_active ? "Deactivate" : "Activate";
    const actionsHtml = `
      <div class="d-flex gap-1">
        <button type="button" class="btn btn-sm btn-outline-primary cms-edit-btn" data-id="${item.id}" title="Edit">
          <i class="fas fa-edit"></i>
        </button>
        <button type="button" class="btn btn-sm btn-outline-warning cms-toggle-btn" data-id="${item.id}" title="${toggleLabel}">
          <i class="fas fa-power-off"></i>
        </button>
      </div>
    `;

    const codeCell = item.code ? `<code>${escapeHtml(item.code)}</code>` : '<span class="text-muted">—</span>';
    const descCell = item.description ? escapeHtml(item.description) : '<span class="text-muted">—</span>';

    if (entity === "products") {
      return `
        <tr>
          <td><strong>${escapeHtml(item.name)}</strong></td>
          <td>${codeCell}</td>
          <td>${escapeHtml(item.vendor_name)}</td>
          <td>${renderDepartments(item)}</td>
          <td><span class="badge bg-light text-dark border">${item.components_count ?? 0}</span></td>
          <td>${descCell}</td>
          <td>${renderStatusBadge(item.is_active)}</td>
          <td>${actionsHtml}</td>
        </tr>
      `;
    }
    if (entity === "components") {
      return `
        <tr>
          <td><strong>${escapeHtml(item.name)}</strong></td>
          <td>${codeCell}</td>
          <td>${escapeHtml(item.product_name)}</td>
          <td>${escapeHtml(item.vendor_name)}</td>
          <td>${descCell}</td>
          <td>${renderStatusBadge(item.is_active)}</td>
          <td>${actionsHtml}</td>
        </tr>
      `;
    }
    // complaint_types (company-level)
    return `
      <tr>
        <td><strong>${escapeHtml(item.name)}</strong></td>
        <td>${codeCell}</td>
        <td>${descCell}</td>
        <td>${renderStatusBadge(item.is_active)}</td>
        <td>${actionsHtml}</td>
      </tr>
    `;
  }

  async function loadItems() {
    try {
      const resp = await fetchWithAutoRefresh(buildQueryUrl(), { method: "GET" });
      const data = await resp.json();
      if (!resp.ok) {
        ModalService.showError(data.error || "Failed to load configuration items.");
        return;
      }
      itemsCache = data[cfg.listKey] || [];
      if (itemsCache.length === 0) {
        tbody.innerHTML = "";
        emptyState.style.display = "block";
      } else {
        emptyState.style.display = "none";
        tbody.innerHTML = itemsCache.map(renderRow).join("");
      }
    } catch (err) {
      console.error("Failed to load items:", err);
      ModalService.showError("Unable to load configuration data.");
    }
  }

  function openModal(item = null) {
    clearFormError();
    form.reset();
    if (item) {
      modalTitle.textContent = `Edit ${cfg.singular}`;
      fieldId.value = item.id;
      fieldName.value = item.name || "";
      fieldCode.value = item.code || "";
      fieldDescription.value = item.description || "";
      fieldActive.checked = Boolean(item.is_active);
      if (fieldVendor) {
        fieldVendor.value = item.vendor_id ?? "";
        fieldVendor.disabled = true;
        loadDepartmentOptions(item.vendor_id, (item.departments || []).map((d) => d.id));
      }
      if (fieldProduct) {
        renderProductOptions(item.vendor_id ?? null);
        fieldProduct.value = item.product_id ?? "";
      }
    } else {
      modalTitle.textContent = `Add ${cfg.singular}`;
      fieldId.value = "";
      fieldActive.checked = true;
      if (fieldVendor) {
        fieldVendor.disabled = false;
        loadDepartmentOptions(fieldVendor.value);
      }
      if (fieldProduct) renderProductOptions(null);
    }
    modalInstance?.show();
  }

  if (addBtn) {
    addBtn.addEventListener("click", () => openModal(null));
  }

  if (fieldVendor) {
    fieldVendor.addEventListener("change", () => loadDepartmentOptions(fieldVendor.value));
  }

  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormError();

      const id = fieldId.value.trim();
      const payload = {
        name: fieldName.value.trim(),
        code: fieldCode.value.trim(),
        description: fieldDescription.value.trim(),
        is_active: fieldActive.checked,
      };
      if (fieldVendor && !id) payload.vendor_id = fieldVendor.value || null;
      if (fieldDepartments) payload.department_ids = selectedDepartmentIds();
      if (fieldProduct) payload.product_id = fieldProduct.value || null;

      const url = id ? cfg.detailUrl.replace("{id}", id) : cfg.listUrl;
      const method = id ? "PATCH" : "POST";

      try {
        const resp = await fetchWithAutoRefresh(url, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const result = await resp.json();
        if (!resp.ok) {
          showFormError(result.error || "Failed to save changes.");
          return;
        }
        modalInstance?.hide();
        await loadItems();
      } catch (err) {
        console.error("Save failed:", err);
        showFormError("An unexpected error occurred while saving.");
      }
    });
  }

  tbody.addEventListener("click", async (e) => {
    const editBtn = e.target.closest(".cms-edit-btn");
    const toggleBtn = e.target.closest(".cms-toggle-btn");

    if (editBtn) {
      const id = Number(editBtn.dataset.id);
      const item = itemsCache.find((x) => x.id === id);
      if (item) openModal(item);
      return;
    }

    if (toggleBtn) {
      const id = Number(toggleBtn.dataset.id);
      const url = cfg.toggleUrl.replace("{id}", id);
      try {
        const resp = await fetchWithAutoRefresh(url, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        const result = await resp.json();
        if (!resp.ok) {
          ModalService.showError(result.error || "Failed to update status.");
          return;
        }
        await loadItems();
      } catch (err) {
        console.error("Toggle status failed:", err);
        ModalService.showError("Unable to update status.");
      }
    }
  });

  if (vendorFilter) {
    vendorFilter.addEventListener("change", () => {
      if (productFilter) {
        productFilter.value = "";
        renderProductOptions();
      }
      loadItems();
    });
  }
  [productFilter, statusFilter].forEach((el) => {
    if (el) el.addEventListener("change", loadItems);
  });

  let searchTimer = null;
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadItems, 250);
    });
  }

  await Promise.all([loadVendors(), loadProductsForDropdown()]);
  await loadItems();
});
