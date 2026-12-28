// Hospital Flash ONLY — Voice Calling Settings page (company default + outlet overrides).
// Copy of the Buffet page script (company/static/company/js/dine_flash_buffet/callingSettings.js)
// pointed at the Hospital API. The "announce restaurant name" fields are shown as the hospital
// name (spoken at the start of "called" announcements).
document.addEventListener("DOMContentLoaded", async () => {
  if (!window.BASE) throw new Error("window.BASE is not defined");
  const root = document.getElementById("dcs-root");
  if (!root) return;

  const { fetchWithAutoRefresh } = await import(`${window.BASE}static/utils/js/services/authFetchService.js`);
  const { ModalService } = await import(`${window.BASE}static/utils/js/services/modalService.js`);
  const API_URL = `${window.BASE}company/api/hospital_calling_settings/`;

  const form = document.getElementById("dcs-form");
  const scopeSelect = document.getElementById("dcs-scope");
  const scopeHint = document.getElementById("dcs-scope-hint");
  const accentSelect = document.getElementById("dcs-voice-accent");
  const modeContinuous = document.getElementById("dcs-mode-continuous");
  const modeLimited = document.getElementById("dcs-mode-limited");
  const cardContinuous = document.getElementById("dcs-card-continuous");
  const cardLimited = document.getElementById("dcs-card-limited");
  const voiceEnabled = document.getElementById("dcs-voice-enabled");
  const announceName = document.getElementById("dcs-announce-name");
  const pronunciation = document.getElementById("dcs-pronunciation");
  const privacyNote = document.getElementById("dcs-privacy-note");
  const saveBtn = document.getElementById("dcs-save-btn");
  const clearBtn = document.getElementById("dcs-clear-btn");
  const applyAllBtn = document.getElementById("dcs-apply-all-btn");
  const formError = document.getElementById("dcs-form-error");
  const outletsBody = document.getElementById("dcs-outlets");
  const fieldEls = Array.from(form.querySelectorAll("[data-field]"));

  let state = null; // last GET payload
  const COMPANY = "company";

  const escapeHtml = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

  async function readJson(response) {
    const text = await response.text();
    try {
      return text ? JSON.parse(text) : {};
    } catch (_) {
      if (/<form[^>]*login/i.test(text)) return { error: "Your session has expired. Please log in again." };
      return { error: `Unexpected server response (HTTP ${response.status}).` };
    }
  }

  function outletLabel(o) {
    return o.alias_name || o.name || `Outlet ${o.vendor_id}`;
  }

  function selectedOutlet() {
    if (!state || scopeSelect.value === COMPANY) return null;
    return state.outlets.find((o) => String(o.id) === scopeSelect.value) || null;
  }

  function currentSettings() {
    const outlet = selectedOutlet();
    return outlet ? outlet.effective.settings : state.company_default.settings;
  }

  function clearErrors() {
    formError.textContent = "";
    form.querySelectorAll("[data-error-for]").forEach((el) => { el.textContent = ""; });
  }

  function showErrors(errors) {
    Object.entries(errors || {}).forEach(([field, message]) => {
      const el = form.querySelector(`[data-error-for="${field}"]`);
      if (el) el.textContent = message;
      else formError.textContent = `${formError.textContent} ${field}: ${message}`.trim();
    });
  }

  function syncDependentFields() {
    const limited = modeLimited.checked;
    cardContinuous.classList.toggle("active", !limited);
    cardLimited.classList.toggle("active", limited);
    const nameOn = announceName.checked && voiceEnabled.checked;
    pronunciation.disabled = !nameOn;
    privacyNote.classList.toggle("d-none", !announceName.checked);
    form.querySelectorAll("[data-limited-only]").forEach((el) => {
      el.classList.toggle("dcs-disabled", !limited);
      el.querySelectorAll("input").forEach((input) => { input.disabled = !limited; });
    });
  }

  function fillForm(values) {
    fieldEls.forEach((el) => {
      const value = values[el.dataset.field];
      if (el.type === "checkbox") el.checked = Boolean(value);
      else el.value = value ?? "";
    });
    modeLimited.checked = values.voice_call_mode === "limited";
    modeContinuous.checked = !modeLimited.checked;
    syncDependentFields();
  }

  function readForm() {
    const out = {};
    fieldEls.forEach((el) => {
      const field = el.dataset.field;
      if (el.type === "checkbox") out[field] = el.checked;
      else if (el.type === "number") out[field] = el.value === "" ? null : Number(el.value);
      else out[field] = el.value.trim();
    });
    out.voice_call_mode = modeLimited.checked ? "limited" : "continuous";
    // Values of fields hidden by continuous mode are kept as they were.
    const current = currentSettings();
    if (!modeLimited.checked) {
      out.voice_repeat_count = current.voice_repeat_count;
      out.locked_repeat_enabled = current.locked_repeat_enabled;
      out.locked_repeat_max = current.locked_repeat_max;
    }
    if (!out.announce_restaurant_name || !out.voice_enabled) out.voice_pronunciation_text = current.voice_pronunciation_text;
    return out;
  }

  function renderScopeOptions(keep) {
    const options = [`<option value="${COMPANY}">Company default (all outlets without their own settings)</option>`];
    state.outlets.forEach((o) => {
      const tag = o.has_override ? "own settings" : "uses company default";
      options.push(`<option value="${o.id}">${escapeHtml(outletLabel(o))} — ${tag}</option>`);
    });
    scopeSelect.innerHTML = options.join("");
    const values = Array.from(scopeSelect.options).map((op) => op.value);
    scopeSelect.value = values.includes(keep) ? keep : COMPANY;
  }

  function renderScope() {
    const outlet = selectedOutlet();
    if (!outlet) {
      scopeHint.textContent = "Saving the company default does not change outlets that have their own settings.";
    } else if (outlet.has_override) {
      scopeHint.textContent = "This outlet has its own settings.";
    } else {
      scopeHint.textContent = "This outlet uses the company default. Saving here gives it its own settings.";
    }
    clearBtn.classList.toggle("d-none", !(outlet && outlet.has_override));
    applyAllBtn.classList.toggle("d-none", Boolean(outlet));
    clearErrors();
    fillForm(currentSettings());
  }

  // Short names for the outlet table (the select shows the full labels from the API).
  const VOICE_NAMES = { indian: "Neerja", jenny: "Jenny" };
  function voiceName(value) {
    return VOICE_NAMES[value] || String(value || "Neerja");
  }

  function renderOutlets() {
    if (!state.outlets.length) {
      outletsBody.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-4">No outlets found.</td></tr>';
      return;
    }
    outletsBody.innerHTML = state.outlets.map((o) => {
      const s = o.effective.settings;
      const source = o.has_override
        ? '<span class="dcs-badge bg-warning text-dark">Own settings</span>'
        : '<span class="dcs-badge bg-light text-dark border">Company default</span>';
      const mode = s.voice_call_mode === "limited"
        ? `Limited (${s.voice_repeat_count} calls, ${s.locked_repeat_enabled ? `${s.locked_repeat_max} cycles` : "1 cycle"})`
        : "Continuous until OK / Snooze";
      return `<tr>
        <td>${escapeHtml(outletLabel(o))}<div class="small text-muted">${escapeHtml(o.location)}</div></td>
        <td>${source}</td>
        <td>${s.voice_enabled ? escapeHtml(voiceName(s.voice_accent)) : "Bell only"}</td>
        <td>${s.announce_restaurant_name && s.voice_enabled ? "On" : "Off"}</td>
        <td>${mode}</td>
      </tr>`;
    }).join("");
  }

  function render(keepScope) {
    accentSelect.innerHTML = state.voice_options
      .map((op) => `<option value="${escapeHtml(op.value)}">${escapeHtml(op.label)}</option>`).join("");
    renderScopeOptions(keepScope);
    renderScope();
    renderOutlets();
  }

  async function load(keepScope = COMPANY) {
    const res = await fetchWithAutoRefresh(`${API_URL}?cb=${Date.now()}`, { method: "GET" });
    const data = await readJson(res);
    if (!res.ok) throw new Error(data.error || "Failed to load calling settings.");
    state = data;
    render(keepScope);
  }

  async function post(body) {
    const res = await fetchWithAutoRefresh(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await readJson(res);
    if (!res.ok) {
      const err = new Error(data.error || "Failed to save calling settings.");
      err.fieldErrors = data.errors;
      throw err;
    }
    return data;
  }

  async function submit(body) {
    const keep = scopeSelect.value;
    clearErrors();
    [saveBtn, clearBtn, applyAllBtn].forEach((b) => { b.disabled = true; });
    try {
      const data = await post(body);
      state = data;
      render(keep);
      ModalService.showSuccess(data.message || "Saved.");
    } catch (err) {
      showErrors(err.fieldErrors);
      ModalService.showError(err.message);
    } finally {
      [saveBtn, clearBtn, applyAllBtn].forEach((b) => { b.disabled = false; });
    }
  }

  scopeSelect.addEventListener("change", renderScope);
  [modeContinuous, modeLimited, announceName, voiceEnabled].forEach((el) => el.addEventListener("change", syncDependentFields));

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const outlet = selectedOutlet();
    const settings = readForm();
    void submit(outlet ? { action: "save_outlet", vendor: outlet.id, settings } : { action: "save_company", settings });
  });

  clearBtn.addEventListener("click", () => {
    const outlet = selectedOutlet();
    if (!outlet) return;
    if (!window.confirm(`Remove the own settings of ${outletLabel(outlet)}? It will use the company default.`)) return;
    void submit({ action: "clear_outlet", vendor: outlet.id });
  });

  applyAllBtn.addEventListener("click", () => {
    const overridden = state.outlets.filter((o) => o.has_override);
    const names = overridden.map((o) => `• ${outletLabel(o)}`).join("\n");
    const message = overridden.length
      ? `Apply these settings to ALL outlets?\n\nThese outlets have their own settings, which will be removed:\n${names}`
      : "Apply these settings to ALL outlets?";
    if (!window.confirm(message)) return;
    void submit({
      action: "apply_all",
      confirm: true,
      expected_override_vendors: overridden.map((o) => o.id),
      settings: readForm(),
    });
  });

  try {
    await load();
  } catch (err) {
    outletsBody.innerHTML = `<tr><td colspan="5" class="text-center text-danger py-4">${escapeHtml(err.message)}</td></tr>`;
    ModalService.showError(err.message);
  }
});
