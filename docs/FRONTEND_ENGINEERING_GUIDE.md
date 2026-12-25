---
type: reference
title: "Frontend Layout & Standard Component Engineering Guide"
short_title: "Frontend Engineering Guide"
title_aliases:
  - "前端布局与标准组件开发规范"
  - "UI Component Completeness & Layout Guide"
updated_at: "2026-12-07"
topics:
  - frontend-engineering
  - ui-architecture
  - agent-workflow
tags:
  - frontend
  - layout
  - components
  - open-source-benchmarks
  - visual-verification
  - a11y
research_problems:
  - "How to prevent coding agents from omitting standard interactive behaviors and edge states when building UI components"
  - "How to prevent broken layouts, scroll traps, and visual regressions through open-source benchmarking, design tokens, and browser visual verification"
retrieval_summary: "前端布局与标准组件开发的单一权威工程规范：实际开源源码与应用级工作流对标、复用优先决策、完整能力契约、页面信息架构与视觉设计、真实浏览器验收与独立审查，系统减少 Agent 前端布局糟糕和标准功能缺失导致的返工。"
retrieval_keywords:
  - Frontend Engineering Guide
  - Open-Source Benchmark
  - WAI-ARIA APG
  - Radix UI
  - Spec-First Contract
  - Design Tokens
  - Visual Verification Loop
  - Source First
  - Feature Completeness
  - Application-level Benchmark
  - siling-workspace
  - "--dsw-*"
retrieval_questions:
  - "Agent 开发前端页面或标准 UI 组件时，应该先参考哪些开源标杆与规范？"
  - "如何阅读真实开源源码并提取完整的组件能力、布局原则和用户工作流？"
  - "如何用组件契约、状态覆盖和真实用户路径验收替代口头强调不要偷懒？"
  - "本仓库 apps/workspace（Siling Workspace）的样式 Token、已有共享组件、z-index 分层和浏览器视觉验收命令是什么？"
---

# 前端布局与标准组件开发规范（Frontend Engineering Guide）

> **Status**: Authoritative Single Source of Truth (SSOT) for Frontend UI & Standard Component Development  
> **Applies to**: 所有前端页面、交互功能、标准组件、样式重构与视觉验收任务。第 4 节为本仓库专属落地约束，其余原则可复用于其他项目。

---

## 核心原则：Source First · Product Completeness · Visual Quality

用户描述的是目标与主要需求，通常不是完整的产品规格。Agent 应承担工程设计和验收责任，主动发现成熟产品中理应具备的功能、合理的布局及容易忽略的边界，而不是把用户当作逐项补需求和找 Bug 的测试人员。

- **开源实现优先**：对于已经被成熟软件解决的问题，先理解真实实现及其设计取舍，再决定复用、扩展或自研；不凭印象重新发明。
- **标准体验完整**：实现主流程只是起点。应从真实用户任务出发，覆盖必要的操作、反馈、异常处理与恢复路径；不擅自缩减，也不无边界堆功能。
- **视觉质量本身是交付要求**：不重叠、不溢出只是底线；信息架构、视觉层级、空间分配、内容密度、操作效率和整体一致性同样需要设计与验收。
- **主动负责、以证据收口**：先研究、再设计、再实现、再实际使用、修复并复验。不能把“代码写完”“测试通过”或“截图已生成”等同于完成。

### 任务分级（避免流程膨胀）

| 等级 | 适用任务 | 必须执行 |
| --- | --- | --- |
| **局部修复（Lightweight）** | 已有组件的局部样式、文案、明确的小 Bug；不改变布局结构、组件契约或标准行为 | 阅读相关实现，定位根因，保留现有能力，针对性测试；可见改动检查真实渲染。已知修复方案无需机械开展外部调研或写长契约。 |
| **完整开发（Full）** | 新页面、工作台、新标准组件、新用户流程、交互能力扩展、中大型 UI 改造、重复出现的系统性问题 | 完整执行第 1–5 节，包括实际源码/标杆调研、Spec-First、完整用户流程验证和独立审查。 |

按变更风险和影响范围而非代码行数分级。涉及焦点、浮层、滚动架构、共享组件行为或复杂状态机的改动，不因代码量小而归为局部修复。用户明确要求快速原型时可缩减范围，但须显式标明原型及未实现能力，不得当成正式交付。

---

## 一、开源源码调研与实现决策（Benchmark First）

### 1.1 调研是开发前置条件，而不是自研时的补救

完整开发任务必须先完成两类核查：

