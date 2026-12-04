(function () {
  "use strict";

  const RL = window.RL;
  if (!RL) return;

  const labels = {
    all: "全部论文",
    saved: "收藏论文",
    starred: "重点论文",
    downloaded: "已下载论文",
    processed: "已处理论文",
  };
  const pageSizes = [20, 30, 50];
  const collapseStorageKey = "research-library:collapsed-groups";
  const validSorts = ["recent", "published", "title", "domain"];
  const validDays = ["all", "30", "90", "365"];
  const state = {
    view: "all",
    groupBy: "domain",
    sort: "recent",
    days: "all",
    page: 1,
    pageSize: 20,
    filters: {
      marked: "all",
      tags: "",
      keywords: "",
      domain: "",
      methods: "",
      marks: "",
      insights: "",
    },
    items: [],
    total: 0,
    hasMore: false,
    requestToken: 0,
    collapsedGroups: {
      domain: {},
      tag: {},
    },
  };

  function readUrlState() {
    const params = new URLSearchParams(window.location.search);
    if (labels[params.get("view")]) state.view = params.get("view");
    if (["domain", "tag"].includes(params.get("group_by"))) {
      state.groupBy = params.get("group_by");
    }
    if (validSorts.includes(params.get("sort"))) state.sort = params.get("sort");
    if (validDays.includes(params.get("days"))) state.days = params.get("days");

    const pageSize = Number(params.get("page_size"));
    if (pageSizes.includes(pageSize)) state.pageSize = pageSize;
    const page = Number(params.get("page"));
    if (Number.isInteger(page) && page > 0) state.page = page;

    state.filters.marked = ["all", "true", "false"].includes(params.get("marked"))
      ? params.get("marked")
      : "all";
    state.filters.tags = (params.get("tags") || params.get("tag") || params.get("label") || "").trim();
    state.filters.keywords = (params.get("keywords") || params.get("keyword") || params.get("q") || "").trim();
    state.filters.domain = (params.get("domain") || "").trim();
    state.filters.methods = (params.get("methods") || params.get("method") || "").trim();
    state.filters.marks = (params.get("marks") || params.get("mark") || "").trim();
    state.filters.insights = (
      params.get("insights")
      || params.get("insight")
      || params.get("ideas")
      || params.get("findings")
      || ""
    ).trim();
  }

  function updateUrl() {
    const params = new URLSearchParams();
    if (state.view !== "all") params.set("view", state.view);
    if (state.groupBy !== "domain") params.set("group_by", state.groupBy);
    if (state.sort !== "recent") params.set("sort", state.sort);
    if (state.days !== "all") params.set("days", state.days);
    if (state.page > 1) params.set("page", String(state.page));
    if (state.pageSize !== pageSizes[0]) params.set("page_size", String(state.pageSize));
    Object.entries(state.filters).forEach(([key, value]) => {
      if (value && value !== "all") params.set(key, value);
    });
    const query = params.toString();
    const nextUrl = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
    window.history.replaceState(window.history.state, "", nextUrl);
  }

  function updateControls() {
    RL.$$("#libraryView .segment-button").forEach((button) => {
      const active = button.dataset.view === state.view;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    RL.$$("#libraryGroupBy .segment-button").forEach((button) => {
      const active = button.dataset.groupBy === state.groupBy;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    RL.$("#librarySort").value = state.sort;
    RL.$("#libraryDays").value = state.days;
    RL.$("#libraryPageSize").value = String(state.pageSize);
    RL.$("#libraryMarked").value = state.filters.marked;
    RL.$("#libraryTags").value = state.filters.tags;
    RL.$("#libraryKeywords").value = state.filters.keywords;
    RL.$("#libraryDomain").value = state.filters.domain;
    RL.$("#libraryMethods").value = state.filters.methods;
    RL.$("#libraryMarks").value = state.filters.marks;
    RL.$("#libraryInsights").value = state.filters.insights;
    RL.$("#libraryHeading").textContent = labels[state.view] || labels.all;
  }

  function requestParams(page, pageSize) {
    return {
      view: state.view,
      sort: state.sort,
      group_by: state.groupBy,
      days: state.days,
      q: state.filters.keywords,
      marked: state.filters.marked === "all" ? "" : state.filters.marked,
      tags: state.filters.tags,
      keywords: state.filters.keywords,
      domain: state.filters.domain,
      methods: state.filters.methods,
      marks: state.filters.marks,
      insights: state.filters.insights,
      mode: "keyword",
      page,
      page_size: pageSize,
    };
  }

  function groupItems(items) {
    const groups = new Map();
    items.forEach((paper) => {
      const rawTags = RL.paperTags(paper);
      const values = state.groupBy === "tag"
        ? (rawTags.length ? rawTags : ["uncategorized"])
        : [paper.domain || rawTags[0] || paper.venue || paper.source || "uncategorized"];
      Array.from(new Set(values.map((value) => String(value).trim()).filter(Boolean))).forEach((key) => {
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(paper);
      });
    });
    return Array.from(groups.entries()).map(([key, groupItems]) => ({
      key,
      label: key === "uncategorized" ? "未分类" : key,
      items: groupItems,
    }));
  }

  function collapseGroups() {
    return state.collapsedGroups[state.groupBy];
  }

  function persistCollapseState() {
    try {
      window.sessionStorage.setItem(collapseStorageKey, JSON.stringify(state.collapsedGroups));
    } catch (_error) {
      // Storage can be disabled in private or embedded browser contexts.
    }
  }

  function restoreCollapseState() {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(collapseStorageKey) || "{}");
      ["domain", "tag"].forEach((groupBy) => {
        if (!saved[groupBy] || typeof saved[groupBy] !== "object") return;
        state.collapsedGroups[groupBy] = Object.keys(saved[groupBy]).reduce((result, key) => {
          if (saved[groupBy][key] === true) result[key] = true;
          return result;
        }, {});
      });
    } catch (_error) {
      // Storage can be disabled or contain invalid data from an older version.
    }
  }

  function bindGroupToggles() {
    RL.$$("#libraryGroups .library-group").forEach((group) => {
      group.addEventListener("toggle", () => {
        collapseGroups()[group.dataset.groupKey] = !group.open;
        const caret = group.querySelector("[data-group-caret]");
        if (caret) caret.textContent = group.open ? "▾" : "▸";
        persistCollapseState();
      });
    });
  }

  function renderPagination() {
    const pageCount = Math.max(1, Math.ceil(state.total / state.pageSize));
    const currentPage = Math.min(state.page, pageCount);
    const start = state.total ? (currentPage - 1) * state.pageSize + 1 : 0;
    const end = state.total ? Math.min(state.total, currentPage * state.pageSize) : 0;
    RL.$("#libraryPaginationTotal").textContent = state.total
      ? `共 ${state.total} 篇 · 当前 ${start}-${end}`
      : "共 0 篇";
    RL.$("#libraryPage").textContent = `第 ${currentPage} / ${pageCount} 页`;
    RL.$("#libraryPrevious").disabled = currentPage <= 1;
    RL.$("#libraryNext").disabled = currentPage >= pageCount || !state.hasMore;
  }

  function render(items) {
    const groups = groupItems(items);
    const container = RL.$("#libraryGroups");
    container.innerHTML = groups.map((group, index) => {
      const collapsed = collapseGroups()[group.key] === true;
      const bodyId = `library-group-body-${index}`;
      return `<details class="library-group" data-group-key="${RL.escapeHtml(group.key)}"${collapsed ? "" : " open"}>
        <summary class="library-group-heading" aria-controls="${bodyId}">
          <h2><span data-group-caret aria-hidden="true">${collapsed ? "▸" : "▾"}</span> ${RL.escapeHtml(group.label)}</h2><span>${group.items.length} 篇</span>
        </summary>
        <div id="${bodyId}" class="library-group-content"><div class="paper-list">${group.items.map((paper) => RL.paperCard(paper, { showStatus: true })).join("")}</div></div>
      </details>`;
    }).join("");
    RL.$("#libraryEmpty").hidden = items.length > 0;
    const grouping = state.groupBy === "tag" ? "按标签" : "按领域";
    RL.$("#libraryMeta").textContent = state.total
      ? `${state.total} 篇 · ${grouping} · 当前页 ${items.length} 篇`
      : `${grouping} · 暂无论文`;
    renderPagination();
    bindGroupToggles();
  }

  function responseTotal(data, fallback) {
    const total = Number(data && data.total);
    return Number.isFinite(total) && total >= 0 ? total : fallback;
  }

  function renderPayload(envelope) {
    if (!envelope || typeof envelope !== "object") return null;
    if (envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)) {
      return envelope.data;
    }
    return envelope;
  }

  function renderItems(data) {
    if (!data || typeof data !== "object") return [];
    if (Array.isArray(data.items)) return data.items;
    if (Array.isArray(data.papers)) return data.papers;
    if (Array.isArray(data.groups)) {
      return data.groups.flatMap((group) => Array.isArray(group.items) ? group.items : []);
    }
    return [];
  }

  async function load() {
    const token = state.requestToken + 1;
    state.requestToken = token;
    RL.$("#libraryLoading").hidden = false;
    RL.showMessage("#libraryError", "", "error");
    RL.showMessage("#libraryState", "正在读取文献库...", "info");
    try {
      const data = await RL.getPapers(requestParams(state.page, state.pageSize));
      if (token !== state.requestToken || !data) return;

      let sourceItems = Array.isArray(data.items) ? data.items : [];
      let total = responseTotal(data, sourceItems.length);
      let hasMore = Boolean(data.has_more);
      const canUseGenerated = state.page === 1
        && state.view === "all"
        && state.groupBy === "domain"
        && state.sort === "recent"
        && state.days === "all"
        && !Object.values(state.filters).some((value) => value && value !== "all");
      if (canUseGenerated) {
        try {
          const generated = renderPayload(await RL.renderData("library"));
          const generatedItems = renderItems(generated);
          if (generated && (generatedItems.length || Array.isArray(generated.items) || Array.isArray(generated.groups))) {
            sourceItems = generatedItems;
            total = responseTotal(generated, sourceItems.length);
            hasMore = Boolean(generated.has_more);
          }
        } catch (error) {
          RL.showMessage("#libraryState", `生成页面数据暂时不可用，已回退到 API：${error.message}`, "info");
        }
      }
      state.total = total;
      state.hasMore = hasMore;
      const pageCount = Math.max(1, Math.ceil(state.total / state.pageSize));
      if (state.page > pageCount && state.page > 1) {
        state.page = pageCount;
        updateUrl();
        load();
        return;
      }
      state.items = sourceItems;
      render(state.items);
      updateUrl();
      const source = data.source || data;
      const fallback = source.retrieval && source.retrieval.includes("fallback");
      RL.showMessage(
        "#libraryState",
        fallback ? "关键词检索服务不可用，当前按论文元数据筛选；处理 PDF 后可获得更多正文命中。" : "",
        "info",
      );
    } catch (error) {
      if (token !== state.requestToken) return;
      state.items = [];
      state.total = 0;
      state.hasMore = false;
      render([]);
      RL.showMessage("#libraryState", "文献库暂时无法更新，没有展示过期缓存。", "info");
      RL.showMessage("#libraryError", error.message, "error");
      RL.$("#libraryMeta").textContent = "读取失败";
    } finally {
      if (token === state.requestToken) RL.$("#libraryLoading").hidden = true;
    }
  }

  function changePage(page) {
    const pageCount = Math.max(1, Math.ceil(state.total / state.pageSize));
    state.page = Math.max(1, Math.min(page, pageCount));
    updateUrl();
    load();
  }

  function resetPageAndLoad() {
    state.page = 1;
    updateUrl();
    load();
  }

  function bind() {
    RL.initShell("library");
    RL.bindEventButtons(RL.$("#libraryGroups"), { onRecorded: () => load() });
    restoreCollapseState();
    readUrlState();
    updateControls();

    RL.$$("#libraryView .segment-button").forEach((button) => button.addEventListener("click", () => {
      state.view = button.dataset.view;
      updateControls();
      resetPageAndLoad();
    }));
    RL.$$("#libraryGroupBy .segment-button").forEach((button) => button.addEventListener("click", () => {
      state.groupBy = button.dataset.groupBy;
      updateControls();
      resetPageAndLoad();
    }));
    RL.$("#librarySort").addEventListener("change", (event) => {
      state.sort = event.target.value;
      resetPageAndLoad();
    });
    RL.$("#libraryDays").addEventListener("change", (event) => {
      state.days = event.target.value;
      resetPageAndLoad();
    });
    RL.$("#libraryPageSize").addEventListener("change", (event) => {
      const value = Number(event.target.value);
      if (!pageSizes.includes(value)) return;
      state.pageSize = value;
      resetPageAndLoad();
    });
    RL.$("#libraryFilterForm").addEventListener("submit", (event) => {
      event.preventDefault();
      state.filters.marked = RL.$("#libraryMarked").value;
      state.filters.tags = RL.$("#libraryTags").value.trim();
      state.filters.keywords = RL.$("#libraryKeywords").value.trim();
      state.filters.domain = RL.$("#libraryDomain").value.trim();
      state.filters.methods = RL.$("#libraryMethods").value.trim();
      state.filters.marks = RL.$("#libraryMarks").value.trim();
      state.filters.insights = RL.$("#libraryInsights").value.trim();
      resetPageAndLoad();
    });
    RL.$("#libraryClearFilters").addEventListener("click", () => {
      state.filters = {
        marked: "all",
        tags: "",
        keywords: "",
        domain: "",
        methods: "",
        marks: "",
        insights: "",
      };
      updateControls();
      resetPageAndLoad();
    });
    RL.$("#libraryPrevious").addEventListener("click", () => {
      if (state.page > 1) changePage(state.page - 1);
    });
    RL.$("#libraryNext").addEventListener("click", () => {
      if (state.hasMore) changePage(state.page + 1);
    });
    RL.$("#libraryReload").addEventListener("click", load);
    window.addEventListener("library:refresh", load);
    load();
  }

  bind();
}());
