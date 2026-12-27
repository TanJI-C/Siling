---
type: design_spec
title: "Agent Base & Workspace Chat Plugin Architecture Specification"
topics:
  - unified-agent-workspace
  - workspace-architecture
  - agent-chat-plugin
tags:
  - architecture
  - specification
  - agent-hub
  - workspace-plugin
  - dsh-provider
research_problems:
  - "How to center the entire multi-workspace application around AgentHub (Agent 工作台) as the single base while supporting Library, Personal Manager, Mail, and future workspaces cleanly"
  - "How to unify floating/docked Agent Chat windows, session tracking, and model/mode/permission settings across all workspaces via a reusable plugin contract"
retrieval_summary: "Authoritative architectural specification defining Agent 工作台 (AgentHub) as the primary platform base, DSH as a standard AgentHub runtime plugin alongside Codex and Antigravity, workspaceOrigin session provenance under the Library project, the reusable Agent Chat Window Plugin contract, unified mode/model/permission settings, and cross-runtime context/proposal bridging."
retrieval_keywords:
  - AgentHub
  - DshProvider
  - AgentChatWindowPlugin
  - workspaceOrigin
  - WorkspaceAdapter
  - PermissionPicker
  - ModelEffortPicker
retrieval_questions:
  - "How are Library, Personal Manager, and Mail sessions appended to Agent 工作台?"
  - "How does a new workspace integrate the reusable floating/docked Agent Chat Window plugin?"
  - "How do DSH, Codex, and Antigravity share one settings/mode/permission system and workspace context bridge?"
---

# Agent Base & Workspace Chat Plugin Architecture Specification

> **Status**: Authoritative Single Source of Truth (SSOT) for the Agent-Base Refactor  
> **Scope**: `apps/workspace/` (`agent-hub/`, `agent-plugins/`, `agent-chat-window/`, `workspace/{shell,agents,library,notes,capture,personal,mail}/`, `mail-hub/`)  
> **Non-Goal**: Patching `vendor/deepseek-harness/` submodule (zero-intrusion Cordis plugin architecture remains mandatory; see ADR-001 in [UNIFIED_AGENT_WORKSPACE_DESIGN.md](UNIFIED_AGENT_WORKSPACE_DESIGN.md)).

---

> Engineering reference only. Load for implementation or architecture changes, not routine domain conversations. Runtime provider names, paths and protocol identifiers below are implementation contracts, not assistant identities.

## 1. Platform Topology: Agent Base + Extra Workspaces

The application is organized into **4 clean architectural layers**:

```mermaid
flowchart TB
  subgraph L4["Layer 4: Extra Domain Workspaces (on top of Agent Base)"]
    W1["Library (#workspace=library)\n论文 / 日志 / 笔记 / 资讯 / 剪藏 / 会议 / 调研 / Prompt"]
    W2["个人管家 (#workspace=personal)\n今日 / 事项承诺 / 订阅生活 / 目标防偏航"]
    W3["邮件 (#workspace=mail)\n多账号收件箱 / 线程阅读 / 草稿 / 分诊提案"]
  end

  subgraph L3["Layer 3: Reusable Agent Chat Window Plugin (agent-chat-window/)"]
    WIN["WindowFrame (浮窗移动 / 8向缩放 / 最小化 / 右侧自动吸附停靠 / 最大化 / 跨工作区尺寸同步)"]
    ENG["ChatSessionView (复用 UawTimeline + UawComposer + ModelEffortPicker + PermissionPicker + 全局同步 RuntimePicker)"]
    QA["QuickActionsBar (各工作区声明式快捷按钮: send / prefill / callback)"]
    DRW["Left Attached Session Sub-Window (主窗尺寸不变，左侧附着 268px 会话子窗口 + 跳转 Agent 工作台 ↗)"]
  end

  subgraph L2["Layer 2: Primary Base — Agent 工作台 (#workspace=agents)"]
    UAW["UnifiedAgentWorkspace (主入口 / 项目目录树 + 来源徽章 / Git & Files Inspector / 跨 Agent Handoff / 统一设置中心)"]
    HUB["AgentHub (ctx.agentHub · /api/uaw.rpc · /api/uaw.events SSE · UawStore · WorkspaceBridge)"]
  end

  subgraph L1["Layer 1: Pluggable Agent Runtimes (agent-plugins/*)"]
    P1["dsh (DSH 内置 Agent · 原生 Cordis 工具 & 上下文)"]
    P2["codex (Codex CLI · JSON-RPC 2.0 / SSH / WS)"]
    P3["antigravity (Antigravity CLI · ACP JSON-RPC 2.0 / SSH)"]
  end

  W1 & W2 & W3 --> L3
  L3 --> HUB
  UAW --> HUB
  HUB --> P1 & P2 & P3
```