1. **本仓库核查**：检索现有页面、共享组件、插件、样式、依赖、接口和测试。理解现有数据流与复用边界，识别不能破坏的能力；**即使打算复用本仓已有组件，也先核查其是否完整覆盖当前任务所需的标准能力与边界**。
2. **外部标杆核查**：新建页面、新建/扩展标准组件，或发现本仓复用组件存在能力缺口时，主动选择 **1–2 个高相关成熟开源标杆**；完整工作台需同时考虑应用级布局与底层组件交互。选型依据是功能匹配度、实现质量、维护状态、架构适配与许可证，而非单纯 Star 数（第 1.4 节仅作起点，不限检索范围）。

**阅读真实实现与查源边界（保证含金量且避免爬仓失控）**：

- **优先顺序**：① 本地 `node_modules/` 与仓库内成熟源码 → ② 轻量高相关开源组件实现与 WAI-ARIA APG 官方参考实现（定向读 **1–3 个核心文件**：组件入口、状态/事件、样式布局或关键测试）→ ③ 对于 VS Code、Zotero、Thunderbird 等超大型应用级标杆，优先查阅目标 UI 模块源码、官方架构/UX 规范或可验证的交互模式，**不要求遍历整个百万行级仓库**。
- **反脑补红线**：README、营销页、Star 数与静态截图只能辅助选型，不能代替阅读关键实现或权威参考代码；商业闭源产品（如 Linear、Notion、Foxmail）仅作 UX/视觉参考，不得声称研究过其源码。
- **安全与隐私**：如需联网检索，使用可用检索/浏览工具；严禁将本地私有代码、密钥或用户数据上传至第三方。

### 1.2 调研必须产生可追溯的设计结论

在组件契约中简洁记录关键标杆的实际证据（文件路径或可访问链接，可获得时注明版本/commit）：

| 证据项 | 应记录的内容 |
| --- | --- |
| Source | 实际查看的项目、核心文件/模块路径、相关测试或样式，而非只列项目名 |
| Findings | 标杆具备哪些易漏标准能力，如何组织状态、布局和交互 |
| Adoption | 哪些做法用于本项目，落在哪个组件、接口或布局区域 |
| Differences | 哪些不采用、为什么，以及本项目需额外处理的约束 |

例如，搜索框的研究结论应说明旧请求如何失效、IME 选词回车如何处理、键盘选择与无结果态如何表现，而不只是写“参考了 cmdk”。

若外部访问受限（如离线或沙箱限制），优先转向本地已装依赖源码与本仓成熟实现；确无外部源码证据时如实标记 `source-check: blocked`，说明替代依据与残余风险，继续推进可安全完成的部分，不得伪称已完成外部源码对标。

### 1.3 实现方式优先级（Reuse Ladder）

调研后按以下优先级决定**如何实现**：

1. **Level 1 — 复用仓库已有组件/插件**：直接复用或在归属模块补齐/扩展共享实现，避免造平行版本，并同步检查已有消费者。
2. **Level 2 — 使用已安装的成熟开源库**：基于项目已引入的专业引擎及其真实 API 实现。
3. **Level 3 — 引入轻量成熟开源库 / Headless 原语**：在项目允许范围内评估体积、兼容性、维护成本、许可证与主题适配，优先复用久经验证的通用状态机。
4. **Level 4 — 对标成熟实现后本地自研**：受技术栈、宿主或依赖约束无法复用时，提取标杆的行为契约、状态机与布局不变量后按本项目技术栈实现，并说明前三级不适用理由。

不为追求复用牺牲必要体验，也不以“自研更快”跳过成熟方案；避免新增重复依赖、临时兼容层和过度抽象。

### 1.4 开源标杆与产品体验参考索引

以下为候选参考而非已完成的调研；执行任务时需核实实际仓库、版本及适用性。

