(function () {
  "use strict";

  const state = {
    query: "",
    mode: "hybrid",
    page: 1,
    pageSize: 20,
    total: 0,
    hasMore: false,
    papers: [],
    selectedId: null,
    discussionIds: new Set(),
    detail: null,
    memory: null,
  };

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));

  class ApiError extends Error {
    constructor(message, status, error) {
      super(message);
      this.status = status;
      this.error = error || {};
    }
  }

  async function api(path, options) {
    const response = await fetch(path, Object.assign({
      headers: { "Accept": "application/json" },
    }, options || {}));
    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.includes("application/json")
      ? await response.json()
      : { ok: response.ok, data: await response.text() };
    if (!response.ok || payload.ok === false) {
      const error = payload.error || {};
      throw new ApiError(error.message || `请求失败（${response.status}）`, response.status, error);
    }
    return payload.data;
  }

  function jsonOptions(method, value) {
    return {
      method,
      headers: {
        "Accept": "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(value || {}),
    };
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function text(value, fallback) {
    const result = value == null ? "" : String(value).trim();
    return result || (fallback || "-");
  }

  function displayPath(value) {
    const result = text(value, "");
    if (!result) return "";
    const parts = result.split(/[\\/]+/).filter(Boolean);
    return parts.length > 2 ? `.../${parts.slice(-2).join("/")}` : result;
  }

  function safeUrl(value) {
    if (!value) return "#";
    try {
      const url = new URL(value, window.location.origin);
      return ["http:", "https:"].includes(url.protocol) ? url.href : "#";
    } catch (_error) {
      return "#";
    }
  }

  function showMessage(selector, message, visible) {
    const element = $(selector);
    if (!element) return;
    element.textContent = message || "";
    element.hidden = !visible;
  }

  function showToast(message, isError) {
    const element = $("#toast");
    element.textContent = message;
    element.classList.toggle("toast-error", Boolean(isError));
    element.hidden = false;
    window.clearTimeout(showToast.timer);
    showToast.timer = window.setTimeout(() => { element.hidden = true; }, 3200);
  }

  function setBusy(button, busy, busyLabel) {
    if (!button) return;
    if (busy) {
      button.dataset.originalLabel = button.innerHTML;
      button.innerHTML = `<span aria-hidden="true">…</span> ${escapeHtml(busyLabel || "处理中")}`;
      button.disabled = true;
    } else {
      button.innerHTML = button.dataset.originalLabel || button.innerHTML;
      button.disabled = false;
    }
  }

  function renderHealth(data) {
    const badge = $("#healthBadge");
    const ok = data && data.status === "ok";
    badge.textContent = ok ? "服务正常" : "部分服务不可用";
    badge.className = `status-badge ${ok ? "status-good" : "status-warn"}`;
    const missing = Object.entries((data && data.services) || {})
      .filter((entry) => !entry[1].available)
      .map((entry) => entry[0]);
    if (missing.length) {
      badge.title = `可选服务未接入：${missing.join("、")}`;
    } else {
      badge.title = "本地 API 服务正常";
    }
  }

  async function loadHealth() {
    try {
      renderHealth(await api("/api/health"));
    } catch (error) {
      const badge = $("#healthBadge");
      badge.textContent = "服务不可用";
      badge.className = "status-badge status-bad";
      badge.title = error.message;
    }
  }

  function renderMode() {
    $$(".mode-button").forEach((button) => {
      const active = button.dataset.mode === state.mode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }

  function renderPapers(data) {
    state.papers = data.items || [];
    state.total = Number(data.total || 0);
    state.hasMore = Boolean(data.has_more);
    $("#resultsMeta").textContent = data.query
      ? `${state.total} 个结果 · ${data.retrieval === "service" ? "全文检索" : "元数据检索"}`
      : `${state.total} 篇论文`;
    $("#pageMeta").textContent = `第 ${state.page} 页`;
    $("#previousPage").disabled = state.page <= 1;
    $("#nextPage").disabled = !state.hasMore;
    $("#listEmpty").hidden = state.papers.length > 0;
    const list = $("#paperList");
    list.innerHTML = state.papers.map((paper) => {
      const selected = paper.paper_id === state.selectedId;
      const tags = (paper.tags || []).slice(0, 3).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("");
      const score = paper.score == null ? "" : `<span class="score">${Number(paper.score).toFixed(2)}</span>`;
      const checked = state.discussionIds.has(paper.paper_id);
      return `<div class="paper-item-row">
        <label class="paper-select" title="选择用于跨论文讨论">
          <input class="paper-checkbox" type="checkbox" data-paper-id="${escapeHtml(paper.paper_id)}" ${checked ? "checked" : ""} aria-label="选择 ${escapeHtml(text(paper.title, "这篇论文"))}">
        </label>
        <button class="paper-item ${selected ? "selected" : ""}" type="button" data-paper-id="${escapeHtml(paper.paper_id)}">
          <span class="paper-item-title">${escapeHtml(text(paper.title, "无标题"))}</span>
          <span class="paper-item-meta">${escapeHtml(text((paper.authors || []).slice(0, 2).join(", "), "作者未知"))} ${score}</span>
          <span class="paper-item-snippet">${escapeHtml(text(paper.snippet || paper.abstract, "暂无摘要"))}</span>
          <span class="tag-row">${tags}</span>
        </button>
      </div>`;
    }).join("");
    $$(".paper-item").forEach((button) => {
      button.addEventListener("click", () => selectPaper(button.dataset.paperId));
    });
    $$(".paper-checkbox").forEach((checkbox) => {
      checkbox.addEventListener("click", (event) => event.stopPropagation());
      checkbox.addEventListener("change", () => {
        const paperId = checkbox.dataset.paperId;
        if (checkbox.checked) state.discussionIds.add(paperId);
        else state.discussionIds.delete(paperId);
        updateDiscussionSelection();
      });
    });
    updateDiscussionSelection();
  }

  function updateDiscussionSelection() {
    const count = state.discussionIds.size;
    const label = count ? `已选择 ${count} 篇论文` : "勾选论文后进行跨论文讨论";
    $("#selectionMeta").textContent = label;
    $("#discussionSelectionMeta").textContent = count ? `${count} 篇论文` : "尚未选择论文";
    $("#clearSelection").disabled = count === 0;
  }

  async function loadPapers(selectFirst) {
    $("#listLoading").hidden = false;
    showMessage("#listError", "", false);
    const params = new URLSearchParams({
      q: state.query,
      mode: state.mode,
      page: String(state.page),
      page_size: String(state.pageSize),
    });
    try {
      const data = await api(`/api/papers?${params.toString()}`);
      renderPapers(data);
      if (selectFirst && state.papers.length) {
        await selectPaper(state.papers[0].paper_id);
      }
    } catch (error) {
      renderPapers({ items: [], total: 0, has_more: false, query: state.query, retrieval: "" });
      showMessage("#listError", error.message, true);
    } finally {
      $("#listLoading").hidden = true;
    }
  }

  function renderDetail(detail) {
    const paper = detail.paper || {};
    state.detail = detail;
    $("#detailEmpty").hidden = true;
    $("#detailContent").hidden = false;
    $("#detailSource").textContent = text(paper.source, "local");
    $("#detailHeading").textContent = text(paper.title, "无标题");
    $("#detailAuthors").textContent = text((paper.authors || []).join("、"), "作者未知");
    $("#detailVenue").textContent = text(paper.venue);
    $("#detailPublished").textContent = text(paper.published_at);
    $("#detailTags").innerHTML = (paper.tags || []).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("") || "-";
    $("#detailAbstract").textContent = text(paper.abstract, "暂无摘要");
    const links = detail.links || {};
    const pdf = $("#pdfLink");
    const abstract = $("#abstractLink");
    pdf.href = safeUrl(links.pdf);
    pdf.hidden = !links.pdf;
    abstract.href = safeUrl(links.abstract || links.external);
    abstract.hidden = !(links.abstract || links.external);
    renderProcessing(detail.processing || {});
    $("#documentOutput").hidden = true;
    $("#documentChunks").hidden = true;
    $("#documentOutput").textContent = "";
    $("#documentChunks").innerHTML = "";
    $("#documentMeta").textContent = detail.processing && detail.processing.parsed
      ? "解析完成，可加载 Markdown 全文。"
      : "解析完成后可查看全文。";
    showMessage("#eventMessage", "", false);
    $("#analysisOutput").textContent = "还没有分析结果。";
    showMessage("#analysisError", "", false);
    showMessage("#discussionError", "", false);
    $("#discussionOutput").textContent = "选择论文并提出问题后开始。";
    updateDiscussionSelection();
  }

  function renderProcessing(processing) {
    const status = text(processing.status, "未处理");
    const badge = $("#processingBadge");
    badge.textContent = status;
    badge.className = `status-badge ${processing.parsed ? "status-good" : processing.downloaded ? "status-warn" : "status-neutral"}`;
    const details = [];
    if (processing.pdf_path || processing.path) details.push(`PDF：${displayPath(processing.pdf_path || processing.path)}`);
    if (processing.markdown_path) details.push(`Markdown：${displayPath(processing.markdown_path)}`);
    if (processing.parser) details.push(`解析器：${processing.parser}`);
    if (processing.page_count) details.push(`页数：${processing.page_count}`);
    if (processing.error) details.push(`错误：${processing.error}`);
    $("#processingDetails").textContent = details.join(" · ") || "尚未下载或解析 PDF。";
    $("#documentSection").hidden = !processing.parsed;
  }

  async function selectPaper(paperId) {
    if (!paperId) return;
    state.selectedId = paperId;
    renderPapers({ items: state.papers, total: state.total, has_more: state.hasMore, query: state.query, retrieval: state.query ? "service" : "metadata" });
    try {
      const detail = await api(`/api/papers/${encodeURIComponent(paperId)}`);
      renderDetail(detail);
      recordEvent("opened", { source: "web" });
    } catch (error) {
      showMessage("#globalError", error.message, true);
      $("#detailEmpty").hidden = false;
      $("#detailContent").hidden = true;
    }
  }

  async function recordEvent(eventType, payload) {
    if (!state.selectedId) return;
    try {
      await api(`/api/papers/${encodeURIComponent(state.selectedId)}/events`, jsonOptions("POST", {
        event_type: eventType,
        payload: payload || {},
      }));
      if (["liked", "saved", "starred", "disliked", "not_relevant"].includes(eventType)) {
        showMessage("#eventMessage", `已记录：${eventType}`, true);
      }
    } catch (error) {
      showMessage("#eventMessage", error.message, true);
      $("#eventMessage").classList.remove("success-message");
      $("#eventMessage").classList.add("error-message");
    }
  }

  async function processPaper() {
    if (!state.selectedId) return;
    const button = $("#processButton");
    setBusy(button, true, "解析中");
    try {
      const result = await api(`/api/papers/${encodeURIComponent(state.selectedId)}/process`, jsonOptions("POST", {}));
      renderProcessing(Object.assign({ status: "processed", parsed: true }, result.document || {}));
      await loadDocument();
      showToast("PDF 处理完成", false);
    } catch (error) {
      showMessage("#processingDetails", error.message, true);
      showToast(error.message, true);
    } finally {
      setBusy(button, false);
    }
  }

  async function loadDocument() {
    if (!state.selectedId) return;
    const button = $("#documentButton");
    setBusy(button, true, "加载全文");
    try {
      const document = await api(`/api/papers/${encodeURIComponent(state.selectedId)}/document`);
      $("#documentOutput").textContent = document.markdown || "没有可显示的 Markdown 内容。";
      $("#documentOutput").hidden = false;
      const chunks = document.chunks || [];
      $("#documentMeta").textContent = `${chunks.length} 个带页码引用的文本块`;
      $("#documentChunks").innerHTML = chunks.map((chunk) => `<article class="document-chunk">
        <div class="document-chunk-meta">${escapeHtml(text(chunk.chunk_id, "chunk"))} · 第 ${escapeHtml(text(chunk.page_start, "?"))}-${escapeHtml(text(chunk.page_end, "?"))} 页</div>
        <p>${escapeHtml(text(chunk.content, ""))}</p>
      </article>`).join("");
      $("#documentChunks").hidden = chunks.length === 0;
      recordEvent("viewed", { source: "markdown" });
    } catch (error) {
      showMessage("#processingDetails", error.message, true);
      showToast(error.message, true);
    } finally {
      setBusy(button, false);
    }
  }

  function renderAnalysis(result) {
    const value = result && result.analysis;
    $("#analysisOutput").textContent = typeof value === "string"
      ? value
      : JSON.stringify(value == null ? result : value, null, 2);
  }

  async function runAnalysis() {
    if (!state.selectedId) return;
    const button = $("#analysisButton");
    const kind = $("#analysisKind").value;
    const prompt = $("#analysisPrompt").value.trim();
    setBusy(button, true, "分析中");
    showMessage("#analysisError", "", false);
    try {
      renderAnalysis(await api("/api/analysis", jsonOptions("POST", {
        paper_id: state.selectedId,
        kind,
        prompt,
      })));
    } catch (error) {
      showMessage("#analysisError", error.message, true);
    } finally {
      setBusy(button, false);
    }
  }

  function addCurrentToDiscussion() {
    if (!state.selectedId) return;
    state.discussionIds.add(state.selectedId);
    renderPapers({
      items: state.papers,
      total: state.total,
      has_more: state.hasMore,
      query: state.query,
      retrieval: state.query ? "service" : "metadata",
    });
    showToast("已加入跨论文讨论", false);
  }

  function renderDiscussion(result) {
    const value = result && result.analysis;
    $("#discussionOutput").textContent = typeof value === "string"
      ? value
      : JSON.stringify(value == null ? result : value, null, 2);
  }

  async function runDiscussion() {
    const query = $("#discussionPrompt").value.trim();
    const paperIds = Array.from(state.discussionIds);
    if (!paperIds.length && state.selectedId) paperIds.push(state.selectedId);
    if (!paperIds.length || !query) {
      showMessage("#discussionError", "请先选择论文并填写讨论问题", true);
      return;
    }
    const button = $("#discussionButton");
    setBusy(button, true, "讨论中");
    showMessage("#discussionError", "", false);
    try {
      renderDiscussion(await api("/api/analysis", jsonOptions("POST", {
        paper_ids: paperIds,
        query,
        kind: $("#discussionKind").value,
      })));
    } catch (error) {
      showMessage("#discussionError", error.message, true);
    } finally {
      setBusy(button, false);
    }
  }

  function memoryData(data) {
    if (data && data.memory && typeof data.memory === "object" && !Array.isArray(data.memory)) {
      return Object.assign({}, data, data.memory);
    }
    return data || {};
  }

  function renderMemory(data) {
    state.memory = memoryData(data);
    const items = state.memory.items
      || state.memory.memories
      || state.memory.accepted_memories
      || [];
    $("#memoryMeta").textContent = state.memory.version == null
      ? `${items.length} 条记忆`
      : `版本 ${state.memory.version} · ${items.length} 条记忆`;
    $("#memoryItems").innerHTML = items.map((item) => `<div class="memory-item">
      <div class="memory-item-heading"><strong>${escapeHtml(text(item.subject, "偏好"))}</strong><span class="tag">${escapeHtml(text(item.status, "active"))}</span></div>
      <p>${escapeHtml(text(item.value, "暂无内容"))}</p>
      <small class="muted">${escapeHtml(text(item.predicate, ""))}</small>
    </div>`).join("");
    $("#memoryEmpty").hidden = items.length > 0;
    const stateValue = state.memory.state || {};
    $("#memoryNotes").value = stateValue.notes || stateValue.preference_notes || state.memory.notes || "";
  }

  async function loadMemory() {
    showMessage("#memoryError", "", false);
    try {
      renderMemory(await api("/api/memory?status=active"));
    } catch (error) {
      showMessage("#memoryError", error.message, true);
      $("#memoryMeta").textContent = "读取失败";
    }
  }

  async function saveMemory(event) {
    event.preventDefault();
    const notes = $("#memoryNotes").value.trim();
    const current = state.memory || {};
    const existing = Object.assign({}, current.state || {});
    existing.notes = notes;
    try {
      const data = await api("/api/memory", jsonOptions("PUT", {
        profile_id: current.profile_id || "default",
        version: current.version,
        state: existing,
      }));
      renderMemory(data);
      showToast("偏好说明已保存", false);
    } catch (error) {
      showMessage("#memoryError", error.message, true);
    }
  }

  async function submitCorrection(event) {
    event.preventDefault();
    const input = $("#memoryCorrection");
    const correction = input.value.trim();
    if (!correction) {
      showMessage("#correctionMessage", "请先填写修正内容", true);
      $("#correctionMessage").classList.remove("success-message");
      $("#correctionMessage").classList.add("error-message");
      return;
    }
    try {
      await api("/api/memory/correction", jsonOptions("POST", { correction }));
      input.value = "";
      showMessage("#correctionMessage", "修正已记录", true);
      showToast("记忆修正已提交", false);
      await loadMemory();
    } catch (error) {
      showMessage("#correctionMessage", error.message, true);
    }
  }

  function bindEvents() {
    $("#searchForm").addEventListener("submit", (event) => {
      event.preventDefault();
      state.query = $("#searchInput").value.trim();
      state.page = 1;
      loadPapers(true);
    });
    $$(".mode-button").forEach((button) => button.addEventListener("click", () => {
      state.mode = button.dataset.mode;
      state.page = 1;
      renderMode();
      loadPapers(true);
    }));
    $("#refreshButton").addEventListener("click", () => {
      loadHealth();
      loadPapers(!state.selectedId);
      loadMemory();
    });
    $("#memoryRefresh").addEventListener("click", loadMemory);
    $("#previousPage").addEventListener("click", () => {
      if (state.page > 1) {
        state.page -= 1;
        loadPapers(true);
      }
    });
    $("#nextPage").addEventListener("click", () => {
      if (state.hasMore) {
        state.page += 1;
        loadPapers(true);
      }
    });
    $("#clearSelection").addEventListener("click", () => {
      state.discussionIds.clear();
      renderPapers({ items: state.papers, total: state.total, has_more: state.hasMore, query: state.query, retrieval: state.query ? "service" : "metadata" });
    });
    $$(".event-button").forEach((button) => button.addEventListener("click", () => recordEvent(button.dataset.event)));
    $("#addCurrentDiscussion").addEventListener("click", addCurrentToDiscussion);
    $("#processButton").addEventListener("click", processPaper);
    $("#documentButton").addEventListener("click", loadDocument);
    $("#analysisButton").addEventListener("click", runAnalysis);
    $("#discussionButton").addEventListener("click", runDiscussion);
    $("#memoryForm").addEventListener("submit", saveMemory);
    $("#correctionForm").addEventListener("submit", submitCorrection);
    document.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        $("#searchInput").focus();
      }
    });
  }

  async function init() {
    bindEvents();
    renderMode();
    await Promise.all([loadHealth(), loadPapers(true), loadMemory()]);
  }

  init();
}());
