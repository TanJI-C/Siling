# Siling Architecture

**Siling** is a local-first **Multi-Agent Workspace, Native Desktop Assistant, and Personal Knowledge & Productivity Platform**. What began as a local research library (`services/library-api/`) is now one domain subsystem inside a broader, Agent-centered local platform.

## System Topology

Siling separates software code (`CODE_ROOT`) from personal data and runtime state (`Data/` / `SILING_HOME`) and composes five cooperating modules without patching the upstream `vendor/deepseek-harness/` submodule:

1. **Primary Workspace Base & Cordis Host (`apps/workspace/`, default port `3081`, worktrees `3082`)**
   - **`agent-hub/` (`unified-agent-hub`)**: Peer Cordis service (`ctx.agentHub`) decomposed into core `hub.mjs` plus 8 focused domain modules (`hub-shared.mjs`, `hub-workspace-bridge.mjs`, `hub-assets.mjs`, `hub-queue.mjs`, `hub-history.mjs`, `hub-bots-automations.mjs`, `hub-workspaces-tools.mjs`, `hub-companion-consult.mjs`), exposing authenticated SSE (`/api/uaw.events`), RPC (`/api/uaw.rpc`), attachment staging, overlay metadata (`$DSH_HOME/uaw/store.json`), Git Worktree lifecycle manager (`worktrees.mjs`), interactive local/SSH PTY terminals (`terminal-pty.mjs`), Persistent Bots & memory/schedule engine (`bots.mjs`), cross-agent consultation, auto-mounted MCP (`cross-agent-mcp.mjs`), and the cross-runtime `WorkspaceAdapter` + loopback bridge (`workspace-bridge-cli.mjs`).
   - **`agent-plugins/`**: Pluggable runtime adapters (`dsh`, `codex`, `antigravity`, `chatgpt-web`) that preserve native authentication, quotas, model/effort/mode settings, interactive approvals, and native histories.
   - **`agent-chat-window/`**: Reusable floating/docked Agent Chat plugin mounted across all domain workspaces, sharing the single chat session & find engine (`use-uaw-chat-session.mjs`, `uaw-chat-session-core.mjs`, `use-uaw-find.mjs`) with the main Agent Base and standalone Quick Chat so all three surfaces maintain identical behavior, runtime/model/permission state, and `workspaceOrigin` session provenance.
   - **`mail-hub/` (`siling-mail-hub`)**: Local-first IMAP/SMTP/SQLite FTS5 mail service with macOS Keychain credential storage, IMAP IDLE sync, and double-sanitized sandboxed HTML rendering.
   - **`paper-index/`**: In-memory Markdown and paper-note catalog indexer over local notes and reading archives.
   - **`workspace/`**: Frontend and host views for the four top-level workspaces — **Agent 工作台** (`agents/`, primary base), **Library** (`library/`, `notes/`, `capture/`), **个人管家** (`personal/`), and **邮件** (`mail/`) — built on pure leaf primitives in `shared/` (IME guard, error boundary, Markdown, brand, hotkeys, and CSP-safe lazy chunk loader serving content-hashed `editors`/`pdf`/`calendar`/`terminal` chunks via `/api/siling.chunk`) and unified under `shell/` (44px topbar, unified settings center, signal-driven quick-update host/button, and Quick Chat view). Architectural boundaries and bundle budgets are enforced by `npm run check:arch`.
   - Detailed workspace topology and contracts live in [AGENT_BASE_WORKSPACE_SPEC.md](AGENT_BASE_WORKSPACE_SPEC.md) and [UNIFIED_AGENT_WORKSPACE_DESIGN.md](UNIFIED_AGENT_WORKSPACE_DESIGN.md).

2. **Native macOS Desktop App (`apps/desktop-macos/`, `Siling.app`)**
   - Standalone Swift + `WKWebView` app hosting the workspace with a merged 44px titlebar, native preferences (`⌘,`), login auto-launch, backend process supervision (`Library API` + `DSH Host`), and WebKit memory sleep.
   - Integrates the Codex V2 transparent desktop pet, frosted floating dock, dual-track meeting recorder (macOS Core Audio Process Tap), cross-app quick clipper & drag-and-drop collector, standalone always-on-top Quick Chat（「随心聊」, `⌥S`), and new-mail lightweight notifications over a local authenticated loopback bridge (`RecorderBridgeServer`).

3. **Browser Companion Extension (`apps/browser-extension/`)**
   - Chrome MV3 extension providing local loopback DOM bridging to an already logged-in `chatgpt.com` tab for bidirectional chat, model/effort sync, cross-agent prompt consultation, and thread sync (zero `cookies` permission, never bypasses login or anti-bot checks).

4. **Library API & Headless Research Backend (`services/library-api/`, default port `8787`)**
   - Python service and CLI (`PYTHONPATH=services/library-api python3 -m backend.cli`) owning paper metadata, ingestion, PDF/Markdown parsing, hybrid search, deterministic preference evolution, auditable memory proposals, chat-first research notes (`backend/notes/`), and scheduled arXiv ingestion.