| 组件 / 场景类别 | 候选开源实现 / 规范 / 产品参考 | 必须重点对标的易漏标准能力 |
| --- | --- | --- |
| **通用无障碍与键盘契约**（全部交互组件底线） | **WAI-ARIA Authoring Practices Guide (APG)**（含官方参考示例源码） | 语义 `role` / `aria-*` 属性、Tab 键顺序、方向键导航、`Enter`/`Space`/`Esc` 行为、`:focus-visible` 焦点环 |
| **弹窗 / 抽屉 / 确认框**（Dialog / Sheet） | **Radix UI Dialog**、**React Aria Dialog** | 适用时 `Esc`/遮罩关闭（有未保存改动时拦截并二次确认）、打开聚焦首元素/关闭归还焦点、背景防滚动穿透、长内容仅 body 滚动（header/footer 固定） |
| **浮层 / 下拉菜单 / 右键菜单 / Tooltip** | **Radix UI Popover / DropdownMenu / ContextMenu**、**Floating UI** | 视口边界碰撞检测与自动翻转（flip/shift）、点击外部关闭、`Esc` 关闭、键盘上下选择与回车触发、不被父容器 `overflow: hidden` 裁切、Hover Tooltip 防闪烁延迟 |
| **搜索框 / 命令面板 / 自动补全**（Combobox） | **cmdk**、**Downshift**、**WAI-ARIA Combobox** | 适用时防抖、取消请求或隔离竞态（防旧响应覆盖新结果）、一键清空按钮、**中日文 IME `isComposing` 保护**（选词回车不误触发提交）、键盘 `↑`/`↓`/`Enter`/`Esc`、加载态与无结果空态、命中高亮 |
| **数据表格 / 筛选列表 / 比较矩阵** | **TanStack Table**、**Linear / Notion 列表视图（UX 参考）** | 排序与筛选状态清晰可见、一键重置筛选、适用时固定表头、列宽与超长单元格截断（带 tooltip/展开）、多选与批量操作栏、空态 vs 筛选无结果态区分、大数据量分页或虚拟滚动 |
| **表单与设置面板** | **React Hook Form** / **Radix Form** / **VS Code Settings** | 明确校验时机与就近错误提示、禁用提交中重复点击、未保存脏状态提示、重置/取消恢复、表单项垂直对齐与辅助说明文字层次 |
| **可拖拽分栏 / 侧栏 / 悬浮窗** | **react-resizable-panels**、**VS Code Sash** | 最小/最大宽高钳制（clamp）、双击分割线重置默认宽度、拖拽时锁定 `user-select: none` 与 `cursor`、拖拽经过 `<iframe>` 时不丢鼠标事件、尺寸与折叠态持久化、窄屏优雅降级 |
| **多标签 / 树形目录 / 折叠面板** | **VS Code Tree / Tabs**、**Radix Tabs / Accordion** | 选中态与展开态清晰区分、深层级缩进与超长文件名省略、溢出标签滚动或下拉列表、键盘展开/收起、状态记忆 |
| **Toast / 状态反馈 / 撤销提示** | **Sonner** / **Radix Toast** | 不遮挡核心操作按钮、成功/警告/错误语义区分、自动消失与手动关闭、悬停暂停倒计时、破坏性操作优先提供确认或撤销（Undo） |
| **富文本 / 代码 / PDF / 邮件工作台** | **Milkdown Crepe / ProseMirror**、**CodeMirror 6**、**PDF.js / Zotero**、**Thunderbird / Foxmail（后者仅 UX 参考）** | 优先复用本仓已装引擎与安全沙箱，参见第 4.1 节 |
| **完整页面 / 多面板工作台** | **VS Code**（工作区/分栏/命令）、**Zotero**（研究资料管理/阅读）、**Thunderbird**（邮件工作流）；按目标另行检索类似开源应用 | 页面骨架、信息架构、侧栏与主区职责、内容密度、常用操作路径、区域滚动与窄屏策略、状态恢复；不要仅参考组件库的孤立 Demo |

### 1.5 参考与移植纪律

- 提取设计意图、行为契约和工程机制，不照搬异构框架的类名、样式、品牌视觉或不适配架构；用当前项目的语义 Token 和组件体系落地。
- 复制或改编代码前先确认许可证与使用条件，按要求保留版权声明与归属；授权不明时仅参考公开行为与设计思路，不直接复制源码。
- 区分当前场景的必要能力与增强功能，不把标杆里的无关配置项全量照搬。
- 离线/本地优先，不得引入外部 CDN 脚本、远程字体或在线图标库。

---

## 二、开发前门禁：功能完整性与 Spec-First

### 2.1 从用户工作流反推完整能力

先从用户真实闭环出发——进入 → 操作 → 获得反馈/结果 → 修正或取消 → 离开与再次返回——结合本仓已有行为与开源标杆，将能力分为三档：

| 类别 | 执行规则 |
| --- | --- |
| **Core** | 用户明确目标以及使核心流程成立所需的行为，必须实现。 |
| **Standard** | 同类组件中普遍存在且对当前场景必要的基础体验（关闭/取消、键盘操作、反馈、状态恢复、查询清空等）。默认纳入；不适用时写明理由。 |
| **Enhancement** | 特定场景下有价值的进阶能力，按收益与复杂度取舍；未纳入项记入 Non-Goals。 |

不得以“用户没逐条写”“实现麻烦”省略 `Core` / `Standard`；除非用户要求变更，重构前后已有行为保持一致。若必要能力受 API、架构或权限限制，如实揭示缺口与备选方案，严禁用假数据、临时本地状态或吞错掩盖。