### 1.1 Top-Bar Navigation Contract
- **Unified Height**: Every workspace header is strictly `44px` (`--lw-topbar-height: 44px`).
- **Primary Workspace Order (`WorkspaceSwitcher`)**:
  1. **`Agent 工作台`** (`#workspace=agents`) — **Default entry** when no previous workspace is stored.
  2. **`Library`** (`#workspace=library`)
  3. **`个人管家`** (`#workspace=personal`)
  4. **`邮件`** (`#workspace=mail`)
- **Retirement of Separate 「普通对话」 Tab**:
  - Everyday standalone chat is now served natively inside **`Agent 工作台`** via the built-in `dsh` runtime (alongside `codex` and `antigravity`).
  - `?workspace=ordinary` remains an explicit URL escape hatch if needed for debugging DSH's native view, and all DSH native model/API-key/shortcut/plugin settings are now embedded directly inside the single unified settings center (`UawSettingsModal` → `dsh-native`, reachable via `openDshSettings(ctx)` and `⌥⌘,`).

---

## 2. Unified Agent Runtime Base (`agent-hub` + `agent-plugins/dsh`)

### 2.1 DSH as a First-Class `AgentHub` Runtime Plugin
- **Location**: `apps/workspace/agent-plugins/dsh/index.mjs`
- **Cordis Plugin**: `name = 'unified-agent-dsh'`, `inject = ['agentHub', 'sessions', 'agents', 'sessionController', 'sessionQuery', 'sessionProjections', 'workspaceRegistry', 'llm', 'agentDefaultModel', 'permissionPresets', 'commands']`
- **Provider ID**: `'dsh'` (`badge: 'DSH'`, `name: 'DSH 内置'`, `protocol: 'dsh-host/cordis-inprocess'`)
- **Capabilities**:
  - `sessionList: true`, `sessionResume: true`, `sessionFork: true`, `sessionRename: 'native'`, `sessionArchive: 'native'`, `sessionCompact: true`
  - `streaming: true`, `interrupt: true`, `steerWhileRunning: true`
  - `interactiveApproval: true`, `userInputRequests: true`
  - `reasoningStream: true`, `toolCallStream: true`, `diffView: true`, `planView: true`
  - `imageAttachments: true`, `fileReferences: true`
  - `modelSelection: true`, `reasoningEffortSelection: true`, `executionModeSelection: true`, `sandboxSelection: true`
  - `slashCommands: true`, `accountStatus: true`
  - `remoteSsh: false`, `remoteWs: false`, `quotaTracking: false`
- **Exact Session ID Preservation**:
  - `createSession({ sessionId, cwd, model, effort, mode, sandbox, title })` passes optional `sessionId` directly to `ctx.sessionController.create({ sessionId, cwd })`.
  - This guarantees all existing domain session IDs (`siling-paper-*`, `siling-journal-*`, `siling-notes-*`, `siling-clip-*`, `siling-meeting-*`, `siling-news-*`, `siling-survey-*`, `siling-personal-*`, `siling-mail-global-*`, `siling-mail-thread-*`, `library-add-*`, `library-organize-*`, `siling-search-*`) continue to trigger every existing DSH Cordis tool and `ctx.systemPrompt.context` with **zero regression**.
- **Composite Model ID Format**:
  - DSH models belong to configurable LLM providers (`provider` + `model`). `DshProvider` encodes model IDs as `${provider}::${model}` in `ModelOption.id` (displaying `model.name` as label and `group.name` as description) and decodes back to `{ provider, model, reasoningEffort }` when calling `ctx.sessionController.selectModel` / `ctx.agentDefaultModel.saveSelection`.
- **Unified Permission & Mode Axis**:
  - `sandboxes`: `read-only`, `workspace-write`, `danger-full-access` (from `ctx.permissionPresets.catalog()`).
  - `modes`: `on-request` (`按需审批`), `plan` (`Plan 规划模式`, toggles `/plan` via `ctx.commands.execute`), `never` (`自动免审批`).
  - Integrates seamlessly with UAW's existing `PermissionPicker` 4 quick presets + independent sandbox/approval controls.
