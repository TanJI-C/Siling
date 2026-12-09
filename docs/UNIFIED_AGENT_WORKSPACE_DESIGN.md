---
type: design_doc
title: Unified Agent Workspace Architecture & Design Records
topics:
  - unified-agent-workspace
  - deepseek-harness
  - codex-cli
  - antigravity-cli
  - agent-infrastructure
tags:
  - architecture
  - adr
  - cordis-plugin
  - acp
  - codex-app-server
research_problems:
  - How to unify multiple native Agent CLI runtimes behind a single DeepSeek Harness frontend without losing native auth, quotas, sessions, or extensibility
retrieval_summary: Architecture specification, Cordis plugin contract, protocol adapter design, remote CLI transport strategy, and ADRs for the Unified Agent Workspace built on DeepSeek Harness.
retrieval_keywords:
  - Unified Agent Workspace
  - Cordis
  - agentHub
  - codex app-server
  - agy acp
  - SSE
  - session handoff
retrieval_questions:
  - How do Codex CLI and Antigravity CLI integrate into DeepSeek Harness as plugins?
  - Why does Unified Agent Workspace introduce ctx.agentHub instead of replacing dsh-agent-loop?
  - How are agent switching and cross-agent session migration distinguished?
  - How does the backend connect to remote server CLIs over SSH or WebSocket?
---

# Unified Agent Workspace — Architecture & Design Records

## 1. Executive Summary

**Unified Agent Workspace (UAW)** is the primary full-bleed workspace base of **Siling** (hosted inside DeepSeek Harness under `apps/workspace/`) that gives users a single, high-craft frontend entry point to operate, switch between, and manage multiple native Agent runtimes—including **DSH Built-in**, **Codex CLI**, **Antigravity CLI**, and **ChatGPT Web**—and is designed for zero-core-change addition of future runtimes (e.g., Claude Code, Gemini CLI, OpenCode) as standalone Cordis plugins. For the subsequent Agent-Base platform refactor (workspace switcher, reusable `agent-chat-window`, and cross-runtime workspace bridge), see [AGENT_BASE_WORKSPACE_SPEC.md](AGENT_BASE_WORKSPACE_SPEC.md).

Core invariants:

1. **Native Runtime Fidelity**: Never proxy LLM calls or forge auth/quota/session state. Every agent speaks through its official local or remote runtime protocol (`codex app-server` JSON-RPC 2.0; `agy acp` JSON-RPC 2.0 + `agy usage --json`).
2. **Plugin-First Cordis Composition**: `unified-agent-hub` provides `ctx.agentHub`. Each agent product is a separate Cordis plugin (`inject = ['agentHub']`) that registers a `RuntimeProvider` via `ctx.effect(...)`. Neither `agent-hub` nor the React frontend imports or branches on product-specific implementation details.
3. **Capability Discovery Over Lowest-Common-Denominator**: Each provider advertises explicit boolean/enum capabilities and read/write sync contracts. UI controls render and degrade gracefully based on advertised capabilities rather than forcing heterogeneous agents into identical behavior.
4. **Clear Separation of Concerns**: Switching the active agent for a new session is strictly distinct from migrating (handing off) an existing session's context to a different agent.
5. **Remote CLI Ready**: Transport abstraction supports local stdio, SSH stdio tunneling (`ssh -T`), and native remote WebSocket (`codex app-server --listen ws://...`).

---

## 2. Architecture Review & Key Decisions (ADRs)

### ADR-001: Keep `vendor/deepseek-harness` Submodule Unpatched; Introduce `ctx.agentHub` as a Peer Cordis Service

