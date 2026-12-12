# Siling Workspace（多 Agent 工作台与多域融合工作区）

`apps/workspace/` 是 **Siling** 的主 Web 工作台与 Cordis 宿主插件集合，以 **「Agent 工作台」为主底座**，向下接入多种原生 Agent 运行时，向上统一承载 **Library（科研与知识）**、**个人管家（Personal Manager）** 与 **邮件（Mail）** 等领域工作区。

## 使用

在 macOS 上推荐使用原生独立桌面应用 **`/Applications/Siling.app`**（由 `apps/desktop-macos/build_app.sh` 构建安装，双击自动托管本地 `Library API (8787)` 与 `Siling Workspace (3081)`）；也可以在仓库根目录运行 `python3 apps/workspace/launch.py`、双击同目录的 `启动 Siling.command`，或使用可选的轻量启动器 `/Applications/Library Workspace.app`（由 `./macos-launcher/build_launcher_app.sh` 构建，按住 `Option (⌥)` 双击可弹出重启/停止控制面板）。启动器复用或拉起本机 Library API（8787），从项目内已构建的 `vendor/deepseek-harness/` 子模块启动专用 Web 实例（主工作区默认 `3081`，Git linked worktree 默认 `3082`），并打开桌面窗口或默认浏览器。DSH 源码在其他位置时，传入 `--dsh /path/to/deepseek-harness`。完成工作台代码改动后，可执行 `npm run update:notify` 发送快速更新信号，让浏览器与桌面端顶栏右上角出现「快速更新」按钮（详见 [skills/workspace-update/SKILL.md](../../skills/workspace-update/SKILL.md)）。

顶部导航栏左侧以 **「Agent 工作台」为主底座**，后接 **「Library / 个人管家 / 邮件」** 等扩展工作区（唯一权威架构规范见 [AGENT_BASE_WORKSPACE_SPEC.md](../../docs/AGENT_BASE_WORKSPACE_SPEC.md)），支持一键互切并自动记住上次打开的工作区（跨刷新与新标签页生效，也支持 `?workspace=agents|library|personal|mail` 直达）。所有工作区顶部导航栏最右侧统一放置 **快速更新按钮（有发布信号时出现）** 与 **⚙ Siling 设置** 入口（桌面端 `⌘,` 与网页 `⌥⌘,` 均直达此处），原地弹出**唯一统一的「Siling 设置」中心**：全局通用包含 `常规与外观`、`Siling 桌面应用`（完整整合原 macOS 偏好设置、端口切换、后台服务启停与日志、TCC 签名重置、桌宠与快捷启动器）、`模型与底层设置`（内嵌 DSH 原生模型提供商/API Key、底层快捷键、会话偏好与插件）、`远程连接`（二维码配对）、`运行时与额度`、`同步与能力`、`协作与扩展`、`连接与诊断`；工作区设置常驻全部四个工作区页（`Agent 工作台` 内嵌远程 SSH/WS 目标管理、`Library 设置` 整合随手剪藏与会议语音转写/外置盘归档、`个人管家设置` 整合阈值与多币种汇率、`邮件工作台设置` 内嵌多邮箱账号添加与编辑表单），不再弹出分散的二级设置窗口。原「普通对话」已融入 `Agent 工作台` 的内置 `DSH` 运行时（`agent-plugins/dsh/index.mjs`，与 `Codex CLI`、`Antigravity CLI`、`ChatGPT 网页` 并列作为 `agent-hub` 标准插件）。所有扩展工作区（Library、个人管家、邮件）统一挂载可复用的 **`agent-chat-window/` 浮窗插件**：共享同一套窗口样式、最小化、右侧自动吸附停靠、自由拖动缩放与运行时/模型/推理强度/权限模式配置，各工作区仅声明专属快捷按钮与上下文；在任一扩展工作区调用 Agent Chat 产生的会话都会自动带 `workspaceOrigin` 归入 `Agent 工作台` 侧栏对应的工作区与功能分组，并支持一键跳转到 `Agent 工作台` 查看完整 Inspector 或跨 Agent 交接（Handoff）。

## Unified Agent Workspace（统一多 Agent 工作台）

「Agent 工作台」是 Siling 的默认顶层主工作区，将多个原生 Agent 产品作为独立的 Cordis 插件接入同一个前端入口（设计文档与 ADR 见 [UNIFIED_AGENT_WORKSPACE_DESIGN.md](../../docs/UNIFIED_AGENT_WORKSPACE_DESIGN.md)）：