- **Live Streaming & History Normalization**:
  - Subscribes globally (`{ global: true }`) to `agent/assistant-stream`, `session/event`, `agent/status`, `agent/error`, `approval/request` (`{ prepend: true }`), and `user-questions/request` (`{ prepend: true }`).
  - Reconstructs identical `Turn[]` + 10 standard UAW `TimelineItem` types (`user_message`, `assistant_message`, `reasoning`, `command_execution`, `file_change`, `tool_call`, `web_search`, `plan`, `image_output`, `system_notice`) for both live streams and historical `ctx.sessionQuery.observeSession()` loads.
  - Because `DshProvider` observes all DSH sessions globally, even structured background actions (e.g., Library `paper.note`, `paper.impression`, `survey.report`) automatically stream live into both the floating `AgentChatWindow` and `Agent 工作台`.

---

## 3. Session Provenance & Appending to `Agent 工作台`

### 3.1 `workspaceOrigin` Contract
Every session created or used from an extra workspace carries structured `workspaceOrigin` metadata persisted in `UawStore` (`$DSH_HOME/uaw/store.json`):

```ts
export interface WorkspaceOrigin {
  workspace: 'library' | 'personal' | 'mail' // extensible string id
  module?: string      // e.g. 'paper' | 'catalog' | 'journal' | 'notes' | 'clip' | 'meeting' | 'news' | 'survey' | 'add' | 'organize' | 'search' | 'general' | 'personal' | 'personal-general' | 'mail-thread' | 'mail-global'
  label: string        // concise UI badge label, e.g. 'Library · 论文', '个人管家', '邮件'
  entityId?: string    // e.g. paperId, threadId, basketId, meetingId, surveyId
  entityTitle?: string // human-readable item title
}
```

### 3.2 Automatic Appending & Two-Tier Grouping Rules
1. **Workspace-First Hierarchy (`Agent 工作台` by Project · Domain Workspaces by Feature)**: In `Agent 工作台`'s default sidebar mode (`workspace`: **按工作区（项目 / 功能）**; optional `workspace-tree`: **按工作区 · 子目录树**), sessions are first separated into collapsible **App Workspace sections** in canonical order (**`Agent 工作台`** → **`Library`** → **`个人管家`** → **`邮件`** → **`随心聊`**), and Level 2 follows each workspace's actual mental model:
   - **`Agent 工作台`**: Grouped by **project directory** — supporting both **local projects** (`customWorkspaces`) and **remote SSH / WS server projects** (`customRemoteWorkspaces`, rendered with server host badge, remote Codex / Antigravity CLI sync button, and Git worktrees for local repos).
     - In both workspace-first views, each visible, unarchived pinned Agent session appears as a quick-access pin directly beneath the `Agent 工作台` heading (with project tag and branch icon when applicable) **and** remains in its original project directory and parent-child subtopic forest (with deduplicated workspace counts, auto-expanded pinned subtopics, and forest-aware watermark). Pins stay accessible when projects and worktrees are collapsed without detaching forked sub-sessions from their parent. Unpinning removes the top quick-access entry while keeping the row in its original group.
     - The sidebar exposes a dedicated **Add Remote SSH Server / Project** entry (`+` / server icon) that opens the two-tab `AddWorkspaceDialog` (**`本地项目`** | **`远程 SSH 项目`**). The remote tab reads `~/.ssh/config` host presets (read-only, no keys stored), probes remote `codex` and `agy` CLIs via `targets.test`, syncs remote sessions via `targets.sync`, and interactively browses remote SSH directories via `files.listDirs({ targetId })`.
     - Multi-target session aggregation (`_buildMergedSessions`) merges local and configured remote targets without wiping one when syncing the other; local-only providers (`dsh`, `chatgpt-web`) are skipped on remote targets, and remote `provider.status` / `provider.quota` SSE events route to per-target `targetRuntimes[targetId][providerId]`.
   - **Domain Workspaces (`Library`, `个人管家`, `邮件`)**: Grouped by the **feature/module** (`workspaceOrigin.module`, `isFeatureGroup: true`) where the conversation was started rather than by filesystem `cwd`:
     - `Library`: `随手剪藏` (`clip`), `论文阅读` (`paper`), `论文库` (`catalog`), `具身日志` (`journal`), `普通笔记` (`notes`), `会议语音` (`meeting`), `每日资讯` (`news`), `深度调研` (`survey`), `语义检索` (`search`), `新增待读` (`add`), `整理笔记` (`organize`), `自由对话` (`general`).
     - `个人管家`: `管家对话` (`personal`), `自由对话` (`personal-general`).
     - `邮件`: `当前邮件` (`mail-thread`), `全邮箱助手` (`mail-global`).
   - **`随心聊`**: Single-feature workspace — sessions render directly under `随心聊` without a redundant intermediate folder.
   - Single-tier `directory-tree` (`仅按目录树`), `agent` (`按 Agent`), and `flat` (`平铺列表`) remain available in the sidebar view menu.