5. **Personal Data & Runtime Boundary (`Data/` / `SILING_HOME`)**
   - Authoritative local state is split clearly by domain and never mixed across stores:
     - `Data/data/runtime/siling.db`: Library papers, feedback audit, preference profiles, memory proposals/items, document chunks/indexes, and `research_notes` (accessed exclusively via `services/library-api/` public CLI/HTTP API; frontends never read SQLite directly).
     - `Data/papers/`, `Data/具身学习日志/`, `Data/普通笔记/`: User-owned PDFs and Markdown notes (YAML frontmatter per [NOTE_METADATA_SPEC.md](NOTE_METADATA_SPEC.md)).
     - `Data/data/user/personal-manager/state.json`: Authoritative Personal Manager state (atomic `0o600` writes + Markdown `overview.md` projection).
     - `Data/data/runtime/mail/` & macOS Keychain: Local Mail FTS5 store and encrypted account credentials.
     - `Data/data/runtime/dsh-siling/` (and worktree equivalents): DSH home, UAW overlay store (`uaw/store.json`), bot homes, uploads, and logs.
   - **Human Confirmation Gate**: Across every domain and every Agent runtime, destructive or external-impact mutations (note revisions, memory acceptance, batch personal planning/schedule changes, email send/delete or triage) require explicit user review/confirmation.

---

## Library API Backend Architecture (`services/library-api/`)

### Codex-first daily operation

Chat-first note maintenance is implemented separately in `services/library-api/backend/notes/`.
`NotesService` receives the existing `SQLiteStore` connection and owns only
`research_notes`, `research_note_revisions`, and `research_note_requests`.
The public `backend.cli notes` entry point and `skills/research-notes/` support
capture, keyword search, revision-checked edits, history, soft deletion,
Markdown import, and notes-only export/restore without a Web server or model
API. Markdown under `data/user/notes/views/` is a rebuildable reading projection,
including pinned revision links; it is not a second editable source of truth.
Note mutations never alter paper markers, accepted memory, or daily reports.
The existing paper Web annotations remain separate, with no automatic migration.

The current daily entry point is Codex, following `CODEX_WORKFLOW.md`.
`worker --prepare-only` ingests, parses, indexes, evolves deterministic feedback
weights, and writes independent preparation manifests. It skips backend LLM
analysis, memory consolidation/acceptance, retention cleanup, and daily report
archival. `daily-input` exports evidence files and preference context; Codex
reads these and submits Markdown with `archive-report`. The frontend and the
legacy full worker described below remain compatibility paths.

The backend deliberately separates these concerns:

1. `PaperRecord` is the normalized input contract. It can be produced by a local importer, an API connector, or a web crawler.
2. `SQLiteStore` persists papers, feedback events, profile snapshots, recommendation runs, and evolution logs.
3. `EvolutionEngine` converts behavior into decayed feature weights and scores candidate papers with explanations.
4. `MemoryService` turns feedback into validated LLM proposals, aggregates independent evidence, applies a conservative acceptance policy, and records conflicts/history.
5. `DocumentService` downloads PDFs, parses full text into Markdown, sections,
   and page-aware chunks, and removes expired unprotected artifacts.
6. `LibrarySearchService` indexes persisted Markdown chunks with BM25-style
   keyword search (including phrase and heading signals) and a pluggable
   embedding provider, then exposes keyword, semantic, and hybrid retrieval
   with citations.
7. `PaperAnalysisService` bounds LLM prompts to local chunks, validates JSON,
   persists source references, supports selection-aware paper questions, and
   falls back deterministically when the model is unavailable.
8. `ArxivSource` fetches a bounded incremental window from the arXiv Atom API,
   parses metadata, and normalizes versioned IDs before SQLite upsert.
9. `worker` runs source ingestion, document processing, indexing, analysis,
   cleanup, evolution, memory-consolidation, and recommendation persistence.
   Other source adapters remain extension points.
10. `RenderDataStore` keeps optional, atomically-written JSON page envelopes in
    `data/output/render/`. They are presentation inputs for Codex-generated
    views, never a replacement for SQLite paper or preference state.
11. `WorkerScheduler` is owned by the default Web service. It triggers the
    existing worker at local `05:00` and exposes an asynchronous manual trigger
    for the daily reading page; it does not create a second paper-state store.

The paper-reading workbench is primarily served in `apps/workspace/workspace/library/` (with the Python service providing the HTTP JSON API and CLI) and uses the
paper detail, document, workspace, glossary, context, annotation, and analysis
interfaces. A unified persistent `research-library.paper-reader.v1` repository
and model-facing retrieval tool remain proposed; the current workspace and
document APIs are the authoritative inputs until those repositories exist.

The profile is not silently overwritten. Every feedback event creates an evolution log containing the old state, new state, and changed features. Feature weights use a 90-day half-life by default, so recent research behavior matters more than stale behavior.

This is a ranking, retrieval, and memory layer, not a claim that the system
understands a paper correctly. Parsed content and model-generated analyses keep
source locations, model metadata, and status separately from profile state.

