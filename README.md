<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/siling-readme-hero-light.png" />
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/siling-readme-hero-dark.png" />
    <img src="assets/brand/siling-readme-hero-dark.png" alt="Siling（硅绫 / 司灵）— 本地优先的多 Agent 工作台、原生桌面助手与个人知识生产力平台" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#模块能力概览">模块能力</a> ·
  <a href="docs/ARCHITECTURE.md">系统架构</a> ·
  <a href="docs/AGENT_BASE_WORKSPACE_SPEC.md">Agent Base 规范</a> ·
  <a href="apps/desktop-macos/README.md">macOS 桌面应用</a> ·
  <a href="#文档导航">文档导航</a>
</p>

# Siling（硅绫 / 司灵）

**Siling** 是一个**本地优先（Local-First）的多 Agent 工作台、桌面智能助手与个人知识/生产力平台**。

项目最初从本地论文库（Library）起步，如今已演进为以 **「Agent 工作台（Unified Agent Workspace）」为主底座**、向下兼容多种原生 Agent 运行时、向上承载多领域扩展工作区与原生桌面陪伴能力的完整个人工作系统：

- **统一多 Agent 底座（`Agent 工作台`）**：在一个本地工作台里同时调度与管理 `DSH 内置`、`Codex CLI`、`Antigravity CLI` 与 `ChatGPT 网页` 等原生运行时，保留各自的原生认证、额度、模型/推理深度、权限审批与会话历史，并提供 Git Graph / Worktrees、本地与 SSH 交互式终端、Persistent Bots 工作室、定时自动化中心、跨 Agent 会话交接（Handoff）与 Prompt 咨询。
- **原生 macOS 桌面应用与悬浮伙伴（`Siling.app`）**：无 Electron 的原生 Swift + `WKWebView` 独立桌面应用，内置融合 44px 标题栏、开机自启与后端托管、Codex V2 透明桌面宠物（默认「乐正绫」，16 方向视线跟踪与 Agent 状态联动）、会议双轨录音（Core Audio Process Tap）、跨应用随手剪藏与拖拽入篮、「随心聊（`⌥S`）」置顶浮窗与新邮件轻量提醒。
- **多领域扩展工作区（共享同一套浮窗 Agent Chat 与统一设置中心）**：
  - **Library（科研与知识工作区）**：论文库检索与 PDF 精读（含原文引用定位）、First Impression 与分层笔记、跨论文比较矩阵、待读清单、每日资讯 / arXiv 自动抓取、深度调研、具身学习日志与普通笔记（Milkdown Crepe 所见即所得 + CodeMirror 6 + YAML 检索元信息 + Obsidian 双链）、随手剪藏、会议语音转写与纪要、Prompt 与 Skill 管理。
  - **个人管家（Personal Manager）**：今日视角、交互式 FullCalendar 日程与时间块排期、事项与承诺雷达、多币种订阅与生活支出跟踪、目标与防偏航体检，支持人工确认门禁的 AI 提案。
  - **邮件（Mail）**：基于本地 IMAP/SMTP 与 SQLite FTS5 的多邮箱统一收件箱（Gmail / 高校 Coremail / O365 / QQ / 自定义 IMAP），macOS Keychain 凭据托管、严格沙箱 HTML 渲染、Agent 检索/摘要/草稿与分诊提案（硬约束：绝不自动发信或永久删信）。
- **浏览器伴随扩展（Chrome MV3）**：通过纯本地回环 DOM 桥接连接已登录的 `chatgpt.com`，支持双向实时对话、模型/推理档位同步、跨 Agent 咨询优化 Prompt 与历史会话导入（零 Cookie 权限、绝不绕过人机验证）。

---

## 核心架构与仓库布局

