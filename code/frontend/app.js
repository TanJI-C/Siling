(function () {
  "use strict";

  const RL = window.RL;
  if (!RL) return;

  const API_BASE = window.LIBRARY_API_BASE || "";
  const STREAM_ENDPOINT = "/api/analysis/stream";
  const STORAGE_KEY = "research-library.paper-workspace.v1";
  const LAYOUT_STORAGE_KEY = "research-library.paper-workspace-layout.v1";
  const MAX_SEGMENTS = 8;
  const MAX_MESSAGES = 40;
  const MAX_RETRIEVALS = 8;
  const MAX_CONTEXT_CHARS = 36_000;
  const MAX_SELECTED_CHARS = 12_000;
  const DEFAULT_LAYOUT = { width: 1280, height: 820, assistantWidth: 390 };

  const state = {
    open: false,
    paperId: "",
    detail: null,
    document: null,
    sections: [],
    reportDate: "",
    reportSection: "",
    selectedSegments: [],
    pendingSelection: null,
    retrievals: [],
    glossary: {},
    messages: [],
    streaming: null,
    loading: false,
    documentLoading: false,
    layout: loadLayout(),
    resize: null,
    columnResize: null,
    lastTrigger: null,
  };

  let ui = null;
  let workspaceSaveTimer = null;
  let workspaceSaveInFlight = false;
  let workspaceSaveQueued = null;

  function storageRead() {
    try {
      const value = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch (_error) {
      return {};
    }
  }

  function storageWrite(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value || {}));
    } catch (_error) {
      // Private or embedded browser storage can be unavailable.
    }
  }

  function loadLayout() {
    try {
      const value = JSON.parse(window.localStorage.getItem(LAYOUT_STORAGE_KEY) || "{}");
      return Object.assign({}, DEFAULT_LAYOUT, value && typeof value === "object" ? value : {});
    } catch (_error) {
      return Object.assign({}, DEFAULT_LAYOUT);
    }
  }

  function saveLayout() {
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(state.layout));
    } catch (_error) {
      // Private or embedded browser storage can be unavailable.
    }
  }

  function paperStateMap() {
    const value = storageRead();
    if (!value.papers || typeof value.papers !== "object" || Array.isArray(value.papers)) value.papers = {};
    return value;
  }

  function readPaperState(paperId) {
    const value = paperStateMap();
    const saved = value.papers[paperId];
    if (!saved || typeof saved !== "object") return {};
    return saved;
  }

  function currentWorkspaceState() {
    return {
      selectedSegments: state.selectedSegments.slice(-MAX_SEGMENTS),
      retrievals: state.retrievals.slice(-MAX_RETRIEVALS).map((item) => ({
        id: item.id,
        mode: item.mode,
        label: item.label,
        query: item.query || "",
        text: String(item.text || "").slice(0, MAX_CONTEXT_CHARS),
        locations: Array.isArray(item.locations) ? item.locations.slice(0, 12) : [],
        createdAt: item.createdAt || "",
      })),
      glossary: Object.fromEntries(Object.entries(state.glossary || {}).slice(-80)),
      messages: state.messages.slice(-MAX_MESSAGES).map((message) => ({
        id: message.id,
        role: message.role,
        content: String(message.content || "").slice(0, 20_000),
        citations: Array.isArray(message.citations) ? message.citations.slice(0, 30) : [],
        createdAt: message.createdAt || "",
      })),
      scrollTop: ui && ui.readingScroll ? ui.readingScroll.scrollTop : 0,
      updatedAt: new Date().toISOString(),
    };
  }

  async function saveWorkspaceStateRemote(paperId, payload) {
    if (!paperId || !payload) return;
    if (workspaceSaveInFlight) {
      workspaceSaveQueued = { paperId, payload };
      return;
    }
    workspaceSaveInFlight = true;
    try {
      await RL.api(
        `/api/papers/${encodeURIComponent(paperId)}/workspace`,
        RL.jsonOptions("PUT", { state: payload }),
      );
    } catch (_error) {
      // Local storage remains the offline fallback; a later interaction retries.
    } finally {
      workspaceSaveInFlight = false;
      if (workspaceSaveQueued) {
        const next = workspaceSaveQueued;
        workspaceSaveQueued = null;
        saveWorkspaceStateRemote(next.paperId, next.payload);
      }
    }
  }

  function scheduleWorkspaceSave(payload) {
    window.clearTimeout(workspaceSaveTimer);
    const paperId = state.paperId;
    workspaceSaveTimer = window.setTimeout(() => saveWorkspaceStateRemote(paperId, payload), 250);
  }

  function writePaperState() {
    if (!state.paperId) return;
    const payload = currentWorkspaceState();
    const value = paperStateMap();
    value.papers[state.paperId] = payload;
    storageWrite(value);
    scheduleWorkspaceSave(payload);
  }

  function clearLocalPaperState(paperId) {
    const value = paperStateMap();
    if (!value.papers[paperId]) return;
    delete value.papers[paperId];
    storageWrite(value);
  }

  async function loadWorkspaceState(paperId) {
    try {
      const remote = await RL.api(`/api/papers/${encodeURIComponent(paperId)}/workspace`);
      if (String(paperId) !== String(state.paperId)) return;
      if (!remote || remote.exists !== true || !remote.state || typeof remote.state !== "object") {
        // Keep a pre-remote local workspace as a migration/offline fallback.
        // Once the API is available, the same state is queued for durable save.
        const local = readPaperState(paperId);
        if (Object.keys(local).length) {
          const processing = state.detail && state.detail.processing || {};
          if (!processing.downloaded && !processing.parsed) {
            // The server has removed the paper's derived artifacts and its
            // durable workspace. Do not resurrect that data from the browser.
            clearLocalPaperState(paperId);
            state.selectedSegments = [];
            state.retrievals = [];
            state.glossary = {};
            state.messages = [];
            return;
          }
          state.selectedSegments = Array.isArray(local.selectedSegments) ? local.selectedSegments : [];
          state.retrievals = Array.isArray(local.retrievals) ? local.retrievals : [];
          state.glossary = local.glossary && typeof local.glossary === "object" ? local.glossary : {};
          state.messages = Array.isArray(local.messages) ? local.messages : [];
          scheduleWorkspaceSave(currentWorkspaceState());
        }
        return;
      }
      const saved = remote.state;
      state.selectedSegments = Array.isArray(saved.selectedSegments) ? saved.selectedSegments : [];
      state.retrievals = Array.isArray(saved.retrievals) ? saved.retrievals : [];
      state.glossary = saved.glossary && typeof saved.glossary === "object" ? saved.glossary : {};
      state.messages = Array.isArray(saved.messages) ? saved.messages : [];
      const value = paperStateMap();
      value.papers[paperId] = saved;
      storageWrite(value);
    } catch (_error) {
      // Opening remains usable when the optional remote workspace endpoint is unavailable.
    }
  }

  function resetPaperState(paperId, opener) {
    const saved = readPaperState(paperId);
    state.paperId = paperId;
    state.detail = null;
    state.document = null;
    state.sections = [];
    state.reportDate = String((opener && opener.dataset.reportDate) || "");
    state.reportSection = String((opener && opener.dataset.reportSection) || "");
    state.selectedSegments = Array.isArray(saved.selectedSegments) ? saved.selectedSegments : [];
    state.pendingSelection = null;
    state.retrievals = Array.isArray(saved.retrievals) ? saved.retrievals : [];
    state.glossary = saved.glossary && typeof saved.glossary === "object" ? saved.glossary : {};
    state.messages = Array.isArray(saved.messages) ? saved.messages : [];
    state.streaming = null;
    state.lastTrigger = opener || null;
  }

  function mount() {
    if (ui || !document.body) return;
    document.body.insertAdjacentHTML("beforeend", `
      <div id="paperWorkspaceOverlay" class="paper-workspace-overlay" hidden>
        <section class="paper-workspace-modal" role="dialog" aria-modal="true" aria-labelledby="paperWorkspaceTitle">
          <header class="paper-workspace-header">
            <div class="paper-workspace-heading">
              <span class="eyebrow">Paper workspace</span>
              <h2 id="paperWorkspaceTitle">论文阅读工作区</h2>
              <p id="paperWorkspaceMeta" class="paper-workspace-header-meta">正在读取论文...</p>
            </div>
            <div class="paper-workspace-header-actions">
              <button class="event-trigger quiet-button" type="button" data-event="liked" data-paper-id="" aria-label="喜欢论文" aria-pressed="false">♥ 喜欢</button>
              <button class="event-trigger quiet-button" type="button" data-event="saved" data-paper-id="" aria-label="收藏论文" aria-pressed="false">▣ 收藏</button>
              <button class="event-trigger quiet-button" type="button" data-event="starred" data-paper-id="" aria-label="标记重点论文" aria-pressed="false">★ 重点</button>
              <a id="paperWorkspaceSource" class="quiet-button" href="#" target="_blank" rel="noopener" hidden>来源</a>
              <button id="paperWorkspaceClose" class="icon-button" type="button" title="关闭论文阅读工作区" aria-label="关闭论文阅读工作区">×</button>
            </div>
          </header>
          <div class="paper-workspace-layout">
            <section class="paper-workspace-reading" aria-labelledby="paperWorkspaceDocumentHeading">
              <div class="paper-workspace-pane-toolbar">
                <div>
                  <h3 id="paperWorkspaceDocumentHeading">论文原文</h3>
                  <span id="paperWorkspaceDocumentMeta" class="muted">Markdown 全文</span>
                </div>
                <div class="paper-workspace-pane-actions">
                  <button id="paperWorkspaceRestoreScroll" class="quiet-button" type="button">回到上次位置</button>
                  <button id="paperWorkspaceProcess" class="quiet-button" type="button">下载并解析</button>
                </div>
              </div>
              <div id="paperWorkspaceReadingScroll" class="paper-workspace-reading-scroll">
                <div id="paperWorkspaceMetaPanel" class="paper-workspace-meta-panel"></div>
                <div id="paperWorkspaceGlossaryTerms" class="paper-workspace-glossary-terms" hidden></div>
                <div id="paperWorkspaceDocumentState" class="message info-message" role="status">正在加载 Markdown 全文...</div>
                <article id="paperWorkspaceDocument" class="markdown-body paper-workspace-markdown" tabindex="0"></article>
              </div>
            </section>
            <aside class="paper-workspace-assistant" aria-labelledby="paperWorkspaceAssistantHeading">
              <button id="paperWorkspaceColumnResize" class="paper-workspace-column-resize" type="button" title="调整助手栏宽度" aria-label="调整助手栏宽度"></button>
              <div class="paper-workspace-assistant-header">
                <div>
                  <h3 id="paperWorkspaceAssistantHeading">论文助手</h3>
                  <p id="paperWorkspaceAssistantMeta" class="muted">上下文会带上论文位置和阅读记录</p>
                </div>
                <button id="paperWorkspaceClearChat" class="quiet-button" type="button">清空对话</button>
              </div>
              <div class="paper-workspace-context-panel">
                <div class="paper-workspace-context-heading"><strong>已选上下文</strong><span id="paperWorkspaceSelectionCount" class="muted">0 段</span></div>
                <div id="paperWorkspaceSelections" class="paper-workspace-selections"></div>
                <div id="paperWorkspaceSelectionEmpty" class="muted">在左侧划词后，可连续加入多段文本。</div>
                <button id="paperWorkspaceClearSelections" class="text-button" type="button" hidden>清空选段</button>
              </div>
              <details class="paper-workspace-retrieval" open>
                <summary><span>检索当前论文</span><span class="muted">全文 / section / 关键词</span></summary>
                <div class="paper-workspace-retrieval-controls">
                  <select id="paperWorkspaceRetrievalMode" aria-label="当前论文检索模式">
                    <option value="full">全文</option>
                    <option value="section">当前 section</option>
                    <option value="keyword">关键词查找段落</option>
                  </select>
                  <select id="paperWorkspaceSectionSelect" aria-label="选择论文 section" hidden></select>
                  <input id="paperWorkspaceRetrievalQuery" type="search" placeholder="输入要定位的关键词" hidden>
                  <button id="paperWorkspaceRetrieve" class="secondary-button" type="button">加入上下文</button>
                </div>
                <div id="paperWorkspaceRetrievalResults" class="paper-workspace-retrieval-results"></div>
              </details>
              <div id="paperWorkspaceGlossaryResult" class="paper-workspace-glossary-result" hidden></div>
              <div id="paperWorkspaceChatMessages" class="paper-workspace-chat-messages" role="log" aria-live="polite" aria-relevant="additions"></div>
              <div id="paperWorkspaceChatEmpty" class="paper-workspace-chat-empty muted">可以问整篇论文、某个 section，也可以先加入定位到的段落。</div>
              <form id="paperWorkspaceChatForm" class="paper-workspace-chat-form">
                <label class="sr-only" for="paperWorkspaceChatInput">向论文助手提问</label>
                <textarea id="paperWorkspaceChatInput" rows="3" maxlength="6000" placeholder="例如：用大白话解释这篇论文的方法，并指出它最可能失败的地方"></textarea>
                <div class="paper-workspace-chat-form-actions">
                  <span class="muted">回答会区分来源事实、模型推断和未验证问题</span>
                  <button id="paperWorkspaceChatSend" class="primary-button" type="submit">发送</button>
                </div>
              </form>
              <div id="paperWorkspaceChatError" class="message error-message" role="alert" hidden></div>
            </aside>
          </div>
          <button id="paperWorkspaceResize" class="paper-workspace-resize" type="button" title="调整工作区大小" aria-label="调整工作区大小"></button>
        </section>
        <div id="paperWorkspaceSelectionPopover" class="selection-popover paper-workspace-selection-popover" hidden>
          <div class="paper-workspace-selection-copy"><strong id="paperWorkspaceSelectionPreviewTitle">已选择文本</strong><span id="paperWorkspaceSelectionPreview"></span></div>
          <button id="paperWorkspaceSelectionAdd" type="button">加入上下文</button>
          <button id="paperWorkspaceGlossaryButton" type="button">大白话解释</button>
          <button id="paperWorkspaceSelectionAsk" type="button">问论文助手</button>
        </div>
      </div>`);
    ui = {
      overlay: RL.$("#paperWorkspaceOverlay"),
      modal: RL.$("#paperWorkspaceOverlay .paper-workspace-modal"),
      title: RL.$("#paperWorkspaceTitle"),
      meta: RL.$("#paperWorkspaceMeta"),
      source: RL.$("#paperWorkspaceSource"),
      close: RL.$("#paperWorkspaceClose"),
      metaPanel: RL.$("#paperWorkspaceMetaPanel"),
      glossaryTerms: RL.$("#paperWorkspaceGlossaryTerms"),
      documentState: RL.$("#paperWorkspaceDocumentState"),
      document: RL.$("#paperWorkspaceDocument"),
      documentMeta: RL.$("#paperWorkspaceDocumentMeta"),
      readingScroll: RL.$("#paperWorkspaceReadingScroll"),
      restoreScroll: RL.$("#paperWorkspaceRestoreScroll"),
      process: RL.$("#paperWorkspaceProcess"),
      assistantMeta: RL.$("#paperWorkspaceAssistantMeta"),
      clearChat: RL.$("#paperWorkspaceClearChat"),
      selectionCount: RL.$("#paperWorkspaceSelectionCount"),
      selections: RL.$("#paperWorkspaceSelections"),
      selectionEmpty: RL.$("#paperWorkspaceSelectionEmpty"),
      clearSelections: RL.$("#paperWorkspaceClearSelections"),
      retrievalMode: RL.$("#paperWorkspaceRetrievalMode"),
      sectionSelect: RL.$("#paperWorkspaceSectionSelect"),
      retrievalQuery: RL.$("#paperWorkspaceRetrievalQuery"),
      retrieve: RL.$("#paperWorkspaceRetrieve"),
      retrievalResults: RL.$("#paperWorkspaceRetrievalResults"),
      glossaryResult: RL.$("#paperWorkspaceGlossaryResult"),
      chatMessages: RL.$("#paperWorkspaceChatMessages"),
      chatEmpty: RL.$("#paperWorkspaceChatEmpty"),
      chatForm: RL.$("#paperWorkspaceChatForm"),
      chatInput: RL.$("#paperWorkspaceChatInput"),
      chatSend: RL.$("#paperWorkspaceChatSend"),
      chatError: RL.$("#paperWorkspaceChatError"),
      selectionPopover: RL.$("#paperWorkspaceSelectionPopover"),
      selectionPreviewTitle: RL.$("#paperWorkspaceSelectionPreviewTitle"),
      selectionPreview: RL.$("#paperWorkspaceSelectionPreview"),
      selectionAdd: RL.$("#paperWorkspaceSelectionAdd"),
      glossaryButton: RL.$("#paperWorkspaceGlossaryButton"),
      selectionAsk: RL.$("#paperWorkspaceSelectionAsk"),
      resize: RL.$("#paperWorkspaceResize"),
      columnResize: RL.$("#paperWorkspaceColumnResize"),
    };
    RL.bindEventButtons(ui.overlay, {
      onRecorded: (paperId, eventType, active) => {
        if (!state.detail || String(paperId) !== String(state.paperId)) return;
        const flags = Object.assign({}, state.detail.flags || {});
        flags[eventType] = Boolean(active);
        flags.marked = Boolean(flags.saved || flags.starred);
        state.detail.flags = flags;
        if (state.detail.paper) state.detail.paper.flags = flags;
      },
    });
    bindEvents();
  }

  function bindEvents() {
    ui.close.addEventListener("click", close);
    ui.overlay.addEventListener("click", (event) => {
      if (event.target === ui.overlay) close();
    });
    ui.readingScroll.addEventListener("scroll", () => {
      window.clearTimeout(ui.readingScroll.workspaceSaveTimer);
      ui.readingScroll.workspaceSaveTimer = window.setTimeout(writePaperState, 500);
    }, { passive: true });
    ui.process.addEventListener("click", processPaper);
    ui.restoreScroll.addEventListener("click", restoreScroll);
    ui.clearChat.addEventListener("click", clearChat);
    ui.clearSelections.addEventListener("click", clearSelections);
    ui.retrieve.addEventListener("click", runRetrieval);
    ui.retrievalMode.addEventListener("change", syncRetrievalMode);
    ui.chatForm.addEventListener("submit", submitQuestion);
    ui.chatInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        ui.chatForm.requestSubmit();
      }
    });
    ui.selections.addEventListener("click", handleSelectionContextClick);
    ui.retrievalResults.addEventListener("click", handleRetrievalClick);
    ui.chatMessages.addEventListener("click", handleCitationClick);
    ui.glossaryTerms.addEventListener("click", (event) => {
      const button = event.target.closest("[data-glossary-term]");
      if (!button) return;
      lookupGlossary(button.dataset.glossaryTerm, button.dataset.glossaryExplanation || "");
    });
    ui.selectionAdd.addEventListener("click", () => {
      if (addPendingSelection()) hideSelectionPopover(true);
    });
    ui.selectionAsk.addEventListener("click", () => {
      if (addPendingSelection()) {
        hideSelectionPopover(true);
        ui.chatInput.focus();
        renderContext();
      }
    });
    ui.glossaryButton.addEventListener("click", () => {
      const pending = state.pendingSelection;
      if (!pending) return;
      lookupGlossary(pending.text, "", pending);
      hideSelectionPopover(true);
    });
    ui.resize.addEventListener("pointerdown", beginResize);
    ui.columnResize.addEventListener("pointerdown", beginColumnResize);
    document.addEventListener("pointermove", updateResize);
    document.addEventListener("pointerup", finishResize);
    document.addEventListener("pointercancel", finishResize);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open) {
        if (!ui.selectionPopover.hidden) hideSelectionPopover(true);
        else close();
      }
    });
    document.addEventListener("pointerdown", (event) => {
      if (!state.open || event.target.closest("#paperWorkspaceSelectionPopover")) return;
      hideSelectionPopover(true);
    });
    ui.document.addEventListener("mouseup", () => window.setTimeout(captureSelection, 0));
    ui.document.addEventListener("touchend", () => window.setTimeout(captureSelection, 0));
    document.addEventListener("selectionchange", () => {
      if (state.open && window.getSelection && window.getSelection().toString().trim()) {
        window.setTimeout(captureSelection, 0);
      }
    });
    window.addEventListener("resize", () => {
      applyLayout();
      if (!ui.selectionPopover.hidden && state.pendingSelection) positionSelectionPopover(state.pendingSelection.rect);
    });
  }

  function parsePaperIdFromTarget(target) {
    if (!target) return "";
    const element = target.closest("[data-paper-open], a[href*='reader.html']");
    if (!element) return "";
    const explicit = String(element.dataset.paperId || "").trim();
    if (explicit) return explicit;
    try {
      return new URL(element.href, window.location.origin).searchParams.get("paper_id") || "";
    } catch (_error) {
      return "";
    }
  }

  function bindOpenDelegation() {
    document.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      const paperId = parsePaperIdFromTarget(event.target);
      if (!paperId) return;
      const element = event.target.closest("[data-paper-open], a[href*='reader.html']");
      if (!element || element.closest("#paperWorkspaceOverlay")) return;
      event.preventDefault();
      event.stopPropagation();
      open(paperId, element);
    });
  }

  function textList(...candidates) {
    const result = [];
    const add = (value) => {
      if (Array.isArray(value)) {
        value.forEach(add);
        return;
      }
      if (value && typeof value === "object") {
        add(value.label || value.text || value.content || value.name || value.value);
        return;
      }
      const valueText = String(value == null ? "" : value).trim();
      if (!valueText) return;
      valueText.split(/[,，;；\n]/).map((item) => item.trim()).filter(Boolean).forEach((item) => {
        if (!result.some((existing) => existing.toLowerCase() === item.toLowerCase())) result.push(item);
      });
    };
    candidates.forEach(add);
    return result;
  }

  function detailInsights(detail) {
    const paper = detail && detail.paper && typeof detail.paper === "object" ? detail.paper : {};
    const candidates = [
      detail && detail.insights,
      detail && detail.paper_insights,
      paper.paper_insights,
      paper.insights,
    ];
    return candidates.find((value) => value && typeof value === "object" && !Array.isArray(value)) || {};
  }

  function renderHeader() {
    const detail = state.detail || {};
    const paper = detail.paper || {};
    const processing = detail.processing || {};
    const flags = detail.flags || paper.flags || {};
    const title = RL.text(paper.title, "无标题");
    const source = RL.text(paper.source, "local");
    const authors = Array.isArray(paper.authors) ? paper.authors.filter(Boolean).slice(0, 5).join("、") : "作者未知";
    ui.title.textContent = title;
    ui.meta.textContent = `${source} · ${authors || "作者未知"} · 发表 ${RL.formatDate(paper.published_at)}${state.reportDate ? ` · 日报 ${state.reportDate}` : ""}`;
    ui.assistantMeta.textContent = `${RL.processingLabel(processing)} · 已选 ${state.selectedSegments.length} 段 · ${state.messages.length} 条对话`;
    ["liked", "saved", "starred"].forEach((eventType) => {
      const button = ui.overlay.querySelector(`[data-event="${eventType}"]`);
      if (!button) return;
      button.dataset.paperId = state.paperId;
      const active = Boolean(flags[eventType]);
      button.classList.toggle("is-recorded", active);
      button.setAttribute("aria-pressed", String(active));
      button.title = active ? `取消${eventType === "liked" ? "喜欢" : eventType === "saved" ? "收藏" : "重点"}` : button.textContent.trim();
    });
    const externalUrl = (detail.links && (detail.links.abstract || detail.links.external || detail.links.pdf)) || paper.abstract_url || paper.external_id || paper.pdf_url;
    ui.source.href = RL.safeUrl(externalUrl);
    ui.source.hidden = !externalUrl || RL.safeUrl(externalUrl) === "#";
    ui.process.textContent = processing.parsed ? "重新解析" : "下载并解析";
  }

  function renderMetaPanel() {
    const detail = state.detail || {};
    const paper = detail.paper || {};
    const insights = detailInsights(detail);
    const values = {
      keywords: textList(insights.keywords, paper.keywords, paper.tags),
      domains: textList(insights.domains, paper.domains, paper.domain),
      methods: textList(insights.methods, paper.methods, paper.method),
      key_findings: textList(insights.key_findings, paper.key_findings, paper.findings),
      insights: textList(insights.insights, paper.insights, paper.research_opportunities, paper.research_directions),
      plain_language: textList(
        insights.plain_language,
        insights.plain_language_intro,
        insights.layman_explanation,
        paper.plain_language,
        paper.plain_language_intro,
      ),
    };
    const tagBlock = (label, items) => items.length
      ? `<div class="paper-workspace-meta-row"><strong>${label}</strong><div class="tag-row">${items.slice(0, 14).map((item) => `<span class="tag">${RL.escapeHtml(item)}</span>`).join("")}</div></div>`
      : "";
    const listBlock = (label, items) => items.length
      ? `<section class="paper-workspace-meta-insight"><h4>${label}</h4><ul>${items.slice(0, 8).map((item) => `<li>${RL.escapeHtml(item)}</li>`).join("")}</ul></section>`
      : "";
    const source = RL.safeUrl((detail.links && (detail.links.abstract || detail.links.external)) || paper.abstract_url || paper.external_id);
    ui.metaPanel.innerHTML = `
      <div class="paper-workspace-meta-title"><span>阅读前信息</span><span class="muted">来自论文解析和日报元数据</span></div>
      ${tagBlock("关键词", values.keywords)}
      ${tagBlock("领域", values.domains)}
      ${tagBlock("方法", values.methods)}
      ${listBlock("大白话介绍", values.plain_language)}
      ${listBlock("论文关键", values.key_findings)}
      ${listBlock("研究启发", values.insights)}
      <div class="paper-workspace-source-line"><span>来源信息</span><span>${RL.escapeHtml(RL.text(paper.source, "local"))} · ${RL.escapeHtml(RL.formatDate(paper.published_at))}${source !== "#" ? ` · <a href="${RL.escapeHtml(source)}" target="_blank" rel="noopener">打开来源</a>` : ""}</span></div>`;
  }

  function unwrapDocument(value) {
    if (value && value.data && typeof value.data === "object" && !Array.isArray(value.data)) return value.data;
    return value || {};
  }

  function normalizeSection(value, index, paperId) {
    if (!value || typeof value !== "object") return null;
    const sectionId = String(value.section_id || value.id || `${paperId}:section:${index}`);
    return {
      section_id: sectionId,
      title: RL.text(value.title || value.name, `Section ${index + 1}`),
      level: Number(value.level) || 1,
      content: String(value.content || value.markdown || value.text || ""),
      page_start: value.page_start == null ? null : value.page_start,
      page_end: value.page_end == null ? null : value.page_end,
      ordinal: Number(value.ordinal) || index,
    };
  }

  function normalizeChunk(value, index, paperId) {
    if (!value || typeof value !== "object") return null;
    const content = String(value.content || value.text || value.markdown || "");
    if (!content.trim()) return null;
    return {
      chunk_id: String(value.chunk_id || value.id || `${paperId}:chunk:${index}`),
      section_id: value.section_id ? String(value.section_id) : null,
      content,
      page_start: value.page_start == null ? null : value.page_start,
      page_end: value.page_end == null ? null : value.page_end,
      ordinal: Number(value.ordinal) || index,
    };
  }

  function normalizedDocument(value) {
    const data = unwrapDocument(value);
    const chunks = (Array.isArray(data.chunks) ? data.chunks : Array.isArray(data.items) ? data.items : [])
      .map((item, index) => normalizeChunk(item, index, state.paperId)).filter(Boolean);
    let sections = (Array.isArray(data.sections) ? data.sections : [])
      .map((item, index) => normalizeSection(item, index, state.paperId)).filter(Boolean);
    if (!sections.length) {
      const sectionMap = new Map();
      chunks.forEach((chunk) => {
        const id = chunk.section_id || `${state.paperId}:section:unknown`;
        if (!sectionMap.has(id)) sectionMap.set(id, {
          section_id: id,
          title: id.endsWith(":unknown") ? "正文" : `Section ${sectionMap.size + 1}`,
          content: "",
          page_start: chunk.page_start,
          page_end: chunk.page_end,
          ordinal: sectionMap.size,
        });
        const current = sectionMap.get(id);
        current.content += `${current.content ? "\n\n" : ""}${chunk.content}`;
        if (chunk.page_start != null) current.page_start = current.page_start == null ? chunk.page_start : Math.min(current.page_start, chunk.page_start);
        if (chunk.page_end != null) current.page_end = current.page_end == null ? chunk.page_end : Math.max(current.page_end, chunk.page_end);
      });
      sections = Array.from(sectionMap.values());
    }
    return {
      markdown: String(data.markdown || data.content || data.text || ""),
      chunks,
      sections,
      glossary: data.glossary || data.vocabulary || data.terms || [],
      status: data.status || {},
    };
  }

  function normalizeHeading(value) {
    return String(value || "").replace(/[`*_#]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function sectionForHeading(title, sections, startIndex) {
    const normalized = normalizeHeading(title);
    if (!normalized) return null;
    for (let index = startIndex; index < sections.length; index += 1) {
      const candidate = normalizeHeading(sections[index].title);
      if (candidate === normalized || candidate.includes(normalized) || normalized.includes(candidate)) return { section: sections[index], index };
    }
    return null;
  }

  function renderDocument() {
    if (!state.document) return;
    const documentData = normalizedDocument(state.document);
    state.document = documentData;
    state.sections = documentData.sections;
    if (!documentData.markdown.trim() && documentData.chunks.length) {
      documentData.markdown = documentData.chunks.map((chunk) => chunk.content).join("\n\n");
    }
    ui.document.innerHTML = RL.renderMarkdown(documentData.markdown);
    let activeSection = state.sections[0] || null;
    let sectionIndex = 0;
    Array.from(ui.document.children).forEach((block) => {
      if (/^H[1-6]$/.test(block.tagName)) {
        const matched = sectionForHeading(block.textContent, state.sections, sectionIndex);
        if (matched) {
          activeSection = matched.section;
          sectionIndex = matched.index + 1;
        }
      }
      if (activeSection) {
        block.dataset.sectionId = activeSection.section_id;
        block.dataset.sectionTitle = activeSection.title;
      }
    });
    ui.documentMeta.textContent = `${documentData.markdown.length.toLocaleString()} 字 · ${state.sections.length || 1} 个 section · ${documentData.chunks.length ? `${documentData.chunks.length} 个定位片段` : "全文无页码块"}`;
    RL.showMessage(ui.documentState, "", "info");
    renderSectionSelect();
    renderGlossaryTerms(documentData.glossary);
    renderMetaPanel();
  }

  function renderSectionSelect() {
    if (!state.sections.length) {
      ui.sectionSelect.hidden = true;
      return;
    }
    ui.sectionSelect.hidden = false;
    ui.sectionSelect.innerHTML = state.sections.map((section) => `<option value="${RL.escapeHtml(section.section_id)}">${RL.escapeHtml(section.title)}</option>`).join("");
    ui.sectionSelect.value = state.sections[0].section_id;
  }

  function glossaryItems(...sources) {
    const result = [];
    const seen = new Set();
    const add = (value) => {
      if (Array.isArray(value)) {
        value.forEach(add);
        return;
      }
      if (!value || typeof value !== "object") return;
      const term = String(value.term || value.keyword || value.word || value.name || value.key || "").trim();
      const explanation = String(value.explanation || value.plain_language || value.definition || value.meaning || value.content || value.text || "").trim();
      if (!term || seen.has(term.toLowerCase())) return;
      seen.add(term.toLowerCase());
      result.push({ term, explanation });
    };
    sources.forEach(add);
    return result;
  }

  function renderGlossaryTerms(documentGlossary) {
    const detail = state.detail || {};
    const insights = detailInsights(detail);
    const items = glossaryItems(
      documentGlossary,
      detail.glossary,
      detail.vocabulary,
      detail.terms,
      insights.glossary,
      insights.vocabulary,
      insights.terms,
    );
    if (!items.length) {
      ui.glossaryTerms.hidden = true;
      ui.glossaryTerms.innerHTML = "";
      return;
    }
    ui.glossaryTerms.hidden = false;
    ui.glossaryTerms.innerHTML = `<div class="paper-workspace-glossary-heading"><strong>可能需要解释的术语</strong><span class="muted">点击查看缓存或请求大白话解释</span></div><div class="tag-row">${items.slice(0, 30).map((item) => `<button class="tag paper-workspace-term" type="button" data-glossary-term="${RL.escapeHtml(item.term)}" data-glossary-explanation="${RL.escapeHtml(item.explanation)}">${RL.escapeHtml(item.term)}</button>`).join("")}</div>`;
  }

  function renderState(message, kind) {
    RL.showMessage(ui.documentState, message || "", kind || "info");
  }

  async function loadPaper(paperId) {
    state.loading = true;
    state.documentLoading = true;
    renderState("正在读取论文详情和阅读记录...", "info");
    try {
      const detail = await RL.getPaperDetail(paperId);
      state.detail = detail;
      await loadWorkspaceState(paperId);
      renderHeader();
      renderMetaPanel();
      renderContext();
      renderMessages();
      try {
        await RL.recordEvent(paperId, "opened", { source: "paper_workspace" });
      } catch (_error) {
        // Opening remains usable when analytics storage is temporarily unavailable.
      }
      await loadDocument(paperId);
    } catch (error) {
      renderState("无法读取论文详情。", "error");
      RL.showMessage(ui.chatError, error.message, "error");
    } finally {
      state.loading = false;
    }
  }

  async function loadDocument(paperId) {
    renderState("正在加载 Markdown 全文...", "info");
    try {
      state.document = await RL.api(`/api/papers/${encodeURIComponent(paperId)}/document`);
      renderDocument();
      state.documentLoading = false;
      try {
        await RL.recordEvent(paperId, "viewed", { source: "paper_workspace_markdown" });
      } catch (_error) {
        // Reading does not depend on event telemetry.
      }
    } catch (error) {
      state.documentLoading = false;
      renderState("Markdown 全文暂时不可用；可以先查看已保存的元数据，或重新下载并解析。", "info");
      RL.showMessage(ui.chatError, error.message, "error");
    }
  }

  async function processPaper() {
    if (!state.paperId || state.loading) return;
    RL.setBusy(ui.process, true, "解析中");
    RL.showMessage(ui.chatError, "", "error");
    state.loading = true;
    try {
      await RL.api(`/api/papers/${encodeURIComponent(state.paperId)}/process`, RL.jsonOptions("POST", { force: true }));
      state.detail = await RL.getPaperDetail(state.paperId);
      renderHeader();
      renderMetaPanel();
      await loadDocument(state.paperId);
      RL.showToast("论文已下载并解析", false);
    } catch (error) {
      RL.showMessage(ui.chatError, error.message, "error");
      RL.showToast(error.message, true);
    } finally {
      state.loading = false;
      RL.setBusy(ui.process, false);
      renderHeader();
    }
  }

  function selectionElement(node) {
    if (!node) return null;
    return node.nodeType === 3 ? node.parentElement : node;
  }

  function closestSelectionBlock(node) {
    let element = selectionElement(node);
    while (element && element !== ui.document) {
      if (element.dataset && element.dataset.sectionId) return element;
      element = element.parentElement;
    }
    return null;
  }

  function intersectingBlocks(range) {
    const blocks = Array.from(ui.document.querySelectorAll("[data-section-id]"));
    return blocks.filter((block) => {
      try {
        return range.intersectsNode(block);
      } catch (_error) {
        return false;
      }
    });
  }

  function normalizedSearchText(value) {
    return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function chunksForSelection(value, sectionIds) {
    const normalized = normalizedSearchText(value);
    const exact = state.document.chunks.filter((chunk) => normalized && normalizedSearchText(chunk.content).includes(normalized.slice(0, 180)));
    if (exact.length) return exact.slice(0, 8);
    const bySection = state.document.chunks.filter((chunk) => chunk.section_id && sectionIds.includes(chunk.section_id));
    return bySection.slice(0, 8);
  }

  function buildSelection(selection, value) {
    const range = selection.getRangeAt(0);
    const blocks = intersectingBlocks(range);
    const sectionIds = Array.from(new Set(blocks.map((block) => block.dataset.sectionId).filter(Boolean)));
    const firstBlock = blocks[0] || closestSelectionBlock(selection.anchorNode);
    const sectionId = sectionIds[0] || (firstBlock && firstBlock.dataset.sectionId) || "";
    const chunks = chunksForSelection(value, sectionIds);
    const pages = chunks.flatMap((chunk) => [chunk.page_start, chunk.page_end]).filter((page) => page != null && Number.isFinite(Number(page))).map(Number);
    const section = state.sections.find((item) => item.section_id === sectionId);
    return {
      id: `selection-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      paper_id: state.paperId,
      paper_title: RL.text(state.detail && state.detail.paper && state.detail.paper.title, "论文"),
      report_date: state.reportDate || "",
      report_section: state.reportSection || "",
      section_id: sectionId || null,
      section_title: (section && section.title) || (firstBlock && firstBlock.dataset.sectionTitle) || "正文",
      section_ids: sectionIds,
      chunk_id: chunks[0] ? chunks[0].chunk_id : null,
      chunk_ids: chunks.map((chunk) => chunk.chunk_id),
      page_start: pages.length ? Math.min(...pages) : null,
      page_end: pages.length ? Math.max(...pages) : null,
      text: value.slice(0, MAX_SELECTED_CHARS),
      created_at: new Date().toISOString(),
      rect: {
        left: range.getBoundingClientRect().left,
        top: range.getBoundingClientRect().top,
        right: range.getBoundingClientRect().right,
        bottom: range.getBoundingClientRect().bottom,
      },
    };
  }

  function captureSelection() {
    if (!state.open || !ui.document || ui.documentLoading) return;
    const selection = window.getSelection ? window.getSelection() : null;
    if (!selection || !selection.rangeCount || selection.isCollapsed) return;
    const value = selection.toString().replace(/\s+/g, " ").trim();
    if (!value || !ui.document.contains(selection.anchorNode) || !ui.document.contains(selection.focusNode)) return;
    state.pendingSelection = buildSelection(selection, value);
    ui.selectionPreview.textContent = `${state.pendingSelection.section_title || "正文"}${state.pendingSelection.page_start == null ? "" : ` · 第 ${state.pendingSelection.page_start}-${state.pendingSelection.page_end || state.pendingSelection.page_start} 页`} · ${value.slice(0, 180)}`;
    ui.selectionPreviewTitle.textContent = `已选择 ${value.length.toLocaleString()} 字`;
    positionSelectionPopover(state.pendingSelection.rect);
  }

  function positionSelectionPopover(rect) {
    if (!rect || !ui || ui.selectionPopover.hidden) return;
    ui.selectionPopover.hidden = false;
    const width = ui.selectionPopover.offsetWidth || 340;
    const height = ui.selectionPopover.offsetHeight || 42;
    const left = Math.max(10, Math.min(window.innerWidth - width - 10, Number(rect.left) || 10));
    const top = Math.max(10, Math.min(window.innerHeight - height - 10, (Number(rect.bottom) || 10) + 8));
    ui.selectionPopover.style.left = `${left}px`;
    ui.selectionPopover.style.top = `${top}px`;
  }

  function hideSelectionPopover(clearPending) {
    if (!ui) return;
    ui.selectionPopover.hidden = true;
    if (clearPending) state.pendingSelection = null;
  }

  function addPendingSelection() {
    const pending = state.pendingSelection;
    if (!pending || !pending.text) return false;
    const duplicate = state.selectedSegments.some((segment) => (
      segment.text === pending.text
      && String(segment.section_id || "") === String(pending.section_id || "")
    ));
    if (!duplicate) state.selectedSegments = [...state.selectedSegments, pending].slice(-MAX_SEGMENTS);
    renderContext();
    writePaperState();
    if (duplicate) RL.showToast("这段文本已经在上下文列表中", false);
    return true;
  }

  function selectionLocationLabel(segment) {
    const section = segment.section_title || segment.report_section || "正文";
    const page = segment.page_start == null ? "" : ` · p.${segment.page_start}${segment.page_end != null && segment.page_end !== segment.page_start ? `-${segment.page_end}` : ""}`;
    return `${section}${page}`;
  }

  function segmentMarkup(segment, index) {
    return `<article class="paper-workspace-selection-item"><div class="paper-workspace-selection-item-header"><span>${RL.escapeHtml(selectionLocationLabel(segment))}</span><button class="icon-button" type="button" data-remove-selection="${index}" title="移除这段上下文" aria-label="移除这段上下文">×</button></div><p>${RL.escapeHtml(segment.text || "")}</p><small class="muted">paper_id=${RL.escapeHtml(segment.paper_id || state.paperId)}${segment.chunk_id ? ` · ${RL.escapeHtml(segment.chunk_id)}` : ""}${segment.report_date ? ` · 日报 ${RL.escapeHtml(segment.report_date)}` : ""}</small></article>`;
  }

  function renderContext() {
    const segments = Array.isArray(state.selectedSegments) ? state.selectedSegments : [];
    ui.selectionCount.textContent = `${segments.length} 段`;
    ui.selectionEmpty.hidden = segments.length > 0;
    ui.clearSelections.hidden = segments.length === 0;
    ui.selections.innerHTML = segments.map(segmentMarkup).join("");
    ui.assistantMeta.textContent = `${RL.processingLabel(state.detail && state.detail.processing)} · 已选 ${segments.length} 段 · ${state.messages.length} 条对话`;
  }

  function handleSelectionContextClick(event) {
    const button = event.target.closest("[data-remove-selection]");
    if (!button) return;
    const index = Number(button.dataset.removeSelection);
    if (!Number.isInteger(index)) return;
    state.selectedSegments.splice(index, 1);
    renderContext();
    writePaperState();
  }

  function clearSelections() {
    state.selectedSegments = [];
    renderContext();
    writePaperState();
  }

  function fullText() {
    return String(state.document && state.document.markdown || "").slice(0, MAX_CONTEXT_CHARS);
  }

  function sectionById(sectionId) {
    return state.sections.find((section) => section.section_id === sectionId) || state.sections[0] || null;
  }

  function sectionText(section) {
    if (!section) return "";
    const chunks = state.document.chunks.filter((chunk) => chunk.section_id === section.section_id);
    return String(section.content || (chunks.length ? chunks.map((chunk) => chunk.content).join("\n\n") : "")).slice(0, MAX_CONTEXT_CHARS);
  }

  function keywordRetrieval(query) {
    const terms = String(query || "").toLowerCase().split(/\s+/).map((term) => term.trim()).filter((term) => term.length > 1);
    if (!terms.length) return [];
    const chunks = state.document.chunks.length ? state.document.chunks : [{ chunk_id: "document", content: fullText(), section_id: null, page_start: null, page_end: null }];
    return chunks.map((chunk) => {
      const haystack = chunk.content.toLowerCase();
      const score = terms.reduce((total, term) => total + (haystack.match(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []).length, 0);
      return { chunk, score };
    }).filter((item) => item.score > 0).sort((left, right) => right.score - left.score || left.chunk.ordinal - right.chunk.ordinal).slice(0, 8).map(({ chunk, score }) => ({
      chunk_id: chunk.chunk_id,
      section_id: chunk.section_id,
      page_start: chunk.page_start,
      page_end: chunk.page_end,
      score,
      text: chunk.content.slice(0, 2600),
    }));
  }

  function contextLocation(item) {
    const value = item && typeof item === "object" ? (item.source_location || item.sourceLocation || item) : {};
    if (!value || !value.chunk_id) return null;
    return {
      paper_id: value.paper_id || state.paperId,
      chunk_id: String(value.chunk_id),
      section_id: value.section_id || null,
      page_start: value.page_start == null ? null : value.page_start,
      page_end: value.page_end == null ? null : value.page_end,
    };
  }

  function remoteRetrievalValue(data, mode, query, selectedSection) {
    const value = data && typeof data === "object" ? data : {};
    const items = Array.isArray(value.items) ? value.items : [];
    const locations = items.map(contextLocation).filter(Boolean).slice(0, 20);
    const snippets = items.map((item) => {
      const location = contextLocation(item);
      const label = item.section_title || item.section_id || "正文";
      const page = location && location.page_start == null ? "" : location ? ` · p.${location.page_start}${location.page_end != null && location.page_end !== location.page_start ? `-${location.page_end}` : ""}` : "";
      return `[${label}${page} / ${item.chunk_id || "chunk"}]\n${String(item.content || item.snippet || "")}`;
    }).filter((item) => item.trim());
    let text = String(value.full_text || "").trim();
    if (mode === "keyword" || !text) text = snippets.join("\n\n");
    let label = mode === "full" ? "论文全文" : mode === "section"
      ? ((value.section && value.section.title) || (selectedSection && selectedSection.title) || "当前 section")
      : `关键词“${query}”命中 ${items.length} 段`;
    if (mode === "full" && value.complete === false) label += "（部分）";
    return { text, label, locations };
  }

  function localRetrievalValue(mode, query) {
    let text = "";
    let label = "";
    let locations = [];
    if (mode === "full") {
      text = fullText();
      label = "论文全文";
      locations = state.document.chunks.slice(0, 20);
    } else if (mode === "section") {
      const section = sectionById(ui.sectionSelect.value);
      text = sectionText(section);
      label = section ? section.title : "当前 section";
      locations = state.document.chunks.filter((chunk) => section && chunk.section_id === section.section_id).slice(0, 20);
    } else {
      const matches = keywordRetrieval(query);
      text = matches.map((item) => `[${item.section_id || "正文"}${item.page_start == null ? "" : ` · p.${item.page_start}`} / ${item.chunk_id}]\n${item.text}`).join("\n\n");
      label = `关键词“${query}”命中 ${matches.length} 段`;
      locations = matches;
    }
    return {
      text,
      label,
      locations: locations.map((item) => ({
        paper_id: state.paperId,
        chunk_id: item.chunk_id || "document",
        section_id: item.section_id || null,
        page_start: item.page_start == null ? null : item.page_start,
        page_end: item.page_end == null ? null : item.page_end,
      })),
    };
  }

  function retrievalLabel(item) {
    const page = item.page_start == null ? "" : ` · p.${item.page_start}${item.page_end != null && item.page_end !== item.page_start ? `-${item.page_end}` : ""}`;
    return `${item.section_title || item.section_id || "正文"}${page}`;
  }

  function renderRetrievals() {
    if (!state.retrievals.length) {
      ui.retrievalResults.innerHTML = `<span class="muted">尚未加入论文检索上下文。</span>`;
      return;
    }
    ui.retrievalResults.innerHTML = state.retrievals.map((item, index) => `<article class="paper-workspace-retrieval-item"><div><strong>${RL.escapeHtml(item.label || "论文片段")}</strong><span class="muted">${RL.escapeHtml(item.mode || "")}${item.query ? ` · ${RL.escapeHtml(item.query)}` : ""}</span></div><p>${RL.escapeHtml(String(item.text || "").slice(0, 300))}</p><div class="paper-workspace-retrieval-actions"><button class="text-button" type="button" data-locate-retrieval="${index}">定位</button><button class="text-button" type="button" data-remove-retrieval="${index}">移除</button></div></article>`).join("");
  }

  function syncRetrievalMode() {
    const mode = ui.retrievalMode.value;
    ui.sectionSelect.hidden = mode !== "section" || !state.sections.length;
    ui.retrievalQuery.hidden = mode !== "keyword";
    ui.retrieve.textContent = mode === "full" ? "加入全文" : mode === "section" ? "加入 section" : "查找并加入";
  }

  async function runRetrieval() {
    if (!state.document) {
      RL.showMessage(ui.chatError, "论文全文尚未加载，暂时无法检索。", "error");
      return;
    }
    const mode = ui.retrievalMode.value;
    let query = "";
    if (mode === "keyword") {
      query = ui.retrievalQuery.value.trim();
      if (!query) {
        RL.showMessage(ui.chatError, "请输入要查找的关键词。", "error");
        return;
      }
    }
    const selectedSection = mode === "section" ? sectionById(ui.sectionSelect.value) : null;
    let value;
    try {
      const params = new URLSearchParams({ mode, limit: "20" });
      if (mode === "section" && selectedSection) params.set("section_id", selectedSection.section_id);
      if (mode === "keyword") params.set("q", query);
      const remote = await RL.api(`/api/papers/${encodeURIComponent(state.paperId)}/context?${params.toString()}`);
      value = remoteRetrievalValue(remote, mode, query, selectedSection);
    } catch (error) {
      // Keep the modal useful when an older backend is still serving the page.
      value = localRetrievalValue(mode, query);
    }
    const text = value.text;
    const label = value.label;
    const locations = value.locations;
    if (!text.trim()) {
      RL.showMessage(ui.chatError, "当前论文没有可加入的正文内容。", "error");
      return;
    }
    const retrieval = {
      id: `retrieval-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      mode,
      label,
      query,
      text: text.slice(0, MAX_CONTEXT_CHARS),
      locations: locations.map((item) => ({
        paper_id: state.paperId,
        chunk_id: item.chunk_id || "document",
        section_id: item.section_id || null,
        page_start: item.page_start == null ? null : item.page_start,
        page_end: item.page_end == null ? null : item.page_end,
      })),
      createdAt: new Date().toISOString(),
    };
    state.retrievals = [...state.retrievals, retrieval].slice(-MAX_RETRIEVALS);
    renderRetrievals();
    writePaperState();
    RL.showToast(`已加入：${label}`, false);
  }

  function handleRetrievalClick(event) {
    const remove = event.target.closest("[data-remove-retrieval]");
    if (remove) {
      const index = Number(remove.dataset.removeRetrieval);
      if (Number.isInteger(index)) state.retrievals.splice(index, 1);
      renderRetrievals();
      writePaperState();
      return;
    }
    const locate = event.target.closest("[data-locate-retrieval]");
    if (!locate) return;
    const index = Number(locate.dataset.locateRetrieval);
    const item = state.retrievals[index];
    const location = item && item.locations && item.locations[0];
    if (location) locateDocument(location);
  }

  function locateDocument(location) {
    if (!ui.document || !location) return;
    const selector = location.section_id ? `[data-section-id="${CSS.escape(String(location.section_id))}"]` : "";
    const target = selector ? ui.document.querySelector(selector) : null;
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      target.classList.add("paper-workspace-locate-flash");
      window.setTimeout(() => target.classList.remove("paper-workspace-locate-flash"), 1400);
      return;
    }
    if (location.page_start != null) {
      RL.showToast(`来源位置：第 ${location.page_start}-${location.page_end || location.page_start} 页${location.chunk_id ? ` · ${location.chunk_id}` : ""}`, false);
    }
  }

  function citationsFrom(payload) {
    const analysis = payload && payload.analysis;
    const nested = analysis && typeof analysis === "object" ? analysis : {};
    const source = nested.source && typeof nested.source === "object" ? nested.source : {};
    const locations = payload && (payload.source_locations || payload.sourceLocations)
      || nested.source_locations || nested.sourceLocations
      || source.locations || source.source_locations || [];
    return Array.isArray(locations) ? locations.filter((item) => item && typeof item === "object").slice(0, 30) : [];
  }

  function answerText(payload) {
    const value = payload && Object.prototype.hasOwnProperty.call(payload, "analysis") ? payload.analysis : payload;
    if (typeof value === "string") return value;
    if (value && typeof value === "object") {
      if (typeof value.answer === "string") return value.answer;
      if (typeof value.content === "string") return value.content;
      if (typeof value.text === "string") return value.text;
      if (typeof value.summary === "string") return value.summary;
      if (value.content && typeof value.content === "object") {
        if (typeof value.content.answer === "string") return value.content.answer;
        if (typeof value.content.text === "string") return value.content.text;
      }
    }
    return RL.modelText(payload);
  }

  function citationLabel(location) {
    const page = location.page_start == null ? "" : ` · p.${location.page_start}${location.page_end != null && location.page_end !== location.page_start ? `-${location.page_end}` : ""}`;
    return `${location.section_id || location.chunk_id || "论文原文"}${page}`;
  }

  function messageMarkup(message, index) {
    const role = message.role === "user" ? "user" : "assistant";
    const body = role === "user"
      ? RL.escapeHtml(message.content || "").replace(/\n/g, "<br>")
      : RL.renderMarkdown(message.content || "正在整理当前论文..." );
    const citations = role === "assistant" && Array.isArray(message.citations) && message.citations.length
      ? `<details class="paper-workspace-citations"><summary>来源定位 · ${message.citations.length}</summary><div>${message.citations.map((location, citationIndex) => `<button class="citation-chip" type="button" data-citation-message="${index}" data-citation-index="${citationIndex}">${RL.escapeHtml(citationLabel(location))}</button>`).join("")}</div></details>`
      : "";
    return `<article class="paper-workspace-chat-message paper-workspace-chat-${role}${message.streaming ? " is-streaming" : ""}><div class="paper-workspace-chat-role">${role === "user" ? "我" : "论文助手"}</div><div class="paper-workspace-chat-body">${body}${citations}</div></article>`;
  }

  function renderMessages() {
    ui.chatEmpty.hidden = state.messages.length > 0 || Boolean(state.streaming);
    const messages = state.messages.slice(-MAX_MESSAGES);
    const streaming = state.streaming ? [{ role: "assistant", content: state.streaming.content || "正在阅读当前论文并组织回答...", citations: [], streaming: true }] : [];
    ui.chatMessages.innerHTML = messages.concat(streaming).map(messageMarkup).join("");
    ui.chatMessages.scrollTop = ui.chatMessages.scrollHeight;
  }

  function handleCitationClick(event) {
    const button = event.target.closest("[data-citation-message]");
    if (!button) return;
    const message = state.messages[Number(button.dataset.citationMessage)];
    const citation = message && message.citations && message.citations[Number(button.dataset.citationIndex)];
    if (citation) locateDocument(citation);
  }

  function selectedContextText() {
    return state.selectedSegments.map((segment, index) => `[选段 ${index + 1} · ${selectionLocationLabel(segment)}]\n${segment.text}`).join("\n\n").slice(0, MAX_SELECTED_CHARS);
  }

  function requestPayload(prompt) {
    const paper = state.detail && state.detail.paper || {};
    const annotations = state.detail && state.detail.annotations || {};
    const insights = detailInsights(state.detail || {});
    return {
      paper_id: state.paperId,
      kind: "question",
      prompt,
      question: prompt,
      selected_text: selectedContextText(),
      selected_context: state.selectedSegments,
      retrieval_context: state.retrievals.map((item) => ({
        mode: item.mode,
        label: item.label,
        query: item.query || "",
        text: String(item.text || "").slice(0, MAX_CONTEXT_CHARS),
        locations: item.locations || [],
      })),
      paper_context: {
        paper_id: state.paperId,
        title: RL.text(paper.title, "无标题"),
        source: RL.text(paper.source, "local"),
        report_date: state.reportDate,
        report_section: state.reportSection,
        sections: state.sections.map((section) => ({
          section_id: section.section_id,
          title: section.title,
          page_start: section.page_start,
          page_end: section.page_end,
        })),
        insights,
      },
      user_context: {
        annotations,
        paper_insights: insights,
      },
      messages: state.messages.slice(-10).map((message) => ({ role: message.role, content: message.content })),
    };
  }

  function parseSseBlock(block) {
    const lines = String(block || "").split("\n");
    let event = "message";
    const dataLines = [];
    lines.forEach((line) => {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    });
    if (!dataLines.length) return null;
    try {
      return { event, data: JSON.parse(dataLines.join("\n")) };
    } catch (_error) {
      return { event, data: { text: dataLines.join("\n") } };
    }
  }

  async function streamQuestion(payload, onDelta) {
    let response;
    try {
      response = await fetch(`${API_BASE}${STREAM_ENDPOINT}`, {
        method: "POST",
        headers: { Accept: "text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      throw new RL.ApiError("无法连接论文助手流式接口。", 0, { cause: error });
    }
    if (!response.ok) {
      let message = `论文助手流式接口请求失败（${response.status}）`;
      try {
        const payloadData = await response.json();
        message = payloadData.error && payloadData.error.message || message;
      } catch (_error) {
        // The endpoint may return plain text for an unsupported route.
      }
      throw new RL.ApiError(message, response.status);
    }
    if (!response.body || !response.body.getReader) {
      throw new RL.ApiError("浏览器不支持论文助手流式读取。", 0);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let complete = null;
    while (true) {
      const result = await reader.read();
      buffer += decoder.decode(result.value || new Uint8Array(), { stream: !result.done });
      const blocks = buffer.split(/\n\n/);
      buffer = blocks.pop() || "";
      blocks.map(parseSseBlock).filter(Boolean).forEach((item) => {
        if (item.event === "delta") {
          const delta = item.data && (item.data.text || item.data.delta || "");
          if (delta) onDelta(String(delta));
        } else if (item.event === "complete") {
          complete = item.data;
        } else if (item.event === "error") {
          throw new RL.ApiError(item.data && item.data.message || "论文助手流式回答失败。", 502, item.data);
        }
      });
      if (result.done) break;
    }
    const trailing = parseSseBlock(buffer);
    if (trailing && trailing.event === "complete") complete = trailing.data;
    if (trailing && trailing.event === "error") throw new RL.ApiError(trailing.data && trailing.data.message || "论文助手流式回答失败。", 502, trailing.data);
    return complete || { analysis: { answer: "", source_locations: [] } };
  }

  async function askJson(payload) {
    return RL.api("/api/analysis", RL.jsonOptions("POST", payload));
  }

  async function submitQuestion(event) {
    event.preventDefault();
    if (state.loading) return;
    const prompt = ui.chatInput.value.trim();
    if (!prompt) {
      RL.showMessage(ui.chatError, "请先填写问题。", "error");
      return;
    }
    const payload = requestPayload(prompt);
    const userMessage = { id: `message-${Date.now()}`, role: "user", content: prompt, citations: [], createdAt: new Date().toISOString() };
    state.messages.push(userMessage);
    state.messages = state.messages.slice(-MAX_MESSAGES);
    ui.chatInput.value = "";
    state.streaming = { content: "", startedAt: new Date().toISOString() };
    RL.showMessage(ui.chatError, "", "error");
    RL.setBusy(ui.chatSend, true, "回答中");
    renderMessages();
    writePaperState();
    try {
      let response;
      try {
        response = await streamQuestion(payload, (delta) => {
          if (!state.streaming) return;
          state.streaming.content += delta;
          renderMessages();
        });
      } catch (streamError) {
        // The current backend stream is daily-report-only. An unsupported
        // paper stream falls back to the existing paper question contract.
        if (![400, 404, 405].includes(streamError.status)) throw streamError;
        response = await askJson(payload);
      }
      const content = answerText(response) || state.streaming.content || "助手没有返回可显示的回答。";
      state.messages.push({
        id: `message-${Date.now()}-assistant`,
        role: "assistant",
        content,
        citations: citationsFrom(response),
        createdAt: new Date().toISOString(),
      });
      state.messages = state.messages.slice(-MAX_MESSAGES);
      renderMessages();
      writePaperState();
    } catch (error) {
      RL.showMessage(ui.chatError, error.message || "论文助手回答失败。", "error");
      renderMessages();
    } finally {
      state.streaming = null;
      RL.setBusy(ui.chatSend, false);
      renderMessages();
      writePaperState();
    }
  }

  function explanationFrom(value) {
    if (typeof value === "string") return value.trim();
    if (!value || typeof value !== "object") return "";
    const data = value.data && typeof value.data === "object" ? value.data : value;
    if (typeof data.explanation === "string") return data.explanation.trim();
    if (typeof data.plain_language === "string") return data.plain_language.trim();
    if (typeof data.definition === "string") return data.definition.trim();
    if (typeof data.meaning === "string") return data.meaning.trim();
    if (typeof data.answer === "string") return data.answer.trim();
    if (typeof data.content === "string") return data.content.trim();
    if (typeof data.text === "string") return data.text.trim();
    if (data.glossary && typeof data.glossary === "object") return explanationFrom(data.glossary);
    return "";
  }

  function glossaryResponseItem(value, term) {
    const data = value && value.data && typeof value.data === "object" ? value.data : value;
    const entries = data && (data.items || data.entries || data.glossary || data.terms || data.results);
    if (Array.isArray(entries)) {
      const normalizedTerm = normalizedSearchText(term);
      const match = entries.find((entry) => normalizedSearchText(entry && (entry.term || entry.keyword || entry.word || entry.name)) === normalizedTerm) || entries[0];
      return match ? { term: match.term || match.keyword || match.word || match.name || term, explanation: explanationFrom(match) } : null;
    }
    const record = data && (data.term || data.item || data.entry);
    if (record && typeof record === "object") {
      return {
        term: record.term || record.keyword || record.word || record.name || term,
        explanation: explanationFrom(record),
      };
    }
    const explanation = explanationFrom(data);
    return explanation ? { term, explanation } : null;
  }

  function renderGlossaryResult(item, source) {
    if (!item || !item.explanation) {
      ui.glossaryResult.hidden = true;
      ui.glossaryResult.innerHTML = "";
      return;
    }
    ui.glossaryResult.hidden = false;
    ui.glossaryResult.innerHTML = `<div class="paper-workspace-glossary-result-header"><strong>${RL.escapeHtml(item.term || "术语")}</strong><span class="tag">${source === "cache" ? "已缓存" : "模型解释"}</span></div><div class="markdown-body">${RL.renderMarkdown(item.explanation)}</div>`;
  }

  async function lookupGlossary(rawTerm, suppliedExplanation, selectionContext) {
    if (!state.paperId) return;
    const selectedText = String(rawTerm || "").trim().slice(0, 4000);
    if (!selectedText) return;
    const context = selectionContext || state.pendingSelection;
    const term = selectedText.length > 160 ? selectedText.slice(0, 160) : selectedText;
    const key = normalizedSearchText(term);
    if (state.glossary[key] && state.glossary[key].explanation) {
      renderGlossaryResult(state.glossary[key], "cache");
      return;
    }
    if (suppliedExplanation) {
      const cached = { term, explanation: suppliedExplanation };
      state.glossary[key] = cached;
      renderGlossaryResult(cached, "cache");
      writePaperState();
      return;
    }
    renderGlossaryResult({ term, explanation: "正在读取已有解释..." }, "model");
    let getError = null;
    try {
      const existing = await RL.api(`/api/papers/${encodeURIComponent(state.paperId)}/glossary?term=${encodeURIComponent(term)}`);
      const item = glossaryResponseItem(existing, term);
      if (item && item.explanation) {
        state.glossary[key] = item;
        renderGlossaryResult(item, "cache");
        writePaperState();
        return;
      }
    } catch (error) {
      getError = error;
      if (![404, 405].includes(error.status)) {
        RL.showMessage(ui.chatError, `读取词汇缓存失败：${error.message}`, "error");
      }
    }
    try {
      const response = await RL.api(`/api/papers/${encodeURIComponent(state.paperId)}/glossary`, RL.jsonOptions("POST", {
        term,
        selected_text: selectedText,
        section_id: context && context.section_id,
        chunk_id: context && context.chunk_id,
        page_start: context && context.page_start,
        page_end: context && context.page_end,
      }));
      const item = glossaryResponseItem(response, term);
      if (!item || !item.explanation) throw new RL.ApiError("词汇解释接口返回了空结果。", 502);
      state.glossary[key] = item;
      renderGlossaryResult(item, "model");
      writePaperState();
    } catch (error) {
      ui.glossaryResult.hidden = false;
      ui.glossaryResult.innerHTML = `<div class="paper-workspace-glossary-error">${RL.escapeHtml(getError && ![404, 405].includes(getError.status) ? `词汇缓存读取失败：${getError.message}；` : "")}后端暂未提供可用的词汇解释结果：${RL.escapeHtml(error.message)}</div>`;
      RL.showMessage(ui.chatError, "词汇解释没有成功返回，请检查后端 glossary 接口。", "error");
    }
  }

  function clearChat() {
    state.messages = [];
    state.streaming = null;
    renderMessages();
    writePaperState();
  }

  function restoreScroll() {
    const saved = readPaperState(state.paperId);
    const top = Number(saved.scrollTop);
    ui.readingScroll.scrollTo({ top: Number.isFinite(top) ? top : 0, behavior: "smooth" });
  }

  function applyLayout() {
    if (!ui || !ui.modal) return;
    const maxWidth = Math.max(320, window.innerWidth - 24);
    const maxHeight = Math.max(300, window.innerHeight - 24);
    const width = Math.max(320, Math.min(maxWidth, Number(state.layout.width) || DEFAULT_LAYOUT.width));
    const height = Math.max(300, Math.min(maxHeight, Number(state.layout.height) || DEFAULT_LAYOUT.height));
    const assistantWidth = Math.max(280, Math.min(Math.floor(width * 0.62), Number(state.layout.assistantWidth) || DEFAULT_LAYOUT.assistantWidth));
    state.layout = { width, height, assistantWidth };
    ui.modal.style.width = `${width}px`;
    ui.modal.style.height = `${height}px`;
    ui.modal.style.setProperty("--paper-assistant-width", `${assistantWidth}px`);
  }

  function beginResize(event) {
    if (!state.open) return;
    event.preventDefault();
    const rect = ui.modal.getBoundingClientRect();
    state.resize = { pointerId: event.pointerId, left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    ui.resize.setPointerCapture && ui.resize.setPointerCapture(event.pointerId);
  }

  function beginColumnResize(event) {
    if (!state.open) return;
    event.preventDefault();
    state.columnResize = { pointerId: event.pointerId, startX: event.clientX, width: state.layout.assistantWidth };
    ui.columnResize.setPointerCapture && ui.columnResize.setPointerCapture(event.pointerId);
  }

  function updateResize(event) {
    if (state.resize && state.resize.pointerId === event.pointerId) {
      state.layout.width = state.resize.width + (event.clientX - state.resize.left - (ui.modal.getBoundingClientRect().left - state.resize.left));
      state.layout.height = state.resize.height + (event.clientY - state.resize.top - (ui.modal.getBoundingClientRect().top - state.resize.top));
      applyLayout();
      return;
    }
    if (state.columnResize && state.columnResize.pointerId === event.pointerId) {
      state.layout.assistantWidth = state.columnResize.width - (event.clientX - state.columnResize.startX);
      applyLayout();
    }
  }

  function finishResize(event) {
    if (state.resize && state.resize.pointerId === event.pointerId) {
      state.resize = null;
      saveLayout();
    }
    if (state.columnResize && state.columnResize.pointerId === event.pointerId) {
      state.columnResize = null;
      saveLayout();
    }
  }

  function open(paperId, trigger) {
    mount();
    if (!paperId) return;
    resetPaperState(paperId, trigger);
    state.open = true;
    ui.overlay.hidden = false;
    document.body.classList.add("paper-workspace-open");
    applyLayout();
    renderHeader();
    renderMetaPanel();
    renderContext();
    renderRetrievals();
    renderMessages();
    syncRetrievalMode();
    RL.showMessage(ui.chatError, "", "error");
    ui.close.focus();
    loadPaper(paperId);
  }

  function close() {
    if (!state.open) return;
    writePaperState();
    hideSelectionPopover(true);
    state.open = false;
    state.streaming = null;
    ui.overlay.hidden = true;
    document.body.classList.remove("paper-workspace-open");
  }

  function handleRefresh() {
    if (state.open && state.paperId) loadPaper(state.paperId);
  }

  function init() {
    mount();
    bindOpenDelegation();
    window.addEventListener("library:refresh", handleRefresh);
    window.PaperWorkspace = Object.freeze({ open, close });
  }

  init();
}());