### 2.2 完整任务在编码前输出精炼契约

通常 10–25 行或一张简明能力表，以实际调研结论填写，不抄空模板：

```markdown
### Feature Contract: <页面/组件>
- 用户目标与关键路径：进入 → 操作 → 反馈/结果 → 恢复/再次进入
- 本仓复用与实现方式：<组件、模块、Level；自研理由>
- 源码对标：<仓库/版本/实际文件路径；发现；采用与取舍>
- 能力清单：<Core/Standard/Enhancement；实现/复用/明确不做>
- 数据与交互：<状态归属、真实 API、事件、键盘/IME、持久化/恢复>
- 状态覆盖：<适用的基线状态与组件特有状态>
- 页面骨架：<区域职责、操作位置、视觉层级、滚动归属、窄屏策略>
- 验收场景：<正常流程、至少一个异常/边界流程、视觉检查、回归保护>
- Explicit Non-Goals：<不适用或有意裁剪的能力及理由；无则写无>
```

**契约是 Agent 的内部设计与验收基准，不是强制停下来等用户审批的流程。** 常规工程与 UX 决策在现有约束内自主推进；仅当涉及重大产品取舍、破坏性变更或架构边界冲突时再请用户拍板。

### 2.3 状态与行为覆盖（按适用性，不做机械打勾）

以 `Default / Loading / Empty / Error / Overflow / Disabled` 作为检查基线：`Overflow` 属于布局压力场景而非业务状态；纯展示组件无需强行造 `Loading`；按组件类型补充 `Selected / Expanded / Focus / Dirty / Submitting / Success / Offline / Partial` 等实际状态。

重点检查状态转换、重复触发、异步竞态、取消、关闭重开、焦点恢复、数据刷新与必要持久化；报错态必须给出可读信息与继续操作路径，而不只是画一个错误图标。

---

## 三、页面设计与视觉工程硬约束

### 3.1 先设计整体，再写局部 CSS

新增页面、工作台或布局重构前，基于真实数据与工作流形成简洁布局方案（文字骨架、ASCII 草图或现有界面上的区域说明），回答 4 个问题：

- **信息架构**：最重要的信息与任务是什么？哪些常驻、哪些折叠或进详情？
- **空间分配**：主区域占比多少？工具栏、侧栏、详情、浮窗如何协作？窄屏与停靠挤压态如何收敛？
- **操作效率**：高频操作是否一眼可见、触手可及？低频操作是否合理收纳不抢主空间？
- **视觉语言**：对齐成熟应用的密度与层次，延续本项目设计语言；明确对齐线、排版层级、控件尺寸与留白，而不是把所有东西都塞进卡片。

实质性布局取舍（如主从分栏 vs 单列、常驻侧栏 vs 抽屉）先权衡使用频率与空间成本再落定。避免无意义卡片嵌套、过大标题或空洞留白、重复边框、满屏同权重按钮、装饰性徽章与无助于阅读的渐变；动效仅用于状态反馈、层级转换或空间解释，并尊重 `prefers-reduced-motion`。

### 3.2 布局骨架与滚动归属（最易出事故的 5 条红线）

1. **每个独立内容区域有明确滚动归属（Single Scroll Owner per Region）**：
   - 应用型固定壳按契约使用 `height: 100%; min-height: 0; overflow: hidden;`；静态文档流页面可由整页滚动，不机械套用；
   - 由明确内容面板承担 `overflow-y: auto`，允许独立分栏各管各自滚动，但避免同一内容区出现相互竞争的双滚动条，常驻顶栏/工具栏/弹窗 header & footer 保持可达。
2. **Flex / Grid 防撑爆铁律**：
   - 凡内含文本截断（`text-overflow: ellipsis`）、代码块、宽表格或内部滚动区的 flex/grid 子容器，按收缩轴向设置 `min-width: 0` 和/或 `min-height: 0`，不用全局 `overflow: hidden` 掩盖布局缺陷。
3. **工具栏与顶栏防挤压重叠**：
   - 明确不可压缩项（`flex: none; white-space: nowrap;`）与可伸缩截断项（`flex: 1 1 auto; min-width: 0;`）；
   - 窄屏或右侧停靠浮窗挤压下，提前定好收敛策略（次要按钮进「更多」菜单、图标化、横向滚动或受控折行），禁止元素覆盖或溢出视口。