Siling 将**软件代码仓库（`CODE_ROOT`）**与**个人数据、语料及运行态（`Data/` / `SILING_HOME`，Git 忽略）**严格分离，详情见 [docs/DIRECTORY_STRUCTURE.md](docs/DIRECTORY_STRUCTURE.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：

```text
Siling/
├── apps/
│   ├── desktop-macos/        # 原生 macOS 应用（Siling.app：WKWebView 主窗、桌宠、双轨录音、剪藏、随心聊）
│   ├── workspace/            # Siling Workspace 主前端与 Cordis 宿主插件（Agent 工作台 / Library / 个人管家 / 邮件）
│   └── browser-extension/    # Chrome MV3 ChatGPT 网页伴随扩展
├── services/
│   └── library-api/          # Python 后端服务（论文入库、解析、混合检索、偏好演进、记忆提案、研究笔记 CLI、调度器）
├── vendor/
│   └── deepseek-harness/     # 上游 DeepSeek Harness Git 子模块（零侵入，禁止直接修改）
├── assets/brand/             # Siling 品牌矢量 Logo 与应用图标资产
├── scripts/                  # 启动、语料导入、库存盘点、外置盘归档、独立 LLM 调试与目录迁移脚本
├── docs/                     # 系统架构、底座规范、接口契约、前端工程与写作规范
├── skills/                   # 仓库内置 Agent Skill 包（paper-reading / research-library / research-notes / source-to-markdown / personal-manager / frontend-engineering / workspace-update）
└── Data/                     # Git 忽略的个人数据与运行态根目录（SILING_HOME，默认 <repo>/Data）
```

### 核心设计原则

1. **Agent Base + 扩展工作区**：顶栏统一 44px 导航（`Agent 工作台 | Library | 个人管家 | 邮件`），所有扩展工作区复用同一套 `apps/workspace/agent-chat-window/` 浮窗/停靠 Agent Chat 与统一设置中心，会话自动带 `workspaceOrigin` 归入 `Agent 工作台`。权威规范见 [docs/AGENT_BASE_WORKSPACE_SPEC.md](docs/AGENT_BASE_WORKSPACE_SPEC.md)。
2. **零侵入上游底座**：所有工作台与多 Agent 能力均以独立 Cordis 插件形式挂载，不修改 `vendor/deepseek-harness/` 子模块。
3. **本地优先与人工确认门禁**：SQLite、本地 Markdown 与受限本地 JSON 构成权威状态（可选外部镜像如 Mem0 / Graphiti 仅作镜像，不替代本地真源）；AI 产生的笔记修订、记忆提案、日程批量调整、邮件草稿与整理提案均需人工审阅确认，不静默覆盖或自动发信/删信。

---

## 快速开始

### 1. 初始化仓库与子模块

克隆仓库后，先拉取固定版本的 `vendor/deepseek-harness/` 子模块：

```bash
git submodule update --init --recursive
```

### 2. 启动 Siling 工作台（推荐）

#### 方式 A：原生 macOS 桌面应用（`Siling.app`）

构建并安装到 `/Applications/Siling.app`（详细功能与系统权限说明见 [apps/desktop-macos/README.md](apps/desktop-macos/README.md)）：

```bash
cd apps/desktop-macos
./test_core.sh
./build_app.sh
```

安装后可直接从「应用程序 / Spotlight / 程序坞」打开 `Siling.app`，双击即自动托管本地 `Library API (8787)` 与 `Siling Workspace (3081)`，并在 `⌘,` 偏好设置或工作台右上角 `⚙ 设置` 中配置开机自启、休眠策略、桌面宠物与快捷键。

#### 方式 B：命令行统一启动器

在仓库根目录执行统一启动脚本（复用或拉起本机 `Library API (8787)`、`Siling Workspace (3081)` 及桌面助手，默认主工作区端口 `3081`，Git linked worktree 默认 `3082`）：

```bash
python3 apps/workspace/launch.py
```

常用参数与辅助入口：
- 仅启动或重启后台服务而不弹窗：`python3 apps/workspace/launch.py --restart --no-open`
- 跳过拉起桌面悬浮助手：`python3 apps/workspace/launch.py --no-clipper`
- 指定外部 DSH 路径：`python3 apps/workspace/launch.py --dsh /path/to/deepseek-harness`
- 工作区快速热更新信号（完成 `apps/workspace/` 修改后在前端右上角触发「快速更新」按钮，详见 [skills/workspace-update/SKILL.md](skills/workspace-update/SKILL.md)）：
  ```bash
  npm --prefix apps/workspace run update:notify
  ```

#### 方式 C：安装 ChatGPT 网页伴随扩展（可选）

在 Chrome / Edge / Arc 打开 `chrome://extensions/` → 开启「开发者模式」→「加载已解压的扩展程序」选择 `apps/browser-extension/`，然后在工作台 **「设置 → 协作与扩展」** 复制连接配置即可启用双向桥接。详见 [apps/browser-extension/README.md](apps/browser-extension/README.md)。

---

## 模块能力概览

| 模块 / 工作区 | 路径 | 核心能力 | 详细文档 |
| --- | --- | --- | --- |
| **Agent 工作台（主底座）** | `apps/workspace/agent-hub/`<br>`apps/workspace/agent-plugins/`<br>`apps/workspace/workspace/agents/` | 多运行时统一会话（DSH / Codex / Antigravity / ChatGPT 网页）、本地与远程 SSH/WS 项目树、Git Changes / Graph / Worktrees、交互式 PTY 终端、Persistent Bots 工作室、多 Agent 定时自动化、跨 Agent 交接与 MCP 桥接 | [apps/workspace/README.md](apps/workspace/README.md)<br>[docs/AGENT_BASE_WORKSPACE_SPEC.md](docs/AGENT_BASE_WORKSPACE_SPEC.md)<br>[docs/UNIFIED_AGENT_WORKSPACE_DESIGN.md](docs/UNIFIED_AGENT_WORKSPACE_DESIGN.md) |
| **原生 macOS 应用** | `apps/desktop-macos/` | 独立 `WKWebView` 主窗（融合标题栏、原生偏好设置、后台托管）、Codex V2 桌宠、双轨会议录音、划词/拖拽随手剪藏、随心聊浮窗、新邮件轻提醒 | [apps/desktop-macos/README.md](apps/desktop-macos/README.md) |
| **Library 科研与知识库** | `apps/workspace/workspace/{library,notes,capture}/`<br>`apps/workspace/paper-index/`<br>`services/library-api/` | 论文检索与 PDF 精读、分层笔记与比较矩阵、待读清单、每日资讯与 arXiv 抓取、深度调研、具身学习日志与普通笔记、随手剪藏、会议转写纪要、Prompt & Skill 管理 | [apps/workspace/README.md](apps/workspace/README.md)<br>[docs/CODEX_WORKFLOW.md](docs/CODEX_WORKFLOW.md)<br>[docs/SINGLE_PAPER_WORKFLOW.md](docs/SINGLE_PAPER_WORKFLOW.md) |
| **个人管家** | `apps/workspace/workspace/personal/`<br>`skills/personal-manager/` | 今日聚焦、FullCalendar 交互日程与时间块排期、事项与承诺、多币种订阅与生活支出、目标与防偏航体检、人工门禁 AI 提案与同源 CLI | [docs/PERSONAL_MANAGER_DESIGN.md](docs/PERSONAL_MANAGER_DESIGN.md)<br>[skills/personal-manager/SKILL.md](skills/personal-manager/SKILL.md) |
| **邮件工作区** | `apps/workspace/mail-hub/`<br>`apps/workspace/workspace/mail/` | 本地优先多账号 IMAP/SMTP、SQLite FTS5 全文检索、线程归组、Keychain 凭据托管、双层清洗沙箱阅读、Agent 摘要/起草/分诊提案与笔记归档 | [apps/workspace/README.md](apps/workspace/README.md) |
| **ChatGPT 伴随扩展** | `apps/browser-extension/` | Chrome MV3 双向 DOM 桥接、网页模型与推理深度同步、跨 Agent Prompt 优化咨询、历史对话一键同步 | [apps/browser-extension/README.md](apps/browser-extension/README.md) |

---

## Library API、CLI 与无头科研工作流

除桌面与 Web 工作台外，Siling 的科研库与研究笔记仍支持**纯 CLI / Codex 无头工作流**（无需启动图形界面）：

- **Codex 每日论文流程**：由 Codex 定时调用 `worker --prepare-only` 完成抓取、解析与索引，直接阅读本地原文并生成日报，详见 [docs/CODEX_WORKFLOW.md](docs/CODEX_WORKFLOW.md)。
- **Chat-first 研究笔记**：在对话中使用 `$research-notes` 或通过 `python3 -m backend.cli notes --help` 维护带历史版本与来源引用的研究笔记，详见 [skills/research-notes/SKILL.md](skills/research-notes/SKILL.md) 与 [operations.md](skills/research-notes/references/operations.md)。
- **外置盘归档**：使用 `python3 scripts/offload_storage.py` 预览、`--apply` 将满足条件的临时材料及历史输出迁移至外置盘并保留符号链接，详见 [docs/STORAGE_OFFLOAD.md](docs/STORAGE_OFFLOAD.md)。

### 常用后端命令

所有后端命令在仓库根目录运行，先设置 Python 模块路径：

```bash
export PYTHONPATH=services/library-api
```

```bash
# 查看全部 CLI 子命令
python3 -m backend.cli --help

# 初始化本地 SQLite 数据库并导入本地 PDF 语料
python3 -m backend.cli init-db
python3 scripts/seed_local_corpus.py

# 手动入库、记录反馈与生成推荐
python3 -m backend.cli ingest \
  --id demo-paper \
  --title "Learned Query Optimization" \
  --abstract "A paper about query optimization and robust cost models." \
  --tags "query optimization, learned cost model"
python3 -m backend.cli feedback --paper-id demo-paper --event liked
python3 -m backend.cli recommend --limit 10
python3 -m backend.cli profile --top 20

# 审阅偏好记忆提案（模型仅产出提案，不直接改写偏好档案）
python3 -m backend.cli memory pending
python3 -m backend.cli memory list
python3 -m backend.cli memory search --query "query optimization"
python3 -m backend.cli memory accept --proposal-id <proposal-id>
python3 -m backend.cli memory reject --proposal-id <proposal-id> --reason "not stable"
python3 -m backend.cli memory consolidate
python3 -m backend.cli memory history --memory-id <memory-id>

# 每日论文抓取、解析与日报归档（默认抓取 arXiv cs.DB，3 天重叠窗口，保留受保护论文 PDF）
python3 -m backend.cli worker --once --prepare-only
python3 -m backend.cli worker --once --limit 10
python3 -m backend.cli worker --once --arxiv-lookback-days 7
python3 -m backend.cli worker --once --arxiv-categories cs.DB --arxiv-page-size 100
python3 -m backend.cli worker --once --no-arxiv
python3 -m backend.cli daily-report --date 2026-08-05 --reuse-cached
python3 -m backend.cli worker --limit 20   # 常驻每日 05:00 调度

# 单独启动 Library HTTP API 服务（默认 127.0.0.1:8787，同时内置 05:00 调度器）
python3 -m backend.cli web --host 127.0.0.1 --port 8787
# 或使用封装脚本：
sh scripts/start_web.sh
sh scripts/start_web.sh 127.0.0.1 8788
```

`scripts/llm_request.py` 为零第三方依赖的独立 OpenAI 兼容调试脚本，可在不触碰数据库的情况下验证模型连通性：

```bash
python3 scripts/llm_request.py
python3 scripts/llm_request.py --prompt "请用中文回答：现在的模型连接是否正常？"
python3 scripts/llm_request.py --stream
```

### 环境变量配置（`.env`）

项目根目录 `.env` 会在启动时自动加载（已加入 `.gitignore`，进程环境变量优先级更高）：

```text
# 数据根目录（默认 <repo>/Data；迁移前自动回退旧布局）
SILING_HOME=/path/to/Siling/Data

# OpenAI 兼容模型客户端（可选，用于后端记忆提案与论文分析）
SILING_LLM_API_KEY
SILING_LLM_MODEL
SILING_LLM_BASE_URL                  # 默认 https://api.openai.com/v1
SILING_LLM_TIMEOUT                   # 秒，默认 60
SILING_LLM_MODEL_EFFORT              # 可选 reasoning_effort，如 max
SILING_LLM_MAX_RETRIES               # 临时 TLS/5xx 重试次数，默认 2
SILING_LLM_RETRY_BACKOFF             # 初始退避秒数，默认 0.75
SILING_MEMORY_MIN_SUPPORT            # 默认 2 条独立反馈事件
SILING_MEMORY_AUTO_ACCEPT_CONFIDENCE # 默认 0.85

# 文档解析器（默认本地解析；可选 MinerU 托管 API 或本地 MinerU HTTP 服务）
SILING_DOCUMENT_PARSER=default       # 设为 mineru 启用 MinerU
MINERU_BACKEND=pipeline
MINERU_TIMEOUT=120
# 托管 v4 API 设置 MINERU_API_TOKEN（兼容别名 MINERU_API_KEY）；本地服务设置 MINERU_API_URL=http://127.0.0.1:8000
# 检查脱敏后的生效配置：python3 -m backend.cli config mineru

# arXiv 抓取、留存与调度配置
SILING_ARXIV_ENABLED=true
SILING_ARXIV_CATEGORIES=cs.DB
SILING_DAILY_WINDOW_DAYS=3           # 需要更宽窗口时可设为 10
SILING_ARXIV_LOOKBACK_DAYS=3         # 覆盖每日窗口；历史回填可用 all
SILING_ARXIV_PAGE_SIZE=100
SILING_ARXIV_MAX_PAGES=20
SILING_ARXIV_REQUEST_DELAY=3
SILING_ARXIV_TIMEOUT=30
SILING_ARXIV_MAX_RETRIES=3
SILING_ARXIV_USER_AGENT=...
SILING_AUTO_DOWNLOAD=true
SILING_AUTO_ANALYSIS=true
SILING_ARXIV_RETENTION_DAYS=7        # 未标记 PDF 留存期（liked/saved/starred 受保护）
SILING_WORKER_SCHEDULE_TIME=05:00
SILING_WORKER_SCHEDULE_ENABLED=true
SILING_DAILY_REPORT_DIR=data/output/daily_reports

# 可选外部记忆镜像（非本地真源，失败不影响 SQLite）
SILING_MEM0_ENABLED=false
SILING_GRAPHITI_ENABLED=false
```

---

## 开发与验证

```bash
# 1. 工作台前端与 Cordis 插件构建与单测
cd apps/workspace && npm run build && npm test

# 2. Library Python 后端测试
PYTHONPATH=services/library-api python3 -m unittest discover -s services/library-api/tests -p 'test_*.py'

# 3. macOS 原生核心库测试
cd apps/desktop-macos && bash test_core.sh
```

更多浏览器 E2E 验收命令见 [apps/workspace/README.md](apps/workspace/README.md) 与 [docs/FRONTEND_ENGINEERING_GUIDE.md](docs/FRONTEND_ENGINEERING_GUIDE.md)；面向 Agent 的操作与开发准则见 [AGENTS.md](AGENTS.md)。

---

## 文档导航

- **架构与目录**：[系统架构（docs/ARCHITECTURE.md）](docs/ARCHITECTURE.md) · [目录结构与路径解析（docs/DIRECTORY_STRUCTURE.md）](docs/DIRECTORY_STRUCTURE.md) · [跨模块接口契约（docs/INTERFACES.md）](docs/INTERFACES.md)
- **Agent 底座与工作区规范**：[Agent Base 架构规范（docs/AGENT_BASE_WORKSPACE_SPEC.md）](docs/AGENT_BASE_WORKSPACE_SPEC.md) · [Unified Agent Workspace 设计与 ADR（docs/UNIFIED_AGENT_WORKSPACE_DESIGN.md）](docs/UNIFIED_AGENT_WORKSPACE_DESIGN.md) · [前端工程规范（docs/FRONTEND_ENGINEERING_GUIDE.md）](docs/FRONTEND_ENGINEERING_GUIDE.md) · [个人管家设计规范（docs/PERSONAL_MANAGER_DESIGN.md）](docs/PERSONAL_MANAGER_DESIGN.md)
- **子应用文档**：[Siling Workspace（apps/workspace/README.md）](apps/workspace/README.md) · [macOS 桌面应用（apps/desktop-macos/README.md）](apps/desktop-macos/README.md) · [ChatGPT 伴随扩展（apps/browser-extension/README.md）](apps/browser-extension/README.md) · [品牌资产规范（assets/brand/README.md）](assets/brand/README.md)
- **科研阅读与笔记规范**：[统一笔记元信息（docs/NOTE_METADATA_SPEC.md）](docs/NOTE_METADATA_SPEC.md) · [单篇阅读流程（docs/SINGLE_PAPER_WORKFLOW.md）](docs/SINGLE_PAPER_WORKFLOW.md) · [论文导读指南（docs/PAPER_READING_GUIDE.md）](docs/PAPER_READING_GUIDE.md) · [论文精读笔记规范（docs/PAPER_NOTE_GUIDE.md）](docs/PAPER_NOTE_GUIDE.md) · [领域深度调研规范（docs/RESEARCH_SURVEY_GUIDE.md）](docs/RESEARCH_SURVEY_GUIDE.md) · [Codex 每日流程（docs/CODEX_WORKFLOW.md）](docs/CODEX_WORKFLOW.md) · [社区雷达（docs/COMMUNITY_RADAR.md）](docs/COMMUNITY_RADAR.md) · [外置盘归档（docs/STORAGE_OFFLOAD.md）](docs/STORAGE_OFFLOAD.md)
