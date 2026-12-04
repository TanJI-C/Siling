(function () {
  "use strict";

  const RL = window.RL;
  if (!RL) return;

  const state = {
    query: "",
    mode: "hybrid",
    days: "all",
    page: 1,
    pageSize: 20,
    total: 0,
    hasMore: false,
    papers: [],
    discussionIds: new Set(),
  };
  const pageSizes = [20, 30, 50];

  const descriptions = {
    keyword: "关键词模式直接检索解析后的 Markdown 全文；如果只返回摘要或元数据，页面会在结果状态中说明。",
    semantic: "语义模式依赖语义索引；服务不可用时不会静默退回成看似成功的关键词结果。",
    hybrid: "混合模式会把关键词和语义结果合并排序，并显示可用的命中信号。",
  };

  function setMode() {
    RL.$$("#searchMode .segment-button").forEach((button) => {
      const active = button.dataset.mode === state.mode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    RL.$("#modeDescription").textContent = descriptions[state.mode];
  }

  function addButton(paper) {
    const id = paper.paper_id;
    const active = state.discussionIds.has(id);
    return `<button class="selection-toggle ${active ? "active" : ""}" type="button" data-add-discussion="${RL.escapeHtml(id)}" aria-pressed="${String(active)}">${active ? "✓ 已加入" : "+ 加入讨论"}</button>`;
  }

  function renderResult(paper) {
    const signals = Array.isArray(paper.signals) ? paper.signals : [];
    const signalMarkup = signals.length
      ? `<div class="search-signals">${signals.map((signal) => `<span class="tag">${RL.escapeHtml(signal)}</span>`).join("")}</div>`
      : "";
    return `<div class="search-result-row"><div class="search-result-control">${addButton(paper)}</div><div>${RL.paperCard(paper, { showStatus: true, showScore: true })}${signalMarkup}</div></div>`;
  }

  function render(data) {
    state.papers = Array.isArray(data.items) ? data.items : [];
    state.total = Number(data.total || state.papers.length);
    state.hasMore = Boolean(data.has_more);
    RL.$("#searchResults").innerHTML = state.papers.map(renderResult).join("");
    RL.$("#searchEmpty").hidden = state.papers.length > 0 || Boolean(state.query && data.retrieval === "error");
    RL.$("#searchPage").textContent = `第 ${state.page} 页`;
    RL.$("#searchPrevious").disabled = state.page <= 1;
    RL.$("#searchNext").disabled = !state.hasMore;
    const label = state.query ? `${state.total} 个结果` : `${state.total} 篇论文`;
    const retrieval = data.retrieval ? ` · ${data.retrieval}` : "";
    RL.$("#searchMeta").textContent = `${label} · ${state.mode}${retrieval}`;
    updateDiscussionMeta();
  }

  function updateDiscussionMeta() {
    const count = state.discussionIds.size;
    RL.$("#discussionSelection").textContent = count ? `已加入 ${count} 篇论文` : "还没有加入论文";
  }

  async function load() {
    RL.$("#searchResults").setAttribute("aria-busy", "true");
    RL.showMessage("#searchError", "", "error");
    RL.showMessage("#searchState", "正在检索 Markdown 全文及可用索引...", "info");
    try {
      const data = await RL.getPapers({
        view: "all",
        // The API keeps the search service's relevance order when this is
        // omitted; use an empty value instead of inventing a metadata sort.
        sort: "",
        group_by: "",
        days: state.days,
        q: state.query,
        mode: state.mode,
        page: state.page,
        page_size: state.pageSize,
      });
      render(data);
      const fallback = data.retrieval && data.retrieval.includes("fallback");
      RL.showMessage(
        "#searchState",
        fallback ? "全文检索服务不可用，当前结果只来自论文元数据；请先处理 PDF 后再查正文。" : "",
        "info",
      );
    } catch (error) {
      render({ items: [], total: 0, has_more: false, retrieval: "error" });
      RL.showMessage("#searchState", "检索失败，页面没有把错误当成空结果。请检查服务状态或索引服务。", "info");
      RL.showMessage("#searchError", error.message, "error");
    } finally {
      RL.$("#searchResults").setAttribute("aria-busy", "false");
    }
  }

  async function runDiscussion() {
    const prompt = RL.$("#discussionPrompt").value.trim();
    const paperIds = Array.from(state.discussionIds);
    if (!paperIds.length || !prompt) {
      RL.showMessage("#discussionError", "请至少加入一篇论文并填写讨论问题。", "error");
      return;
    }
    const button = RL.$("#discussionButton");
    RL.setBusy(button, true, "讨论中");
    RL.showMessage("#discussionError", "", "error");
    try {
      const result = await RL.api("/api/analysis", RL.jsonOptions("POST", {
        paper_ids: paperIds,
        kind: RL.$("#discussionKind").value,
        query: prompt,
      }));
      RL.renderModelResult(RL.$("#discussionOutput"), result);
    } catch (error) {
      RL.showMessage("#discussionError", error.message, "error");
    } finally {
      RL.setBusy(button, false);
    }
  }

  function bind() {
    RL.initShell("search");
    RL.bindEventButtons(RL.$("#searchResults"));
    const params = new URLSearchParams(window.location.search);
    state.query = params.get("q") || "";
    state.mode = ["keyword", "semantic", "hybrid"].includes(params.get("mode")) ? params.get("mode") : "hybrid";
    const pageSize = Number(params.get("page_size"));
    if (pageSizes.includes(pageSize)) state.pageSize = pageSize;
    RL.$("#searchInput").value = state.query;
    RL.$("#searchPageSize").value = String(state.pageSize);
    setMode();

    RL.$("#searchForm").addEventListener("submit", (event) => {
      event.preventDefault();
      state.query = RL.$("#searchInput").value.trim();
      state.page = 1;
      load();
    });
    RL.$$("#searchMode .segment-button").forEach((button) => button.addEventListener("click", () => {
      state.mode = button.dataset.mode;
      state.page = 1;
      setMode();
      if (state.query) load();
    }));
    RL.$("#searchDays").addEventListener("change", (event) => {
      state.days = event.target.value;
      state.page = 1;
      load();
    });
    RL.$("#searchPageSize").addEventListener("change", (event) => {
      const value = Number(event.target.value);
      if (!pageSizes.includes(value)) return;
      state.pageSize = value;
      state.page = 1;
      load();
    });
    RL.$("#searchPrevious").addEventListener("click", () => {
      if (state.page > 1) {
        state.page -= 1;
        load();
      }
    });
    RL.$("#searchNext").addEventListener("click", () => {
      if (state.hasMore) {
        state.page += 1;
        load();
      }
    });
    RL.$("#searchResults").addEventListener("click", (event) => {
      const button = event.target.closest("[data-add-discussion]");
      if (!button) return;
      const id = button.dataset.addDiscussion;
      if (state.discussionIds.has(id)) state.discussionIds.delete(id);
      else state.discussionIds.add(id);
      button.classList.toggle("active", state.discussionIds.has(id));
      button.setAttribute("aria-pressed", String(state.discussionIds.has(id)));
      button.textContent = state.discussionIds.has(id) ? "✓ 已加入" : "+ 加入讨论";
      updateDiscussionMeta();
    });
    RL.$("#clearDiscussion").addEventListener("click", () => {
      state.discussionIds.clear();
      render({ items: state.papers, total: state.total, has_more: state.hasMore, retrieval: "service" });
    });
    RL.$("#discussionButton").addEventListener("click", runDiscussion);
    window.addEventListener("library:refresh", load);
    load();
  }

  bind();
}());