4. **浮层定位与裁剪防护**：
   - Popover / Menu / Tooltip 定位须基于视口边界做夹逼或翻转（flip/shift），贴近底边/右边打开时不被截断；
   - 避免放在 `overflow: hidden` / `overflow: auto` 近邻容器内被裁切，必要时用 Portal 或经验证的 `position: fixed`，并核查 `transform`/`filter`/`contain` 祖先、层叠上下文及滚动/resize 重定位。
5. **拖拽与可调尺寸边界**：
   - 可调宽/高面板必须设 `min` / `max` 钳制（结合视口尺寸动态 clamp，防止拖出屏幕）；
   - 拖拽期间加状态类（如 `.is-resizing`）锁定 `user-select: none` 与光标，且拖拽经过 `<iframe>` 时不丢指针事件。

### 3.3 视觉层级与界面洁净度

1. **4px 基准间距阶梯**：间距优先取 `4 / 8 / 12 / 16 / 20 / 24px`；遵守亲密性原则（组内紧凑、组间留白明显）。
2. **操作主次清晰**：同一操作组通常最多 1 个 Primary 强按钮，其余用 Secondary / Ghost；危险操作用 Danger 语义色并与普通按钮保持安全间距。
3. **排版与对齐**：文本按 Primary / Secondary / Tertiary-Caption 严格分层；同行控件高度与垂直居中一致；长文阅读区控制单行宽度（建议 `65ch–80ch`）。
4. **语义 Token 与双主题保底**：颜色、背景、边框、阴影、圆角一律走系统语义 Token，禁止硬编码 `#ffffff` / `#000000` / 写死浅灰破坏深色模式；缺失 Token 需 fallback 时兼顾双主题；保留清晰 `:focus-visible` 焦点环。
5. **`z-index` 分层纪律**：禁止随手写 `z-index: 9999`；优先用 `isolation: isolate` 隔离局部层叠上下文，全局浮层严格落在项目约定区间。

---

## 四、本仓库专属落地约束（Siling Workspace）

本仓库的主前端为 `apps/workspace/`（由 `Siling.app` 原生 `WKWebView` 与本地浏览器共同承载；旧静态兼容前端 `code/frontend/` 已退役，`services/library-api/` 现仅提供公开 JSON HTTP API 与 CLI）。修改前确认目标范围并核对当前代码与脚本；若仓库约定演进，同步更新本节而非另起规则：

### 4.1 主工作台前端：`apps/workspace/`

- **技术栈与构建**：React JSX（`react` / `react-dom` 由 DeepSeek Harness 宿主提供为 external）+ 语义化 CSS，通过 `cd apps/workspace && npm run build`（`build.mjs` / `esbuild`）打包到 `workspace/dist/client.js`（完成代码需求后按 `skills/workspace-update/SKILL.md` 执行 `npm run update:notify` 写入 `workspace/dist/update.js`）。**严禁侵入修改 `vendor/deepseek-harness/` 子模块**（见 [UNIFIED_AGENT_WORKSPACE_DESIGN.md](UNIFIED_AGENT_WORKSPACE_DESIGN.md) 与 [AGENT_BASE_WORKSPACE_SPEC.md](AGENT_BASE_WORKSPACE_SPEC.md)）。
- **必须优先复用的仓库已有组件（禁止另起炉灶）**：
  - **统一聊天会话引擎与页内查找 Hook（单一真源）**：`workspace/agents/uaw-chat-session-core.mjs`（纯状态/SSE 归约与请求构造）、`workspace/agents/use-uaw-chat-session.mjs`（统一会话生命周期、发送/排队/插队、划词引用、编辑重发、分支 Fork、配置竞态保护与审批处理）、`workspace/agents/use-uaw-find.mjs`（统一 `⌘F` 页内查找）。主窗、浮窗与「随心聊」均须共享此套引擎，禁止再手写分叉的会话收发与 SSE 副本。
  - **跨工作区 Agent Chat 浮窗**：`apps/workspace/agent-chat-window/`（`AgentChatWindowPlugin`、`WindowFrame`、`ChatSessionView`、`QuickActionsBar`、`WorkspaceSessionDrawer`）——所有扩展工作区必须接入该插件，严禁自建浮窗/停靠/Composer/Picker（见 `docs/AGENT_BASE_WORKSPACE_SPEC.md` §4.1）。
  - **基础交互原语**：`workspace/agents/uaw-menu-select.jsx`（下拉菜单/选择器）、`uaw-context-menu.jsx`（右键菜单）、`uaw-model-effort.jsx`（模型/推理强度/权限选择器）、`uaw-composer.jsx` & `uaw-timeline.jsx`（对话输入与时间线）、`uaw-icons.jsx`（统一图标）、`uaw-markdown.jsx` / `workspace/shell/markdown.jsx`（Markdown + KaTeX 渲染）、`workspace/shell/ime-guard.mjs`（IME 组合态保护）。
  - **专业视图组件**：`workspace/notes/journal-editor.jsx`（基于 `@milkdown/crepe` + `@codemirror/*`）、`workspace/library/pdf-reader.jsx`（基于 `pdfjs-dist`）、`workspace/mail/mail-reader.jsx`（基于 `DOMPurify` + `<iframe sandbox>`）、`workspace/personal/personal-calendar.jsx`（基于 `fullcalendar`）。
