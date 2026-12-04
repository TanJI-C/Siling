(function () {
  "use strict";

  const RL = window.RL;
  if (!RL) return;

  const state = {
    paperId: RL.parsePaperId(),
    detail: null,
    document: null,
    mode: "split",
    selectedText: "",
    selectedLocation: null,
    annotations: { notes: [], marks: [], highlights: [], insights: [] },
    structuredInsights: null,
  };

  function setMode(mode) {
    state.mode = mode;
    RL.$("#readerGrid").dataset.mode = mode;
    RL.$$("#readerMode .segment-button").forEach((button) => {
      const active = button.dataset.mode === mode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }

  function renderHeader(detail) {
    const paper = detail.paper || {};
    const processing = detail.processing || {};
    const flags = detail.flags || paper.flags || {};
    const links = detail.links || {};
    RL.$("#readerSource").textContent = RL.text(paper.source, "local");
    RL.$("#readerTitle").textContent = RL.text(paper.title, "无标题");
    RL.$("#readerAuthors").textContent = RL.text((paper.authors || []).join("、"), "作者未知");
    RL.$("#readerDate").textContent = `发表时间：${RL.formatDate(paper.published_at)}`;
    RL.$("#readerTags").textContent = `标签：${RL.paperTags(paper).join("、") || "未标注"}`;
    const badge = RL.$("#readerProcessing");
    badge.textContent = RL.processingLabel(processing);
    badge.className = `status-badge ${processing.parsed ? "status-good" : processing.downloaded ? "status-warn" : processing.error ? "status-bad" : "status-neutral"}`;
    RL.$$("#readerLayout [data-event]").forEach((button) => {
      button.dataset.paperId = state.paperId;
      const active = Boolean(flags[button.dataset.event]);
      button.classList.toggle("is-recorded", active);
      button.setAttribute("aria-pressed", String(active));
      button.disabled = false;
    });
    const external = RL.$("#externalPdfLink");
    const externalUrl = links.pdf || paper.pdf_url;
    external.href = RL.safeUrl(externalUrl);
    external.hidden = !externalUrl;
    RL.$("#processButton").textContent = processing.parsed ? "↻ 重新解析" : "▶ 下载并解析";
  }

  function annotationId(item, kind) {
    if (!item || typeof item !== "object") return "";
    return String(item[`${kind.slice(0, -1)}_id`] || item.annotation_id || "");
  }

  function values(value) {
    if (Array.isArray(value)) return value.filter((item) => item != null && String(item).trim());
    if (value == null || !String(value).trim()) return [];
    return String(value).split(/[,，;；]/).map((item) => item.trim()).filter(Boolean);
  }

  function annotationMarkup(item, kind) {
    const id = annotationId(item, kind);
    const content = kind === "notes"
      ? item.text || item.content
      : kind === "marks"
        ? item.label || item.content
        : item.selected_text || item.text || item.content;
    const location = item.page_start == null
      ? ""
      : ` · 第 ${RL.escapeHtml(item.page_start)}-${RL.escapeHtml(item.page_end || item.page_start)} 页`;
    const label = kind === "marks"
      ? "标记"
      : kind === "highlights"
        ? "高亮"
        : kind === "insights"
          ? "启发"
          : "笔记";
    return `<article class="annotation-item">
      <div class="annotation-item-main"><div>${RL.escapeHtml(content || "-")}</div><small class="muted">${label}${location}</small></div>
      ${id ? `<button class="icon-button annotation-delete" type="button" title="删除记录" aria-label="删除记录" data-delete-annotation="${RL.escapeHtml(id)}" data-annotation-kind="${kind}">×</button>` : ""}
    </article>`;
  }

  function renderStructuredInsights(insights) {
    const target = RL.$("#readerStructuredInsights");
    if (!target) return;
    const value = insights && typeof insights === "object" ? insights : {};
    const fields = [
      ["keywords", "关键词"],
      ["domains", "领域"],
      ["methods", "方法"],
      ["key_findings", "关键发现"],
      ["insights", "阅读启发"],
    ];
    const blocks = fields.map(([key, label]) => {
      const list = Array.isArray(value[key]) ? value[key] : values(value[key]);
      if (!list.length) return "";
      const markup = list.map((item) => `<span class="tag">${RL.escapeHtml(typeof item === "object" ? JSON.stringify(item) : item)}</span>`).join("");
      return `<div class="structured-insight-row"><strong>${label}</strong><div class="tag-row">${markup}</div></div>`;
    }).filter(Boolean);
    target.innerHTML = blocks.join("") || `<span class="muted">暂无结构化洞察</span>`;
    RL.$("#readerInsightMeta").textContent = blocks.length ? "已提取" : "未提取";
  }

  function renderReaderContext(detail) {
    const annotations = (detail && detail.annotations) || {};
    state.annotations = {
      notes: Array.isArray(annotations.notes) ? annotations.notes : [],
      marks: Array.isArray(annotations.marks) ? annotations.marks : [],
      highlights: Array.isArray(annotations.highlights) ? annotations.highlights : [],
      insights: Array.isArray(annotations.insights) ? annotations.insights : [],
    };
    ["notes", "marks", "highlights"].forEach((kind) => {
      const list = state.annotations[kind];
      RL.$(`#reader${kind[0].toUpperCase()}${kind.slice(1)}List`).innerHTML = list.map((item) => annotationMarkup(item, kind)).join("");
      RL.$(`#reader${kind[0].toUpperCase()}${kind.slice(1)}Meta`).textContent = `${list.length} 条`;
    });
    const manualInsights = state.annotations.insights;
    const manualInsightList = RL.$("#readerStructuredInsights");
    const structured = detail && (detail.insights || detail.paper_insights);
    state.structuredInsights = structured && typeof structured === "object" ? structured : null;
    renderStructuredInsights(state.structuredInsights);
    if (manualInsights.length) {
      manualInsightList.insertAdjacentHTML("beforeend", `<div class="annotation-sublist"><strong>我的启发</strong>${manualInsights.map((item) => annotationMarkup(item, "insights")).join("")}</div>`);
    }
  }

  async function refreshDetail() {
    const detail = await RL.getPaperDetail(state.paperId);
    state.detail = detail;
    renderHeader(detail);
    renderReaderContext(detail);
    return detail;
  }

  async function createAnnotation(kind, payload) {
    const result = await RL.api(
      `/api/papers/${encodeURIComponent(state.paperId)}/${kind}`,
      RL.jsonOptions("POST", payload),
    );
    await refreshDetail();
    return result;
  }

  async function deleteAnnotation(kind, id) {
    await RL.api(
      `/api/papers/${encodeURIComponent(state.paperId)}/${kind}/${encodeURIComponent(id)}`,
      { method: "DELETE", headers: { Accept: "application/json" } },
    );
    await refreshDetail();
  }

  function loadPdf(detail) {
    const processing = detail.processing || {};
    const links = detail.links || {};
    const frame = RL.$("#pdfFrame");
    const empty = RL.$("#pdfEmpty");
    const status = RL.$("#pdfStatus");
    const externalUrl = links.pdf || (detail.paper && detail.paper.pdf_url);
    const localUrl = `${window.LIBRARY_API_BASE || ""}/api/papers/${encodeURIComponent(state.paperId)}/pdf`;
    const shouldTryLocal = Boolean(processing.downloaded || processing.pdf_path || processing.path);
    const source = shouldTryLocal ? localUrl : RL.safeUrl(externalUrl);
    if (!source || source === "#") {
      frame.hidden = true;
      empty.hidden = false;
      status.textContent = "没有 PDF 链接";
      RL.$("#pdfEmptyText").textContent = "当前论文没有本地文件或外部 PDF 地址。";
      return;
    }
    frame.hidden = false;
    empty.hidden = true;
    status.textContent = shouldTryLocal ? "正在加载本地 PDF" : "正在加载原文 PDF";
    frame.src = source;
    frame.onload = () => {
      status.textContent = shouldTryLocal ? "已请求本地 PDF 路由" : "已请求外部 PDF";
    };
    frame.onerror = () => {
      frame.hidden = true;
      empty.hidden = false;
      status.textContent = "PDF 加载失败";
      RL.$("#pdfEmptyText").textContent = externalUrl
        ? "本地 PDF 路由不可用，请使用工具栏中的原文 PDF 入口。"
        : "没有可用的外部 PDF 入口。";
    };
  }

  async function loadDocument() {
    RL.showMessage("#markdownState", "正在加载带页码的 Markdown 全文...", "info");
    try {
      const documentData = await RL.api(`/api/papers/${encodeURIComponent(state.paperId)}/document`);
      state.document = documentData;
      RL.renderDocument(RL.$("#markdownContent"), documentData);
      const count = Array.isArray(documentData.chunks) ? documentData.chunks.length : 0;
      RL.$("#markdownMeta").textContent = count ? `${count} 个带页码文本块` : "非分块全文";
      RL.showMessage("#markdownState", "", "info");
      try {
        await RL.recordEvent(state.paperId, "viewed", { source: "markdown" });
      } catch (_error) {
        RL.showMessage("#markdownState", "全文已加载，但 viewed 事件记录失败，可以稍后重试。", "info");
      }
    } catch (error) {
      RL.showMessage("#markdownState", "Markdown 暂时不可用；如果 PDF 可用，仍可继续阅读原文。", "info");
      RL.showMessage("#readerError", error.message, "error");
      RL.$("#markdownMeta").textContent = "加载失败";
    }
  }

  async function loadPaper() {
    if (!state.paperId) {
      RL.showMessage("#readerState", "缺少 paper_id，无法打开阅读器。", "error");
      return;
    }
    try {
      const detail = await RL.getPaperDetail(state.paperId);
      state.detail = detail;
      renderHeader(detail);
      renderReaderContext(detail);
      loadPdf(detail);
      RL.$("#readerState").hidden = true;
      RL.$("#readerLayout").hidden = false;
      try {
        await RL.recordEvent(state.paperId, "opened", { source: "reader" });
      } catch (_error) {
        RL.showMessage("#readerState", "论文已打开，但 opened 事件记录失败。", "info");
      }
      await loadDocument();
    } catch (error) {
      RL.showMessage("#readerState", "无法读取论文详情。", "info");
      RL.showMessage("#readerError", error.message, "error");
    }
  }

  async function processPaper() {
    const button = RL.$("#processButton");
    RL.setBusy(button, true, "解析中");
    RL.showMessage("#readerError", "", "error");
    try {
      await RL.api(`/api/papers/${encodeURIComponent(state.paperId)}/process`, RL.jsonOptions("POST", { force: true }));
      state.detail = await RL.getPaperDetail(state.paperId);
      renderHeader(state.detail);
      renderReaderContext(state.detail);
      loadPdf(state.detail);
      await loadDocument();
      RL.showToast("PDF 已下载并解析", false);
    } catch (error) {
      RL.showMessage("#readerError", error.message, "error");
      RL.showToast(error.message, true);
    } finally {
      RL.setBusy(button, false);
    }
  }

  function chunkForNode(node) {
    let element = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    while (element && element !== RL.$("#markdownContent")) {
      if (element.dataset && element.dataset.chunkId) return element;
      element = element.parentElement;
    }
    return null;
  }

  function updateSelection() {
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return;
    const value = selection.toString().trim();
    const content = RL.$("#markdownContent");
    if (!value || !content.contains(selection.anchorNode) || !content.contains(selection.focusNode)) return;
    state.selectedText = value.slice(0, 16000);
    const chunk = chunkForNode(selection.anchorNode);
    state.selectedLocation = chunk ? {
      chunk_id: chunk.dataset.chunkId,
      page_start: chunk.dataset.pageStart || null,
      page_end: chunk.dataset.pageEnd || null,
    } : null;
    const locationText = state.selectedLocation && state.selectedLocation.page_start
      ? `（第 ${state.selectedLocation.page_start}-${state.selectedLocation.page_end || state.selectedLocation.page_start} 页）`
      : "";
    const selectionBox = RL.$("#agentSelection");
    selectionBox.textContent = `已选文本${locationText}：\n${state.selectedText}`;
    selectionBox.classList.remove("empty");
    const popover = RL.$("#selectionPopover");
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    popover.hidden = false;
    popover.style.left = `${Math.max(12, Math.min(window.innerWidth - popover.offsetWidth - 12, rect.left))}px`;
    popover.style.top = `${Math.max(12, rect.bottom + 8)}px`;
  }

  function clearSelection() {
    const selection = window.getSelection();
    if (selection) selection.removeAllRanges();
    RL.$("#selectionPopover").hidden = true;
  }

  async function saveSelectedHighlight() {
    if (!state.selectedText) return;
    try {
      await createAnnotation("highlights", {
        selected_text: state.selectedText,
        content: state.selectedText,
        ...(state.selectedLocation || {}),
      });
      clearSelection();
      RL.showToast("高亮已保存", false);
    } catch (error) {
      RL.showToast(error.message, true);
    }
  }

  async function askAgent(event) {
    event.preventDefault();
    const prompt = RL.$("#agentQuestion").value.trim();
    if (!prompt) {
      RL.showMessage("#agentError", "请先填写问题。", "error");
      return;
    }
    const button = RL.$("#agentAsk");
    RL.setBusy(button, true, "思考中");
    RL.showMessage("#agentError", "", "error");
    try {
      const result = await RL.api("/api/analysis", RL.jsonOptions("POST", {
        paper_id: state.paperId,
        kind: "discussion",
        prompt,
        selected_text: state.selectedText,
      }));
      RL.renderModelResult(RL.$("#agentOutput"), result);
      clearSelection();
    } catch (error) {
      RL.showMessage("#agentError", error.message, "error");
    } finally {
      RL.setBusy(button, false);
    }
  }

  function bind() {
    RL.initShell("reader");
    RL.bindEventButtons(RL.$("#readerLayout"), {
      onRecorded: (paperId, eventType, active) => {
        if (!state.detail || String(paperId) !== String(state.paperId)) return;
        const flags = Object.assign(
          {},
          state.detail.flags || (state.detail.paper && state.detail.paper.flags) || {},
        );
        flags[eventType] = Boolean(active);
        if (eventType === "saved" || eventType === "starred") {
          flags.marked = Boolean(
            flags.saved
            || flags.starred
            || (state.annotations.marks && state.annotations.marks.length),
          );
        }
        state.detail.flags = flags;
        if (state.detail.paper) state.detail.paper.flags = flags;
      },
    });
    RL.$$("#readerMode .segment-button").forEach((button) => button.addEventListener("click", () => setMode(button.dataset.mode)));
    RL.$("#processButton").addEventListener("click", processPaper);
    RL.$("#agentForm").addEventListener("submit", askAgent);
    RL.$("#selectionAsk").addEventListener("click", () => {
      RL.$("#agentQuestion").focus();
      RL.$("#selectionPopover").hidden = true;
    });
    RL.$("#selectionHighlight").addEventListener("click", saveSelectedHighlight);
    RL.$("#readerContextReload").addEventListener("click", async () => {
      try {
        await refreshDetail();
        RL.showMessage("#readerContextMessage", "阅读记录已刷新。", "success");
      } catch (error) {
        RL.showMessage("#readerContextMessage", error.message, "error");
      }
    });
    RL.$("#readerNoteForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = RL.$("#readerNoteInput");
      const value = input.value.trim();
      if (!value) return;
      try {
        await createAnnotation("notes", { text: value });
        input.value = "";
        RL.showMessage("#readerContextMessage", "笔记已保存。", "success");
      } catch (error) {
        RL.showMessage("#readerContextMessage", error.message, "error");
      }
    });
    RL.$("#readerMarkForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = RL.$("#readerMarkInput");
      const value = input.value.trim();
      if (!value) return;
      try {
        await createAnnotation("marks", { label: value });
        input.value = "";
        RL.showMessage("#readerContextMessage", "标记已保存。", "success");
      } catch (error) {
        RL.showMessage("#readerContextMessage", error.message, "error");
      }
    });
    RL.$("#readerInsightForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = RL.$("#readerInsightInput");
      const value = input.value.trim();
      if (!value) return;
      try {
        await createAnnotation("insights", {
          content: value,
          keywords: values(RL.$("#readerInsightKeywords").value),
          domains: values(RL.$("#readerInsightDomains").value),
          methods: values(RL.$("#readerInsightMethods").value),
        });
        input.value = "";
        ["#readerInsightKeywords", "#readerInsightDomains", "#readerInsightMethods"].forEach((selector) => { RL.$(selector).value = ""; });
        RL.showMessage("#readerContextMessage", "启发已保存。", "success");
      } catch (error) {
        RL.showMessage("#readerContextMessage", error.message, "error");
      }
    });
    RL.$("#readerContext").addEventListener("click", async (event) => {
      const button = event.target.closest("[data-delete-annotation]");
      if (!button) return;
      try {
        await deleteAnnotation(button.dataset.annotationKind, button.dataset.deleteAnnotation);
        RL.showMessage("#readerContextMessage", "阅读记录已删除。", "success");
      } catch (error) {
        RL.showMessage("#readerContextMessage", error.message, "error");
      }
    });
    const content = RL.$("#markdownContent");
    content.addEventListener("mouseup", () => window.setTimeout(updateSelection, 0));
    content.addEventListener("touchend", () => window.setTimeout(updateSelection, 0));
    document.addEventListener("selectionchange", () => {
      if (window.getSelection() && window.getSelection().toString().trim()) window.setTimeout(updateSelection, 0);
    });
    window.addEventListener("library:refresh", loadPaper);
    setMode("split");
    loadPaper();
  }

  bind();
}());
