# Siling

This directory contains a local paper corpus and the backend for a continuously
evolving research assistant.

## DeepSeek Harness

The DeepSeek Harness source is pinned as a Git submodule under
`vendor/deepseek-harness/`. To check out the pinned version after cloning Siling,
run this command from the repository root:

```bash
git submodule update --init --recursive
```

## Current status

- `apps/desktop-macos/` contains the native macOS desktop app (`Siling.app`, `SilingCore` / `SilingApp`).
- `apps/workspace/` contains the Unified Agent Workspace, Library, Personal Manager, Mail UI, and Cordis hubs (`agent-hub/`, `agent-plugins/`, `agent-chat-window/`, `mail-hub/`, `paper-index/`, `workspace/{shell,agents,library,notes,capture,personal,mail}/`).
- `apps/browser-extension/` contains the Chrome MV3 ChatGPT companion extension.
- `services/library-api/` contains the Python backend (`backend/`) and test suite (`tests/`).
- `vendor/deepseek-harness/` contains the pinned upstream DeepSeek Harness Git submodule.
- `assets/brand/` contains shared Siling Gestalt brand logos and icon assets.
- `scripts/` contains maintenance, inventory, offload, launch, and migration scripts.
- `docs/` describes the directory, architecture, and backend/workspace contracts.
- `skills/` contains the repository-local agent skill packages.
- `Data/` (gitignored, resolved via `SILING_HOME`, defaulting to `<repo>/Data` with automatic fallback to legacy root layout prior to migration) stores personal `papers/`, `具身学习日志/`, `普通笔记/`, and `data/{catalog,processed,runtime,user,output,tmp}/`.

辅助材料的外置盘归档使用 `python3 scripts/offload_storage.py` 预览、
加 `--apply` 执行；仅迁移满足时间和大小条件的临时材料及 Codex 历史输出，
原路径保留符号链接。配置、恢复和定时运行见 [外置盘归档](docs/STORAGE_OFFLOAD.md)。

## Quick start

日常使用以 **Codex 为主**：Codex 定时调用后台准备论文，直接阅读本地原文并生成日报，
在 Codex 里查看、追问和记录偏好。无需启动前端。完整操作见
[Codex 每日阅读流程](docs/CODEX_WORKFLOW.md)。后台准备使用
`PYTHONPATH=services/library-api python3 -m backend.cli worker --once --prepare-only`；下面的 Web 和
后端模型分析命令保留为旧入口。

研究笔记也以 **Codex 聊天为输入入口**：使用 `$research-notes`，或直接说“把刚才的讨论
记成笔记”“补充到上次那篇”“找一下之前的想法”。技能负责分类、整理、保存和简短回执，
无需启动网页。支持知识点、研究想法、讨论、论文笔记与主题综述，保留来源和历史版本。
操作说明与技能源文件位于 [skills/research-notes/SKILL.md](skills/research-notes/SKILL.md)
与 [operations.md](skills/research-notes/references/operations.md)。后端入口为 `python3 -m backend.cli notes --help`。

Run commands from the repository root. The Python backend lives under
`services/library-api/`, so set its import path once in the shell:

```bash
export PYTHONPATH=services/library-api
```

Initialize the local state database:

```bash
python3 -m backend.cli init-db
```

Add a paper record:

```bash
python3 -m backend.cli ingest \
  --id demo-paper \
  --title "Learned Query Optimization" \
  --abstract "A paper about query optimization and robust cost models." \
  --tags "query optimization, learned cost model"
```

Seed the backend with the existing local PDF corpus:

```bash
python3 scripts/seed_local_corpus.py
```

Record feedback and generate recommendations:

```bash
python3 -m backend.cli feedback --paper-id demo-paper --event liked
python3 -m backend.cli recommend --limit 10
```

If `SILING_LLM_API_KEY` and `SILING_LLM_MODEL` are configured, explicit
feedback also produces auditable memory proposals. The model never writes a
profile directly: proposals are validated, stored, and either reviewed or
auto-accepted after repeated support.