- **插件化架构（零侵入 `vendor/deepseek-harness/` 子模块）**：
  - `agent-hub/`（`unified-agent-hub` 插件）通过 Cordis `ctx.provide('agentHub', hub)` 提供统一服务、`GET /api/uaw.events`（实时 SSE）、`POST /api/uaw.rpc`、`POST /api/uaw.upload`、`GET /api/uaw.asset` 路由、本地/远程 PTY 终端管理（`terminal-pty.mjs`）、Git Worktree 生命周期管理（`worktrees.mjs`）、Persistent Bots 引擎（`bots.mjs`）、跨 Agent 自动挂载 MCP（`cross-agent-mcp.mjs`）以及跨运行时 `WorkspaceAdapter` + `workspace-bridge-cli.mjs` 桥接。
  - `agent-plugins/dsh/`（`unified-agent-dsh` 插件）将 DeepSeek Harness 内置原生 Agent 封装为标准 Runtime 插件，直接复用全部 Library / 个人管家 / 邮件内置工具与上下文，并与 UAW 共用同一套模型/推理强度/沙箱/Plan 模式配置。
  - `agent-chat-window/`（可复用 Agent Chat 浮窗插件）为 Library、个人管家、邮件及未来工作区提供统一的悬浮/吸附停靠/最小化/移动缩放窗口、左侧附着会话子窗口、声明式快捷按钮栏以及嵌入式 UAW 对话引擎。
  - `agent-plugins/codex/`（`unified-agent-codex` 插件）对接原生 `codex app-server` JSON-RPC 2.0（自动发现 `PATH` / VS Code 扩展 / ChatGPT.app 中的 `codex`），保留原生 `~/.codex` 认证、订阅配额与重置窗口、模型与 Reasoning Effort、审批/沙箱配置、全部历史线程及运行中 `turn/steer`。
  - `agent-plugins/antigravity/`（`unified-agent-antigravity` 插件）对接原生 `agy acp --stdio`（ACP JSON-RPC 2.0）与 `agy usage --json`，保留 Google 账号/订阅层级、多模型组实时配额、`model`/`thought_level`/`mode` 双向同步、原生 Slash 命令、图片附件及交互式权限审批。
  - `agent-plugins/chatgpt-web/`（`unified-agent-chatgpt-web` 插件）通过 `apps/browser-extension/` 伴随扩展实现与已登录 `chatgpt.com` 的纯本地回环双向 DOM 桥接，支持流式对话、模型/推理档位同步与跨 Agent Prompt 咨询。
  - 未来接入新的 Agent 运行时，只需新建一个 `export const inject = ['agentHub']` 的 Cordis 插件并实现 `agent-hub/contract.mjs` 契约，无需修改核心枢纽或前端。
- **统一会话管理、项目树与显式跨 Agent 迁移**：左侧栏采用工作区优先双层分组（`Agent 工作台` 按本地/远程 SSH 项目目录与 Git Worktree 组织；`Library / 个人管家 / 邮件` 按功能模块组织；`随心聊` 独立分组），聚合全部运行时卡片、剩余额度条与历史会话，支持筛选、置顶、重命名、归档与原生 Fork；严格区分「新建会话时切换默认 Agent」与「保留原会话不变、将上下文与血缘链接交接到目标 Agent 的新会话（Session Handoff）」。
- **工程检视器、交互终端、Bots 与自动化**：支持流式 Markdown、KaTeX 公式、语法高亮代码块、用户消息内联编辑重发与按轮次分支、点击 `file:line` / `file://` 在右侧检视器定位源码行；右侧 Inspector 集成 **Git Changes / 多泳道 SVG Git Graph / Worktrees 生命周期管理** 与 **真 PTY 交互式终端**（支持本地 `$SHELL` 与远程 SSH 终端，及一键 `@terminal` 发给 Agent）；内建 **Persistent Bots 工作室**（`SOUL.md` / `MEMORY.md` / 工作项 Items / 哈希锚定记忆整理 / 定时计划）、**统一多 Agent 定时自动化中心**、**跨 Agent Prompt 优化咨询** 以及通过 OpenSSH 隧道（读取 `~/.ssh/config` 主机预设并浏览远端目录）或 Codex 原生 WebSocket 接入远程服务器 CLI。

验证命令：

```sh
npm run build
npm test
node tests/uaw-browser.mjs
node tests/mail-browser.mjs
```

## 邮件工作台（多邮箱统一管理 + Agent Chat Native）

「邮件」是独立的顶层工作区（`#workspace=mail` / `?workspace=mail`，`shell.overlay` keep-alive 瞬切），采用路线 1 嵌入式开源协议栈（`ImapFlow` + `postal-mime` + `Nodemailer` + `sanitize-html` + `DOMPurify` + `Turndown` + Node 内置 `SQLite FTS5`）：