- **已安装可直接复用的开源依赖**（见 `apps/workspace/package.json`）：`@milkdown/crepe`、`@codemirror/{view,state,commands,language,lang-markdown}`、`fullcalendar`、`pdfjs-dist`、`katex`、`markdown-it`、`dompurify`、`diff`。
- **顶栏与壳子契约**：顶栏统一高度 `44px`（`Agent 工作台 | Library | 个人管家 | 邮件`，`.lw-top` / `.mail-topbar` 等对齐），主壳保持 `height: 100%; min-height: 0; overflow: hidden;`。
- **DeepSeek Harness `--dsw-*` 语义 Token 速查**（经仓库 CSS 源码核验，变动时同步更新；适配浅色与 `body[data-ds-dark-theme]` 深色模式）：
  - 背景面：`--dsw-alias-bg-base`、`--dsw-alias-bg-layer-1`、`--dsw-alias-bg-layer-2`、`--dsw-alias-bg-primary`、`--dsw-specific-sidebar-fill`、`--dsw-specific-input-major`、`--dsw-specific-selector`、`--dsw-alias-markdown-code-block`
  - 文本色：`--dsw-alias-label-primary`、`--dsw-alias-label-secondary`、`--dsw-alias-label-tertiary`、`--dsw-alias-label-caption`、`--dsw-alias-label-primary-foreground`
  - 边框：`--dsw-alias-border-l1`、`--dsw-alias-border-l2`、`--dsw-alias-border-l3`、`--dsw-alias-border-l4`、`--dsw-alias-border-subtle`
  - 交互与语义态：`--dsw-alias-interactive-bg-hover`、`--dsw-alias-interactive-bg-active`、`--dsw-alias-brand-primary`、`--dsw-alias-link`、`--dsw-alias-state-business-primary`、`--dsw-alias-state-business-tertiary`、`--dsw-alias-state-warn-primary`、`--dsw-alias-state-error-primary`、`--dsw-alias-label-error`
  - 圆角与字体：`--dsw-radius-sm`、`--dsw-font-family`
  - Siling 工作区局部派生变量（`.lw-root`）：`--lw-space: 4px`、`--lw-radius`、`--lw-rule`、`--lw-muted`、`--lw-accent`、`--lw-control-size: 32px`、`--lw-reading-measure: 78ch`。
- **`z-index` 现行分层区间**：
  - `1–25`：面板内吸顶头、子工具栏、局部悬浮操作条
  - `56–62`：共享 `AgentChatWindow` 停靠分割线（`56`）、窗口（`60`）、附属抽屉/缩放柄（`61`）、吸附预览（`62`）
  - `60–90`：全屏遮罩与模态对话框（`style.css` / `uaw.css` / `mail.css`）
  - `110–140`：顶层弹出菜单与右键上下文菜单（`uaw-sidebar-v2.css`）
  - 说明：`@milkdown/crepe` 内部浮层（最高 `999`）与 `pdfjs-dist`（`100000+`）属于第三方组件内部层叠上下文，需用 `isolation: isolate` 隔离，勿拉高全局 `z-index`。

### 4.2 Library API 后端边界：`services/library-api/`

- `services/library-api/` 由 `PYTHONPATH=services/library-api python3 -m backend.cli web --host 127.0.0.1 --port 8787` 提供公开 JSON API（不再内置独立静态前端）。**任何前端均不得直连 SQLite**，一律走 `services/library-api/backend/web.py` 或公开 CLI。

---

## 五、交付门禁（Definition of Done）

**通过构建和单测只是必要条件，不等于前端交付完成。** 完整任务须通过以下门禁；局部修复按影响范围做针对性检查。

### 5.1 完整性与真实接线审计（Zero-Stub / Zero Silent Omission）

对照第 2 节实际契约逐项核查真实代码与运行表现：

