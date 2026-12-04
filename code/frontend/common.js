(function () {
  "use strict";

  const API_BASE = window.LIBRARY_API_BASE || "";

  class ApiError extends Error {
    constructor(message, status, details) {
      super(message);
      this.name = "ApiError";
      this.status = status || 0;
      this.details = details || {};
    }
  }

  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector));

  function text(value, fallback) {
    const result = value == null ? "" : String(value).trim();
    return result || (fallback == null ? "-" : fallback);
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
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

  function jsonOptions(method, value) {
    return {
      method,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(value || {}),
    };
  }

  async function api(path, options) {
    const config = Object.assign({}, options || {});
    config.headers = Object.assign({ Accept: "application/json" }, options && options.headers);
    let response;
    try {
      response = await fetch(`${API_BASE}${path}`, config);
    } catch (error) {
      throw new ApiError("无法连接本地文献库服务，请确认 Web API 正在运行。", 0, { cause: error });
    }

    const contentType = response.headers.get("content-type") || "";
    let payload;
    try {
      payload = contentType.includes("application/json")
        ? await response.json()
        : { ok: response.ok, data: await response.text() };
    } catch (_error) {
      payload = { ok: response.ok, data: null };
    }

    if (!response.ok || payload.ok === false) {
      const error = payload && payload.error ? payload.error : {};
      throw new ApiError(
        error.message || `请求失败（${response.status}）`,
        response.status,
        error,
      );
    }
    return payload && Object.prototype.hasOwnProperty.call(payload, "data")
      ? payload.data
      : payload;
  }

  function showMessage(target, message, kind) {
    const element = typeof target === "string" ? $(target) : target;
    if (!element) return;
    const value = message == null ? "" : String(message);
    element.textContent = value;
    element.hidden = !value;
    element.classList.remove("error-message", "success-message", "info-message");
    if (value) element.classList.add(`${kind || "info"}-message`);
  }

  function showToast(message, isError) {
    const element = $("#toast");
    if (!element) return;
    element.textContent = message || "";
    element.classList.toggle("toast-error", Boolean(isError));
    element.hidden = !message;
    window.clearTimeout(showToast.timer);
    if (message) {
      showToast.timer = window.setTimeout(() => {
        element.hidden = true;
      }, 3600);
    }
  }

  function setBusy(button, busy, busyLabel) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.originalHtml) button.dataset.originalHtml = button.innerHTML;
      button.innerHTML = `<span aria-hidden="true">...</span> ${escapeHtml(busyLabel || "处理中")}`;
      button.disabled = true;
    } else {
      button.innerHTML = button.dataset.originalHtml || button.innerHTML;
      button.disabled = false;
    }
  }

  function renderHealth(data) {
    const badge = $("#healthBadge");
    if (!badge) return;
    const ok = data && data.status === "ok";
    const services = (data && data.services) || {};
    const missing = Object.entries(services)
      .filter((entry) => !entry[1] || !entry[1].available)
      .map((entry) => entry[0]);
    badge.textContent = ok ? "服务正常" : "降级运行";
    badge.className = `status-badge ${ok ? "status-good" : "status-warn"}`;
    badge.title = missing.length
      ? `不可用服务：${missing.join("、")}`
      : "本地 Web API 正常";
  }

  async function loadHealth() {
    try {
      const data = await api("/api/health");
      renderHealth(data);
      return data;
    } catch (error) {
      const badge = $("#healthBadge");
      if (badge) {
        badge.textContent = "服务不可用";
        badge.className = "status-badge status-bad";
        badge.title = error.message;
      }
      return null;
    }
  }

  function initShell(pageName) {
    document.body.dataset.page = pageName;
    $$(".nav-link").forEach((link) => {
      const active = link.dataset.page === pageName;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });

    const refresh = $("#refreshButton");
    if (refresh) {
      refresh.addEventListener("click", () => {
        loadHealth();
        window.dispatchEvent(new CustomEvent("library:refresh"));
      });
    }
    loadHealth();

    document.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        const input = $("[data-global-search]");
        if (input) input.focus();
        else window.location.href = "/search.html";
      }
    });
  }

  function queryParams(params) {
    const query = new URLSearchParams();
    Object.entries(params || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === "" || value === "all") return;
      query.set(key, String(value));
    });
    return query;
  }

  async function getPapers(params) {
    const query = queryParams(params);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const data = await api(`/api/papers${suffix}`);
    if (Array.isArray(data)) return { items: data, total: data.length, has_more: false };
    return Object.assign({ items: [], total: 0, has_more: false }, data || {});
  }

  async function getPaperDetail(paperId) {
    return api(`/api/papers/${encodeURIComponent(paperId)}`);
  }

  async function renderData(page) {
    const name = String(page || "").trim();
    if (!name) return null;
    try {
      return await api(`/api/render-data/${encodeURIComponent(name)}`);
    } catch (error) {
      // Generated page data is an optional override. A missing file should
      // leave the normal API-backed page in charge.
      if (error && error.status === 404) return null;
      throw error;
    }
  }

  async function recordEvent(paperId, eventType, payload) {
    return api(
      `/api/papers/${encodeURIComponent(paperId)}/events`,
      jsonOptions("POST", { event_type: eventType, payload: payload || {} }),
    );
  }

  const feedbackCancelEvents = Object.freeze({
    liked: "unliked",
    saved: "unsaved",
    starred: "unstarred",
  });

  const feedbackLabels = Object.freeze({
    liked: "喜欢",
    saved: "收藏",
    starred: "重点",
  });

  function paperDate(paper) {
    return paper && (
      paper.published_at
      || paper.ingested_at
      || paper.created_at
      || paper.source_updated_at
      || paper.updated_at
    );
  }

  function dateValue(value) {
    if (!value) return 0;
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function formatDate(value, withTime) {
    if (!value) return "日期未知";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return text(value);
    return new Intl.DateTimeFormat("zh-CN", withTime
      ? { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }
      : { year: "numeric", month: "2-digit", day: "2-digit" }).format(parsed);
  }

  function dayKey(value) {
    if (!value) return "unknown";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return String(value).slice(0, 10);
    return [parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate()]
      .map((part, index) => index === 0 ? String(part) : String(part).padStart(2, "0"))
      .join("-");
  }

  function relativeDayLabel(key) {
    if (key === "unknown") return "日期未知";
    const today = new Date();
    const todayKey = dayKey(today.toISOString());
    const previous = new Date(today.getTime() - 86400000);
    if (key === todayKey) return "今天";
    if (key === dayKey(previous.toISOString())) return "昨天";
    return key;
  }

  function paperTags(paper) {
    return Array.isArray(paper && paper.tags) ? paper.tags.filter(Boolean) : [];
  }

  function processingLabel(processing) {
    if (!processing) return "未处理";
    if (processing.parsed) return "已解析";
    if (processing.downloaded) return "已下载";
    if (processing.error) return "处理失败";
    return text(processing.status, "未处理");
  }

  function eventTypes(events) {
    return new Set((Array.isArray(events) ? events : []).map((event) => event.event_type));
  }

  function hasEvent(events, eventType) {
    return eventTypes(events).has(eventType);
  }

  function paperCard(paper, options) {
    const config = Object.assign({
      compact: false,
      showActions: true,
      showScore: false,
      showStatus: false,
      showInsights: false,
      reportReason: "",
      selected: false,
    }, options || {});
    const paperId = text(paper && paper.paper_id, "");
    const title = text(paper && paper.title, "无标题");
    const authors = Array.isArray(paper && paper.authors) ? paper.authors : [];
    const tags = paperTags(paper);
    const structured = paper && paper.paper_insights && typeof paper.paper_insights === "object"
      ? paper.paper_insights
      : {};
    const flags = paper && paper.flags && typeof paper.flags === "object" ? paper.flags : {};
    const listValues = (value) => (Array.isArray(value)
      ? value
      : value == null || value === "" ? [] : [value])
      .map((item) => (item && typeof item === "object" ? item.label || item.text || item.content || "" : String(item)))
      .map((item) => String(item).trim())
      .filter(Boolean);
    const insightValues = (key) => Array.from(new Set([
      ...listValues(paper && paper[key]),
      ...listValues(structured[key]),
    ]));
    const score = paper && paper.score != null
      ? `<span class="score-chip">${Number(paper.score).toFixed(3)}</span>`
      : "";
    const hit = paper && (paper.page_start != null || paper.chunk_id || paper.search_source)
      ? `<span class="hit-meta">${escapeHtml(text(paper.search_source, "全文"))}${paper.page_start == null ? "" : ` · 第 ${escapeHtml(paper.page_start)} 页`}${paper.chunk_id ? ` · ${escapeHtml(paper.chunk_id)}` : ""}</span>`
      : "";
    const eventButton = (eventType, label, symbol) => {
      const active = Boolean(flags[eventType]);
      return `<button class="event-trigger quiet-button${active ? " is-recorded" : ""}" type="button" data-paper-id="${escapeHtml(paperId)}" data-event="${eventType}" aria-label="${escapeHtml(`${label} ${title}`)}" aria-pressed="${String(active)}">${symbol} ${label}</button>`;
    };
    const openAttributes = paperId
      ? ` data-paper-open data-paper-id="${escapeHtml(paperId)}"`
      : "";
    const actions = config.showActions ? `<div class="paper-card-actions">
      <a class="quiet-button" href="/reader.html?paper_id=${encodeURIComponent(paperId)}"${openAttributes}>阅读</a>
      ${eventButton("liked", "喜欢", "♥")}
      ${eventButton("saved", "收藏", "▣")}
      ${eventButton("starred", "重点", "★")}
    </div>` : "";
    const status = config.showStatus
      ? `<span class="status-badge status-neutral">${escapeHtml(processingLabel(paper.processing))}</span>`
      : "";
    const tagValues = Array.from(new Set([
      ...tags,
      ...insightValues("keywords"),
      ...insightValues("domains"),
      ...insightValues("methods"),
    ]));
    const tagMarkup = tagValues.slice(0, 8).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("");
    const snippet = text(paper && (paper.snippet || paper.abstract), "暂无摘要或命中片段");
    const reportReason = config.reportReason
      ? `<div class="paper-card-report-reason"><strong>日报判断：</strong>${escapeHtml(config.reportReason)}</div>`
      : "";
    const insightFields = [
      ["论文关键", insightValues("key_findings")],
      ["研究机会 / 启发", insightValues("insights")],
    ].filter((entry) => entry[1].length);
    const insightMarkup = config.showInsights && insightFields.length
      ? `<div class="paper-card-insights">${insightFields.map(([label, values]) => `<div class="paper-card-insight"><strong>${label}</strong><span>${escapeHtml(values.slice(0, 3).join("；"))}</span></div>`).join("")}</div>`
      : "";
    return `<article class="paper-card${config.compact ? " paper-card-compact" : ""}${config.selected ? " selected" : ""}" data-paper-id="${escapeHtml(paperId)}"${openAttributes}>
      <div class="paper-card-main">
        <div class="paper-card-top"><span class="source-label">${escapeHtml(text(paper && paper.source, "local"))}</span>${status}<span class="paper-date">${escapeHtml(formatDate(paperDate(paper)))}</span></div>
        <h3 class="paper-card-title"><a href="/reader.html?paper_id=${encodeURIComponent(paperId)}"${openAttributes}>${escapeHtml(title)}</a></h3>
        <p class="paper-card-meta">${escapeHtml(text(authors.slice(0, 3).join(", "), "作者未知"))}${score}${hit}</p>
        <p class="paper-card-snippet">${escapeHtml(snippet)}</p>
        <div class="tag-row">${tagMarkup || `<span class="muted">未标注领域</span>`}</div>
        ${reportReason}${insightMarkup}
      </div>
      ${actions}
    </article>`;
  }

  function bindEventButtons(root, options) {
    const container = root || document;
    container.addEventListener("click", async (event) => {
      const button = event.target.closest("[data-event][data-paper-id]");
      if (!button || button.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      const eventType = button.dataset.event;
      const paperId = String(button.dataset.paperId || "").trim();
      if (!paperId) {
        showToast("论文尚未加载完成，请稍后再试。", true);
        return;
      }
      const active = button.classList.contains("is-recorded")
        || button.getAttribute("aria-pressed") === "true";
      const submittedEvent = active ? feedbackCancelEvents[eventType] : eventType;
      if (!submittedEvent) {
        showToast("该反馈暂不支持取消。", true);
        return;
      }
      button.disabled = true;
      try {
        await recordEvent(paperId, submittedEvent, options && options.payload);
        $$("[data-event][data-paper-id]", container).forEach((candidate) => {
          if (
            String(candidate.dataset.paperId || "").trim() === paperId
            && candidate.dataset.event === eventType
          ) {
            candidate.classList.toggle("is-recorded", !active);
            candidate.setAttribute("aria-pressed", String(!active));
            candidate.disabled = false;
          }
        });
        const label = feedbackLabels[eventType] || eventType;
        showToast(active ? `已取消：${label}` : `已记录：${label}`, false);
        if (options && typeof options.onRecorded === "function") {
          options.onRecorded(paperId, eventType, !active);
        }
      } catch (error) {
        button.disabled = false;
        showToast(error.message, true);
      }
    });
  }

  function groupPapers(items, groupBy) {
    const groups = new Map();
    const values = Array.isArray(items) ? items : [];
    values.forEach((paper) => {
      let keys;
      if (groupBy === "tag") {
        keys = paperTags(paper).slice(0, 1);
      } else if (groupBy === "time") {
        keys = [relativeDayLabel(dayKey(paperDate(paper)))];
      } else {
        const tag = paperTags(paper).find((item) => /^cs\./i.test(item)) || paperTags(paper)[0];
        keys = [tag || paper.venue || paper.source || "未分类"];
      }
      if (!keys.length) keys = ["未分类"];
      keys.forEach((key) => {
        const label = text(key, "未分类");
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(paper);
      });
    });
    return Array.from(groups.entries()).map(([label, groupItems]) => ({
      key: label,
      label,
      items: groupItems.sort((left, right) => dateValue(paperDate(right)) - dateValue(paperDate(left))),
    }));
  }

  function responseGroups(data, items, groupBy) {
    if (data && Array.isArray(data.groups) && data.groups.length) {
      return data.groups.map((group) => ({
        key: text(group.key, text(group.label, "未分类")),
        label: text(group.label, text(group.key, "未分类")),
        items: Array.isArray(group.items) ? group.items : [],
      }));
    }
    return groupPapers(items, groupBy);
  }

  function inlineMarkdown(value) {
    let result = escapeHtml(value);
    result = result.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/g, (_match, alt, url, title) => {
      const src = safeUrl(url);
      if (src === "#") return alt;
      const titleAttribute = title ? ` title="${escapeHtml(title)}"` : "";
      return `<img src="${escapeHtml(src)}" alt="${alt}" loading="lazy"${titleAttribute}>`;
    });
    result = result.replace(/`([^`]+)`/g, "<code>$1</code>");
    result = result.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    result = result.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    result = result.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    result = result.replace(/_([^_]+)_/g, "<em>$1</em>");
    result = result.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label, url) => {
      const href = safeUrl(url);
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${label}</a>`;
    });
    return result;
  }

  function renderMarkdown(markdown) {
    const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
    const output = [];
    let paragraph = [];
    let inCode = false;
    let codeLines = [];
    let listType = "";

    function flushParagraph() {
      if (!paragraph.length) return;
      output.push(`<p>${inlineMarkdown(paragraph.join("\n")).replace(/\n/g, "<br>")}</p>`);
      paragraph = [];
    }

    function closeList() {
      if (listType) output.push(`</${listType}>`);
      listType = "";
    }

    function tableRow(line) {
      const value = String(line || "").trim().replace(/^\|/, "").replace(/\|$/, "");
      return value.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
    }

    function isTableSeparator(line) {
      const cells = tableRow(line);
      return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
    }

    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      if (/^\s*```/.test(line)) {
        flushParagraph();
        closeList();
        if (inCode) {
          output.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
          codeLines = [];
        }
        inCode = !inCode;
        index += 1;
        continue;
      }
      if (inCode) {
        codeLines.push(line);
        index += 1;
        continue;
      }
      if (!line.trim()) {
        flushParagraph();
        closeList();
        index += 1;
        continue;
      }
      if (line.includes("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
        flushParagraph();
        closeList();
        const headers = tableRow(line);
        const alignments = tableRow(lines[index + 1]).map((cell) => (
          cell.startsWith(":") && cell.endsWith(":")
            ? "center"
            : cell.startsWith(":")
              ? "left"
              : cell.endsWith(":")
                ? "right"
                : ""
        ));
        const rows = [];
        index += 2;
        while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
          rows.push(tableRow(lines[index]));
          index += 1;
        }
        const headMarkup = headers.map((cell, cellIndex) => {
          const align = alignments[cellIndex] ? ` style="text-align:${alignments[cellIndex]}"` : "";
          return `<th${align}>${inlineMarkdown(cell)}</th>`;
        }).join("");
        const bodyMarkup = rows.map((row) => `<tr>${headers.map((_header, cellIndex) => {
          const align = alignments[cellIndex] ? ` style="text-align:${alignments[cellIndex]}"` : "";
          return `<td${align}>${inlineMarkdown(row[cellIndex] || "")}</td>`;
        }).join("")}</tr>`).join("");
        output.push(`<div class="markdown-table-wrap"><table><thead><tr>${headMarkup}</tr></thead>${bodyMarkup ? `<tbody>${bodyMarkup}</tbody>` : ""}</table></div>`);
        continue;
      }
      const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (heading) {
        flushParagraph();
        closeList();
        const level = heading[1].length;
        output.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
        index += 1;
        continue;
      }
      if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
        flushParagraph();
        closeList();
        output.push("<hr>");
        index += 1;
        continue;
      }
      const list = line.match(/^\s*([-*+] |\d+\. )(.+)$/);
      if (list) {
        flushParagraph();
        const nextType = /^\d/.test(list[1]) ? "ol" : "ul";
        if (listType !== nextType) {
          closeList();
          listType = nextType;
          output.push(`<${listType}>`);
        }
        output.push(`<li>${inlineMarkdown(list[2])}</li>`);
        index += 1;
        continue;
      }
      if (/^\s*>/.test(line)) {
        flushParagraph();
        closeList();
        output.push(`<blockquote>${inlineMarkdown(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
        index += 1;
        continue;
      }
      closeList();
      paragraph.push(line);
      index += 1;
    }

    if (inCode) output.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
    flushParagraph();
    closeList();
    return output.join("") || `<p class="muted">没有可显示的 Markdown 内容。</p>`;
  }

  function renderDocument(container, documentData) {
    if (!container) return;
    const chunks = documentData && Array.isArray(documentData.chunks) ? documentData.chunks : [];
    if (chunks.length) {
      container.innerHTML = chunks.map((chunk) => `<article class="reader-chunk" data-chunk-id="${escapeHtml(text(chunk.chunk_id, "chunk"))}" data-page-start="${escapeHtml(text(chunk.page_start, ""))}" data-page-end="${escapeHtml(text(chunk.page_end, ""))}">
        <div class="chunk-citation">${escapeHtml(text(chunk.chunk_id, "chunk"))} · 第 ${escapeHtml(text(chunk.page_start, "?"))}-${escapeHtml(text(chunk.page_end, "?"))} 页</div>
        <div class="markdown-body">${renderMarkdown(chunk.content || "")}</div>
      </article>`).join("");
    } else {
      container.innerHTML = `<article class="reader-chunk" data-chunk-id="document"><div class="markdown-body">${renderMarkdown(documentData && documentData.markdown)}</div></article>`;
    }
  }

  function modelText(payload) {
    let value = payload && Object.prototype.hasOwnProperty.call(payload, "analysis")
      ? payload.analysis
      : payload;
    if (value && typeof value === "object") {
      value = value.answer || value.content || value.text || value.summary || value;
    }
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value == null ? {} : value, null, 2);
    } catch (_error) {
      return String(value);
    }
  }

  function renderModelResult(target, payload) {
    if (!target) return;
    const locations = (payload && payload.source_locations)
      || (payload && payload.analysis && payload.analysis.source_locations)
      || [];
    const references = Array.isArray(locations) ? locations : [];
    const referenceMarkup = references.length
      ? `<div class="source-references"><span class="muted">来源：</span>${references.map((location) => `<span class="citation-chip">${escapeHtml(text(location.chunk_id, "chunk"))}${location.page_start == null ? "" : ` · p.${escapeHtml(location.page_start)}`}</span>`).join("")}</div>`
      : "";
    target.innerHTML = `<div class="analysis-text">${escapeHtml(modelText(payload)).replace(/\n/g, "<br>")}</div>${referenceMarkup}`;
  }

  function memoryData(data) {
    if (data && data.memory && typeof data.memory === "object" && !Array.isArray(data.memory)) {
      return Object.assign({}, data, data.memory);
    }
    return data || {};
  }

  function memoryItems(data) {
    const value = memoryData(data);
    return value.items || value.memories || value.accepted_memories || [];
  }

  function memoryProposals(data) {
    const value = memoryData(data);
    return value.pending || value.proposals || value.pending_proposals || [];
  }

  function currentMemoryNotes(data) {
    const value = memoryData(data);
    const state = value.state || {};
    return state.notes || state.preference_notes || value.notes || "";
  }

  function parsePaperId() {
    return new URLSearchParams(window.location.search).get("paper_id") || "";
  }

  window.RL = Object.freeze({
    $, $$, ApiError, api, jsonOptions, getPapers, getPaperDetail, renderData, recordEvent,
    text, escapeHtml, safeUrl, showMessage, showToast, setBusy, loadHealth,
    initShell, paperDate, dateValue, formatDate, dayKey, relativeDayLabel,
    paperTags, processingLabel, eventTypes, hasEvent, paperCard, bindEventButtons,
    groupPapers, responseGroups, renderMarkdown, renderDocument, modelText,
    renderModelResult, memoryData, memoryItems, memoryProposals, currentMemoryNotes,
    parsePaperId,
  });
}());