Inspect and review memory:

```bash
python3 -m backend.cli memory pending
python3 -m backend.cli memory list
python3 -m backend.cli memory search --query "query optimization"
python3 -m backend.cli memory accept --proposal-id <proposal-id>
python3 -m backend.cli memory reject --proposal-id <proposal-id> --reason "not stable"
python3 -m backend.cli memory consolidate
python3 -m backend.cli memory history --memory-id <memory-id>
```

The optional OpenAI-compatible client uses these variables:

They can be filled in the project-root `.env` file. The file is loaded at
startup and is ignored by Git; an existing process environment value takes
precedence.

```text
SILING_LLM_API_KEY
SILING_LLM_MODEL
SILING_LLM_BASE_URL       # defaults to https://api.openai.com/v1
SILING_LLM_TIMEOUT        # seconds, defaults to 60
SILING_LLM_MODEL_EFFORT   # optional reasoning_effort value, e.g. max
SILING_LLM_MAX_RETRIES    # transient TLS/5xx retries, defaults to 2
SILING_LLM_RETRY_BACKOFF   # initial retry delay in seconds, defaults to 0.75
SILING_MEMORY_MIN_SUPPORT # defaults to 2 independent feedback events
SILING_MEMORY_AUTO_ACCEPT_CONFIDENCE # defaults to 0.85
```

When `SILING_LLM_MODEL_EFFORT` is set, the OpenAI-compatible client sends it
as `reasoning_effort`. The client retries without optional provider-specific
fields when a compatible endpoint rejects JSON mode, effort, or temperature.

`scripts/llm_request.py` is standalone and imports only Python's standard
library, so it can be copied to another project. Test one model request
without touching the library database:

```bash
python3 scripts/llm_request.py
python3 scripts/llm_request.py --prompt "请用中文回答：现在的模型连接是否正常？"
python3 scripts/llm_request.py --stream
```

Mem0 and Graphiti are optional mirrors, never the local source of truth. They
are enabled explicitly with `SILING_MEM0_ENABLED=true` or
`SILING_GRAPHITI_ENABLED=true` and require their respective packages and
credentials.

The document parser remains the local default unless explicitly selected.
MinerU can be used through the hosted v4 API or a local MinerU HTTP server. The
adapter downloads the returned Markdown/assets, derives page-aware sections and
chunks, and keeps the existing parser as a failure-safe fallback only when a
paper is explicitly reprocessed with that parser.

```text
SILING_DOCUMENT_PARSER=default  # set to mineru to enable MinerU
MINERU_BACKEND=pipeline
MINERU_TIMEOUT=120
# For the hosted API, set MINERU_API_TOKEN in the local .env or process environment.
# If MINERU_API_URL is omitted, the hosted v4 endpoint is used when a token exists.
# For a local server, set MINERU_API_URL=http://127.0.0.1:8000.
# MINERU_API_KEY is a compatibility alias when MINERU_API_TOKEN is absent.
```

Inspect the effective MinerU configuration without exposing the token:

```bash
python3 -m backend.cli config mineru
```

The worker also accepts one-run overrides for the parser, API URL, backend,
and timeout. The token is intentionally environment-only so it does not enter
shell history or the process argument list:

```bash
python3 -m backend.cli worker --once \
  --document-parser mineru \
  --mineru-api-url http://127.0.0.1:8000 \
  --mineru-backend pipeline \
  --mineru-timeout 120
```

For a local MinerU server, start its HTTP API separately and point
`MINERU_API_URL` at it. Remote API failures are recorded in the paper artifact
status and do not delete an existing parsed artifact.

Inspect the learned profile and its versioned statistics:

```bash
python3 -m backend.cli profile --top 20
```

Run one background evolution cycle:

```bash
python3 -m backend.cli worker --once --limit 10
```