- **多邮箱聚合与预设（`mail-hub/`）**：独立 Cordis 插件 `siling-mail-hub` 提供 `ctx.mailHub` 及 `GET /api/mail.events`（SSE 实时推送）、`POST /api/mail.rpc`、`GET /api/mail.asset`、`POST /api/mail.upload`、`GET /api/mail.oauth.callback`（内置 OAuth 2.0 PKCE 回调）。内置**谷歌邮箱（应用密码 / OAuth2 / `email-oauth2-proxy`）**、**学校邮箱（Coremail/通用 IMAP、Outlook O365 教育版 OAuth2、腾讯/网易/阿里企业邮与 `DavMail` 本地代理）**、**QQ 邮箱（16 位授权码 + RFC 2971 IMAP ID）**与自定义 IMAP/SMTP，支持按邮箱域名自动推荐配置；凭证在 macOS 上托管于系统 **Keychain**（测试/降级环境使用 `0o600` AES-256-GCM 本地加密库）。
- **Foxmail 级本地优先体验与安全沙箱**：左侧统一收件箱（全部收件箱 / 未读 / 星标 / 草稿箱 / 已发送 / 已归档 / 废纸篓）+ 分账号文件夹树；本地 SQLite WAL + FTS5/中文跨邮箱检索与 RFC 5256 往来线程归组；后台增量同步 + IMAP IDLE 监听 + 双向状态写回。HTML 邮件经服务端 `sanitize-html` + 浏览器 `DOMPurify` 双重清洗后放入严格 `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">`，默认拦截外部追踪像素并支持按需加载；附件通过受限认证路由安全下载。
- **Agent Chat Native 与安全边界**：右侧可折叠/拖拽原生 DSH Agent 对话栏支持「当前邮件对话」与「全邮箱助手」双模式、划词固定引用、快捷指令按钮，通过 `siling:mail`（含不可信数据围栏防 Prompt Injection）与 `siling_mail` 工具完成跨邮箱检索、往来阅读、未读汇总、起草回复草稿（`create_draft`）、提交批量整理提案（`propose_triage`）及一键归档到「普通笔记 / 具身学习日志」（统一 Layer 0 YAML Frontmatter）。**工具层硬约束绝不暴露直接发信或永久删信**：AI 草稿与整理提案必须由用户在界面显式确认后执行。

想在浏览时聊别的话题，可点研究助手顶部的「自由对话」。它使用独立会话，不附带当前论文、日志选区、资讯或任务指令。切换页面可以继续聊，点回页面或任务标签即可接着原来的对话。

完整的交互、服务接口、数据归属、验收结果与运行截图见[论文工作台实现报告](RESEARCH-WORKSPACE.md)。

在论文库或日志按 `/` 可定位本页搜索，正在输入正文或聊天时仍可直接打出斜杠。论文详情的「返回列表」会恢复检索、标签、勾选和滚动位置。较长笔记有可跳转的章节目录。比较页面用「调整论文与维度」修改矩阵，打开一条依据后可按 Esc 回到原处。

论文库导航始终在顶部，空间较窄时可横向滚动。手机上用「目录」选择日志，选中后回到正文。工作台的窗口和加载动效遵循系统的减少动态效果设置。

论文库默认按关键词即时检索。点「筛选」可添加条件，也可直接输入 `tag:"VLM Agent" year>=2024 -has:note`。支持 tag、year、status、has、method、author、venue，多个条件取交集。年份指论文发表年。切换「Agent 检索」后，输入研究问题并点「开始检索」。DSH 使用当前筛选范围内的论文和笔记，在主列表返回按相关性排列的匹配理由，可点「查看检索对话」继续追问。

悬停在一行、用 Tab 聚焦标题或点预览图标可查看 First Impression、Key Insights、研究启发与已记录的洞察。历史笔记显示原有摘录。整理笔记与审阅保存都会报告缺少的可检索字段。输入 `has:incomplete` 可查找还有字段待补充的笔记。

## 每日资讯

工作台导航的「每日资讯」默认打开最新一期。可按日期、标题或摘要搜索，手动标记已读、收藏，打开原始报道或选择「讨论本期」。资讯助手通过 `siling_daily_news` 分页阅读当前日期和版本。「采集与任务」展示最近的来源健康记录、Codex 日报任务的启停状态与计划时间。「在 Codex 中管理任务」直达该本地任务的编辑页。

后端读取 Library 已有的日报 HTTP 接口，合并 `data/output/codex/YYYY-MM-DD/` 中的正式 Markdown 和时间戳版本。接口不可用时仍可查看本地文件；已归档的日期可通过接口阅读，包括外置盘暂未挂载的情况。阅读标记保存在 `data/user/daily-news/`，任务调度和原始日报继续由 Codex 管理。

## 具身学习日志与普通笔记

