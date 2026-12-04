(function () {
  "use strict";

  const RL = window.RL;
  if (!RL) return;

  const state = {
    data: null,
    preferences: [],
    preferenceScope: "all",
    preferenceCategory: "",
  };

  function renderAccepted(data) {
    const items = RL.memoryItems(data);
    RL.$("#acceptedMeta").textContent = `${items.length} 条已确认记忆`;
    RL.$("#acceptedMemoryList").innerHTML = items.map((item) => `<article class="memory-item">
      <div class="memory-item-heading"><strong>${RL.escapeHtml(RL.text(item.subject, "偏好"))}</strong><span class="tag">${RL.escapeHtml(RL.text(item.status, "active"))}</span></div>
      <p>${RL.escapeHtml(RL.text(item.value, "暂无内容"))}</p>
      <small>${RL.escapeHtml([item.predicate, item.scope, item.confidence == null ? "" : `置信度 ${item.confidence}`].filter(Boolean).join(" · "))}</small>
    </article>`).join("");
    RL.$("#acceptedEmpty").hidden = items.length > 0;
  }

  function renderPending(data) {
    const proposals = RL.memoryProposals(data);
    RL.$("#pendingProposalList").innerHTML = proposals.map((proposal) => `<article class="proposal-item">
      <h3>${RL.escapeHtml(RL.text(proposal.subject, "未命名偏好"))}</h3>
      <p>${RL.escapeHtml(RL.text(proposal.value, "暂无提议内容"))}</p>
      <div class="proposal-meta"><span class="tag">${RL.escapeHtml(RL.text(proposal.operation, "add"))}</span><span class="tag">${RL.escapeHtml(RL.text(proposal.status, "pending"))}</span>${proposal.confidence == null ? "" : `<span class="tag">置信度 ${RL.escapeHtml(proposal.confidence)}</span>`}</div>
      <small>${RL.escapeHtml(RL.text(proposal.rationale, "Agent 尚未提供理由"))}</small>
      <div class="proposal-actions"><span class="muted">当前 Web API 只提供读取，审核动作需接入 proposal API 后启用。</span></div>
    </article>`).join("");
    RL.$("#pendingEmpty").hidden = proposals.length > 0;
  }

  function renderHistory(data) {
    const value = RL.memoryData(data);
    const history = value.corrections || value.correction_history || (value.state && value.state.corrections) || [];
    if (!Array.isArray(history) || !history.length) {
      RL.$("#memoryHistory").textContent = "暂无历史记录。";
      return;
    }
    RL.$("#memoryHistory").textContent = history.slice().reverse().map((entry, index) => {
      const content = typeof entry === "string" ? entry : RL.text(entry.text, JSON.stringify(entry));
      const created = typeof entry === "object" ? RL.formatDate(entry.created_at, true) : "";
      return `${index + 1}. ${created ? `${created} ` : ""}${content}`;
    }).join("\n");
  }

  function preferenceItems(data) {
    if (data && Array.isArray(data.items)) return data.items;
    if (data && Array.isArray(data.preferences)) return data.preferences;
    return [];
  }

  function preferenceValueText(value) {
    if (value == null) return "";
    if (typeof value === "object") {
      try {
        return JSON.stringify(value, null, 2);
      } catch (_error) {
        return String(value);
      }
    }
    return String(value);
  }

  function renderPreferenceScopeFilter() {
    const select = RL.$("#preferenceScopeFilter");
    if (!select) return;
    const scopes = Array.from(new Set(state.preferences
      .map((item) => RL.text(item.scope, "general"))
      .filter(Boolean))).sort((left, right) => left.localeCompare(right));
    select.innerHTML = `<option value="all">全部范围</option>${scopes.map((scope) => `<option value="${RL.escapeHtml(scope)}">${RL.escapeHtml(scope)}</option>`).join("")}`;
    select.value = scopes.includes(state.preferenceScope) ? state.preferenceScope : "all";
    state.preferenceScope = select.value;
  }

  function renderPreferences() {
    const list = RL.$("#preferenceList");
    if (!list) return;
    renderPreferenceScopeFilter();
    const categoryQuery = state.preferenceCategory.toLowerCase();
    const items = state.preferences.filter((item) => {
      const scopeMatches = state.preferenceScope === "all"
        || RL.text(item.scope, "general") === state.preferenceScope;
      const categoryMatches = !categoryQuery
        || RL.text(item.category, "").toLowerCase().includes(categoryQuery);
      return scopeMatches && categoryMatches;
    });
    list.innerHTML = items.map((item) => {
      const id = RL.text(item.preference_id, "");
      const value = preferenceValueText(item.value);
      const details = [
        RL.text(item.source, "user"),
        item.confidence == null ? "" : `置信度 ${item.confidence}`,
        RL.text(item.updated_at, ""),
      ].filter(Boolean).join(" · ");
      return `<article class="preference-item">
        <div class="preference-item-main">
          <div class="preference-item-heading"><strong>${RL.escapeHtml(RL.text(item.scope, "general"))}</strong><span class="tag">${RL.escapeHtml(RL.text(item.category, "general"))}</span><code>${RL.escapeHtml(RL.text(item.key || item.preference_key, "default"))}</code></div>
          <pre class="preference-item-value">${RL.escapeHtml(value || "暂无值")}</pre>
          <small>${RL.escapeHtml(details)}</small>
        </div>
        <div class="preference-item-actions">
          <button class="icon-button" type="button" title="编辑偏好" aria-label="编辑偏好" data-edit-preference="${RL.escapeHtml(id)}">✎</button>
          <button class="icon-button" type="button" title="删除偏好" aria-label="删除偏好" data-delete-preference="${RL.escapeHtml(id)}">×</button>
        </div>
      </article>`;
    }).join("");
    RL.$("#preferenceEmpty").hidden = items.length > 0;
  }

  function resetPreferenceForm() {
    RL.$("#preferenceId").value = "";
    RL.$("#preferenceScope").value = "";
    RL.$("#preferenceCategory").value = "";
    RL.$("#preferenceKey").value = "";
    RL.$("#preferenceValue").value = "";
    RL.$("#preferenceSave").textContent = "保存偏好";
    RL.$("#preferenceCancel").hidden = true;
  }

  function editPreference(item) {
    RL.$("#preferenceId").value = RL.text(item.preference_id, "");
    RL.$("#preferenceScope").value = RL.text(item.scope, "general");
    RL.$("#preferenceCategory").value = RL.text(item.category, "general");
    RL.$("#preferenceKey").value = RL.text(item.key || item.preference_key, "default");
    RL.$("#preferenceValue").value = preferenceValueText(item.value);
    RL.$("#preferenceSave").textContent = "更新偏好";
    RL.$("#preferenceCancel").hidden = false;
    RL.$("#preferenceScope").focus();
  }

  function parsePreferenceValue(raw) {
    const value = String(raw || "").trim();
    if (!value) return "";
    if (!value.startsWith("{") && !value.startsWith("[")) return value;
    try {
      return JSON.parse(value);
    } catch (_error) {
      throw new Error("值看起来是 JSON，但格式不合法。");
    }
  }

  async function loadPreferences() {
    try {
      const data = await RL.api("/api/preferences?status=active&limit=500");
      state.preferences = preferenceItems(data);
      renderPreferences();
    } catch (error) {
      state.preferences = [];
      renderPreferences();
      RL.showMessage("#preferenceMessage", `结构化偏好暂时不可用：${error.message}`, "error");
    }
  }

  async function savePreference(event) {
    event.preventDefault();
    const scope = RL.$("#preferenceScope").value.trim();
    const category = RL.$("#preferenceCategory").value.trim();
    const key = RL.$("#preferenceKey").value.trim();
    if (!scope || !category || !key) {
      RL.showMessage("#preferenceMessage", "作用范围、分类和键都必须填写。", "error");
      return;
    }
    let value;
    try {
      value = parsePreferenceValue(RL.$("#preferenceValue").value);
    } catch (error) {
      RL.showMessage("#preferenceMessage", error.message, "error");
      return;
    }
    const button = RL.$("#preferenceSave");
    RL.setBusy(button, true, "保存中");
    RL.showMessage("#preferenceMessage", "", "success");
    try {
      const preferenceId = RL.$("#preferenceId").value.trim();
      await RL.api("/api/preferences", RL.jsonOptions("PUT", {
        preference_id: preferenceId || undefined,
        scope,
        category,
        key,
        value,
        source: "user",
      }));
      resetPreferenceForm();
      RL.showMessage("#preferenceMessage", "结构化偏好已保存。", "success");
      RL.showToast("结构化偏好已保存", false);
      await loadPreferences();
    } catch (error) {
      RL.showMessage("#preferenceMessage", error.message, "error");
    } finally {
      RL.setBusy(button, false);
    }
  }

  async function deletePreference(preferenceId) {
    if (!preferenceId || (typeof window.confirm === "function" && !window.confirm("删除这条结构化偏好？"))) return;
    try {
      await RL.api(`/api/preferences?preference_id=${encodeURIComponent(preferenceId)}`, {
        method: "DELETE",
        headers: { Accept: "application/json" },
      });
      if (RL.$("#preferenceId").value === preferenceId) resetPreferenceForm();
      RL.showToast("结构化偏好已删除", false);
      await loadPreferences();
    } catch (error) {
      RL.showMessage("#preferenceMessage", error.message, "error");
    }
  }

  function render(data) {
    state.data = data;
    const value = RL.memoryData(data);
    RL.$("#memoryVersion").textContent = value.version == null ? "版本未知" : `版本 ${value.version}`;
    RL.$("#memoryNotes").value = RL.currentMemoryNotes(data);
    renderAccepted(data);
    renderPending(data);
    renderHistory(data);
  }

  async function load() {
    RL.showMessage("#memoryGlobalError", "", "error");
    const [memoryResult, preferenceResult] = await Promise.allSettled([
      RL.api("/api/memory?status=active&limit=100"),
      RL.api("/api/preferences?status=active&limit=500"),
    ]);
    if (memoryResult.status === "fulfilled") {
      render(memoryResult.value);
    } else {
      RL.showMessage("#memoryGlobalError", `记忆服务暂时不可用：${memoryResult.reason.message}`, "error");
      RL.$("#memoryVersion").textContent = "读取失败";
    }
    if (preferenceResult.status === "fulfilled") {
      state.preferences = preferenceItems(preferenceResult.value);
      renderPreferences();
    } else {
      state.preferences = [];
      renderPreferences();
      RL.showMessage("#preferenceMessage", `结构化偏好暂时不可用：${preferenceResult.reason.message}`, "error");
    }
  }

  async function saveNotes(event) {
    event.preventDefault();
    const current = RL.memoryData(state.data || {});
    const notes = RL.$("#memoryNotes").value.trim();
    const documentState = Object.assign({}, current.state || {});
    documentState.notes = notes;
    const button = RL.$("#memorySave");
    RL.setBusy(button, true, "保存中");
    RL.showMessage("#memorySaveMessage", "", "success");
    try {
      await RL.api("/api/memory", RL.jsonOptions("PUT", {
        profile_id: current.profile_id || "default",
        version: current.version,
        state: documentState,
      }));
      RL.showMessage("#memorySaveMessage", "偏好说明已保存。", "success");
      RL.showToast("偏好说明已保存", false);
      await load();
    } catch (error) {
      RL.showMessage("#memorySaveMessage", error.message, "error");
    } finally {
      RL.setBusy(button, false);
    }
  }

  async function submitCorrection(event) {
    event.preventDefault();
    const input = RL.$("#memoryCorrection");
    const correction = input.value.trim();
    if (!correction) {
      RL.showMessage("#correctionMessage", "请先填写修正内容。", "error");
      return;
    }
    const button = RL.$("#correctionSubmit");
    RL.setBusy(button, true, "提交中");
    RL.showMessage("#correctionMessage", "", "success");
    try {
      await RL.api("/api/memory/correction", RL.jsonOptions("POST", { correction }));
      input.value = "";
      RL.showMessage("#correctionMessage", "修正已记录。", "success");
      RL.showToast("记忆修正已提交", false);
      await load();
    } catch (error) {
      RL.showMessage("#correctionMessage", error.message, "error");
    } finally {
      RL.setBusy(button, false);
    }
  }

  function bind() {
    RL.initShell("memory");
    RL.$("#memoryForm").addEventListener("submit", saveNotes);
    RL.$("#correctionForm").addEventListener("submit", submitCorrection);
    RL.$("#preferenceForm").addEventListener("submit", savePreference);
    RL.$("#preferenceCancel").addEventListener("click", resetPreferenceForm);
    RL.$("#preferenceScopeFilter").addEventListener("change", (event) => {
      state.preferenceScope = event.target.value;
      renderPreferences();
    });
    RL.$("#preferenceCategoryFilter").addEventListener("input", (event) => {
      state.preferenceCategory = event.target.value.trim();
      renderPreferences();
    });
    RL.$("#preferenceList").addEventListener("click", (event) => {
      const editButton = event.target.closest("[data-edit-preference]");
      if (editButton) {
        const item = state.preferences.find((entry) => String(entry.preference_id) === editButton.dataset.editPreference);
        if (item) editPreference(item);
        return;
      }
      const deleteButton = event.target.closest("[data-delete-preference]");
      if (deleteButton) deletePreference(deleteButton.dataset.deletePreference);
    });
    RL.$("#memoryReload").addEventListener("click", load);
    window.addEventListener("library:refresh", load);
    load();
  }

  bind();
}());