- **Context**: DeepSeek Harness (`dsh-v0.2.3-alpha.3`) separates `dsh-agent` (`ctx.agents`) from `dsh-agent-loop`. However, `ctx.agents` assumes a single `AgentFactory` per Host owning DSH-persisted `SessionEvent` logs and local `ctx.llm` / `ctx.tools` dispatch. Meanwhile, `vendor/deepseek-harness` is a tracked upstream git submodule that Siling intentionally keeps unpatched (`apps/workspace/README.md`).
- **Options Considered**:
  1. *Replace `dsh-agent-loop` with a routing `AgentFactory`*: Would force native Codex/Antigravity threads into DSH's `SessionEvent` schema, collide with DSH's ordinary chat & Library Research Assistant sessions, require translating every native config/quota/approval surface through DSH's narrower `ctx.agents` types, and risk tight coupling to upstream DSH internals.
  2. *Wrap `subagent-codex` / `subagent-acp`*: Those official packages are designed for one-shot, unattended delegation (`permissionMode: never` or auto-reject) under a parent DSH LLM turn—incompatible with interactive top-level multi-turn sessions.
  3. **Chosen — Peer Cordis Service (`ctx.agentHub`) + Independent Workspace Slot**: Register `unified-agent-hub` as a first-class Cordis service (`ctx.provide('agentHub', hub)`) loaded alongside `siling-paper-index`, `siling-mail-hub`, and `siling-workspace` in the DSH overlay patch. Agent plugins (`unified-agent-dsh`, `unified-agent-codex`, `unified-agent-antigravity`, `unified-agent-chatgpt-web`) inject `agentHub` and register providers with reversible `ctx.effect()` teardown.
- **Consequences**:
  - Zero patches to `vendor/deepseek-harness` submodule.
  - Ordinary DSH Chat and Library Workspace remain 100% isolated and unaffected.
  - Real Cordis DI, service lifecycle, owner-only HTTP auth (`ctx.connection.fetch.register`), and DSH theme tokens (`--dsw-*`) are fully reused.

### ADR-002: Native Runtime Protocols & Verified Truth Sources

Verified directly against installed binaries on macOS arm64 (`codex-cli 0.174.0-alpha.17`, `agy 1.5.25`):