### Memory evolution path

```text
arXiv Atom API (cat:cs.DB, submitted-date window)
    -> ArxivSource (pagination, retry, XML validation, version normalization)
    -> PaperRecord -> SQLiteStore upsert
    -> PDF download -> full-text Markdown/sections/chunks
    -> keyword index + embedding index -> search/analysis citations
    -> retention cleanup (protected papers are retained)

feedback event
    -> immutable feedback_events row
    -> deterministic feature-profile update
    -> optional LLM proposal extraction
    -> strict schema validation
    -> pending memory_proposals
    -> repeated-evidence consolidation or manual review
    -> memory_items + memory_item_history
    -> recommendation/query consumers
```

SQLite remains the authoritative local store. `llm_runs` records model input
hashes, prompt versions, outcomes, and errors. A model only proposes changes;
it cannot directly mutate `profiles` or accepted memories. Auto-accept requires
at least two distinct feedback event IDs and a confidence threshold of `0.85`
by default. `forget` proposals always require manual acceptance. Conflicting
accepted claims keep the previous item with `conflict` status and create a new
active item, so the system never silently erases the disagreement.

Mem0 and Graphiti adapters are opt-in write-through mirrors. A mirror failure
does not roll back SQLite, and both adapters are imported lazily so the base
installation remains dependency-free.

The scheduled worker runs once per local day at `05:00`, uses a three-day
overlap by default, and upserts version-independent paper IDs so repeated
fetches are idempotent. Set `SILING_DAILY_WINDOW_DAYS=10` (or
`SILING_ARXIV_LOOKBACK_DAYS=10`) for a ten-day window. Set
`SILING_ARXIV_LOOKBACK_DAYS=all` and raise `SILING_ARXIV_MAX_PAGES` only for
an explicit historical backfill. Each run downloads, parses, indexes, and
analyzes collected papers before archiving a date-keyed report. PDF cleanup is
retention-based and protects papers with active liked, saved, or starred
markers; cancellation events clear the corresponding protection.
The Web service exposes the same run through `GET /api/scheduler/status` and
`POST /api/scheduler/trigger`; a concurrent trigger is rejected rather than
starting a duplicate crawl.

Structured paper insights persist keywords, domains, methods, key findings, and
research insights. The analysis prompt also receives notes, marks, highlights,
prior insight labels, feedback, and scoped structured preferences. These
inputs personalize output but are never cited as source facts.

### 论文阅读弹窗边界

The reader has two distinct layers:

1. The implemented document layer owns the parsed Markdown, ordered sections,
   page-aware chunks, resource status, and extracted artifact retention. The
   current `GET /api/papers/<paper_id>/document` returns the Markdown body,
   section/chunk anchors, image/table resource records, annotations, insights,
   and the paper-scoped workspace projection. It does not yet return the
   unified `paper-reader.v1` envelope or a complete safe asset-serving layer.
2. The proposed reader projection would join paper metadata, the existing
   `paper-reading.v1` result, Markdown, section/chunk locations, glossary
   explanations, annotations, and paper-scoped chat into one durable envelope.
   It is a view model and cache, not a second paper source of truth.

The intended request path is:

```text
paper list/daily card
    -> paper_id
    -> GET paper detail + GET parsed Markdown/chunk anchors
    -> reader_meta (大白话介绍 / 论文关键 / 研究启发 / 关键词 / 方法 / 关键发现)
    -> Markdown renderer with section/chunk DOM anchors
    -> multi-selection context
        -> GET /api/papers/<paper_id>/context?mode=full|section|keyword
        -> paper-scoped chat through /api/analysis/stream
        -> validated citations + persisted message
    -> glossary lookup or explanation
    -> reader envelope persistence
```

The assistant must keep `Source facts`, `Model inferences`, and
`Unverified questions` separate in every non-trivial modal answer. User
selections, notes, highlights, marks, preferences, and glossary explanations
are context for personalization or retrieval; they are not paper evidence.
The `paper_retrieve` tool can cite only local document locations returned by its
response. A model cannot create a page number, section ID, chunk ID, or source
key.

### 阅读弹窗 artifact 生命周期

The current cleanup path removes expired unprotected arXiv PDFs and derived
document/index rows, resources, glossary rows, and workspace state, while
active `liked`, `saved`, and `starred` feedback protects them. The complete
reader repository and persisted chat contract remain proposed:

```text
resolve active paper markers from the authoritative store
    -> protected: retain PDF + parsed text + chunks + reader envelope + glossary + chat
    -> unprotected and before retain_until: retain all temporarily
    -> unprotected and expired: delete reader-derived artifacts with PDF/text/chunks
    -> always retain: paper metadata, feedback audit, archived daily reports
```

The cleanup operation is idempotent for the implemented document, resource,
glossary, and workspace records. A render JSON file written through the
current `RenderDataStore` is only a presentation override and is not part of
this cleanup guard. When the proposed reader repository exists, it must join
the same protection decision for its envelope and canonical chat history.