- [ ] 用户核心路径从入口到结果完整跑通；必要的关闭、取消、清空、编辑、重试、恢复等标准操作齐备。
- [ ] 修改范围内无未实现承诺能力、`TODO`/`FIXME` 占位、死按钮、空回调、假成功或仅在 Demo 中可用的控件；真实 API、刷新与持久化符合契约，测试 fixture 不进入生产逻辑。
- [ ] 适用状态、异常及边界路径表现完整；异步操作具备防重入、竞态处理与错误反馈，不静默吞错。
- [ ] 键盘、焦点、语义可访问性与中日文 IME 已按交互类型覆盖（React 检查 `e.nativeEvent?.isComposing || e.isComposing`）。
- [ ] 共享组件原有行为、其他消费者、既有快捷键与用户数据无退化；裁剪项有理有据。

**严禁通过删除失败测试、弱化断言、隐藏异常内容、硬编码测试数据或降低验收标准来获得通过。**

### 5.2 构建与自动化测试

- **`apps/workspace/`**：
  ```bash
  cd apps/workspace
  npm run build
  npm test
  ```
  按改动范围运行对应 Playwright 真实浏览器测试（复用 `tests/helpers/siling-browser-harness.mjs` 统一底座与 `assertUxHealth()` 布局/溢出/运行时错检查）：
  - **三端聊天体验一致性与 UX 巡检（首选，覆盖主窗 + 浮窗 + 随心聊）**：`npm run test:parity`（支持 `-- --shots <dir>`）
  - **浮窗高并发与几何压力测试**：`npm run test:floating`
  - **统一浏览器套件入口**：`npm run test:browser -- --list` / `npm run test:browser -- parity floating` / `npm run test:browser -- --all`
  - Agent 工作台：`node tests/uaw-browser.mjs`（支持 `--shots <dir>` 保存验收截图）
  - 邮件工作台：`node tests/mail-browser.mjs`
  - Library / 日志 / 个人管家 / 资讯 / 待读 / PDF：`node tests/browser-smoke.mjs --research | --journal | --personal | --news | --queue | --pdf`
- **`services/library-api/`**（联动后端改动）：
  ```bash
  PYTHONPATH=services/library-api python3 -m unittest discover -s services/library-api/tests -p 'test_*.py'
  ```

新增或修复的关键行为应补针对性回归测试（必要时加浏览器可见性/焦点/溢出/请求断言）。记录真实命令与结果，区分新引入失败、已有失败与未运行项。

### 5.3 真实浏览器验收（Render → Inspect → Fix → Recheck）

可见改动必须在真实浏览器中打开受影响页面。完整任务先看改造前现状（若已有页面），再用真实或贴近真实密度的数据验收实现。**截图只是证据载体，必须实际读图并结合真实交互操作判断；仅生成截图文件、查 DOM 或看日志不等于视觉通过。**

| 检查维度 | 完整任务的典型验收场景 |
| --- | --- |
| 整体视觉与可用性 | 主次层级、对齐、间距、信息密度、控件一致性、空白利用、可读性与主要操作可达性；对照标杆设计目标而非像素抄袭 |
| 多视口与挤压 | 桌面（如 `1440×900`）、较窄窗口（如 `1024×768`）、适用的 `AgentChatWindow` 停靠挤压态；检查收敛、截断与滚动区 |
| 主题与视觉状态 | `dsh-workspace` 浅色及 `body[data-ds-dark-theme]` 深色；检查对比度、边框及 hover / active / selected / focus 等状态 |
| 真实内容与边界 | 正常密度、超长标题/URL、多行内容、空列表、加载/错误、受限空间；按风险选代表性组合 |
| 完整用户路径 | 真实点击、键盘与数据交互，从入口到完成，再测取消/失败恢复与重进；检查浮层贴边、遮挡、焦点归还与状态一致性 |

发现问题先修复并重跑测试、渲染与交互复验，直至满足契约且无阻断缺陷。若环境确实无法启浏览器或读图，先尝试项目现有测试脚本或备选浏览器工具完成可行的替代验证，仍受限时如实标明 `visual-check: skipped` 或 `visual-check: partial` 及原因，绝不将替代验证冒充视觉验收。

### 5.4 独立审查与收口

完整任务在初版自测通过后，必须执行一次以挑错为目的的独立审查——优先用独立 Review 子 Agent（若可用），也可由当前 Agent 明确切换到用户/审查者视角，不强制依赖多 Agent。

审查基准为用户目标、调研结论、组件契约、真实浏览器截图与最终 diff，反向追问“用户还会自然做什么”，重点查：漏掉的标准能力、异常恢复、功能退化、架构/样式重复、空间浪费、主操作不显著与跨主题失明。修复后复验；无法修复的关键缺口如实报告，**不得把修不好的问题临时改写成 Non-Goal 来蒙混过关**。