| Dimension | Codex CLI (`unified-agent-codex`) | Antigravity CLI (`unified-agent-antigravity`) |
| :--- | :--- | :--- |
| **Primary Wire Protocol** | `codex app-server --stdio` (or `ws://`/`wss://` for remote), JSON-RPC 2.0 | `agy acp --stdio` (Agent Client Protocol, JSON-RPC 2.0) |
| **Auth & Account Source** | `account/read` (ChatGPT account email, `planType`, `chatgptAccountId`, login state) — **Read-only** | `initialize` (`authMethods`) + `session/new` `_meta.antigravity.tier` (e.g., `Google AI Ultra`) + `agy usage --json` probe — **Read-only** |
| **Quota / Rate Limits** | `account/rateLimits/read` + live `account/rateLimits/updated` (`usedPercent`, `windowDurationMins`, `resetsAt`, `credits`) — **Read-only, live push** | `agy usage --json` (model groups, 5h & weekly `remaining_fraction`, ISO `reset_time`, description) — **Read-only, polled/on-demand** |
| **Models & Effort / Modes** | `model/list`, `config/read`, `config/value/write` (model, `model_reasoning_effort`, `approval_policy`, `sandbox_mode`) + per-turn overrides — **Bidirectional** | ACP `configOptions` (`model`, `thought_level`, `mode`: `default`/`accept-edits`/`auto`/`plan`) via `session/set_config_option` + `config_option_update` notifications; `agy models` pre-session discovery — **Bidirectional per session** |
| **Native Session Discovery** | `thread/list`, `thread/read(includeTurns: true)`, `thread/start`, `thread/resume`, `thread/fork`, `thread/name/set`, `thread/archive`, `thread/unarchive`, `thread/compact/start` | `session/list`, `session/new`, `session/load`, `session/resume`, `session/fork`, `session/close` (plus optional `agy conversations list` check) |
| **Interactive Approvals** | Server requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput`, `mcpServer/elicitation/request` | Server request: `session/request_permission` (native `options`: `allow_once`, `allow_always`, `reject_once`, `reject_always`, etc.) |
| **Mid-turn Control** | `turn/interrupt`, `turn/steer` (mid-run steering) | `session/cancel` (no native mid-turn steer) |
| **Known Native Limitations** | Local `thread/read` returns native history; Codex remote WS requires explicit auth token configuration on server. | `agy acp` does not expose a native rename or archive RPC (handled transparently via UAW overlay annotations with clear badge); `agy acp` stores sessions under `--app-data-dir` (default `antigravity-cli`), separate from Antigravity Electron desktop app unless explicitly configured. |

### ADR-003: Host-to-Client Real-Time Transport via Native DSH SSE (`text/event-stream`)

- **Context**: `vendor/deepseek-harness/packages/host/webserver/src/index.ts` explicitly skips gzip buffering for `text/event-stream` responses and flushes status/headers before the first body chunk.
- **Decision**: Expose:
  - `GET /api/uaw.events` — Authenticated owner-only SSE stream with monotonic `seq` IDs, `Last-Event-ID` / ring-buffer replay on reconnect, and 15s keepalive comments.
  - `POST /api/uaw.rpc` — Authenticated owner-only JSON RPC dispatcher for all workspace commands (`bootstrap`, `providers.status`, `providers.quota`, `sessions.*`, `turns.*`, `approvals.respond`, `userInput.respond`, `config.*`, `files.*`, `git.*`, `targets.*`, `handoff.create`).
  - `POST /api/uaw.upload` — Multipart / JSON base64 attachment staging under `$DSH_HOME/uaw/uploads/<sessionKey>/`.
  - `GET /api/uaw.asset` — Scoped read-only local asset viewer for uploaded/generated images.
- **Consequences**: True sub-millisecond streaming without polling, automatic browser `EventSource` reconnection, and zero extra listening ports.

### ADR-004: Unified Session Key, Overlay Metadata & Strict Handoff Semantics

- **Session Identity**: Every session has a globally unique composite key:
  `uawSessionKey = "<providerId>:<targetId>:<nativeSessionId>"` (e.g., `codex:local:01a2445d-...`, `antigravity:local:3b1eb41d-...`, `codex:ssh-gpu1:01a2...`).
- **Source of Truth Split**:
  - **Native Runtime** is the authoritative source of truth for transcript turns, items, model/effort/mode, token usage, auth, quota, and running state.
  - **UAW Overlay Store** (`$DSH_HOME/uaw/store.json`) stores *only* cross-agent workspace metadata that native runtimes do not share: pinned flag, custom display alias (or fallback title when runtime lacks native rename), overlay archive state (when runtime lacks native archive), tags, recent working directories, saved remote targets, and **cross-agent handoff lineage** (`migratedFrom` / `migratedTo`).
- **Switch vs. Migrate**:
  - **Switch Active Agent** only changes the target runtime for *new* drafts. Existing sessions remain strictly bound to their owning provider and target host.
  - **Migrate (Handoff) Session** keeps the source session intact in its native runtime, builds a transparent handoff context bundle (selected turns, modified files, cwd, git branch, optional user note), creates a brand-new session on the target runtime/host, sends or pre-fills the handoff prompt, and records bidirectional lineage links.

### ADR-005: Remote CLI Connectivity Architecture

Each provider receives a `TargetSpec`:
- `local`: Spawns the local binary directly.
- `ssh`: Spawns `ssh -T -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 [user@]host "<remoteCommand>"`, carrying the exact same JSON-RPC 2.0 stdio protocol (`codex app-server --stdio` or `agy acp --stdio`) over an authenticated OpenSSH channel.
- `ws` (Codex native): Connects to a remote `codex app-server --listen ws://...` / `wss://...` endpoint with optional Bearer/Capability token header.
- **Discovery, Directory Browsing & Multi-Target Sync**:
  - `targets.sshConfigHosts` performs read-only parsing of `~/.ssh/config` concrete `Host` aliases (ignoring wildcards, never reading private keys) to prefill SSH forms.
  - `targets.sync` probes and syncs remote-capable providers (`codex`, `antigravity`; skipping local-only providers like `dsh` / `chatgpt-web`), updating `targetRuntimes[targetId][providerId]` and merging remote sessions with local sessions in `sessions.synced` without wiping other targets.
  - `files.listDirs({ targetId, path })` and `workspaces.add/remove/restore({ targetId, path })` allow browsing remote SSH directories and pinning remote server projects (`customRemoteWorkspaces` / `hiddenRemoteWorkspaces` in `UawStore`) directly inside `Agent 工作台`'s left sidebar.

---

## 3. Plugin & Module Layout

All code lives cleanly inside `apps/workspace/` (zero changes to `vendor/deepseek-harness/`):

