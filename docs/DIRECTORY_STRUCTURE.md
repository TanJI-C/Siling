# Directory Structure

**Siling** is a local-first multi-agent workspace, native macOS desktop assistant, and personal knowledge/productivity platform (covering **Agent 工作台**, **Library**, **个人管家**, and **邮件**). It separates the **software monorepo** (`CODE_ROOT`) from **personal corpus, notes, and local runtime data** (`Data/`, ignored by Git and configurable via `SILING_HOME`). Paper and note subdirectories retain their existing names and manual curation.

```text
Siling/
├── apps/
│   ├── desktop-macos/                # Native macOS app (Siling.app: WKWebView, pets, recorder, clipper, Quick Chat)
│   │   ├── Sources/SilingCore/       # Core library (config, bridge, audio, pets, drop parser)
│   │   ├── Sources/SilingApp/        # macOS AppKit / WebKit application
│   │   ├── Sources/IconGenerator/    # Vector AppIcon.icns generator
│   │   ├── Resources/pets/           # Bundled Codex V2 desktop pets
│   │   └── Tests/SilingCoreTests/    # Swift core tests (`bash test_core.sh`)
│   ├── workspace/                    # Siling Workspace: Agent Base + Library / Personal / Mail UI & Cordis hubs
│   │   ├── agent-hub/                # AgentHub core (`hub.mjs` + 8 `hub-*.mjs` domain modules), SSE/RPC, bots, automations, PTY, worktrees, MCP bridge
│   │   ├── agent-plugins/            # Runtime plugins: dsh, codex, antigravity, chatgpt-web
│   │   ├── agent-chat-window/        # Reusable floating/docked Agent Chat window plugin (powered by unified chat session hook)
│   │   ├── mail-hub/                 # Local-first IMAP/SMTP/FTS5 mail hub
│   │   ├── paper-index/              # Markdown & paper-note catalog indexer
│   │   ├── scripts/                  # Architecture & bundle budget guard (`check-arch.mjs`)
│   │   ├── workspace/                # Siling Cordis workspace plugin
│   │   │   ├── index.mjs             # Host entry point (including `/api/siling.chunk` lazy chunk route)
│   │   │   ├── shared/               # Pure leaf primitives (IME guard, client log, ErrorBoundary, brand, Markdown, hotkeys, lazy chunk loader)
│   │   │   ├── shell/                # App shell, topbar, unified settings, quick-update, Quick Chat, theme, desktop control
│   │   │   ├── agents/               # Agent 工作台 (unified session/find hooks, UAW sidebar, topbar, hero, inspector, terminal, git graph, composer, timeline, bots, automations)
│   │   │   ├── library/              # Library workspace (catalog, lazy PDF reader, queue, news, survey, prompts)
│   │   │   ├── notes/                # 具身学习日志 & 普通笔记 & lazy rich editors (Crepe / CodeMirror)
│   │   │   ├── capture/              # 随手剪藏 & 会议语音
│   │   │   ├── personal/             # 个人管家 & lazy FullCalendar & CLI
│   │   │   ├── mail/                 # 邮件工作区 UI
│   │   │   └── dist/                 # Generated esbuild bundles (`client.js`, `chunks/chunk-*.js`, `update.js`, gitignored)
│   │   ├── macos-launcher/           # Optional lightweight macOS launcher wrapper
│   │   ├── siling-paths.mjs          # Shared CODE_ROOT / SILING_HOME resolver
│   │   ├── workspace-release.mjs     # Signal-driven quick-update release/hash helper
│   │   ├── launch.py                 # Unified local launcher
│   │   └── tests/                    # Node unit tests, `helpers/siling-browser-harness.mjs` & Playwright E2E suites (`npm test`, `npm run test:parity`)
│   └── browser-extension/            # Chrome MV3 ChatGPT Companion extension
├── services/
│   └── library-api/                  # Python backend service (`PYTHONPATH=services/library-api`)
│       ├── backend/                  # Source-independent API, evolution, memory, documents, notes, search
│       │   ├── analysis/             # Grounded paper analysis & daily synthesis
│       │   ├── documents/            # PDF download, parsing (default + MinerU), retention cleanup
│       │   ├── evolution/            # Preference learning, scoring, memory proposals, SQLite store
│       │   ├── notes/                # Chat-first research notes CLI & service
│       │   ├── search/               # Keyword, semantic, and hybrid retrieval
│       │   └── sources/              # Source adapters (including arXiv)
│       └── tests/                    # Python unittest suite
├── vendor/
│   └── deepseek-harness/             # Upstream Git submodule (do not edit directly)
├── assets/
│   └── brand/                        # Shared Siling Gestalt vector logos & AppIcon backups
├── scripts/                          # Maintenance, inventory, offload, web start, and migration scripts
├── docs/                             # Architecture, interface, and writing specifications
├── skills/                           # Repository-local agent skill packages
├── Data/                             # Gitignored SILING_HOME (default `<repo>/Data`, or external via `SILING_HOME`)
│   ├── papers/                       # PDFs, hand-curated paper collections, reading queue (`待读/待读清单.md`)
│   ├── 具身学习日志/                  # Embodied learning journal (Markdown + attachments)
│   ├── 普通笔记/                      # General notes (Markdown + attachments)
│   └── data/
│       ├── catalog/                  # Inventories and deduplication reports
│       ├── processed/                # Downloaded PDFs and parsed Markdown/chunks
│       ├── runtime/                  # SQLite DB (`siling.db`), `dsh-siling/`, `mail/`, `clips/`, `meetings/`
│       ├── user/                     # `memory.md`, notes views/exports, prompts, surveys, personal-manager
│       ├── output/                   # Archived daily reports, Codex handoff (`codex/`), readings, render JSON
│       └── tmp/                      # Temporary local artifacts
├── README.md                         # Project entry points
└── AGENTS.md                         # Agent operating instructions
```

## Path Resolution (`CODE_ROOT` vs `SILING_HOME`)

- **`CODE_ROOT`** (`SILING_CODE_ROOT`): the Siling repository containing `apps/`, `services/`, `vendor/`, `assets/`, `scripts/`, `docs/`, and `skills/`.
- **`SILING_HOME`** (override via `SILING_HOME` or `SILING_LIBRARY_ROOT`): the personal data and runtime root containing `papers/`, `具身学习日志/`, `普通笔记/`, and `data/`.
  - Defaults to `<CODE_ROOT>/Data` when populated or for fresh checkouts; automatically falls back to `<CODE_ROOT>` on unmigrated legacy checkouts until `scripts/migrate_to_siling.sh --apply` is run.
  - Because `Data/` is a single gitignored root (and `SILING_HOME` can also point outside the repo), code checkouts and Git worktrees stay completely free of personal data.

## Key Generated Paths (under `SILING_HOME`)

- Codex daily preparation manifests live in `data/output/preparations/<date>/`; Codex input JSON, evidence exports and Markdown reports live in `data/output/codex/<date>/`.
- Inventory generation: `PYTHONPATH=services/library-api python3 scripts/inventory.py` writes `data/catalog/library_manifest.json` without moving or deleting source files.
- Chat-first research note code lives in `services/library-api/backend/notes/`; its discoverable skill is maintained in `skills/research-notes/`. `data/user/notes/views/` holds rebuildable Markdown projections and `data/user/notes/exports/` holds explicit notes-only backup bundles.