2. **Origin Badge Display**: Any session carrying `workspaceOrigin` displays a compact, color-toned origin badge on the sidebar row (when not already inside a matching feature group) and active session header in `Agent 工作台`, and is searchable by its workspace/module label. Inside a matching Level-2 feature group, redundant module pills are omitted so titles have maximum horizontal room.
3. **Zero-Migration Historical Inference**: `agent-hub/contract.mjs` exports `inferWorkspaceOrigin(nativeSessionId)` which deterministically infers `workspaceOrigin` for pre-existing `library-*` DSH sessions so legacy history immediately shows accurate origin badges without requiring a store migration.
4. **Scoped In-Window Drawer + Jump to Base**:
   - Inside an extra workspace's floating `AgentChatWindow`, the session drawer filters to sessions matching `workspaceOrigin.workspace === workspaceId` (with optional sub-scope toggle for the current entity/module vs. all sessions in that workspace).
   - Every floating chat window provides a one-click **「在 Agent 工作台打开 ↗」** action that switches to `#workspace=agents` and focuses the exact same `sessionKey` (unlocking Git/Files Inspector, cross-agent Handoff, full-width timeline, and multi-thread comparison).

---

## 4. Reusable Agent Chat Window Plugin (`apps/workspace/agent-chat-window/`)

### 4.1 Strict Separation of Responsibilities
Extra workspaces (`Library`, `个人管家`, `邮件`, and future workspaces) **MUST NOT** implement their own floating windows, resize handles, snap-to-dock logic, composer cards, model/permission pickers, or DSH `conversation.content` embeds.

Instead, every extra workspace registers with **`AgentChatWindowPlugin`** under `apps/workspace/agent-chat-window/`:

| File | Responsibility |
| :--- | :--- |
| `contract.mjs` | Declarative plugin schema (`normalizeWorkspaceChatConfig`, `normalizeQuickAction`, `WORKSPACE_BADGE_TONES`), shared runtime/detailMode pub-sub (`readSharedRuntime`/`writeSharedRuntime`/`subscribeSharedRuntime`), and default persistence keys |
| `window-frame.jsx` | Reusable window chrome: floating drag-move, 8-way resize, viewport clamping, right-edge snap-to-dock preview & commit, left-drag detach, docked splitter drag, minimize to bottom-right pill, maximize/restore, keyboard support, **left attached session sub-window**, and cross-workspace singleton geometry (`open`, `mode`, `dockWidth`, `floatRect`, `drawerOpen`) |
| `chat-session-view.jsx` | Embedded UAW chat core: powered by the shared `useUawChatSession` + `useUawFind` hooks (`workspace/agents/uaw-chat-session-core.mjs`, `use-uaw-chat-session.mjs`, `use-uaw-find.mjs`, also shared with `quick-chat-view.jsx`), enforces the **Canonical 6-Band Vertical Layout**, renders `WorkspaceErrorBoundary` + `UawFindBar` + `UawTimeline` (with quote `⌘L`, side-question `⌘E`, edit-and-resend, reply branching) + `UawComposer` (`ModelEffortPicker`, `PermissionPicker`, Runtime Picker `DSH / Codex / Antigravity`, `@files`, `/` commands, uploads, `ApprovalDock`, Queue/Preempt/Steer/Stop) |
| `workspace-session-drawer.jsx` | Scoped `AgentHub` session list rendered inside the **Left Attached Session Sub-Window**: search, scope toggle (`全部 <工作区>` / `仅当前上下文`), runtime & origin badges, pin/rename/archive, `+ 新建`, and one-click jump to `Agent 工作台` |
| `quick-actions-bar.jsx` | Declarative per-workspace quick action chips supporting `'send'` (auto-send prompt), `'prefill'` (fill composer for review/paste), and `'callback'` (custom structured action such as `paper.note` / `survey.report`) |
| `AgentChatWindowPlugin.jsx` | `<AgentChatWindowProvider>` + `<AgentChatWindow>` + `useAgentChatWindow()` hook exposing imperative helpers (`open`, `close`, `focus`, `selectTab`, `sendPrompt`, `prefillComposer`, `createSession`, `selectSession`, `switchRuntime`, `openInAgentBase`) |
| `agent-chat-window.css` | Self-contained styles for window chrome, left attached sub-window, canonical `.acw-ctx-*` context strip, snap preview, quick actions, runtime switcher, and compact embedded UAW timeline/composer (built into `workspace/client.js` via `build.mjs`) |