To regenerate only a day's cross-paper synthesis while reusing its cached
per-paper readings (including explicit fallback records), run:

```bash
python3 -m backend.cli daily-report --date 2026-08-05 --reuse-cached
```

Run the long-lived daily worker (local time, every day at 05:00):

```bash
python3 -m backend.cli worker --limit 20
```

The worker now crawls arXiv `cs.DB` by default before evolving the profile.
For arXiv records it downloads PDFs, extracts full-text Markdown/chunks,
updates keyword and local semantic indexes, and writes a grounded analysis
when configured. The default three-day overlap protects against missed daily
runs; set the window to 10 days when needed. SQLite upserts by a
version-independent arXiv ID, so repeated windows are deduplicated. Each run
archives a daily report and retains it; unmarked PDF artifacts are removed only
after the retention window, while papers with an active `liked`, `saved`, or
`starred` marker remain protected; the corresponding cancellation event clears
that protection.

Useful crawl controls:

```bash
python3 -m backend.cli worker --once --arxiv-lookback-days 7
python3 -m backend.cli worker --once --arxiv-categories cs.DB --arxiv-page-size 100
python3 -m backend.cli worker --once --no-arxiv
```

Environment variables for the source:

```text
SILING_ARXIV_ENABLED=true
SILING_ARXIV_CATEGORIES=cs.DB
SILING_DAILY_WINDOW_DAYS=3        # use 10 for the wider daily window
SILING_ARXIV_LOOKBACK_DAYS=3      # overrides daily window; use all for history
SILING_ARXIV_PAGE_SIZE=100
SILING_ARXIV_MAX_PAGES=20
SILING_ARXIV_REQUEST_DELAY=3       # seconds between API pages
SILING_ARXIV_TIMEOUT=30
SILING_ARXIV_MAX_RETRIES=3
SILING_ARXIV_USER_AGENT=...        # identify the client responsibly
SILING_AUTO_DOWNLOAD=true
SILING_AUTO_ANALYSIS=true
SILING_ARXIV_RETENTION_DAYS=7      # PDF/artifact retention, not report retention
SILING_WORKER_SCHEDULE_TIME=05:00
SILING_WORKER_SCHEDULE_ENABLED=true
SILING_DAILY_REPORT_DIR=data/output/daily_reports
```

The worker reports source failures in `source_errors` and still runs local
profile evolution and recommendation persistence. This keeps a temporary
arXiv/API outage from blocking the rest of the local system.

Run the local reading/search UI:

```bash
python3 -m backend.cli web --host 127.0.0.1 --port 8787
```

或者直接使用启动脚本：

```bash
sh scripts/start_web.sh
sh scripts/start_web.sh 127.0.0.1 8788
```

脚本会自动定位项目根目录；默认端口已在运行时会直接提示，服务本身以前台进程运行。

Web 服务会同时启动每日 `05:00` 调度器。每日论文页面工具栏中的“立即抓取”按钮调用同一套完整 worker 流程；任务在后台运行，页面会轮询状态并在完成后刷新论文和日报。对应接口为 `GET /api/scheduler/status` 和 `POST /api/scheduler/trigger`，同一时间已有任务运行时不会重复启动。

The UI supports keyword, semantic, and hybrid full-text search with 20/30/50
item pagination; a calendar-centered daily reading view with collapsible
reports, paper lists, and reason-aware “少看” feedback; grouped/collapsible
library views with insight and
annotation filters; PDF processing and Markdown/chunk reading; likes, saves,
marks, notes, highlights, and per-paper structured insights; cross-paper
idea/insight discussion; and scoped editable preference memory. The repository skills live under `skills/`: `research-library` covers local
API/CLI operations and routing, and `paper-reading` routes paper explanation,
layered notes, and cross-paper comparison to `docs/PAPER_READING_GUIDE.md`,
`docs/PAPER_NOTE_GUIDE.md`, and `docs/PAPER_NOTE_TEMPLATE.md`.