在「Library 工作台」顶部可分别打开「具身日志」（对应 `具身学习日志/`）与「普通笔记」（对应 `普通笔记/`）。两者共享同一套编辑、检索与元信息引擎，数据、目录、回收站、划词引用与助手会话彼此隔离：可以按 `每日日志`、`专题笔记`、`外部资料` 浏览，点「＋ 新建笔记」在任意分类直接创建新笔记，或点「写今天」按上海日期打开当天日志；支持搜标题、检索元信息和正文并跳到命中的小节。正文首行若存在与文件名重复的 `# ` 一级标题会自动隐藏并在保存/重命名时清理；直接点击顶部标题即可内联重命名 `.md` 文件，并自动同步其他笔记里指向它的双链和相对链接。每篇笔记顶部提供可折叠、可编辑的「检索元信息」面板（摘要、标签、关键词、研究主题、提及实体、可回答问题），持久化在 `.md` 文件的 YAML frontmatter 中（兼容 Obsidian，不混入正文编辑区）；正文保存不会自动调用模型更新元信息，所有元信息更新均为纯手动触发，支持单篇手动点击「生成/更新元信息」或「编辑」维护，也支持顶部「补全元信息」手动批量补全。正文默认使用本地打包的 [Milkdown Crepe](https://milkdown.dev/)（ProseMirror + Remark）所见即所得 Markdown 编辑器，点进文档即可输入：支持 `/` 斜杠菜单插入标题、列表、待办清单、引用、代码块、表格、图片与 KaTeX 数学公式，支持块拖拽、`Tab` / `Shift+Tab` 嵌套列表缩进与表格单元格切换、选中文本悬浮格式条，并在顶部工具栏提供「源码 / 富文本」一键切换（源码模式使用 CodeMirror 6）。停笔约 650 毫秒后自动写回原文件，切换文档或切换编辑模式时也会保存；⌘/Ctrl+S 可立即保存，⌘/Ctrl+Z 撤销，⌘/Ctrl+B / I / K 设置粗体、斜体和链接。Obsidian 双链（`[[...]]`）和本地嵌图（`![[...]]`）原位渲染并无损往返保存，点击双链可直接打开目标文档，按住 Option/Alt 点击或悬停链接可编辑地址。

「写今天」按上海日期打开当天的 Markdown，并将光标放到末尾。首次输入有效内容后创建文件。选中日志原文后，从「补到专题」选择目标，点「插入到专题」会追加选段和来源双链。

在正文工具栏点「删除日志」，核对文件名并确认后，记录会移到 `具身学习日志/.trash/`。每次删除单独存放，并保留原来的分类和文件名，可将 Markdown 移回原位置恢复。

日志编辑工具栏和「日志对话」都有「划词」设置。「自动跟随（1 段）」只将当前选区带入对话，下一次划选会替换它。「手动追加」只使用你主动收录的片段。两种模式下都可以点选区旁的「追加到 Chat」将片段保存在手动引用中，跨文档继续积累。点工具栏的引用计数可查看全文、来源，或移除、清空手动引用。模式偏好记在当前浏览器，手动引用按日志会话保存在当前标签页。

阅读器支持 Markdown 相对链接、Obsidian 双链和嵌图。正文下方列出反向引用和按原文链接明确匹配的馆藏论文；论文速览也能回到引用它的学习记录。指向应用内研究笔记的链接通过公开 notes CLI 读取。日志正文继续由 `具身学习日志/` 的原 Markdown 保存，目录内媒体及办公附件按需预览或下载。

日志对话复用浮动研究助手。Host 向当前日志会话提供正在看的文档和所选段落。Agent 工具 `siling_journal` 可检索、分页阅读或提议追加，后者在主区生成待审阅草稿。编辑中的草稿保存在当前标签页的 sessionStorage；尚未打开审阅的 Agent 提案保存在当前服务进程中。自动保存会校验原文件版本。遇到外部改动时，编辑器保留本地输入并暂停写入，可比较差异、继续合并或采用磁盘版本。助手建议经「采纳到正文」后才进入自动保存。

工作树版可直接双击同目录的「启动 Siling.command」。启动器在没有新版后端代码的工作树中会自动定位主 Library，默认使用本机 3082 的独立 DSH Web 实例；主工作台默认使用 3081。也可运行 `python3 launch.py --library /path/to/Library --port 3082`。两个入口可以同时使用同一套原始资料。新实例的 DSH 会话、模型配置和端口信息存放在工作树自己的运行目录。

Host 的 `POST /api/siling.journal` 与 `GET /api/siling.journal-asset` 服务具身日志，`POST /api/siling.notes`、`GET /api/siling.notes-asset` 与 Agent 工具 `siling_notes` 服务普通笔记（目录位于 `普通笔记/`，同样支持 `create`、列表与正文、论文反向引用、选区上下文、审阅和保存）。运行 `npm test` 验证插件，`node tests/browser-smoke.mjs --journal` 使用临时资料库和测试模型验证 GUI 写入与 Agent 提案。

## 随手剪藏（跨端 AI 讨论划词整理）

「随手剪藏」是一个**可随时开启/关闭的可选功能**（工作台顶栏提供「剪藏: 开 / 关」切换，浮窗内 `⚙` 面板也支持启停和配置），用于在和 Codex、Antigravity、Claude Code、网页 ChatGPT 交流时跨端收集多个片段并总结或补充为长期笔记：

- **轻量 Swift 原生桌面助手（`apps/desktop-macos/` · `Siling.app`）**：运行 `./build_app.sh` 构建后，由 `launch.py` 随工作台自动拉起并绑定对应 `dsh` 进程与端口（**关闭 DeepSeek Harness 后自动退出**，不留常驻孤儿进程；传 `--no-clipper` 可跳过）。支持 **`⌥C`** 静默收集划词（不抢焦点，角落 HUD 轻提示，需辅助功能权限）、**`⌥X`** 零权限唤出工作台并直达「随手剪藏」页（自动复用已有标签页，不重复开新 Tab；授权后亦支持 `⌘X×2`）以及 **`⌥V`** 零权限直接收集当前剪贴板。
- **高保真 Markdown 保留**：自动识别来源 App——浏览器与 WebView（ChatGPT / Antigravity / Codex）读取剪贴板 `public.html` 并转换为标准 GFM Markdown（保留表格、代码语言标记、列表、链接，提取 KaTeX `<annotation>` 公式并剥离代码块 `Copy code` 按钮噪声）；终端（Claude Code / Ghostty / iTerm2 等）跳过伪染色 HTML，并将 Unicode 框线表自动转为 GFM 表格。
- **可切换落点与可选 Agent**：片段暂存在本地 `data/runtime/clips/` 收集篮中，可随时切换目标笔记库（`普通笔记` / `具身学习日志` / `研究笔记库` / `Agent 自动推荐`）以及开启或关闭窗口内的 DSH Agent 对话（通过 `siling_clip` 工具检索旧笔记、读原文并提交新建/追加 Diff 草稿供审阅确认；关闭 Agent 时仍可一键直接保存）。

Host 的 `POST /api/siling.clip`、上下文 `siling:clip`、工具 `siling_clip` 与可编辑 Prompt 槽位 `clip.chat` 服务该功能。

## 会议语音与智能纪要

在「Library 工作台」顶部打开「会议语音」，支持从双轨静默录音、会中打标记、双引擎转写到 DSH Agent 整理与审阅归档的完整闭环：

- **可拖动桌面悬浮栏（集成在 `apps/desktop-macos/`）**：随工作台自动拉起的可折叠/可拖动非抢焦悬浮栏，同时集成**会议录音**（双轨系统+麦 / 仅麦 / 仅系统、暂停/继续、双轨实时电平、随手打时间标记）与**片段划取**（一键收划词、收剪贴板、直达工作台），无需新增录音快捷键；系统音频基于 macOS 14.2+ Core Audio Process Tap 免虚拟声卡抓取。
- **双引擎转写（`workspace/meeting-asr.mjs`）**：同时支持**豆包语音识别 API（火山引擎 `volc.bigasr.auc_turbo` 录音文件极速版）**与**本地离线开源模型**（自动检测本机 `whisper` / `mlx-whisper` / `whisper-cli` 与自定义命令）。默认采用**1× 省费单次转写 + 本地双轨声学能量归属（区分我/对方）**，并可在上传前自动裁剪 >3 秒长静音且无损还原原始录音时间戳；支持切换引擎重新转写而不丢失原录音。
- **移动硬盘优先归档与自动迁移（`workspace/meeting-storage.mjs`）**：复用 `data/runtime/storage-offload.json` 的卷挂载与 `VolumeUUID` 校验——插入移动硬盘（如 `PSSD`）时录音默认直接归档至外置盘 `<destination>/data/audio-archive/meetings/`；未插盘时先暂存本机 `data/runtime/meetings/`，后续插盘自动（或一键）SHA-256 校验迁移并释放本机空间。`逐字稿.md` 与会议纪要 Markdown 始终保存在本机笔记库，断盘不影响阅读与检索。
- **DSH Agent 整理与 Diff 审阅**：右侧「会议助手」通过 `siling_meeting` 分页读取带时间戳逐字稿与会中标记、检索历史笔记，按 `docs/NOTE_METADATA_SPEC.md`（`type: meeting`）与可编辑 Prompt 槽位 `meeting.minutes` 生成待审阅草稿；确认保存时同步将 `逐字稿.md` 归档至 `<目标库>/attachments/<日期 标题>/` 并写入相对链接。

Host 的 `POST /api/siling.meeting`、`POST /api/siling.meeting-upload`、`GET /api/siling.meeting-asset`、上下文 `siling:meeting`、工具 `siling_meeting` 与可编辑 Prompt 槽位 `meeting.minutes` 服务该功能。

## 深度调研（Research Landscape & Open Problems）

在「Library 工作台」顶部打开「深度调研」，可以围绕指定研究方向开展系统、面向科研决策的学术调研（单一权威规范见 [领域深度调研规范](../../docs/RESEARCH_SURVEY_GUIDE.md)，对应可编辑 Prompt 槽位 `survey.report` 与 `survey.chat`）：

- **新建与迭代调研**：输入研究方向、关注问题、检索范围（本地论文库 + 外部检索 / 仅本地馆藏）与时间截止点即可启动专属 DSH 调研会话（`siling-survey-<id>`）；支持随时停止、单次模型切换、局部「补充 / 深化调研」、正文划词追问以及直接粘贴已有 Markdown 调研报告。调研报告保存在 `data/user/surveys/<id>/`（删除安全移入 `.trash/`）。
- **检索论文自动抽取与全链路联动**：在「关联论文」Tab 自动合并 Agent 提交的结构化文献清单与正文中提及的 arXiv / alphaXiv / Hugging Face Papers / OpenReview / ACL Anthology / DOI / PDF 链接，实时核对本地论文库状态（未入库 / 待读 / 已下载 PDF / 已解析 / 待审阅 / 已有笔记），并支持：
  - **一键下载入库**：自动解析官方 PDF 地址（含 `citation_pdf_url` 发现与 `%PDF-` 校验），按 SHA-256 存入 `papers/inbox/`，调用公开 `backend.cli ingest` 与 `process` 解析正文并同步加入 `papers/待读/待读清单.md`；
  - **一键生成笔记 / 速览**：自动完成下载或入库后直接唤起对应论文会话（`siling-paper-<id>`）执行 `paper.note` / `paper.impression`，原地显示生成进度与停止按钮，草稿完成后直达论文详情「笔记」Tab 审阅保存；
  - **批量处理与多篇比较**：支持勾选论文批量下载、批量加入待读，以及勾选 2–4 篇一键进入「论文比较」矩阵；
  - **报告归档联动**：一键将调研报告归档至 Library 笔记库（`type: synthesis`），或导出到「具身日志 / 专题笔记」与「普通笔记 / 专题笔记」。

Host 的 `POST /api/siling.survey` 与 Agent 工具 `siling_survey` 服务深度调研工作台。

## 个人管家工作区（Personal Manager）

与「Agent 工作台」「Library」「邮件」共用同一套 Siling 底座（等高 44px 顶栏四向切换器 `Agent 工作台 | Library | 个人管家 | 邮件`、跨工作区持久化且会话严格隔离的共享 `AgentChatWindow`、Prompt 管理中心与本地数据规范），完整设计依据见 [docs/PERSONAL_MANAGER_DESIGN.md](../../docs/PERSONAL_MANAGER_DESIGN.md)：

- **统一共享「个人管家」Agent Chat**：遵循全站单一 Agent Chat 交互原则，不另设顶部随手记栏或重复入口；切换工作区时保留浮窗/停靠状态与尺寸，同时自动切换工作区专属预设按钮（「✦ 随手记/拆解」「✦ 晨间规划」「✦ 晚间收尾」「✦ 整理收件箱」「✦ 贴账单录入」「✦ 订阅体检」「✦ 防偏航体检」）并严格隔离各自会话抽屉。
- **五个克制视角**：「今日」（状态条、1-click 精力打卡、固定左右分栏的交互式 FullCalendar v7 今日日程 + 今日聚焦/承诺等待/近期续费）、「日程日历」（日/周/月/列表全宽交互日历、图层筛选、重复日程预览、冲突提示与可拖拽 Time-blocking 待排期托盘）、「事项与承诺」（收件箱/待办/日程/我欠谁/谁欠我/周期生活事务，支持手动「＋ 新增事项」与周期完成自动滚动下期）、「订阅与生活」（多币种折算月/年固定支出、即将续费预警、一键推进下周期、待取消标记与 AI 贴账单录入）、「目标与防偏航」（近 7 天主线专注度与杂事占比、停滞天数、7 天精力节律点阵，以及只读联动 Library 近期笔记活跃度）。
- **AI 提案人工门禁**：Host 的 `POST /api/siling.personal`、上下文 `siling:personal`、工具 `personal_manager`（支持 `snapshot` / `search` / `calendar` / `schedule` / `capture` / `propose`）与可编辑 Prompt 槽位 `personal.chat` 服务该工作区；批量整理、账单录入、规划与防偏航调整均以勾选提案卡片呈现，确认后原子写入 `data/user/personal-manager/state.json`（并同步投影可读概览 `data/user/personal-manager/overview.md`）。同源 CLI 见 `workspace/personal/personal-cli.mjs`，专职 Skill 见 `skills/personal-manager/SKILL.md`。

## Prompt 与 Skill 管理

在「Library 工作台」顶部打开「Prompt 管理」，可以统一查看和配置全库 Prompt 与 Skill：

- **界面地图与真实界面透视**：按真实排版呈现工作台的 8 个界面（论文库与顶栏、论文详情页、论文比较页、具身学习日志、普通笔记/随手剪藏/会议语音、每日资讯、深度调研、个人管理），直接在按钮和面板位置标出全部 20 个 Prompt 槽位热点；选中任意热点可查看「界面触发 → 拼装进模型的 Prompt/上下文/Skill → 注入方式 → 产出落点」4 步流向图，并可点击「去真实界面定位 ↗」或顶栏「开启真实界面透视」在真实页面上亮出可点击 Prompt 标牌，点击标牌即可直达编辑。
- **可设置 Prompt**：按模块列出全部 20 个当前生效的工作台可编辑 Prompt 槽位（其中 `notes.chat` 由具身学习日志与普通笔记共用，`paper.deep` 由结构化深度解读与 Chat「论文导读」快捷按钮共用），详情页内嵌所在界面的聚焦定位小地图与 4 步流向图（底层通道与代码定位折叠备查）。支持在线修改、对比默认逐行差异与一键恢复默认，自定义覆写保存在 `data/user/prompts/overrides.json` 并对下一次调用立即生效。
- **注入关系总览**：以全局矩阵展示「功能入口 → 注入通道与位置 → Prompt 槽位 → 关联 Skill」，支持按注入方式筛选和双向跳转。
- **Skill 与规范**：自动扫描仓库 `skills/`（整理为 `paper-reading`、`research-library`、`research-notes`、`source-to-markdown`、`personal-manager` 5 个职责清晰、零重合的专职 Skill，与 `~/.codex/skills/` 符号链接自动去重并标注联动状态，默认隐藏与 Library 无关的个人全局 Skill），展示每个 Skill 的说明、配套文件列表、被哪些 Prompt 和功能引用，以及在线阅读 `docs/PAPER_READING_GUIDE.md`、`docs/PAPER_NOTE_GUIDE.md`、`docs/PAPER_NOTE_TEMPLATE.md`、`docs/NOTE_METADATA_SPEC.md`、`docs/SINGLE_PAPER_WORKFLOW.md` 等单一权威规范。

Host 的 `POST /api/siling.prompts` 处理 `list`、`save`、`reset` 与受限路径 `readFile`。

## 历史工作区

从 DSH 会话历史打开标记为旧工作区的会话，可继续使用原有选择和草稿。「返回论文库」切回新界面。下文的「连接 Library 会话」「起草比较问题」及旧版插件接口适用于该兼容入口。

第一次可以直接检索、比较和保存笔记。要使用自然语言，点击右边的「连接 Library 会话」，在 DSH 的模型设置中配置自己的提供商。浏览时勾选两篇论文，进入「论文比较」，再点「起草比较问题」。问题会出现在原生输入框中，用户可以补充条件后发送。也可以只打开一份笔记，起草相关工作检索问题。

「核对原文片段」使用论文原文中的术语。结果标明原始定位。对比表可转成综合笔记草稿，确认保存后，在「笔记审阅」中查看正文、继续修订或检查逐行差异。Agent 可以提案，工作台的保存动作由用户确认。

## 待读与笔记整理

历史工作区的「待读清单」读取 `papers/待读/待读清单.md`。可按状态筛选，勾选或取消勾选都会更新原来的行。展开事项可查看主读材料、关联材料、本地附件和已关联的研究笔记。清单的手动编辑与其他会话的写入也会在页面中刷新。

- 在研究助手点「新增待读」，在该任务标签中粘贴多个链接、拖入附件或输入本地文件路径，再发送。Agent 会将同一主读材料的来源和附件归到一项。纯链接可以直接入清单，后来补充附件会沿用已有事项。
- 点「整理笔记」，在该标签发送笔记、论文附件或文件路径。Agent 分论文调用 Library 笔记 CLI 保存正文和来源。匹配到清单里的主读材料时，工作台勾选原行并加上笔记链接。未入清单的论文也可以保存笔记。
- 论文对话、历史工作区对话和两种任务共用一个研究助手窗口。点击窗口内的标签切换会话，草稿、附件和模型选择由各自的 DSH 会话保管。最小化后可从右下角继续当前会话。要另起一批材料，点任务标签内的「新建会话」。已发送的任务可从 DSH 会话历史重新打开。自动整理需要可用模型。

Host 工具 `library_reading_queue` 的 `list` 提供当前清单与会话附件。`add` 和 `organize` 分别作用于对应的整理会话。GUI 使用 `queue`、`markRead`、`queueNote`，已登记的本地附件通过 `GET /api/siling.queue-file` 按事项和材料位置读取。写入串行，读完状态只在笔记 CLI 确认保存后联动。来源匹配支持 arXiv/alphaXiv 版本链接、DOI、原网址、主文件和精确题名。

## 调研与取舍

本次调研的基线为 DSH `841f76d3`。Library 的单篇工作流会将同一论文的多次导读分别归档，复读时经常只讨论一个机制或一个实验。调研时 `data/output/readings/` 有 25 个论文目录、112 份 reading.md。它们带有不同时期的 context.json 和章节名称。这批归档没有使用当前 Skill 的 First Impression 标题。默认每篇展示一个版本，检索可以召回命中问题的旧版本，阅读器保留版本切换。

| 材料及约定 | 工作台中的作用 |
| --- | --- |
| papers/ 的手工分类和 PDF、data/catalog/ 的库存 | 作为语料和盘点资料。档案页的篇数只统计有可索引阅读笔记的论文。 |
| data/output/readings/ 的 reading.md 和 context.json | 用真实标题、问题、出处与版本组织候选。历史笔记只提取原有章节中的摘录。 |
| `PAPER_NOTE_GUIDE.md` 的 Metadata、First Impression 与正文 | 以标题、检索摘要、标签、问题和首层字段筛选，选中后才加载完整 Markdown。对比单元格保留缺项。 |
| `services/library-api/backend/` 的检索、处理及分析服务，`data/processed/` 的本地正文 | 已实现的 paper context API 提供 paper_id、chunk_id 和可用页码。索引缺失时核对归档明确登记的本地原文并返回文件行号。 |
| research-notes 的 CLI、data/user/notes/views/ 和历史版本 | CLI 管理笔记、历史、幂等写入及阅读副本。插件保存源文件引用和关联论文。 |
| 每日日志、专题笔记、会议材料、日报与 skills/ | 日志按日追踪经历，专题笔记综合多个来源，日报表现某一天的推荐。只有符合阅读模板的专题笔记参加论文召回。 |

研究依据见 [Library 架构](../../docs/ARCHITECTURE.md)、[接口](../../docs/INTERFACES.md)、[单篇阅读流程](../../docs/SINGLE_PAPER_WORKFLOW.md)、[论文深度导读指南](../../docs/PAPER_READING_GUIDE.md)、[论文精读笔记写作规范](../../docs/PAPER_NOTE_GUIDE.md) 和 [论文精读笔记模板](../../docs/PAPER_NOTE_TEMPLATE.md)。

## 布局与优先级

主区负责查找候选、跨版本阅读、原文核对、并排比较和审阅。研究助手在首页从按钮唤出，默认以浮动窗口显示，保留 DSH 原生会话的输入、消息、模型选择和工具执行展示。拖动标题栏移动窗口，拖动边缘或角调整宽高，浏览器会记住浮窗的位置和尺寸。将窗口拖到工作区右边缘，出现停靠提示后松手，即可变成右侧栏。向左拖出侧栏可恢复浮窗，也可以用标题栏的停靠或悬浮按钮。标题栏支持最大化和还原，最小化后点右下角「研究助手」唤回。切换窗口状态会保留会话和未发送的输入。用键盘可在标题和右下角缩放控件上按方向键移动或调整大小，停靠后也可用方向键调整分隔条。工作区与浮窗直接使用 DSH 主题，跟随「外观」中的浅色、深色或系统设置。宽屏初次进入时收起 DSH 会话导航，原生侧栏仍可打开。主区呈现原始材料和写入结果，归纳、追问和跨材料解释交给 Agent。

| 顺序 | 场景 | 交付范围及理由 |
| --- | --- | --- |
| P0 · 已实现 | 找到可比较的论文，读旧笔记，核对原文，再形成一份可修订的比较笔记 | 阅读归档已经有多轮上下文。并排核对和回溯原文直接降低复读成本，同一组选区也可交给 Agent。 |
| P1 | 全库相关工作发现 | 把 Library 既有混合检索结果与阅读档案关联，展示“只入库、已处理、有笔记”三种覆盖状态。当前支持本地字段筛选和 Agent 对筛选后笔记的语义排序。 |
| 已接入 | 从学习日志回溯研究问题 | 工作台按日期与专题浏览原文，沿手工引用跳转到实验记录和馆藏论文。 |
| 后续 | Skill 管理、任务概览和主题图 | DSH 已有能力目录与任务记录。跨论文关系需要明确证据和关系类型，新增页面应由具体研究问题驱动。 |

## 插件和数据流

`paper-index/index.mjs` 是可独立加载的 Host 插件。它通过 Cordis 发布 `ctx.libraryPapers`，提供 `search`、`detail`、`compare`、`evidence`。服务按需检查文件清单、mtime 和大小，仅重新解析变动项。候选检索读取每份笔记前 32 KiB。完整正文只在阅读时打开。索引位于内存，源文件仍归 Library 管理。

`workspace/index.mjs` 声明所需的 Host 服务，通过 DSH Connection 的 owner-only Fetch 接口提供 `POST /api/siling.workspace`，并向工具注册表注册 `siling_workspace`。两个入口调用同一个 Workspace 实例。浏览器的查询、打开的版本、所选笔记、草稿和修订号按会话隔离。已确认的笔记通过公开 notes CLI 写入，先前版本和其他字段由 Library 保留。插件入口与前端分开构建，DSH 原仓库无需补丁。

`workspace/client.jsx` 通过带优先级的 `main.conversation` 扩展槽提供主布局，并在侧栏渲染 `conversation.content` Factory。DSH 的通用 `rightbar` 随主 Conversation 的激活状态切换，直接把聊天移入该槽容易在切换全局面板时失去会话绑定。专用 Web 配置将分栏放在一个已绑定 Session 的主槽内，从而复用原生编辑器、消息和审批。卸载该组合即可恢复 DSH 默认呈现。

| 方向 | 接口及结果 |
| --- | --- |
| GUI → Host | `view`、`detail`、`matrix`、`savedNote` 和 `act`。界面操作带预期修订号，过期操作可见地失败。 |
| Host → Agent | `systemPrompt.context` 在 Library 会话的请求上下文中加入当前页、查询、候选、已选版本、文档与原文定位。选区只作为用户上下文。 |
| Agent → GUI | 工具可以检索、阅读、展示对比、查原文、生成或修订草稿。操作先在 Host 落定，浏览器按修订号刷新；未变化时只返回状态标识。 |
| 人 → Library | 新建或修订由审阅界面确认。notes CLI 的 request_id 用于重试，更新带预期笔记版本，发生版本冲突时草稿仍然可读。 |

DSH 的原生扩展说明见 [Web Client](../../vendor/deepseek-harness/docs/subsystems/web-client.md)、[Slots](../../vendor/deepseek-harness/docs/subsystems/slots.md) 与 [Conversation Factory](../../vendor/deepseek-harness/packages/client/ui-conversation/README.md)。

## 运行、验证与边界

构建需要 DSH 源码支持的 Node.js 和 pnpm。首次启动自动安装本插件锁文件中的依赖并生成浏览器包。两个插件以显式 overlay 加载，用独立 DSH home 保存会话和模型设置。工作台的宿主与日志位于 Library 的 `data/runtime/dsh-siling/`。Web 入口含 DSH 的本地访问凭据，启动器直接交给浏览器。

在插件目录运行下列验证。浏览器用例需要项目内已构建的 DSH、本机 Chrome（macOS）或 Playwright Chromium，以及适配 DSH 的 Node。它使用临时 DSH home，通过原生工具调度检查双向联动，以隔离的数据库和阅读副本验证笔记变更。不会调用收费模型。

```sh
npm ci
npm test
npm run build
node tests/browser-smoke.mjs
node tests/browser-smoke.mjs --queue
```

归档及 API 存在真实覆盖差异。缺失页码不补造；只有登记且位于受支持目录中的 Markdown 原文可用于行号降级。笔记本身的数字、页码或推断照原文展示，不能替代原文核对。当前定时轻量检查以秒计同步，尚未实现全库向量召回、跨论文实验口径自动对齐，以及对任意历史研究笔记的通用批量编辑。