### 5.5 交付汇报（简洁、以证据为准）

完整任务交付时简要提供 4 项证据（局部修复按实际范围压缩）：

1. **调研与复用**：实际阅读的源码/标杆路径与关键借鉴点，复用了哪些本地组件；受阻时显式标记 `source-check: blocked`。
2. **能力与范围**：核心/标准能力与适用状态完成情况、合理裁剪项及任何未完成能力。
3. **测试与视觉**：构建/测试命令及结果、实测用户路径、视口/主题/边界覆盖及截图证据。
4. **审查与修复**：独立审查发现并修复的问题、未验证项、阻塞及剩余风险。

交付状态严守事实：全部适用门禁通过且无已知阻断问题时报告 `Complete`；代码已写但必要验收缺失报告 `Implemented, verification incomplete`；必要能力本身缺失报告 `Incomplete` 或 `Blocked` 并说明原因。

---

## 六、Coding Agent 聊天与工作台基础体验底线契约（UX Baseline Contract）

凡涉及 Agent 对话、输入区、工具流、侧边栏、检视器、浮窗或随心聊的改动，以下 10 条属于**不需用户逐次提醒的默认底线**。新增任何能力前，必须先逐项自查是否触及并满足；交付前必须用真实浏览器验证。

| # | 基础体验底线 | 强制要求与常见雷区 |
| --- | --- | --- |
| 1 | **多端单事实源（Surface Parity）** | 主工作台、浮窗（`agent-chat-window/chat-session-view.jsx`）、随心聊（`workspace/shell/quick-chat-view.jsx`）共享 `useUawChatSession` / `uaw-chat-session-core` / `useUawFind` 与 `UawComposer` / `UawTimeline`。**严禁只改主窗而遗漏浮窗或随心聊**，亦严禁在单端重写平行 SSE/队列状态机。 |
| 2 | **乐观更新与竞态安全** | 发送、切模型/权限、切会话立即给出 UI 反馈；迟到的旧 `loadSession` 快照或 SSE 事件不得冲掉刚发的用户消息、运行中 turn 或正在提交的配置。 |
| 3 | **流式粘性滚动（Smart Sticky Scroll）** | 处于底部时平滑跟随新输出；一旦用户主动上滚阅读历史，**绝不强拉回底部**，并保留清晰的“回到底部”入口。 |
| 4 | **焦点、键盘与 IME 输入法** | 发送后立即清空输入框并维持焦点；弹窗/浮层打开聚焦首控件、`Esc` 逐层关闭并归还焦点；所有 `Enter` 提交均经 `workspace/shared/ime-guard.mjs` 防中文选词回车误发；支持 `⌘F` 页内查找（聚焦/上下跳/`Esc` 关闭）与 `⌘L` 选区引用。 |
| 5 | **草稿、附件与引用跨会话保留** | 切换会话/标签页不得丢失未发送文字、附件与引用，且按会话隔离、使用有界缓存（防内存泄漏）。 |
| 6 | **忙碌态、队列与审批无缝衔接** | 运行中允许继续输入排队、插队（preempt）、取消与编辑；快捷动作在忙碌时自动入队且**不丢选区/图片上下文**；审批与提问阻塞态醒目且不误触发自动排空。 |
| 7 | **单条可关闭错误提示与可恢复** | 失败时同一交互区域**最多显示 1 条 `[role="alert"]`**（外层与 Composer 协同去重，严禁出现双红框）；提示须说明原因且可手动关闭或重试，绝不静默吞错、绝不锁死输入框。 |
| 8 | **多视口零溢出零截断** | 桌面宽屏（1440px）、窄检视器（400px）、浮窗/随心聊窄屏（460px）均须通过 `assertUxHealth()`：0 控制台报错、0 横向溢出、0 顶栏/运行时胶囊截断、输入区与查找条始终完整在视口内。 |
| 9 | **首屏轻量与状态完整** | 重型依赖（富文本编辑器、PDF、日历、终端）一律走 `workspace/shared/lazy-chunk.mjs` 按需懒加载，随心聊首屏 0 重型 chunk；空态、加载态、取消态、只读态完整清晰，无白屏闪烁。 |
| 10 | **可查源码的开源标杆纪律** | Cursor / Codex App / Antigravity 等闭源产品仅作体验参考，**不得声称参考了其源码**；完整功能开发前应实际阅读可查源码的开源标杆（本仓 `vendor/deepseek-harness/`、VS Code、Cline / OpenCode、Radix UI / Floating UI / WAI-ARIA APG）并先列出状态边界表，再写代码。 |