### 4.2 Canonical 6-Band Vertical Layout Contract (All Workspaces & All Modes)
Every Agent Chat window across **every workspace** (`Library`, `个人管家`, `邮件`, and future workspaces) and **every internal mode/tab** (`论文库对话`, `论文对话`, `日志/笔记`, `剪藏`, `会议`, `资讯`, `调研`, `自由对话`, `新增待读`, `整理笔记`, `个人管家`, `当前邮件`, `全邮箱助手`) MUST strictly follow one identical 6-band top-to-bottom layout:

1. **Band 1 — Window Header (`.acw-header`, fixed `40px` height)**:
   - Left: single `[≡]` toggle button for the Left Attached Session Sub-Window (NEVER a duplicate `+` button) + status dot + workspace assistant title.
   - Center: segmented mode tabs (`.acw-tabs`).
   - Right: `[停靠/浮窗]` `[最大化]` `[最小化]`.
2. **Band 2 — Runtime & Action Strip (`.acw-runtime-strip`, `36px`, single row)**:
   - Left: shared runtime pills (`Codex` / `Antigravity` / `DSH`), synchronized globally across all workspaces.
   - Right: workspace origin badge (`.acw-origin-tag`) + **single canonical `[+]` new-session button** + `[↗]` open in Agent 工作台 + `[⚙]` settings.
3. **Band 3 — Unified Context Strip (`.acw-context-strip`, `≥34px`)**:
   - ALWAYS placed **below** Band 2 (never above the runtime strip), using `.acw-ctx-row` (`<span class="acw-ctx-tag">` + `<span class="acw-ctx-text">` + optional `.acw-ctx-tools` for `<PromptPin>` / quote-mode select / count).
   - MUST NOT contain a duplicate `新建会话` text button.
4. **Band 4 — Conditional Excerpts / Config Hint / Error Banner**:
   - `.acw-excerpts-bar` (pinned PDF/Journal/Mail quotes), `.acw-config-hint`, `.acw-error-banner`.
5. **Band 5 — Shared Timeline (`.acw-timeline-area`)**:
   - Compact `UawTimeline`.
6. **Band 6 — Bottom Composer Dock (`.acw-composer-dock`)**:
   - Declarative `QuickActionsBar` (all per-workspace & per-mode quick action chips live here — never above the runtime strip) + compact `UawComposer`.

### 4.3 Left Attached Session Sub-Window Contract
- Clicking `[≡]` opens a dedicated sibling `<aside class="acw-side-subwindow">` (`268px` wide, `8px` gap) attached directly to the **LEFT** edge of the Agent Chat window.
- **Invariant**: Opening or closing the left sub-window MUST keep the main Agent Chat window's bounding rect `(x, y, width, height)` in floating mode and `dockWidth` in docked mode **100% unchanged**.
- In floating mode, the sub-window matches the main window's exact `top`, `height`, `40px` header alignment, and `16px` border radius, moving in lockstep during drag/resize. (If dragged flush against the viewport left edge with `< 210px` room, it cleanly repositions without overlapping.)
- In maximized mode, it splits inside `.acw-stage.is-split` as a `268px` left column beside the conversation pane.
- Selecting a session or creating a new session keeps the sub-window open for rapid side-by-side browsing until dismissed via `[≡]` or `✕`.