```text
apps/workspace/
├── agent-hub/                        # Core Cordis plugin: 'unified-agent-hub' -> ctx.agentHub
│   ├── index.mjs                     # Cordis apply(ctx, config), HTTP/SSE/Upload routes
│   ├── contract.mjs                  # RuntimeProvider contract, capability schema, normalized types
│   ├── jsonrpc.mjs                   # Reusable NDJSON JSON-RPC 2.0 stdio/WS transport + SSH spawner
│   ├── hub.mjs                       # AgentHub registry, session aggregation, event bus, handoff engine
│   ├── store.mjs                     # Persistent UAW overlay store (pins, aliases, targets, lineage)
│   ├── workspace-fs.mjs              # Safe file read/search, upload staging, Git diff/graph inspector
│   ├── worktrees.mjs                 # Git Worktree lifecycle manager (.worktreeinclude / uaw.yaml)
│   ├── terminal-pty.mjs              # Interactive local & remote SSH PTY terminal manager
│   ├── bots.mjs                      # Persistent Bots home, Markdown memory engine & scheduler
│   ├── cross-agent-mcp.mjs           # Auto-mounted stdio MCP bridge (workspace tools + consult)
│   ├── companion-server.mjs          # Local Bearer-authenticated bridge for browser extension & MCP
│   └── workspace-bridge-cli.mjs      # Loopback fallback CLI for cross-runtime workspace actions
├── agent-plugins/
│   ├── dsh/index.mjs                 # Cordis plugin: 'unified-agent-dsh' (built-in DSH runtime)
│   ├── codex/index.mjs               # Cordis plugin: 'unified-agent-codex' (codex app-server adapter)
│   ├── antigravity/index.mjs         # Cordis plugin: 'unified-agent-antigravity' (agy acp + usage adapter)
│   └── chatgpt-web/index.mjs         # Cordis plugin: 'unified-agent-chatgpt-web' (Chrome DOM bridge)
├── agent-chat-window/                # Reusable floating/docked Agent Chat plugin for extra workspaces
├── workspace/
│   ├── shell/                        # client.jsx, workbench.jsx, unified-settings-*, workspace-update-*, quick-chat-view.jsx
│   └── agents/                       # uaw-workspace, sidebar, timeline, composer, inspector, terminal, git-graph, bot-studio, automation-view, consult-modal
└── tests/
    ├── uaw-hub.test.mjs              # Unit tests: contract, hub aggregation, handoff, store, SSE, mock provider
    ├── uaw-codex.test.mjs            # Real Codex app-server integration & protocol normalization tests
    ├── uaw-antigravity.test.mjs      # Real Antigravity ACP integration & quota/session tests
    └── uaw-browser.mjs               # End-to-end Playwright browser verification inside real DSH Web
```

---

## 4. Phased Implementation Plan

1. **Phase 1 — Core Infrastructure (`agent-hub/`)**: Contract, NDJSON JSON-RPC + SSH/WS transport, `AgentHub` service, overlay store, safe file/Git/worktree inspector, SSE broadcaster, and Cordis host plugin routes.
2. **Phase 2 — Native Agent Plugins (`agent-plugins/codex` & `agent-plugins/antigravity`)**: Complete protocol adapters with full auth, quota, model/effort/mode sync, native session discovery/resume/fork, live streaming, and interactive approval/input handling.
3. **Phase 3 — Unified Agent Workspace Frontend (`workspace/uaw-*.jsx`, `uaw.css`, `workbench.jsx`, `client.jsx`, `build.mjs`, `launch.py`)**: Full-bleed independent workspace with unified multi-agent sidebar, rich structured timeline, clickable file/code-line preview, interactive approvals, target-aware composer, cross-agent handoff modal, remote host manager, and runtime/quota/Git inspector.
4. **Phase 4 — Real-Runtime Integration & Browser E2E Verification**: Automated unit tests, live integration tests against real `codex` and `agy`, and real DSH Web + Playwright browser verification with visual inspection.
5. **Phase 5 — Refinement & Polish**: Latency, reconnect resilience, accessibility/keyboard shortcuts, edge-case hardening, and documentation updates.
