(function () {
  "use strict";

  const RL = window.RL;
  if (!RL) return;

  const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
  const REPORT_ENDPOINT = "/api/reports/daily";
  const DAILY_PAPERS_ENDPOINT = "/api/daily-papers";
  const DAILY_CHAT_ENDPOINT = "/api/analysis";
  const DAILY_CHAT_STREAM_ENDPOINT = "/api/analysis/stream";
  const SCHEDULER_STATUS_ENDPOINT = "/api/scheduler/status";
  const SCHEDULER_TRIGGER_ENDPOINT = "/api/scheduler/trigger";
  const DAILY_CHAT_STORAGE_KEY = "research-library.daily-report-chat.v1";
  const DAILY_CHAT_SIZE_STORAGE_KEY = "research-library.daily-report-chat-size.v1";
  const CALENDAR_STORAGE_KEY = "research-library.daily-calendar-collapsed.v1";
  const PREFERENCE_ENDPOINT = "/api/preferences";
  const REPORT_PREFERENCE_CATEGORY = "interaction";
  const REPORT_PREFERENCE_KEY = "report_section_focus";
  const REPORT_FIELDS = ["report", "daily_report", "dailyReport", "summary_report", "daily_analysis"];
  const REPORT_FIELD_ORDER = [
    "overview",
    "plain_language",
    "plain_language_intro",
    "layman_explanation",
    "today_key",
    "recommended_reading",
    "not_recommended_reading",
    "research_opportunities",
    "follow_up_questions",
    "cross_paper_findings",
    "idea_seeds",
    "reading_priorities",
    "follow_up_questions",
    "keywords",
    "domains",
    "methods",
    "source_facts",
    "model_inferences",
    "unverified_questions",
    "summary",
    "highlights",
    "key_findings",
    "findings",
    "insights",
    "ideas",
    "questions",
    "daily_analysis",
    "counts",
    "errors",
  ];
  const REPORT_DEFAULT_OPEN = new Set([
    "overview",
    "plain_language",
    "today_key",
    "recommended_reading",
    "research_opportunities",
  ]);
  const REPORT_LABELS = {
    summary: "摘要",
    overview: "总体概览",
    plain_language: "大白话介绍",
    plain_language_intro: "大白话介绍",
    layman_explanation: "大白话解释",
    highlights: "重点发现",
    today_key: "今日论文关键",
    recommended_reading: "推荐阅读",
    not_recommended_reading: "不推荐阅读",
    research_opportunities: "研究机会 / 启发",
    key_findings: "关键发现",
    findings: "主要发现",
    insights: "阅读启发",
    ideas: "可延伸想法",
    paper_summaries: "逐篇阅读（历史格式）",
    cross_paper_findings: "跨论文发现",
    idea_seeds: "想法种子",
    reading_priorities: "阅读优先级",
    follow_up_questions: "后续问题",
    source_facts: "来源事实",
    model_inferences: "模型推断",
    unverified_questions: "未验证问题",
    methods: "方法",
    questions: "待追问",
    keywords: "关键词",
    domains: "领域",
    daily_analysis: "日报分析",
    counts: "处理统计",
    errors: "运行错误",
  };
  const DEPRIORITIZE_REASONS = Object.freeze([
    { code: "domain_not_interested", label: "领域不感兴趣" },
    { code: "low_quality", label: "质量过低" },
    { code: "current_work_not_relevant", label: "与当前研究无关" },
    { code: "duplicate_content", label: "内容重复" },
    { code: "already_familiar", label: "内容已经熟悉" },
    { code: "method_not_applicable", label: "方法不适用" },
  ]);
  const DEPRIORITIZE_REASON_LABELS = new Map(
    DEPRIORITIZE_REASONS.map((reason) => [reason.code, reason.label]),
  );

  const state = {
    calendarRange: "all",
    sort: "recent",
    pageSize: 20,
    dayPage: 1,
    selectedDate: RL.dayKey(new Date()),
    displayMonth: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
    calendarItems: [],
    calendarTotal: 0,
    reports: new Map(),
    reportChecked: new Set(),
    reportEndpointAvailable: null,
    calendarOpen: true,
    reportOpen: true,
    papersOpen: true,
    loading: false,
    loadingReport: false,
    reportError: "",
    reportPreferences: emptyReportPreferences(),
    reportPreferencesLoaded: false,
    reportPreferenceSaveChain: Promise.resolve(),
    reportOpenSections: new Map(),
    deprioritize: null,
    dailyChat: {
      date: "",
      messages: [],
      loading: false,
      error: "",
      open: false,
      selectedText: "",
      selectedSegments: [],
      pendingSelection: null,
      streamingAnswer: "",
      size: null,
      resize: null,
    },
    dayApiAvailable: null,
    dayLoadedDate: "",
    dayItems: [],
    dayTotal: 0,
    dayHasMore: false,
    dayLoading: false,
    dayGeneration: 0,
    loadGeneration: 0,
    worker: {
      running: false,
      wasRunning: false,
      runId: "",
      pollTimer: null,
      status: null,
      error: "",
    },
  };

  function emptyPreferenceCounter() {
    return { important: 0, deprioritized: 0, last_action: "", last_date: "" };
  }

  function emptyReportPreferences() {
    return {
      version: 2,
      sections: {},
      papers: {},
      topics: {
        keywords: {},
        domains: {},
        methods: {},
        insights: {},
      },
    };
  }

  function normalizeCounter(value) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const important = Number(source.important);
    const deprioritized = Number(source.deprioritized);
    const normalized = {
      important: Number.isFinite(important) ? Math.max(0, important) : 0,
      deprioritized: Number.isFinite(deprioritized) ? Math.max(0, deprioritized) : 0,
      last_action: String(source.last_action || ""),
      last_date: String(source.last_date || ""),
      ...(source.label ? { label: String(source.label) } : {}),
    };
    const rawReasonCounts = source.deprioritized_reason_counts;
    if (rawReasonCounts && typeof rawReasonCounts === "object" && !Array.isArray(rawReasonCounts)) {
      const reasonCounts = {};
      Object.entries(rawReasonCounts).slice(0, 20).forEach(([code, count]) => {
        const normalizedCode = String(code || "").trim().slice(0, 64);
        const normalizedCount = Number(count);
        if (normalizedCode && Number.isFinite(normalizedCount) && normalizedCount > 0) {
          reasonCounts[normalizedCode] = normalizedCount;
        }
      });
      if (Object.keys(reasonCounts).length) normalized.deprioritized_reason_counts = reasonCounts;
    }
    const reasonCodes = Array.isArray(source.last_deprioritized_reason_codes)
      ? source.last_deprioritized_reason_codes.map((code) => String(code || "").trim().slice(0, 64)).filter(Boolean).slice(0, 8)
      : [];
    const reasonLabels = Array.isArray(source.last_deprioritized_reason_labels)
      ? source.last_deprioritized_reason_labels.map((label) => String(label || "").trim().slice(0, 80)).filter(Boolean).slice(0, 8)
      : [];
    const reasonText = String(source.last_deprioritized_reason_text || "").trim().slice(0, 500);
    if (reasonCodes.length) normalized.last_deprioritized_reason_codes = reasonCodes;
    if (reasonLabels.length) normalized.last_deprioritized_reason_labels = reasonLabels;
    if (reasonText) normalized.last_deprioritized_reason_text = reasonText;
    return normalized;
  }

  function normalizeReportPreferences(value) {
    const normalized = emptyReportPreferences();
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    normalized.version = 2;
    ["sections", "papers"].forEach((group) => {
      const entries = source[group];
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
      Object.entries(entries).forEach(([key, item]) => {
        if (key) normalized[group][key] = normalizeCounter(item);
      });
    });
    Object.keys(normalized.topics).forEach((group) => {
      const entries = source.topics && source.topics[group];
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
      Object.entries(entries).forEach(([key, item]) => {
        if (key) normalized.topics[group][key] = normalizeCounter(item);
      });
    });
    return normalized;
  }

  function itemsFrom(data) {
    if (data && data.data && typeof data.data === "object" && !Array.isArray(data.data)) {
      data = data.data;
    }
    if (data && Array.isArray(data.items)) return data.items;
    if (data && Array.isArray(data.papers)) return data.papers;
    if (data && Array.isArray(data.calendar_items)) return data.calendar_items;
    if (data && Array.isArray(data.daily_papers)) return data.daily_papers;
    if (data && data.calendar && typeof data.calendar === "object") {
      return itemsFrom(data.calendar);
    }
    if (data && Array.isArray(data.groups)) {
      return data.groups.flatMap((group) => Array.isArray(group.items) ? group.items : []);
    }
    return [];
  }

  function renderPayload(envelope) {
    if (!envelope || typeof envelope !== "object") return null;
    if (envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)) {
      return envelope.data;
    }
    return envelope;
  }

  function itemKey(item) {
    const paperId = item && (item.paper_id || item.id);
    if (paperId) return `paper:${paperId}`;
    return `paper:${RL.dayKey(RL.paperDate(item))}:${RL.text(item && item.title, "")}`;
  }

  function uniqueItems(items) {
    const seen = new Set();
    return (Array.isArray(items) ? items : []).filter((item) => {
      const key = itemKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function dateKey(value) {
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    return RL.dayKey(value);
  }

  function dateFromKey(key) {
    const match = String(key || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }

  function monthLabel(date) {
    return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long" }).format(date);
  }

  function dayItems(date) {
    return uniqueItems(state.calendarItems.filter((paper) => dateKey(RL.paperDate(paper)) === date));
  }

  function sortItems(items) {
    return items.slice().sort((left, right) => {
      if (state.sort === "published") {
        return RL.dateValue(right && right.published_at) - RL.dateValue(left && left.published_at);
      }
      return RL.dateValue(RL.paperDate(right)) - RL.dateValue(RL.paperDate(left));
    });
  }

  function reportDate(value, fallback) {
    if (!value || typeof value !== "object") return fallback || "";
    const raw = value.date
      || value.day
      || value.date_key
      || value.report_date
      || value.generated_for
      || value.created_at;
    return raw ? dateKey(raw) : (fallback || "");
  }

  function reportLike(value) {
    if (typeof value === "string") return Boolean(value.trim());
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    return [
      "content", "markdown", "text", "answer", "summary", "overview", "highlights",
      "plain_language", "plain_language_intro", "layman_explanation",
      "key_findings", "findings", "insights", "ideas", "keywords", "domains", "methods",
      "daily_analysis", "papers", "counts", "errors", "report_id", "analysis_kind",
      "paper_count", "title", "schema", "version",
    ].some((key) => Object.prototype.hasOwnProperty.call(value, key));
  }

  function unwrapReport(value) {
    let current = value;
    for (let index = 0; index < 4; index += 1) {
      if (!current || typeof current !== "object" || Array.isArray(current)) break;
      const wrapper = REPORT_FIELDS.find((key) => current[key] && current[key] !== current);
      if (!wrapper) break;
      current = current[wrapper];
    }
    if (current && typeof current === "object" && !Array.isArray(current)) {
      if (current.data && reportLike(current.data)) return current.data;
      if (current.content && typeof current.content === "object" && !Array.isArray(current.content)) {
        return Object.assign({}, current, current.content);
      }
    }
    return current;
  }

  function reportContent(report) {
    const value = unwrapReport(report);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const content = value.content && typeof value.content === "object" && !Array.isArray(value.content)
      ? Object.assign({}, value, value.content)
      : value;
    if (content.today_key == null && Array.isArray(content.cross_paper_findings)) {
      content.today_key = content.cross_paper_findings;
    }
    if (content.research_opportunities == null && Array.isArray(content.idea_seeds)) {
      content.research_opportunities = content.idea_seeds;
    }
    return content;
  }

  function reportPreferenceCounter(group, key) {
    const entries = state.reportPreferences[group] || {};
    return entries[key] || emptyPreferenceCounter();
  }

  function reportSectionOpen(key) {
    if (state.reportOpenSections.has(key)) return state.reportOpenSections.get(key);
    const counter = reportPreferenceCounter("sections", key);
    if (counter.important !== counter.deprioritized) {
      return counter.important > counter.deprioritized;
    }
    if (counter.last_action === "important") return true;
    if (counter.last_action === "deprioritized") return false;
    return REPORT_DEFAULT_OPEN.has(key);
  }

  function reportPreferenceButtons(section, paperId) {
    const group = paperId ? "papers" : "sections";
    const key = paperId || section;
    const counter = reportPreferenceCounter(group, key);
    const paperAttribute = paperId ? ` data-report-paper-id="${RL.escapeHtml(paperId)}"` : "";
    const sectionAttribute = ` data-report-section="${RL.escapeHtml(section)}"`;
    return `<span class="report-block-actions">
      <button class="quiet-button report-preference-trigger${counter.last_action === "important" ? " is-recorded" : ""}" type="button" data-report-action="important"${sectionAttribute}${paperAttribute} aria-pressed="${String(counter.last_action === "important")}" title="重点关注">重点</button>
      <button class="quiet-button report-preference-trigger${counter.last_action === "deprioritized" ? " is-recorded" : ""}" type="button" data-report-action="deprioritized"${sectionAttribute}${paperAttribute} aria-pressed="${String(counter.last_action === "deprioritized")}" title="减少此类内容">少看</button>
    </span>`;
  }

  function reportBlockMarkup(key, label, body, options) {
    const config = options || {};
    const actions = config.actions === false ? "" : reportPreferenceButtons(key, config.paperId);
    const open = config.open == null ? reportSectionOpen(key) : Boolean(config.open);
    return `<details class="report-block" data-report-section="${RL.escapeHtml(key)}"${open ? " open" : ""}>
      <summary class="report-block-summary">
        <span class="report-block-title"><span class="daily-toggle" aria-hidden="true">⌄</span>${RL.escapeHtml(label)}</span>
        ${actions}
      </summary>
      <div class="report-block-content">${body}</div>
    </details>`;
  }

  function reportSummaryItem(report, paperId) {
    const content = reportContent(report);
    for (const field of ["recommended_reading", "not_recommended_reading", "paper_summaries"]) {
      const values = content[field];
      if (!Array.isArray(values)) continue;
      const item = values.find((candidate) => (
        candidate && String(candidate.paper_id || "") === String(paperId)
      ));
      if (item) return item;
    }
    return null;
  }

  function reportStringList(value) {
    if (!Array.isArray(value)) return [];
    return value.map((item) => String(item || "").trim()).filter(Boolean);
  }

  function reportValues(...values) {
    const result = [];
    const seen = new Set();
    const append = (value) => {
      if (Array.isArray(value)) {
        value.forEach(append);
        return;
      }
      if (value && typeof value === "object") {
        append(value.label || value.text || value.content || value.idea || value.summary || "");
        return;
      }
      const text = String(value == null ? "" : value).trim();
      const key = text.toLocaleLowerCase();
      if (text && !seen.has(key)) {
        seen.add(key);
        result.push(text);
      }
    };
    values.forEach(append);
    return result;
  }

  function reportSourceLocations(report, paperId) {
    const locations = reportContent(report).source_locations;
    if (!Array.isArray(locations)) return [];
    return locations
      .filter((location) => (
        location
        && String(location.paper_id || "") === String(paperId)
        && String(location.chunk_id || "")
      ))
      .map((location) => ({
        paper_id: String(location.paper_id),
        chunk_id: String(location.chunk_id),
        ...(location.source_key ? { source_key: String(location.source_key) } : {}),
        ...(location.section_id ? { section_id: String(location.section_id) } : {}),
        ...(location.page_start != null ? { page_start: location.page_start } : {}),
        ...(location.page_end != null ? { page_end: location.page_end } : {}),
      }));
  }

  function reportHasSourceLocations(report) {
    const locations = reportContent(report).source_locations;
    return Array.isArray(locations) && locations.some((location) => (
      location && String(location.chunk_id || "")
    ));
  }

  function paperForReport(paperId) {
    const candidates = [...state.dayItems, ...state.calendarItems];
    return candidates.find((paper) => String(paper && (paper.paper_id || paper.id) || "") === String(paperId)) || null;
  }

  function reportPaperContext(item) {
    const paperId = String(item && item.paper_id || "");
    const paper = paperForReport(paperId) || {};
    const structured = paper.paper_insights && typeof paper.paper_insights === "object"
      ? paper.paper_insights
      : {};
    const merged = Object.assign({}, paper, item || {});
    merged.paper_id = paperId;
    merged.title = String(paper.title || (item && item.title) || paperId || "论文");
    ["keywords", "domains", "methods", "key_findings", "insights", "research_opportunities", "plain_language", "plain_language_intro", "layman_explanation", "model_inferences", "source_facts", "unverified_questions"].forEach((field) => {
      merged[field] = reportValues(
        item && item[field],
        paper[field],
        structured[field],
        field === "research_opportunities" ? item && item.research_directions : null,
      );
    });
    const sourceLocations = [
      ...(Array.isArray(item && item.source_locations) ? item.source_locations : []),
      ...(Array.isArray(structured.source_locations) ? structured.source_locations : []),
      ...reportSourceLocations(state.reports.get(state.selectedDate), paperId),
    ];
    const seenLocations = new Set();
    merged.source_locations = sourceLocations.filter((location) => {
      if (!location || !String(location.chunk_id || "")) return false;
      const key = `${location.paper_id || paperId}::${location.chunk_id}`;
      if (seenLocations.has(key)) return false;
      seenLocations.add(key);
      return true;
    });
    return merged;
  }

  function reportInsightField(label, values, className) {
    if (!values.length) return "";
    return `<section class="daily-insight-field${className ? ` ${className}` : ""}"><h5>${RL.escapeHtml(label)}</h5><ul>${values.slice(0, 5).map((value) => `<li>${RL.escapeHtml(value)}</li>`).join("")}</ul></section>`;
  }

  function reportPaperActions(paper, kind) {
    const paperId = String(paper && paper.paper_id || "");
    if (!paperId) return "";
    const title = RL.escapeHtml(paper.title || paperId);
    const source = RL.safeUrl(
      paper.abstract_url
      || paper.source_url
      || paper.external_url
      || paper.external_id
      || paper.pdf_url,
    );
    const sourceLink = source !== "#"
      ? `<a class="quiet-button" href="${RL.escapeHtml(source)}" target="_blank" rel="noopener">来源</a>`
      : "";
    const flags = paper.flags && typeof paper.flags === "object" ? paper.flags : {};
    const eventButton = (eventType, label, symbol) => {
      const active = Boolean(flags[eventType]);
      return `<button class="event-trigger quiet-button${active ? " is-recorded" : ""}" type="button" data-paper-id="${RL.escapeHtml(paperId)}" data-event="${eventType}" aria-label="${RL.escapeHtml(`${label} ${paper.title || paperId}`)}" aria-pressed="${String(active)}" title="${RL.escapeHtml(label)}">${symbol} ${label}</button>`;
    };
    return `<div class="daily-insight-actions">
      <a class="quiet-button" href="/reader.html?paper_id=${encodeURIComponent(paperId)}" data-paper-open data-paper-id="${RL.escapeHtml(paperId)}" data-report-date="${RL.escapeHtml(state.selectedDate)}" data-report-section="${RL.escapeHtml(kind)}">阅读</a>
      ${sourceLink}
      ${eventButton("liked", "喜欢", "♥")}
      ${eventButton("saved", "收藏", "▣")}
      ${eventButton("starred", "重点", "★")}
      ${reportPreferenceButtons(kind, paperId)}
    </div>`;
  }

  function reportInsightCardMarkup(item, kind) {
    const paper = reportPaperContext(item);
    const recommendation = String(item && (item.reason || item.rationale || item.summary) || "").trim();
    const isDeprioritized = kind === "not_recommended_reading";
    const labels = reportValues(paper.keywords, paper.domains, paper.methods)
      .slice(0, 12)
      .map((label) => `<span class="tag">${RL.escapeHtml(label)}</span>`)
      .join("");
    const sourceLocations = Array.isArray(paper.source_locations) ? paper.source_locations : [];
    const sourceMeta = [
      paper.source ? String(paper.source) : "",
      paper.published_at ? `发表 ${RL.formatDate(paper.published_at)}` : "",
      Array.isArray(paper.authors) && paper.authors.length ? paper.authors.slice(0, 3).join("、") : "",
      sourceLocations.length ? `依据 ${sourceLocations.length} 个引用片段` : "",
    ].filter(Boolean).map((value) => `<span>${RL.escapeHtml(value)}</span>`).join("");
    const fields = [
      reportInsightField("论文关键", paper.key_findings),
      reportInsightField("大白话介绍", reportValues(paper.plain_language, paper.plain_language_intro, paper.layman_explanation)),
      reportInsightField("研究机会 / 启发", reportValues(paper.research_opportunities, paper.insights)),
      reportInsightField("深层见解", reportValues(paper.model_inferences, paper.source_facts)),
      reportInsightField("待核实问题", paper.unverified_questions),
    ].join("");
    return `<article class="daily-insight-card${isDeprioritized ? " is-deprioritized" : ""}" data-report-paper-id="${RL.escapeHtml(paper.paper_id)}">
      <div class="daily-insight-card-top"><div class="daily-insight-card-heading"><span class="source-label">${RL.escapeHtml(paper.source || "论文")}</span><span class="tag">${isDeprioritized ? "少看" : "推荐阅读"}</span><h4><a class="paper-workspace-open-title" href="/reader.html?paper_id=${encodeURIComponent(paper.paper_id)}" data-paper-open data-paper-id="${RL.escapeHtml(paper.paper_id)}" data-report-date="${RL.escapeHtml(state.selectedDate)}" data-report-section="${RL.escapeHtml(kind)}">${RL.escapeHtml(paper.title)}</a></h4></div></div>
      ${sourceMeta ? `<div class="daily-insight-source">${sourceMeta}</div>` : ""}
      ${recommendation ? `<p class="daily-insight-reason"><strong>日报判断：</strong>${RL.escapeHtml(recommendation)}</p>` : ""}
      ${labels ? `<div class="tag-row daily-insight-tags">${labels}</div>` : ""}
      ${fields ? `<div class="daily-insight-fields">${fields}</div>` : `<p class="muted daily-insight-missing">暂无可展示的结构化洞察，可打开论文完成阅读。</p>`}
      ${reportPaperActions(paper, kind)}
    </article>`;
  }

  function reportReadingListMarkup(value, kind) {
    if (!Array.isArray(value) || value.length === 0) {
      return `<p class="muted">${kind === "not_recommended_reading" ? "今天没有需要降低优先级的论文。" : "今天没有生成可用的阅读推荐。"}</p>`;
    }
    return `<div class="daily-reading-list">${value.map((item) => reportInsightCardMarkup(item, kind)).join("")}</div>`;
  }

  function addReport(target, candidate, fallbackDate) {
    if (candidate == null) return;
    if (Array.isArray(candidate)) {
      candidate.forEach((item) => addReport(target, item, fallbackDate));
      return;
    }
    const value = unwrapReport(candidate);
    if (reportLike(value)) {
      const key = reportDate(value, fallbackDate || reportDate(candidate, ""));
      if (key && key !== "unknown") target.set(key, value);
      return;
    }
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      Object.entries(candidate).forEach(([key, value]) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(key)) addReport(target, value, key);
      });
      return;
    }
  }

  function reportsFrom(data, fallbackDate) {
    const reports = new Map();
    if (!data || typeof data !== "object") return reports;
    REPORT_FIELDS.forEach((field) => {
      if (Object.prototype.hasOwnProperty.call(data, field)) addReport(reports, data[field], data.date || data.day);
    });
    if (Array.isArray(data.reports)) addReport(reports, data.reports, fallbackDate);
    if (Array.isArray(data.daily_reports)) addReport(reports, data.daily_reports, fallbackDate);
    if ((reportLike(data) || data.report || data.report_date) && !Array.isArray(data.items)) {
      addReport(reports, data, fallbackDate || data.report_date || data.date || data.day);
    }
    itemsFrom(data).forEach((paper) => {
      const paperDateKey = paper && (paper.report_date || paper.date || dateKey(RL.paperDate(paper)));
      REPORT_FIELDS.forEach((field) => {
        if (paper && Object.prototype.hasOwnProperty.call(paper, field)) addReport(reports, paper[field], paperDateKey);
      });
      if (paper && (paper.report_date || paper.report)) addReport(reports, paper, paper.report_date || paper.date);
    });
    return reports;
  }

  function renderReportValue(value) {
    if (Array.isArray(value)) {
      if (value.some((item) => item && typeof item === "object" && (item.title || item.summary))) {
        return `<div class="daily-paper-summaries">${value.map((item) => {
          const paperId = String(item.paper_id || "");
          const title = RL.escapeHtml(item.title || paperId || "论文");
          const summary = item.summary ? `<p>${RL.escapeHtml(item.summary)}</p>` : "";
          const findings = Array.isArray(item.key_findings) && item.key_findings.length
            ? `<ul>${item.key_findings.map((finding) => `<li>${RL.escapeHtml(finding)}</li>`).join("")}</ul>`
            : "";
          const insights = Array.isArray(item.insights) && item.insights.length
            ? `<p><strong>启发：</strong>${RL.escapeHtml(item.insights.join("；"))}</p>`
            : "";
          const labels = [
            ...(Array.isArray(item.keywords) ? item.keywords : []),
            ...(Array.isArray(item.domains) ? item.domains : []),
            ...(Array.isArray(item.methods) ? item.methods : []),
          ].slice(0, 8).map((label) => `<span class="tag">${RL.escapeHtml(label)}</span>`).join("");
          const actions = paperId
            ? `<div class="report-paper-actions">${reportPreferenceButtons("paper_summaries", paperId)}</div>`
            : "";
          return `<article class="daily-paper-summary" data-report-paper-id="${RL.escapeHtml(paperId)}"><h4>${title}</h4>${summary}${findings}${insights}${labels ? `<div class="tag-row">${labels}</div>` : ""}${actions}</article>`;
        }).join("")}</div>`;
      }
      return `<ul>${value.map((item) => `<li>${RL.escapeHtml(typeof item === "object" ? JSON.stringify(item) : item)}</li>`).join("")}</ul>`;
    }
    if (value && typeof value === "object") {
      const textValue = value.answer || value.summary || value.text || value.content;
      if (typeof textValue === "string") return renderReportValue(textValue);
      return `<pre>${RL.escapeHtml(JSON.stringify(value, null, 2))}</pre>`;
    }
    return RL.escapeHtml(value == null ? "" : value).replace(/\r?\n/g, "<br>");
  }

  function reportMarkup(report) {
    const value = unwrapReport(report);
    if (typeof value === "string") {
      return `<div class="report-interaction-toolbar"><span class="muted">日报反馈会影响后续日报的组织方式。</span><button class="quiet-button report-expand-all" type="button" data-open="true">全部展开</button><button class="quiet-button report-expand-all" type="button" data-open="false">全部折叠</button></div>${reportBlockMarkup("overview", "报告正文", `<div class="analysis-text">${renderReportValue(value)}</div>`)}`;
    }
    if (!value || typeof value !== "object") return "";
    const content = reportContent(value);
    const blocks = [];
    const sectionTotals = Object.values(state.reportPreferences.sections)
      .reduce((totals, item) => ({
        important: totals.important + Number(item.important || 0),
        deprioritized: totals.deprioritized + Number(item.deprioritized || 0),
      }), { important: 0, deprioritized: 0 });
    const paperTotals = Object.values(state.reportPreferences.papers)
      .reduce((totals, item) => ({
        important: totals.important + Number(item.important || 0),
        deprioritized: totals.deprioritized + Number(item.deprioritized || 0),
      }), { important: 0, deprioritized: 0 });
    const importantCount = sectionTotals.important + paperTotals.important;
    const deprioritizedCount = sectionTotals.deprioritized + paperTotals.deprioritized;
    const feedbackSummary = importantCount || deprioritizedCount
      ? `已记录重点 ${importantCount} 次 · 少看 ${deprioritizedCount} 次`
      : "可对区块或论文标记重点，帮助后续日报调整";
    blocks.push(`<div class="report-interaction-toolbar"><span class="muted">${RL.escapeHtml(feedbackSummary)}</span><button class="quiet-button report-expand-all" type="button" data-open="true">全部展开</button><button class="quiet-button report-expand-all" type="button" data-open="false">全部折叠</button></div>`);
    if (content.title) blocks.push(`<div class="daily-report-title">${RL.escapeHtml(content.title)}</div>`);
    const rendered = new Set(["paper_summaries", "chapter_order", "report_format"]);
    if (content.markdown) {
      blocks.push(reportBlockMarkup("markdown", "报告正文", `<div class="markdown-body">${RL.renderMarkdown(content.markdown)}</div>`));
      rendered.add("markdown");
    }
    const mainText = content.overview || content.text || content.answer;
    if (mainText) {
      blocks.push(reportBlockMarkup("overview", REPORT_LABELS.overview, `<div class="analysis-text">${renderReportValue(mainText)}</div>`));
      rendered.add("overview");
    }

    const legacySummaries = Array.isArray(content.paper_summaries)
      ? content.paper_summaries
        .filter((item) => item && item.paper_id)
        .map((item) => ({
          paper_id: item.paper_id,
          title: item.title || item.paper_id,
          reason: item.summary || "历史日报未提供推荐理由。",
          keywords: item.keywords,
          domains: item.domains,
          methods: item.methods,
        }))
      : [];
    const recommended = Array.isArray(content.recommended_reading)
      ? content.recommended_reading
      : legacySummaries;
    const notRecommended = Array.isArray(content.not_recommended_reading)
      ? content.not_recommended_reading
      : [];
    blocks.push(reportBlockMarkup(
      "recommended_reading",
      REPORT_LABELS.recommended_reading,
      reportReadingListMarkup(recommended, "recommended_reading"),
    ));
    rendered.add("recommended_reading");
    blocks.push(reportBlockMarkup(
      "not_recommended_reading",
      REPORT_LABELS.not_recommended_reading,
      reportReadingListMarkup(notRecommended, "not_recommended_reading"),
    ));
    rendered.add("not_recommended_reading");

    REPORT_FIELD_ORDER.forEach((key) => {
      const field = content[key];
      if (
        field == null
        || field === ""
        || rendered.has(key)
        || key === "summary" && (content.markdown || mainText)
        || key === "cross_paper_findings" && content.today_key != null
        || key === "idea_seeds" && content.research_opportunities != null
      ) return;
      blocks.push(reportBlockMarkup(key, REPORT_LABELS[key] || key, `<div class="analysis-text">${renderReportValue(field)}</div>`));
      rendered.add(key);
    });
    if (blocks.length === 1) {
      const safe = Object.keys(content).filter((key) => !["date", "day", "date_key", "created_at", "generated_at", "status", "title"].includes(key));
      safe.forEach((key) => {
        blocks.push(reportBlockMarkup(key, REPORT_LABELS[key] || key, `<div class="analysis-text">${renderReportValue(content[key])}</div>`));
      });
    }
    return blocks.join("");
  }

  function fallbackDailyReportMarkup(date) {
    const source = state.dayLoadedDate === date && state.dayItems.length
      ? state.dayItems
      : sortItems(dayItems(date));
    if (!source.length) return "";
    const items = source.map((paper) => ({
      paper_id: paper.paper_id,
      title: paper.title,
      reason: "当天论文已完成收集，日报综合分析尚未归档。",
    }));
    return `<div class="report-interaction-toolbar"><span class="muted">日报尚未归档，先展示当天论文及可用阅读操作。</span></div>${reportBlockMarkup("daily_papers_fallback", "当日论文", reportReadingListMarkup(items, "recommended_reading"), { actions: false, open: true })}`;
  }

  function reportMeta(report) {
    if (!report) return "暂无日报";
    const value = unwrapReport(report) || {};
    if (typeof value === "string") return "已归档";
    const status = value.status ? RL.text(value.status, "") : "";
    const generated = value.generated_at || value.created_at;
    return ["已归档", status, generated ? RL.formatDate(generated, true) : ""].filter(Boolean).join(" · ");
  }

  function reportHasContent(report) {
    const value = unwrapReport(report);
    if (typeof value === "string") return Boolean(value.trim());
    if (!value || typeof value !== "object") return false;
    return [
      "content", "markdown", "text", "answer", "summary", "overview", "highlights",
      "key_findings", "findings", "insights", "ideas", "keywords", "domains", "methods",
      "daily_analysis", "papers", "counts", "errors",
    ].some((key) => Object.prototype.hasOwnProperty.call(value, key));
  }

  function chatStorage() {
    try {
      const raw = window.localStorage.getItem(DAILY_CHAT_STORAGE_KEY);
      const value = raw ? JSON.parse(raw) : {};
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch (_error) {
      return {};
    }
  }

  function storedBoolean(key, fallback) {
    try {
      const value = window.localStorage.getItem(key);
      return value == null ? fallback : value === "true";
    } catch (_error) {
      return fallback;
    }
  }

  function persistBoolean(key, value) {
    try {
      window.localStorage.setItem(key, String(Boolean(value)));
    } catch (_error) {
      // The control remains usable when browser storage is disabled.
    }
  }

  function workerResultLabel(result) {
    if (!result || typeof result !== "object") return "";
    const counts = result.counts && typeof result.counts === "object" ? result.counts : {};
    const total = Number(counts.unique_papers);
    const processed = Number(counts.processed);
    const status = String(result.status || "completed");
    const suffix = Number.isFinite(total) && total >= 0
      ? ` · ${total} 篇论文${Number.isFinite(processed) ? ` · ${processed} 篇已解析` : ""}`
      : "";
    if (status === "partial") return `最近抓取有部分步骤失败${suffix}`;
    if (status === "failed" || status === "error") return `最近抓取失败${suffix}`;
    return `最近抓取完成${suffix}`;
  }

  function renderWorkerStatus(status) {
    const button = RL.$("#inboxFetchNow");
    const label = RL.$("#inboxWorkerStatus");
    const worker = state.worker;
    const running = Boolean(worker.running || (status && status.running));
    worker.running = running;
    if (button) button.disabled = running;
    if (!label) return;

    if (running) {
      label.textContent = "正在抓取、解析并生成日报...";
      return;
    }
    if (worker.error) {
      label.textContent = "自动抓取服务不可用";
      label.title = worker.error;
      return;
    }
    const lastError = status && status.last_error;
    if (lastError) {
      label.textContent = "最近抓取失败";
      label.title = String(lastError);
      return;
    }
    const resultLabel = workerResultLabel(status && status.last_result);
    if (resultLabel) {
      label.textContent = resultLabel;
      label.title = "点击立即抓取可再次运行完整流程";
      return;
    }
    if (status && status.enabled === false) {
      label.textContent = "自动定时已关闭 · 可手动抓取";
      label.title = "定时任务已关闭，但按钮仍可手动启动抓取";
      return;
    }
    label.textContent = status && status.daily_at
      ? `每天 ${status.daily_at} 自动抓取`
      : "等待抓取";
    label.title = "手动抓取会运行完整论文处理流程";
  }

  function scheduleWorkerStatusPoll() {
    if (state.worker.pollTimer !== null) return;
    state.worker.pollTimer = window.setTimeout(async () => {
      state.worker.pollTimer = null;
      await loadWorkerStatus(true);
      if (state.worker.running) scheduleWorkerStatusPoll();
    }, 1500);
  }

  async function loadWorkerStatus(silent) {
    const wasRunning = state.worker.running;
    try {
      const status = await RL.api(SCHEDULER_STATUS_ENDPOINT);
      state.worker.status = status;
      state.worker.error = "";
      state.worker.runId = String(status && status.run_id || state.worker.runId || "");
      state.worker.running = Boolean(status && status.running);
      renderWorkerStatus(status);
      if (wasRunning && !state.worker.running) {
        const completed = status && status.last_error ? "抓取任务失败，请查看状态信息" : "抓取完成，页面数据已更新";
        RL.showToast(completed, Boolean(status && status.last_error));
        loadCalendarIndex();
      }
      if (state.worker.running) scheduleWorkerStatusPoll();
      return status;
    } catch (error) {
      state.worker.status = null;
      state.worker.error = error.message;
      state.worker.running = wasRunning;
      renderWorkerStatus(null);
      if (wasRunning) scheduleWorkerStatusPoll();
      if (!silent) RL.showMessage("#calendarState", error.message, "error");
      return null;
    }
  }

  async function triggerWorker() {
    if (state.worker.running) return;
    state.worker.error = "";
    state.worker.running = true;
    renderWorkerStatus({ running: true });
    try {
      const response = await RL.api(
        SCHEDULER_TRIGGER_ENDPOINT,
        RL.jsonOptions("POST", { source: "daily_inbox", limit: 20 }),
      );
      const accepted = response && response.result && typeof response.result === "object"
        ? response.result
        : response;
      state.worker.runId = String(accepted && accepted.run_id || "");
      state.worker.wasRunning = true;
      RL.showToast("自动抓取已启动，完成后会自动刷新日报");
      await loadWorkerStatus(true);
      if (state.worker.running) scheduleWorkerStatusPoll();
    } catch (error) {
      state.worker.running = false;
      state.worker.wasRunning = false;
      state.worker.error = error.message;
      renderWorkerStatus(null);
      RL.showMessage("#calendarState", error.message, "error");
    }
  }

  function chatMessagesForDate(date) {
    const storage = chatStorage();
    const values = storage.conversations && storage.conversations[date];
    if (!Array.isArray(values)) return [];
    return values.filter((message) => (
      message
      && ["user", "assistant"].includes(String(message.role))
      && String(message.content || "").trim()
    )).slice(-100);
  }

  function persistDailyChat(date, messages) {
    try {
      const storage = chatStorage();
      storage.version = 1;
      storage.conversations = storage.conversations && typeof storage.conversations === "object"
        ? storage.conversations
        : {};
      storage.conversations[date] = messages.slice(-100);
      window.localStorage.setItem(DAILY_CHAT_STORAGE_KEY, JSON.stringify(storage));
    } catch (_error) {
      // Chat remains usable when browser storage is disabled or full.
    }
  }

  function dailyChatSizeBounds() {
    const maxWidth = Math.max(280, Math.min(720, window.innerWidth - 24));
    const maxHeight = Math.max(240, Math.min(820, window.innerHeight - 88));
    return {
      minWidth: Math.min(320, maxWidth),
      maxWidth,
      minHeight: Math.min(300, maxHeight),
      maxHeight,
    };
  }

  function normalizeDailyChatSize(value) {
    const bounds = dailyChatSizeBounds();
    const source = value && typeof value === "object" ? value : {};
    const width = Number(source.width);
    const height = Number(source.height);
    return {
      width: Math.round(Math.min(
        bounds.maxWidth,
        Math.max(bounds.minWidth, Number.isFinite(width) ? width : 440),
      )),
      height: Math.round(Math.min(
        bounds.maxHeight,
        Math.max(bounds.minHeight, Number.isFinite(height) ? height : 470),
      )),
    };
  }

  function loadDailyChatSize() {
    try {
      const raw = window.localStorage.getItem(DAILY_CHAT_SIZE_STORAGE_KEY);
      return normalizeDailyChatSize(raw ? JSON.parse(raw) : null);
    } catch (_error) {
      return normalizeDailyChatSize(null);
    }
  }

  function persistDailyChatSize(size) {
    try {
      window.localStorage.setItem(DAILY_CHAT_SIZE_STORAGE_KEY, JSON.stringify(size));
    } catch (_error) {
      // The resize control remains usable when browser storage is disabled.
    }
  }

  function applyDailyChatSize() {
    const panel = RL.$("#dailyChatPanel");
    if (!panel) return;
    state.dailyChat.size = normalizeDailyChatSize(state.dailyChat.size || loadDailyChatSize());
    panel.style.width = `${state.dailyChat.size.width}px`;
    panel.style.height = `${state.dailyChat.size.height}px`;
  }

  function beginDailyChatResize(event) {
    const panel = RL.$("#dailyChatPanel");
    if (!panel || event.button !== 0) return;
    const rect = panel.getBoundingClientRect();
    state.dailyChat.resize = {
      startX: event.clientX,
      startY: event.clientY,
      startWidth: rect.width,
      startHeight: rect.height,
    };
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    if (handle && handle.setPointerCapture) handle.setPointerCapture(event.pointerId);
  }

  function updateDailyChatResize(event) {
    const resize = state.dailyChat.resize;
    if (!resize) return;
    state.dailyChat.size = normalizeDailyChatSize({
      width: resize.startWidth + resize.startX - event.clientX,
      height: resize.startHeight + event.clientY - resize.startY,
    });
    applyDailyChatSize();
    event.preventDefault();
  }

  function finishDailyChatResize() {
    if (!state.dailyChat.resize) return;
    state.dailyChat.resize = null;
    if (state.dailyChat.size) persistDailyChatSize(state.dailyChat.size);
  }

  function dailySelectionText(segments) {
    return (Array.isArray(segments) ? segments : [])
      .map((segment) => String(segment && segment.text || "").trim())
      .filter(Boolean)
      .join("\n\n")
      .slice(0, 12000);
  }

  function dailySelectionLabel(segment) {
    if (!segment || typeof segment !== "object") return "日报选段";
    return [
      segment.paper_title || segment.paper_id || "",
      segment.report_section_label || segment.report_section || "",
    ].filter(Boolean).join(" · ") || "日报选段";
  }

  function dailySelectionMarkup(segment, index, removable) {
    const text = String(segment && segment.text || "").trim();
    if (!text) return "";
    const remove = removable
      ? `<button class="icon-button daily-selection-remove" type="button" data-selection-index="${index}" title="移除此选段" aria-label="移除第 ${index + 1} 段选段">×</button>`
      : "";
    return `<article class="daily-selection-segment"><div class="daily-selection-segment-header"><span>${RL.escapeHtml(dailySelectionLabel(segment))}</span>${remove}</div><p>${RL.escapeHtml(text)}</p></article>`;
  }

  function renderDailyChatSelectionContext() {
    const container = RL.$("#dailyChatSelectionContext");
    if (!container) return;
    const segments = Array.isArray(state.dailyChat.selectedSegments)
      ? state.dailyChat.selectedSegments
      : [];
    if (!segments.length) {
      container.hidden = true;
      container.innerHTML = "";
      return;
    }
    container.hidden = false;
    container.innerHTML = `<div class="daily-chat-selection-context-header"><strong>本次附带上下文 · ${segments.length} 段</strong><button class="quiet-button daily-selection-clear" type="button">清除</button></div><div class="daily-chat-selection-segments">${segments.map((segment, index) => dailySelectionMarkup(segment, index, true)).join("")}</div>`;
  }

  function chatListMarkup(values, label) {
    if (!Array.isArray(values) || values.length === 0) return "";
    return `<details class="daily-chat-evidence"><summary>${RL.escapeHtml(label)}</summary><ul>${values.map((value) => `<li>${RL.escapeHtml(value)}</li>`).join("")}</ul></details>`;
  }

  function dailyChatMessageMarkup(message) {
    const role = message.role === "user" ? "user" : "assistant";
    const body = role === "assistant"
      ? RL.renderMarkdown(String(message.content || ""))
      : `<p>${RL.escapeHtml(String(message.content || "")).replace(/\r?\n/g, "<br>")}</p>`;
    const evidence = role === "assistant"
      ? `${chatListMarkup(message.source_facts, "来源事实")}${chatListMarkup(message.model_inferences, "模型推断")}${chatListMarkup(message.unverified_questions, "未验证问题")}`
      : "";
    const selectedSegments = Array.isArray(message.selected_context) && message.selected_context.length
      ? message.selected_context
      : String(message.selected_text || "").trim()
        ? [{ text: String(message.selected_text).trim() }]
        : [];
    const selected = role === "user" && selectedSegments.length
      ? `<details class="daily-chat-selected-context" open><summary>已附带 ${selectedSegments.length} 段日报上下文</summary><div>${selectedSegments.map((segment, index) => dailySelectionMarkup(segment, index, false)).join("")}</div></details>`
      : "";
    return `<article class="daily-chat-message daily-chat-message-${role}"><div class="daily-chat-message-role">${role === "user" ? "你" : "日报助手"}</div><div class="daily-chat-message-body">${selected}${body}${evidence}</div></article>`;
  }

  function renderDailyChat(date) {
    const messagesContainer = RL.$("#dailyChatMessages");
    if (!messagesContainer) return;
    if (state.dailyChat.date !== date) {
      state.dailyChat.date = date;
      state.dailyChat.messages = chatMessagesForDate(date);
      state.dailyChat.error = "";
    }
    const report = state.reports.get(date) || null;
    const hasReport = Boolean(report && reportHasContent(report));
    const messages = state.dailyChat.messages.map(dailyChatMessageMarkup).join("");
    const loading = state.dailyChat.loading
      ? `<article class="daily-chat-message daily-chat-message-assistant is-loading"><div class="daily-chat-message-role">日报助手</div><div class="daily-chat-message-body">${state.dailyChat.streamingAnswer ? RL.renderMarkdown(state.dailyChat.streamingAnswer) : "正在阅读并整理相关内容……"}</div></article>`
      : "";
    messagesContainer.innerHTML = messages + loading;
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
    RL.$("#dailyChatEmpty").hidden = Boolean(messages || loading) || !hasReport;
    if (!hasReport && !messages && !loading) {
      RL.$("#dailyChatEmpty").textContent = "当天暂无归档日报，报告生成后可以在这里继续追问。";
    } else if (!messages && !loading) {
      RL.$("#dailyChatEmpty").textContent = "可以围绕今日论文关键、推荐阅读或研究机会继续追问。";
    }
    RL.$("#dailyChatMeta").textContent = date ? `${date} · ${state.dailyChat.messages.length} 条记录` : "当前日期";
    const selectionBadge = RL.$("#dailyChatSelection");
    const selectedSegments = Array.isArray(state.dailyChat.selectedSegments)
      ? state.dailyChat.selectedSegments
      : [];
    if (selectionBadge) {
      selectionBadge.hidden = selectedSegments.length === 0;
      selectionBadge.textContent = selectedSegments.length
        ? `已附带 ${selectedSegments.length} 段选段`
        : "";
    }
    renderDailyChatSelectionContext();
    const dock = RL.$("#dailyChatDock");
    const toggle = RL.$("#dailyChatToggle");
    const panel = RL.$("#dailyChatPanel");
    if (dock) dock.hidden = !hasReport;
    if (toggle) {
      toggle.setAttribute("aria-expanded", String(Boolean(hasReport && state.dailyChat.open)));
      toggle.setAttribute("aria-label", state.dailyChat.open ? "收起日报助手" : "打开日报助手");
    }
    if (panel) panel.hidden = !hasReport || !state.dailyChat.open;
    const input = RL.$("#dailyChatInput");
    const send = RL.$("#dailyChatSend");
    const clear = RL.$("#dailyChatClear");
    if (input) {
      input.disabled = !hasReport || state.dailyChat.loading;
      input.placeholder = hasReport ? "问问今天的论文……" : "当天暂无可对话的日报";
    }
    if (send) send.disabled = !hasReport || state.dailyChat.loading;
    if (clear) clear.disabled = state.dailyChat.messages.length === 0;
    applyDailyChatSize();
    RL.showMessage("#dailyChatError", state.dailyChat.error, "error");
  }

  function clearDailyChat() {
    const date = state.selectedDate;
    state.dailyChat.date = date;
    state.dailyChat.messages = [];
    state.dailyChat.error = "";
    state.dailyChat.streamingAnswer = "";
    persistDailyChat(date, []);
    renderDailyChat(date);
  }

  function setDailyChatOpen(open) {
    state.dailyChat.open = Boolean(open);
    renderDailyChat(state.selectedDate);
    if (state.dailyChat.open) {
      window.setTimeout(() => {
        const input = RL.$("#dailyChatInput");
        if (input && !input.disabled) input.focus();
      }, 0);
    }
  }

  function hideDailySelection(clearText) {
    const popover = RL.$("#dailySelectionPopover");
    if (popover) popover.hidden = true;
    if (clearText) {
      state.dailyChat.selectedText = "";
      state.dailyChat.pendingSelection = null;
    }
  }

  function selectionNodeElement(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement;
  }

  function dailySelectionFromRange(selection, selectedText) {
    const anchor = selectionNodeElement(selection.anchorNode);
    const focus = selectionNodeElement(selection.focusNode);
    const paperElement = anchor && anchor.closest("[data-report-paper-id]")
      || focus && focus.closest("[data-report-paper-id]");
    const block = anchor && anchor.closest("details[data-report-section]")
      || focus && focus.closest("details[data-report-section]");
    const paperId = paperElement ? String(paperElement.dataset.reportPaperId || "") : "";
    const report = state.reports.get(state.selectedDate);
    const reportItem = paperId ? reportSummaryItem(report, paperId) : null;
    const paper = paperId ? reportPaperContext(reportItem || { paper_id: paperId }) : null;
    return {
      text: selectedText.slice(0, 6000),
      report_date: state.selectedDate,
      report_section: block ? String(block.dataset.reportSection || "") : "",
      report_section_label: block
        ? String(REPORT_LABELS[block.dataset.reportSection] || block.dataset.reportSection || "").trim()
        : "",
      ...(paperId ? {
        paper_id: paperId,
        paper_title: paper && paper.title ? String(paper.title) : paperId,
        source_locations: Array.isArray(paper && paper.source_locations) ? paper.source_locations : [],
      } : {}),
    };
  }

  function renderDailySelectionPopover(segment) {
    const popover = RL.$("#dailySelectionPopover");
    if (!popover || !segment) return;
    const existing = Array.isArray(state.dailyChat.selectedSegments)
      ? state.dailyChat.selectedSegments.length
      : 0;
    const count = RL.$("#dailySelectionCount");
    const preview = RL.$("#dailySelectionPreview");
    if (count) count.textContent = existing ? `已有 ${existing} 段 · 再加入 1 段` : "已选中 1 段";
    if (preview) preview.textContent = `${dailySelectionLabel(segment)}：${String(segment.text || "").slice(0, 160)}${String(segment.text || "").length > 160 ? "…" : ""}`;
    popover.hidden = false;
  }

  function syncDailySelection() {
    const content = RL.$("#dailyReportContent");
    const selection = window.getSelection ? window.getSelection() : null;
    if (!content || !selection || selection.rangeCount === 0 || selection.isCollapsed) return;
    const anchor = selection.anchorNode;
    const focus = selection.focusNode;
    if (!anchor || !focus || (!content.contains(anchor) && !content.contains(focus))) return;
    const selectedText = selection.toString().replace(/\s+/g, " ").trim();
    if (!selectedText) return;
    const segment = dailySelectionFromRange(selection, selectedText);
    state.dailyChat.pendingSelection = segment;
    state.dailyChat.selectedText = dailySelectionText(state.dailyChat.selectedSegments);
    const popover = RL.$("#dailySelectionPopover");
    if (!popover) return;
    renderDailySelectionPopover(segment);
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const maxLeft = Math.max(12, window.innerWidth - popover.offsetWidth - 12);
    const maxTop = Math.max(12, window.innerHeight - popover.offsetHeight - 12);
    popover.style.left = `${Math.min(Math.max(12, rect.left), maxLeft)}px`;
    popover.style.top = `${Math.min(Math.max(12, rect.bottom + 8), maxTop)}px`;
  }

  function addPendingDailySelection() {
    const pending = state.dailyChat.pendingSelection;
    if (!pending || !String(pending.text || "").trim()) return false;
    const current = Array.isArray(state.dailyChat.selectedSegments)
      ? state.dailyChat.selectedSegments
      : [];
    const marker = String(pending.text).trim().toLocaleLowerCase();
    if (!current.some((segment) => String(segment && segment.text || "").trim().toLocaleLowerCase() === marker)) {
      state.dailyChat.selectedSegments = [...current, pending].slice(-8);
    }
    state.dailyChat.pendingSelection = null;
    state.dailyChat.selectedText = dailySelectionText(state.dailyChat.selectedSegments);
    hideDailySelection(true);
    if (window.getSelection) window.getSelection().removeAllRanges();
    return true;
  }

  function askAboutDailySelection() {
    addPendingDailySelection();
    if (!state.dailyChat.selectedSegments.length) return;
    setDailyChatOpen(true);
    const input = RL.$("#dailyChatInput");
    if (input) {
      input.value = input.value.trim() || "请解释选中的日报内容，并指出它对今天阅读的启发。";
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  function dailyChatResult(data) {
    const analysis = data && data.analysis ? data.analysis : data;
    const content = analysis && analysis.content && typeof analysis.content === "object"
      ? analysis.content
      : analysis;
    if (!content || typeof content !== "object") return null;
    const answer = String(content.answer || content.overview || content.text || "").trim();
    if (!answer) return null;
    return {
      role: "assistant",
      content: answer,
      source_facts: reportStringList(content.source_facts),
      model_inferences: reportStringList(content.model_inferences),
      unverified_questions: reportStringList(content.unverified_questions),
      status: analysis.status || "succeeded",
    };
  }

  function parseDailyChatEvent(block) {
    const lines = String(block || "").split(/\r?\n/);
    let event = "message";
    const data = [];
    lines.forEach((line) => {
      if (line.startsWith("event:")) event = line.slice(6).trim() || "message";
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    });
    if (!data.length) return null;
    try {
      return { event, data: JSON.parse(data.join("\n")) };
    } catch (_error) {
      throw new Error("日报助手返回了无法解析的流式数据。 ");
    }
  }

  async function streamDailyChat(payload, onDelta) {
    let response;
    try {
      response = await fetch(DAILY_CHAT_STREAM_ENDPOINT, {
        ...RL.jsonOptions("POST", payload),
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
        },
      });
    } catch (error) {
      throw new RL.ApiError("无法连接日报助手。", 0, { cause: error });
    }
    if (!response.ok) {
      let details = {};
      try {
        const body = await response.json();
        details = body.error || {};
      } catch (_error) {
        details = {};
      }
      throw new RL.ApiError(
        details.message || `日报助手请求失败（${response.status}）`,
        response.status,
        details,
      );
    }
    if (!response.body || !response.body.getReader) {
      return RL.api(DAILY_CHAT_ENDPOINT, RL.jsonOptions("POST", payload));
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let complete = null;
    const consume = (block) => {
      const parsed = parseDailyChatEvent(block);
      if (!parsed) return;
      if (parsed.event === "delta") {
        const text = String(parsed.data && parsed.data.text || "");
        if (text) onDelta(text);
      } else if (parsed.event === "complete") {
        complete = parsed.data;
      } else if (parsed.event === "error") {
        throw new RL.ApiError(
          String(parsed.data && parsed.data.message || "日报助手流式请求失败"),
          502,
          parsed.data || {},
        );
      }
    };
    while (true) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value || new Uint8Array(), { stream: !chunk.done });
      let separator = buffer.indexOf("\n\n");
      while (separator >= 0) {
        consume(buffer.slice(0, separator));
        buffer = buffer.slice(separator + 2);
        separator = buffer.indexOf("\n\n");
      }
      if (chunk.done) break;
    }
    if (buffer.trim()) consume(buffer);
    if (!complete) throw new Error("日报助手没有返回完整结果。 ");
    return complete;
  }

  async function requestDailyChat(payload, onDelta) {
    try {
      return await streamDailyChat(payload, onDelta);
    } catch (error) {
      // Keep the UI usable when an older local server has not reloaded the
      // streaming route yet.
      if (error && (error.status === 404 || error.status === 405)) {
        return RL.api(DAILY_CHAT_ENDPOINT, RL.jsonOptions("POST", payload));
      }
      throw error;
    }
  }

  async function submitDailyChat(event) {
    event.preventDefault();
    const date = state.selectedDate;
    const report = state.reports.get(date);
    const input = RL.$("#dailyChatInput");
    const query = input ? input.value.trim() : "";
    if (!report || !reportHasContent(report)) {
      state.dailyChat.error = "当天还没有可供对话的归档日报。";
      renderDailyChat(date);
      return;
    }
    if (!query || state.dailyChat.loading) return;
    const selectedContext = Array.isArray(state.dailyChat.selectedSegments)
      ? state.dailyChat.selectedSegments.slice(-8)
      : [];
    const selectedText = dailySelectionText(selectedContext);
    const userMessage = {
      role: "user",
      content: query,
      selected_text: selectedText,
      selected_context: selectedContext,
    };
    state.dailyChat.messages = [...state.dailyChat.messages, userMessage];
    state.dailyChat.loading = true;
    state.dailyChat.error = "";
    state.dailyChat.streamingAnswer = "";
    if (input) input.value = "";
    persistDailyChat(date, state.dailyChat.messages);
    renderDailyChat(date);
    let requestSucceeded = false;
    try {
      const data = await requestDailyChat(
        {
          daily_date: date,
          kind: "daily_chat",
          prompt: query,
          selected_text: selectedText,
          selected_context: selectedContext,
          messages: state.dailyChat.messages.slice(-12),
        },
        (delta) => {
          if (state.selectedDate !== date) return;
          state.dailyChat.streamingAnswer += delta;
          renderDailyChat(date);
        },
      );
      const assistant = dailyChatResult(data);
      if (!assistant) throw new Error("日报助手返回了无法渲染的结果。 ");
      if (state.selectedDate === date) {
        state.dailyChat.messages = [...state.dailyChat.messages, assistant];
        state.dailyChat.selectedSegments = [];
        state.dailyChat.selectedText = "";
        persistDailyChat(date, state.dailyChat.messages);
      }
      requestSucceeded = true;
    } catch (error) {
      if (state.selectedDate === date) state.dailyChat.error = error.message;
    } finally {
      state.dailyChat.loading = false;
      state.dailyChat.streamingAnswer = "";
      if (requestSucceeded && state.dailyChat.selectedText === selectedText) hideDailySelection(true);
      if (state.selectedDate === date) renderDailyChat(date);
    }
  }

  function preferenceItemFrom(data) {
    const items = data && (Array.isArray(data.items) ? data.items : data.preferences);
    if (!Array.isArray(items)) return null;
    return items.find((item) => String(item && (item.key || item.preference_key) || "") === REPORT_PREFERENCE_KEY) || null;
  }

  function preferenceValueFrom(item) {
    if (!item) return emptyReportPreferences();
    const value = item.value;
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch (_error) {
        return emptyReportPreferences();
      }
    }
    return emptyReportPreferences();
  }

  async function loadReportPreferences() {
    try {
      const data = await RL.api(`${PREFERENCE_ENDPOINT}?scope=daily_report&category=${encodeURIComponent(REPORT_PREFERENCE_CATEGORY)}&status=active`);
      state.reportPreferences = normalizeReportPreferences(preferenceValueFrom(preferenceItemFrom(data)));
    } catch (_error) {
      state.reportPreferences = emptyReportPreferences();
    } finally {
      state.reportPreferencesLoaded = true;
      if (state.selectedDate) renderReport(state.selectedDate);
    }
  }

  function bumpReportPreference(group, key, action, date, label) {
    if (!key || !["important", "deprioritized"].includes(action)) return null;
    const entries = state.reportPreferences[group];
    if (!entries) return null;
    entries[key] = normalizeCounter(entries[key]);
    entries[key][action] += 1;
    entries[key].last_action = action;
    entries[key].last_date = date;
    if (label) entries[key].label = label;
    return entries[key];
  }

  function reportTopicGroups(summary) {
    if (!summary || typeof summary !== "object") return {};
    return {
      keywords: reportStringList(summary.keywords),
      domains: reportStringList(summary.domains),
      methods: reportStringList(summary.methods),
      insights: reportStringList(summary.key_findings).concat(reportStringList(summary.insights)),
    };
  }

  function topicGroupsForFeedback(summary, action, reason) {
    const groups = reportTopicGroups(summary);
    if (action !== "deprioritized" || !reason) return groups;
    const codes = new Set(reason.codes || []);
    const scoped = {};
    if (codes.has("domain_not_interested")) {
      scoped.keywords = groups.keywords || [];
      scoped.domains = groups.domains || [];
    }
    if (codes.has("method_not_applicable")) scoped.methods = groups.methods || [];
    return scoped;
  }

  function applyDeprioritizeReason(counter, reason) {
    if (!counter || !reason) return;
    const codes = (reason.codes || []).filter((code) => DEPRIORITIZE_REASON_LABELS.has(code));
    const labels = codes.map((code) => DEPRIORITIZE_REASON_LABELS.get(code));
    const counts = Object.assign({}, counter.deprioritized_reason_counts || {});
    codes.forEach((code) => {
      counts[code] = Number(counts[code] || 0) + 1;
    });
    if (Object.keys(counts).length) counter.deprioritized_reason_counts = counts;
    counter.last_deprioritized_reason_codes = codes;
    counter.last_deprioritized_reason_labels = labels;
    const detail = String(reason.detail || "").trim().slice(0, 500);
    if (detail) counter.last_deprioritized_reason_text = detail;
    else delete counter.last_deprioritized_reason_text;
  }

  function persistReportPreferences() {
    state.reportPreferenceSaveChain = state.reportPreferenceSaveChain
      .catch(() => {})
      .then(() => RL.api(
        PREFERENCE_ENDPOINT,
        RL.jsonOptions("PUT", {
          scope: "daily_report",
          category: REPORT_PREFERENCE_CATEGORY,
          key: REPORT_PREFERENCE_KEY,
          value: state.reportPreferences,
          source: "user",
          metadata: { interaction: "daily_report_feedback", version: 2 },
        }),
      ))
      .catch((error) => {
        RL.showToast(`日报偏好保存失败：${error.message}`, true);
      });
    return state.reportPreferenceSaveChain;
  }

  function recordReportPreference(action, section, paperId, reason) {
    if (!["important", "deprioritized"].includes(action)) return;
    const date = state.selectedDate || RL.dayKey(new Date());
    const report = state.reports.get(state.selectedDate);
    const summary = paperId ? reportSummaryItem(report, paperId) : null;
    if (paperId) {
      const paper = paperForReport(paperId);
      const counter = bumpReportPreference(
        "papers",
        paperId,
        action,
        date,
        (summary && summary.title) || (paper && paper.title) || paperId,
      );
      if (action === "deprioritized") applyDeprioritizeReason(counter, reason);
      Object.entries(topicGroupsForFeedback(summary, action, reason)).forEach(([group, values]) => {
        values.forEach((value) => {
          const label = String(value).trim();
          const key = label.toLocaleLowerCase();
          const topicEntries = state.reportPreferences.topics[group];
          if (!topicEntries[key]) topicEntries[key] = emptyPreferenceCounter();
          topicEntries[key] = normalizeCounter(topicEntries[key]);
          topicEntries[key][action] += 1;
          topicEntries[key].last_action = action;
          topicEntries[key].last_date = date;
          topicEntries[key].label = label;
        });
      });
    } else {
      bumpReportPreference("sections", section, action, date, REPORT_LABELS[section] || section);
    }
    renderReport(state.selectedDate);
    RL.showToast(action === "important" ? "已记录：重点关注" : "已记录：减少此类内容", false);
    persistReportPreferences();
  }

  function closeDeprioritizeDialog(restoreFocus) {
    const dialog = RL.$("#deprioritizeDialog");
    const pending = state.deprioritize;
    state.deprioritize = null;
    if (dialog && dialog.open) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
    RL.showMessage("#deprioritizeError", "", "error");
    if (restoreFocus && pending && pending.trigger && pending.trigger.isConnected) {
      pending.trigger.focus();
    }
  }

  function openDeprioritizeDialog(section, paperId, trigger) {
    const dialog = RL.$("#deprioritizeDialog");
    const form = RL.$("#deprioritizeForm");
    if (!dialog || !form || !paperId) return;
    const report = state.reports.get(state.selectedDate);
    const summary = reportSummaryItem(report, paperId);
    const paper = paperForReport(paperId);
    const title = String(
      (summary && summary.title) || (paper && paper.title) || paperId,
    ).trim();
    state.deprioritize = { section, paperId, trigger };
    form.reset();
    RL.$("#deprioritizePaperTitle").textContent = title;
    RL.showMessage("#deprioritizeError", "", "error");
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    window.setTimeout(() => {
      const firstReason = RL.$('input[name="deprioritizeReason"]', form);
      if (firstReason) firstReason.focus();
    }, 0);
  }

  function submitDeprioritizeReason(event) {
    event.preventDefault();
    const pending = state.deprioritize;
    const form = event.currentTarget;
    if (!pending || !form) return;
    const codes = RL.$$('input[name="deprioritizeReason"]:checked', form)
      .map((input) => String(input.value || ""))
      .filter((code) => DEPRIORITIZE_REASON_LABELS.has(code));
    const detail = String(RL.$("#deprioritizeDetail").value || "").trim().slice(0, 500);
    if (!codes.length && !detail) {
      RL.showMessage("#deprioritizeError", "请选择一个原因，或填写补充原因。", "error");
      const firstReason = RL.$('input[name="deprioritizeReason"]', form);
      if (firstReason) firstReason.focus();
      return;
    }
    recordReportPreference(
      "deprioritized",
      pending.section,
      pending.paperId,
      { codes, detail },
    );
    closeDeprioritizeDialog(false);
  }

  function calendarCounts() {
    const counts = new Map();
    state.calendarItems.forEach((paper) => {
      const key = dateKey(RL.paperDate(paper));
      if (key && key !== "unknown") counts.set(key, (counts.get(key) || 0) + 1);
    });
    return counts;
  }

  function renderWeekdays() {
    const container = RL.$("#calendarWeekdays");
    if (!container) return;
    container.innerHTML = WEEKDAYS.map((day) => `<span class="calendar-weekday muted">${day}</span>`).join("");
  }

  function renderCalendar() {
    const container = RL.$("#calendarGrid");
    if (!container) return;
    const counts = calendarCounts();
    const first = new Date(state.displayMonth.getFullYear(), state.displayMonth.getMonth(), 1);
    const start = new Date(first);
    start.setDate(1 - first.getDay());
    const cells = [];
    for (let index = 0; index < 42; index += 1) {
      const current = new Date(start);
      current.setDate(start.getDate() + index);
      const key = RL.dayKey(current);
      const inMonth = current.getMonth() === state.displayMonth.getMonth();
      const count = counts.get(key) || 0;
      const hasReport = state.reports.has(key);
      const selected = key === state.selectedDate;
      const today = key === RL.dayKey(new Date());
      const classes = ["calendar-day", selected ? "primary-button" : "secondary-button"];
      if (!inMonth) classes.push("calendar-day-outside");
      if (selected) classes.push("calendar-day-selected");
      if (today) classes.push("calendar-day-today");
      if (count) classes.push("calendar-day-marked");
      const markers = [
        count ? `<span class="tag calendar-marker calendar-paper-marker">论文 ${count}</span>` : "",
        hasReport ? `<span class="tag calendar-marker calendar-report-marker">日报</span>` : "",
      ].filter(Boolean).join("");
      const label = `${key}，${count} 篇论文${hasReport ? "，有日报" : ""}`;
      cells.push(`<button class="${classes.join(" ")}" type="button" data-date="${key}" aria-label="${RL.escapeHtml(label)}" aria-pressed="${String(selected)}">
        <span class="calendar-day-number">${current.getDate()}</span>
        <span class="calendar-day-markers">${markers || "<span class=\"muted\">&nbsp;</span>"}</span>
      </button>`);
    }
    container.innerHTML = cells.join("");
    RL.$("#calendarHeading").textContent = monthLabel(state.displayMonth);
    const markedDays = Array.from(counts.keys()).length;
    const reportDays = state.reports.size;
    RL.$("#calendarMeta").textContent = `${state.calendarTotal || state.calendarItems.length} 篇论文 · ${markedDays} 个有论文日期${reportDays ? ` · ${reportDays} 个有日报日期` : ""}`;
    const hasCalendarData = state.calendarItems.length > 0 || state.reports.size > 0;
    RL.$("#calendarEmpty").hidden = state.loading || hasCalendarData;
    const body = RL.$("#calendarBody");
    const toggle = RL.$("#calendarToggle");
    if (body) body.hidden = !state.calendarOpen;
    if (toggle) {
      toggle.setAttribute("aria-expanded", String(state.calendarOpen));
      toggle.textContent = state.calendarOpen ? "收起" : "展开";
    }
  }

  function renderReport(date) {
    const report = state.reports.get(date) || null;
    const content = RL.$("#dailyReportContent");
    const empty = RL.$("#dailyReportEmpty");
    if (report) {
      content.innerHTML = reportMarkup(report) || `<p class="muted">日报已归档，但没有可显示的正文。</p>`;
      content.hidden = false;
      empty.hidden = true;
    } else {
      const fallback = fallbackDailyReportMarkup(date);
      content.innerHTML = fallback;
      content.hidden = !fallback;
      empty.hidden = Boolean(fallback || state.reportError);
    }
    RL.$("#dailyReportMeta").textContent = reportMeta(report);
    RL.showMessage("#dailyReportError", state.reportError, "error");
    RL.$("#dailyReportSection").open = state.reportOpen;
    RL.$("#dailyReportLoading").hidden = !state.loadingReport;
    renderDailyChat(date);
  }

  function renderPapers(date) {
    const usingApi = state.dayApiAvailable === true && state.dayLoadedDate === date;
    const total = usingApi ? state.dayTotal : dayItems(date).length;
    if (state.selectedDate === date) {
      const reportSuffix = state.reports.has(date) ? " · 有日报" : "";
      RL.$("#dailyMeta").textContent = `${total} 篇论文${reportSuffix}`;
      const parsed = dateFromKey(date);
      const label = parsed ? RL.formatDate(parsed.toISOString()) : date;
      RL.$("#selectedDateSummary").textContent = parsed
        ? `${label} · ${total} 篇论文${state.reports.has(date) ? " · 日报已归档" : ""}`
        : "请选择一个日期";
    }
  }

  function renderDaily() {
    const date = state.selectedDate;
    const parsed = dateFromKey(date);
    const label = parsed ? RL.formatDate(parsed.toISOString()) : date;
    const count = dayItems(date).length;
    RL.$("#dailyHeading").textContent = parsed ? `${label} 的阅读` : "选中日期";
    RL.$("#dailyMeta").textContent = `${count} 篇论文${state.reports.has(date) ? " · 有日报" : ""}`;
    RL.$("#todayLabel").textContent = label || "-";
    RL.$("#selectedDateSummary").textContent = parsed
      ? `${label} · ${count} 篇论文${state.reports.has(date) ? " · 日报已归档" : ""}`
      : "请选择一个日期";
    RL.$("#dailyLoading").hidden = true;
    RL.showMessage("#dailyState", "", "info");
    RL.showMessage("#dailyPaperError", "", "error");
    state.reportError = "";
    renderReport(date);
    renderPapers(date);
    updateMetrics();
  }

  function updateMetrics() {
    const items = uniqueItems(state.calendarItems);
    const unread = items.filter((paper) => paper.flags ? paper.flags.unread !== false : true).length;
    const processed = items.filter((paper) => Boolean(
      paper.flags && paper.flags.processed
      || paper.processing && paper.processing.parsed,
    )).length;
    RL.$("#inboxCount").textContent = String(state.calendarTotal || items.length || 0);
    RL.$("#inboxUnread").textContent = String(unread);
    RL.$("#inboxProcessed").textContent = String(processed);
  }

  function reportEndpointUnsupported(error) {
    if (!error) return false;
    if (error.status === 405) return true;
    if (error.status === 404) {
      return !(error.details && error.details.code === "daily_report_not_found");
    }
    return error.status === 500
      && error.details
      && error.details.code === "internal_error"
      && /daily_route/.test(error.message || "");
  }

  async function loadReportIndex(generation) {
    if (state.reportEndpointAvailable === false) return;
    try {
      let page = 1;
      let hasMore = true;
      const reportMap = new Map();
      while (hasMore) {
        const data = await RL.api(`${REPORT_ENDPOINT}?page=${page}&page_size=100`);
        if (generation !== state.loadGeneration) return;
        reportsFrom(data).forEach((value, key) => reportMap.set(key, value));
        hasMore = Boolean(data.has_more);
        page += 1;
      }
      state.reportEndpointAvailable = true;
      reportMap.forEach((value, key) => {
        if (!state.reports.has(key) || !reportHasContent(state.reports.get(key))) state.reports.set(key, value);
      });
      renderCalendar();
      if (state.selectedDate && reportMap.has(state.selectedDate)) renderReport(state.selectedDate);
    } catch (error) {
      if (reportEndpointUnsupported(error)) {
        state.reportEndpointAvailable = false;
        return;
      }
      if (generation === state.loadGeneration) {
        state.reportEndpointAvailable = null;
        RL.showMessage("#calendarState", "论文日期已更新，但日报索引暂时不可用。", "info");
      }
    }
  }

  async function loadDayForDate(date) {
    const generation = state.dayGeneration + 1;
    state.dayGeneration = generation;
    state.dayLoading = true;
    state.dayLoadedDate = "";
    state.dayItems = [];
    state.dayTotal = 0;
    state.dayHasMore = false;
    RL.showMessage("#dailyPaperError", "", "error");
    renderPapers(date);
    if (state.dayApiAvailable === false) {
      state.dayLoading = false;
      state.dayLoadedDate = date;
      state.dayItems = sortItems(dayItems(date));
      state.dayTotal = state.dayItems.length;
      renderPapers(date);
      return;
    }
    try {
      const data = await RL.api(`${DAILY_PAPERS_ENDPOINT}?date=${encodeURIComponent(date)}&sort=${encodeURIComponent(state.sort)}&page=${state.dayPage}&page_size=${state.pageSize}`);
      if (generation !== state.dayGeneration || state.selectedDate !== date) return;
      state.dayApiAvailable = true;
      state.dayLoadedDate = date;
      state.dayItems = sortItems(uniqueItems(itemsFrom(data)));
      state.dayTotal = Number(data.total || state.dayItems.length);
      state.dayHasMore = Boolean(data.has_more);
      state.dayPage = Number(data.page) || state.dayPage;
    } catch (error) {
      if (generation !== state.dayGeneration || state.selectedDate !== date) return;
      if (error && (error.status === 404 || error.status === 405)) {
        state.dayApiAvailable = false;
        state.dayLoadedDate = date;
        state.dayItems = sortItems(dayItems(date));
        state.dayTotal = state.dayItems.length;
        state.dayHasMore = false;
        RL.showMessage("#dailyState", "当前后端未提供按日分页，已使用日期索引显示论文。", "info");
      } else {
        state.dayLoadedDate = date;
        state.dayItems = [];
        state.dayTotal = 0;
        RL.showMessage("#dailyPaperError", error.message, "error");
      }
    } finally {
      if (generation !== state.dayGeneration || state.selectedDate !== date) return;
      state.dayLoading = false;
      renderPapers(date);
    }
  }

  async function loadReportForDate(date) {
    if (!date || state.reportChecked.has(date) || state.reportEndpointAvailable === false) return;
    if (
      state.reports.has(date)
      && reportHasContent(state.reports.get(date))
      && reportHasSourceLocations(state.reports.get(date))
    ) return;
    state.reportChecked.add(date);
    state.loadingReport = true;
    if (state.selectedDate === date) renderReport(date);
    try {
      const data = await RL.api(`${REPORT_ENDPOINT}/${encodeURIComponent(date)}?include_papers=false`);
      const reports = reportsFrom(data, date);
      const report = reports.get(date) || reports.values().next().value;
      state.reportEndpointAvailable = true;
      if (report) {
        state.reports.set(date, report);
        renderCalendar();
      }
    } catch (error) {
      const missingReport = error && error.status === 404
        && error.details && error.details.code === "daily_report_not_found";
      if (missingReport) {
        return;
      }
      if (reportEndpointUnsupported(error)) {
        state.reportEndpointAvailable = false;
      } else if (state.selectedDate === date) {
        state.reportError = error.message;
      }
    } finally {
      state.loadingReport = false;
      if (state.selectedDate === date) renderReport(date);
    }
  }

  async function loadCalendarIndex() {
    const generation = state.loadGeneration + 1;
    state.loadGeneration = generation;
    state.loading = true;
    state.calendarItems = [];
    state.calendarTotal = 0;
    state.reports = new Map();
    state.reportChecked = new Set();
    state.reportEndpointAvailable = null;
    state.dayApiAvailable = null;
    state.dayGeneration += 1;
    state.dayLoadedDate = "";
    state.dayItems = [];
    state.dayTotal = 0;
    state.dayHasMore = false;
    state.dayLoading = false;
    RL.$("#calendarLoading").hidden = false;
    RL.showMessage("#calendarError", "", "error");
    RL.showMessage("#calendarState", "正在读取论文日期索引...", "info");
    renderCalendar();
    renderDaily();
    try {
      let page = 1;
      let hasMore = true;
      let total = 0;
      const allItems = [];
      const allReports = new Map();
      while (hasMore) {
        const data = await RL.getPapers({
          view: "all",
          sort: state.sort,
          days: state.calendarRange,
          q: "",
          mode: "hybrid",
          page,
          page_size: 100,
        });
        if (generation !== state.loadGeneration) return;
        allItems.push(...itemsFrom(data));
        reportsFrom(data).forEach((value, key) => allReports.set(key, value));
        total = Number(data.total || total || allItems.length);
        hasMore = Boolean(data.has_more);
        page += 1;
      }
      try {
        const envelope = await RL.renderData("daily");
        const generated = renderPayload(envelope);
        if (generated) {
          const generatedItems = itemsFrom(generated);
          const hasGeneratedItems = generatedItems.length > 0
            || ["items", "papers", "calendar_items", "daily_papers"].some((key) => Array.isArray(generated[key]))
            || Array.isArray(generated.groups)
            || Boolean(generated.calendar);
          if (hasGeneratedItems) {
            allItems.splice(0, allItems.length, ...generatedItems);
            total = Number(generated.total || generated.paper_count || generatedItems.length);
          }
          reportsFrom(generated).forEach((value, key) => allReports.set(key, value));
        }
      } catch (error) {
        RL.showMessage("#calendarState", `生成页面数据暂时不可用，已回退到 API：${error.message}`, "info");
      }
      state.calendarItems = uniqueItems(allItems);
      state.calendarTotal = total || state.calendarItems.length;
      state.reports = allReports;
      state.loading = false;
      RL.$("#calendarLoading").hidden = true;
      RL.showMessage("#calendarState", "", "info");
      RL.$("#calendarMeta").textContent = `${state.calendarTotal} 篇论文 · 日期索引已更新`;
      renderCalendar();
      renderDaily();
      loadDayForDate(state.selectedDate);
      loadReportIndex(generation);
      loadReportForDate(state.selectedDate);
    } catch (error) {
      if (generation !== state.loadGeneration) return;
      state.loading = false;
      state.calendarItems = [];
      state.calendarTotal = 0;
      state.reports = new Map();
      RL.$("#calendarLoading").hidden = true;
      RL.$("#calendarMeta").textContent = "读取失败";
      renderCalendar();
      renderDaily();
      RL.showMessage("#calendarState", "日期索引暂时无法更新，页面不会展示过期的论文列表。", "info");
      RL.showMessage("#calendarError", error.message, "error");
    }
  }

  function selectDate(date, moveMonth) {
    if (!date || date === "unknown") return;
    if (state.selectedDate !== date) {
      state.reportOpenSections = new Map();
      state.dailyChat.selectedText = "";
      state.dailyChat.selectedSegments = [];
      state.dailyChat.pendingSelection = null;
      state.dailyChat.streamingAnswer = "";
      hideDailySelection(false);
    }
    state.selectedDate = date;
    state.dayPage = 1;
    if (moveMonth !== false) {
      const parsed = dateFromKey(date);
      if (parsed) state.displayMonth = new Date(parsed.getFullYear(), parsed.getMonth(), 1);
    }
    renderCalendar();
    renderDaily();
    if (!state.loading) loadDayForDate(date);
    loadReportForDate(date);
  }

  function shiftMonth(delta) {
    const next = new Date(state.displayMonth.getFullYear(), state.displayMonth.getMonth() + delta, 1);
    state.displayMonth = next;
    selectDate(RL.dayKey(next), false);
  }

  function bind() {
    state.calendarOpen = !storedBoolean(CALENDAR_STORAGE_KEY, false);
    RL.initShell("inbox");
    RL.bindEventButtons(RL.$("#dailyReportContent"), {
      onRecorded: (paperId, eventType, active) => {
        [state.dayItems, state.calendarItems].forEach((items) => {
          (Array.isArray(items) ? items : []).forEach((paper) => {
            if (String(paper && paper.paper_id || "") !== String(paperId)) return;
            const flags = paper.flags && typeof paper.flags === "object" ? paper.flags : {};
            flags[eventType] = Boolean(active);
            if (eventType === "saved" || eventType === "starred") {
              flags.marked = Boolean(
                flags.saved
                || flags.starred
                || (Array.isArray(paper.marks) && paper.marks.length),
              );
              paper.marked = flags.marked;
            }
            paper.flags = flags;
          });
        });
      },
    });
    renderWeekdays();
    renderCalendar();
    renderDaily();

    RL.$("#calendarGrid").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-date]");
      if (button) selectDate(button.dataset.date);
    });
    RL.$("#calendarToggle").addEventListener("click", (event) => {
      event.preventDefault();
      state.calendarOpen = !state.calendarOpen;
      persistBoolean(CALENDAR_STORAGE_KEY, !state.calendarOpen);
      renderCalendar();
    });
    RL.$("#calendarPrev").addEventListener("click", () => shiftMonth(-1));
    RL.$("#calendarNext").addEventListener("click", () => shiftMonth(1));
    RL.$("#calendarToday").addEventListener("click", () => {
      const today = new Date();
      state.displayMonth = new Date(today.getFullYear(), today.getMonth(), 1);
      selectDate(RL.dayKey(today));
    });
    RL.$("#dailyReportSection").addEventListener("toggle", (event) => {
      state.reportOpen = event.target.open;
    });
    RL.$("#dailyReportContent").addEventListener("click", (event) => {
      const preferenceButton = event.target.closest(".report-preference-trigger");
      if (preferenceButton) {
        event.preventDefault();
        event.stopPropagation();
        const action = preferenceButton.dataset.reportAction;
        const paperId = preferenceButton.dataset.reportPaperId || "";
        if (action === "deprioritized" && paperId) {
          openDeprioritizeDialog(
            preferenceButton.dataset.reportSection,
            paperId,
            preferenceButton,
          );
          return;
        }
        recordReportPreference(
          action,
          preferenceButton.dataset.reportSection,
          paperId,
        );
        return;
      }
      const expandButton = event.target.closest(".report-expand-all");
      if (expandButton) {
        event.preventDefault();
        event.stopPropagation();
        const open = expandButton.dataset.open === "true";
        RL.$$("details.report-block", RL.$("#dailyReportContent")).forEach((detail) => {
          const key = detail.dataset.reportSection;
          state.reportOpenSections.set(key, open);
          detail.open = open;
        });
        return;
      }
      const summary = event.target.closest("summary");
      if (summary && summary.parentElement && summary.parentElement.matches("details.report-block")) {
        const detail = summary.parentElement;
        window.setTimeout(() => {
          state.reportOpenSections.set(detail.dataset.reportSection, detail.open);
        }, 0);
      }
    });
    RL.$("#deprioritizeForm").addEventListener("submit", submitDeprioritizeReason);
    RL.$("#deprioritizeCancel").addEventListener("click", () => closeDeprioritizeDialog(true));
    RL.$("#deprioritizeClose").addEventListener("click", () => closeDeprioritizeDialog(true));
    RL.$("#deprioritizeDialog").addEventListener("cancel", (event) => {
      event.preventDefault();
      closeDeprioritizeDialog(true);
    });
    RL.$("#deprioritizeDialog").addEventListener("click", (event) => {
      if (event.target === event.currentTarget) closeDeprioritizeDialog(true);
    });
    RL.$("#dailyChatForm").addEventListener("submit", submitDailyChat);
    RL.$("#dailyChatClear").addEventListener("click", clearDailyChat);
    RL.$("#dailyChatToggle").addEventListener("click", () => setDailyChatOpen(!state.dailyChat.open));
    RL.$("#dailyChatClose").addEventListener("click", () => setDailyChatOpen(false));
    RL.$("#dailyChatSelectionContext").addEventListener("click", (event) => {
      const clear = event.target.closest(".daily-selection-clear");
      if (clear) {
        state.dailyChat.selectedSegments = [];
        state.dailyChat.selectedText = "";
        renderDailyChat(state.selectedDate);
        return;
      }
      const remove = event.target.closest(".daily-selection-remove");
      if (!remove) return;
      const index = Number(remove.dataset.selectionIndex);
      if (!Number.isInteger(index)) return;
      state.dailyChat.selectedSegments.splice(index, 1);
      state.dailyChat.selectedText = dailySelectionText(state.dailyChat.selectedSegments);
      renderDailyChat(state.selectedDate);
    });
    RL.$("#dailySelectionAdd").addEventListener("click", () => {
      if (addPendingDailySelection()) renderDailyChat(state.selectedDate);
    });
    RL.$("#dailySelectionAsk").addEventListener("click", askAboutDailySelection);
    RL.$("#dailyChatResizeHandle").addEventListener("pointerdown", beginDailyChatResize);
    document.addEventListener("pointermove", updateDailyChatResize);
    document.addEventListener("pointerup", finishDailyChatResize);
    document.addEventListener("pointercancel", finishDailyChatResize);
    window.addEventListener("resize", () => {
      applyDailyChatSize();
      if (state.dailyChat.size) persistDailyChatSize(state.dailyChat.size);
    });
    RL.$("#dailyReportContent").addEventListener("mouseup", () => window.setTimeout(syncDailySelection, 0));
    RL.$("#dailyReportContent").addEventListener("touchend", () => window.setTimeout(syncDailySelection, 0));
    document.addEventListener("selectionchange", syncDailySelection);
    document.addEventListener("pointerdown", (event) => {
      if (event.target.closest("#dailySelectionPopover")) return;
      hideDailySelection(true);
    });
    RL.$("#inboxDays").addEventListener("change", (event) => {
      state.calendarRange = event.target.value;
      loadCalendarIndex();
    });
    RL.$("#inboxFetchNow").addEventListener("click", triggerWorker);
    RL.$("#inboxReload").addEventListener("click", loadCalendarIndex);
    window.addEventListener("library:refresh", loadCalendarIndex);
    loadReportPreferences();
    loadWorkerStatus(false);
    loadCalendarIndex();
  }

  bind();
}());