### 4.4 Declarative Registration API (Checklist for Future Workspaces)
To add a new extra workspace on top of Agent Base:
1. Register the workspace view and topbar entry in `workspace/workbench.jsx` & `workspace/client.jsx` (44px `.lw-top` header).
2. Add its `workspaceOrigin` tone/label metadata to `agent-chat-window/contract.mjs` & `agent-hub/contract.mjs`.
3. Optionally register a host-side adapter with `ctx.agentHub.registerWorkspaceAdapter(workspaceId, { getContext, executeAction })` so external runtimes (`codex`, `antigravity`) receive live context and can trigger proposals/drafts.
4. Mount `<AgentChatWindow>` (or register via `useAgentChatWindow()`) passing declarative config:
   - `workspaceId`: `'library' | 'personal' | 'mail' | '<new>'`
   - `titleLabel`: Window/launcher label (e.g., `'研究助手'`, `'个人管家'`, `'邮件助手'`)
   - `cwd`: `libraryRoot`
   - `tabs`: `[{ id, label, sessionKey?, nativeSessionId?, workspaceOrigin, defaultProviderId?, allowRuntimeSwitch?, quickActions?, contextStrip? }]`
   - `quickActions`: `[{ id, label, title?, mode: 'send' | 'prefill' | 'callback', prompt?, onTrigger? }]`
   - `excerpts`: optional pinned selection/quote chips with remove/clear callbacks
   - `onBeforeSend`: optional async context-sync hook before dispatching a turn
   - `onTimelineLinkClick`: optional link interceptor (e.g. `https://pdf.local/cite?p=X&b=Y` in Library PDF reader)
   - `onOpenInAgentBase(sessionKey)`: switches to `Agent 工作台` and selects `sessionKey`

---

## 5. Unified Configuration & Mode Synchronization

All Agent Chat surfaces (`Agent 工作台` + every `AgentChatWindowPlugin` instance) share **one single configuration layer**:

| Setting | Source of Truth | Shared UI Control | Scope |
| :--- | :--- | :--- | :--- |
| **Runtime** (`dsh` / `codex` / `antigravity`) | `localStorage['acw.preferredRuntime.v1']` + `acw:runtime-changed` event + `UawStore.preferences.defaultProviderId` | Runtime Pills in Band 2 & Agent Base Hero | **Synchronized live across ALL workspaces & modes** (explicitly opened history rows retain their session's own runtime until switched) |
| **Window Size & Layout** (`open`, `mode`, `floatRect`, `dockWidth`, `drawerOpen`) | Module singleton `sharedState` in `window-frame.jsx` + `localStorage['acw.floatRect.v1' \| 'acw.dockWidth.v1']` | Drag / 8-edge resize / snap-to-dock / `[≡]` toggle | **Shared identically across Library, 个人管家, 邮件, and keep-alive workspaces** |
| **Model & Reasoning Effort** | Active provider `getConfig` / `updateConfig` (`config.update` RPC) + `UawStore.sessions[sessionKey].{model,effort,modelEfforts}` (per-session) + `UawStore.preferences.initialModelConfigs["providerId:targetId"]` (initial session) | `ModelEffortPicker` (unified model list + stepped effort slider) | Per-session choices persist across switches/reloads/restarts (including per-model effort memory) and re-apply on `turns.send`; initial-session defaults persist independently per `(providerId, targetId)` and are updated on initial-session config edits or `sessions.create({ rememberAsInitial: true })` |
| **Sandbox & Execution / Plan Mode** | Active provider `getConfig` / `updateConfig` (`sandbox`, `mode`) | `PermissionPicker` (4 quick presets + Sandbox & Approval/Plan pills) | Synced bidirectionally with provider & persisted |
| **Timeline Detail Mode** (`compact`/`standard`/`detailed`/`verbose`) | `localStorage['uaw.timeline.detailMode.v1']` + `UawStore.preferences.detailMode` | Settings Modal (`通用 → 工作细节展示`) + Floating/Quick Chat controls | Synchronized live across Agent Base & all workspace chat windows via custom event |
| **Unified Settings Center** | Global `UnifiedSettingsHost` (`shell.overlay` portal, `z-index: 950`) + `UawSettingsModal` + `ctx.theme` + `POST /api/siling.clipper` + embedded DSH `settings.section.view` (`models`, `general`, `remote-connection`, etc.) + embedded `TargetsManagerPanel` & `MailAccountEditor` | Canonical `WorkspaceSettingsButton` placed at the **bottom-left of the session sidebar footer** in `Agent 工作台` (with `WorkspaceUpdateButton` kept in the 44px topbar), and `WorkspaceToolbarActions` (`WorkspaceUpdateButton` + `WorkspaceSettingsButton`) at the **far right of the 44px top navigation bar** in `Library`, `个人管家`, and `邮件`, plus macOS `⌘,` / menu bar「Siling 设置…」and `⌥⌘,` shortcut. Opens the **single unified 「Siling 设置」 modal** in-place with 8 global tabs (`general`, `desktop` [full macOS client/port/backend-service/permission/pet/launcher controls], `dsh-native` [embedded DSH models, shortcuts, general & plugins], `remote-connection`, `runtimes`, `capabilities`, `bridge`, `diag`) plus all 4 workspace tabs (`ws-agents` [with inline Remote Targets manager], `ws-library` [Quick Clip + Meeting ASR & external drive archive], `ws-personal` [thresholds & FX rates], `ws-mail` [accounts list + inline MailAccountEditor]). Legacy per-module settings modals (`SettingsModal`, `TargetsModal`, `AccountModal`, inline clip/FX drawers, and normal-path macOS Preferences window) are retired/rerouted into this single modal | 100% unified across macOS & all workspaces |
| **Signal-Driven Quick Update** | `apps/workspace/workspace-release.mjs` + `workspace/shell/workspace-update-host.mjs` (`GET`/`POST /api/siling.workspace-update`) + `workspace/shell/workspace-update.jsx` (`WorkspaceUpdateButton`) + `npm run update:notify` (`node build.mjs --notify-update`) | Hidden during normal editing/builds; appears in the top-right navbar across all workspaces once the explicit `update:notify` signal publishes an `announced` build in `workspace/dist/update.js`. Clicking performs instant `clientModules.rebuilt('siling-workspace')` + page reload for frontend-only edits, or verified launcher restart (`launch.py --apply-update`) + automatic reload for host-side edits | Shared singleton poller across all workspaces |

---

## 6. Cross-Runtime Workspace Context & Action Bridge

When a user operates the Agent Chat Window inside `Library` (any of its 10 modules), `个人管家`, or `邮件` — using either `dsh` or an external runtime (`codex` or `antigravity`):
1. **`AgentHub` Workspace Adapter Registry** (`ctx.agentHub.registerWorkspaceAdapter(workspaceId, adapter)`):
   - Supports rich `actionSpecs` (`name`, `module`, `description`, `params`, `mutating`, `humanGated`) and runtime introspection via `hub.listWorkspaceAdapters()`.
   - `getContext({ module, entityId, entityTitle, sessionId, extra })` returns live module state (`promptGuide`, `summaryText`, module-scoped `availableActions`, `bridgeSessionId`).
   - `executeAction({ action, args, sessionId })` executes domain actions across **all** workspaces and Library modules (`clip.*`, `notes.*`, `journal.*`, `research_notes.*`, `meeting.*`, `paper.*`, `survey.*`, `news.*`, `queue.*`, `catalog`, `personal` [`snapshot`, `search`, `calendar`, `schedule`, `capture`, `log_checkin`, `propose`], and `mail` [`context`, `accounts`, `search`, `summarize_inbox`, `read_thread`, `read_message`, `create_draft`, `propose_triage`, `extract_to_note`, `propose_personal_task`]) with full human-confirmation safety gates (existing-doc edits, proposals, and email drafts always require human review; non-destructive new note creation proceeds when explicitly requested).
2. **Automatic Module-Scoped Context Envelope & Hygiene**:
   - On `turns.send` for non-`dsh` providers, `AgentHub` resolves the live module adapter context (`promptCompact: true`) and attaches a compact, module-scoped `<workspace_context>` block containing only non-empty active state (bounded previews for clips, notes, papers, surveys, daily news, meetings, personal manager, or fenced untrusted email threads — full details remain available on demand via `uaw_workspace_context` / domain read actions), adapted external action instructions (no DSH-only tool name contradictions, workspace-scoped approval rules, and omitting fallback shell CLI heredocs when `uaw-bridge` MCP is auto-mounted).
   - **First-Turn Deduplication & Delta Refresh**: Static prompt guides, action specs, and invocation docs are injected once per `(workspace, module, bridgeSession, transport)` scope (`sessionMeta.workspacePromptState`); unchanged follow-up turns inject zero wrapper, while state/entity mutations inject only a compact `delta="true"` block. Adapter-less workspaces (`quick-chat`) and opted-out free-chat modules (`personal-general`, `library/general`) inject no `<workspace_context>` wrapper.
   - **UI & Metadata Envelope Stripping (`agent-hub/contract.mjs` → `stripInjectedPromptEnvelopes` / `cleanSessionSnippet`)**: All leading injected envelopes (`<workspace_context>`, `<!-- uaw-bot-context -->`, `<!-- uaw-branch-context -->`) are stripped from rendered user bubbles, edit-and-resend inputs, Codex/Antigravity session titles/previews (including SQLite queries), branch/handoff prompts, and side-question context so chat history stays completely clean.
   - For the `dsh` provider, native in-process Cordis tools (`siling_clip`, `siling_journal`, `siling_notes`, `siling_meeting`, `siling_research`, `siling_survey`, `siling_daily_news`, `library_reading_queue`, `siling_catalog`, `personal_manager`, `siling_mail`) share the exact same underlying action handlers as the bridge.
3. **Dual Native Execution Transport (Zero-Config Auto-Mounted MCP + Shell-Safe Loopback Bridge CLI)**:
   - **Auto-Mounted MCP (`agent-hub/cross-agent-mcp.mjs` → `CompanionServer`)**: Exposes `uaw_workspace_list`, `uaw_workspace_context`, and `uaw_workspace_action` (with standard MCP `annotations`: `readOnlyHint` for read tools; `destructiveHint: false, openWorldHint: false` for local workspace actions) so Codex/Antigravity can invoke workspace tools directly with typed JSON arguments and without hitting shell sandbox restrictions:
     - `AgentHub.getMcpBridgeSpec(providerId)` supplies the live local stdio MCP descriptor (`command`, `args`, `env: { UAW_RUNTIME_FILE, UAW_SOURCE_PROVIDER }`) whenever `CompanionServer` is running (never mutating user global config files).
     - **Codex (`agent-plugins/codex`)**: Automatically appends official `-c mcp_servers.uaw-bridge.*=...` TOML overrides on local `codex app-server --stdio` connections (`buildCodexMcpArgs`) and forwards `mcpServer/elicitation/request` (`codex_approval_kind: "mcp_tool_call"`) to UAW's interactive approval flow instead of silently declining.
     - **Antigravity (`agent-plugins/antigravity`)**: Automatically attaches official ACP `McpServerStdio[]` (`env` as `{ name, value }[]`, `buildAcpMcpServers`) on local `session/new`, `session/load`, `session/resume`, and `session/fork`. Remote SSH/WS targets skip local loopback MCP injection cleanly.
   - **Loopback Bridge CLI (`agent-hub/workspace-bridge-cli.mjs`)**: Fallback transport connecting strictly to `AgentHub`'s dedicated per-process Bearer-authenticated loopback bridge listener (`127.0.0.1:<ephemeralPort>`, descriptor persisted with `0o600` at `$DSH_HOME/uaw/bridge.json` and never overwritten by DSH main-server origins). Supports `list`, `describe <workspace>`, `--json`, `--json-file`, and shell-safe `--stdin` for long Markdown payloads.
4. **Instant UI Sync (`workspace.updated` SSE)**:
   - Mutating DSH tools and bridge actions emit `'workspace.updated'` on `/api/uaw.events`; every workspace view subscribes via `subscribeWorkspaceUpdates()` so new notes, proposals, drafts, insights, metadata changes, and queue updates appear immediately without waiting for polling intervals.

---

## 7. Safety & Verification Invariants

1. **Human Confirmation Gates Preserved**: Proposals (`personal_manager.propose`, `siling_clip.propose`, `siling_meeting.propose`, `siling_journal.propose`, `siling_mail.create_draft` / `propose_triage`) NEVER auto-commit or auto-send without human UI confirmation, regardless of runtime (`dsh`, `codex`, `antigravity`).
2. **Zero Submodule Edits**: `vendor/deepseek-harness/` remains completely unmodified.
3. **No Cross-Workspace Window Duplication**: Mail, Personal Manager, and Library all mount `<AgentChatWindow>` from `apps/workspace/agent-chat-window/`; `MailNativeChat` is retired.
4. **Verification Suite**:
   - Unit tests for `DshProvider`, `workspaceOrigin` inference & persistence, `WorkspaceAdapter` bridge, `AgentChatWindow` contract & state helpers, plus full existing `npm test` suite.
   - Real build (`npm run build`) and Playwright / browser E2E verification on an isolated port (`3088`) confirming:
     - Topbar order (`Agent 工作台 | Library | 个人管家 | 邮件`, 44px parity)
     - Floating / drag-move / snap-to-dock / minimize / maximize chat window in Library, 个人管家, and 邮件
     - Per-workspace quick buttons & unified `ModelEffortPicker` / `PermissionPicker` / Runtime switcher
     - Sessions created in `Agent 工作台`, `Library`, `个人管家`, `邮件`, and `随心聊` grouped cleanly by workspace first and then partitioned by directory tree inside `Agent 工作台`'s sidebar!
