---
type: design_spec
title: "论文阅读工作流 Token 与耗时浪费诊断及优化方案"
short_title: "论文阅读效率优化方案"
updated_at: "2026-12-26"
topics:
  - paper-reading-workflow
  - workspace-bridge
  - mcp-efficiency
  - context-engineering
tags:
  - diagnosis
  - optimization
  - paper-source
  - uaw-bridge
  - token-efficiency
research_problems:
  - "How to eliminate redundant tool calls, duplicate page reads, and excessive token consumption when reading long PDFs inside Siling's Library paper workspace"
  - "How to align MCP paper.source API contracts, citation protocols, PDF preprocessing, and external workspace context injection across DSH, Codex, and Antigravity"
retrieval_summary: "基于 Qwen-RobotManip（44 页 PDF）真实执行日志（74 次工具调用、843,933 tokens、23.9 分钟后中断）的系统性诊断与改造方案，定位 paper.source 单页与 offset 参数歧义、引用协议绑定、未预处理 Markdown、相对路径歧义、uaw_workspace_context 冗余与旧工具名残留、双份 PDF 存储与文档过期等问题，并给出分阶段改造契约与验收指标。"
retrieval_keywords:
  - paper.source
  - uaw_workspace_context
  - uaw_workspace_list
  - uaw-bridge
  - pdfDownload
  - charOffset
  - SILING_HOME
  - SINGLE_PAPER_WORKFLOW
  - PyMuPDF
  - token-waste
retrieval_questions:
  - "为什么在 Siling 论文工作区让 Agent 介绍一篇 44 页论文会触发 74 次工具调用和 84 万 tokens？"
  - "paper.source 接口有哪些设计缺陷导致第 1 页被重复拉取 9 次？"
  - "如何在不破坏 PDF [pX-bY] 可点击引用的前提下降低论文导读的 token 和耗时？"
  - "uaw_workspace_context 和 uaw_workspace_list 存在哪些冗余或不一致？"
---

# 论文阅读工作流 Token 与耗时浪费诊断及优化方案

> **状态**：诊断完成，待确认改造范围后实施  
> **数据来源**：基于 `Qwen-RobotManip`（`a7c36337b5d4d7170ea842cc` / `arxiv:2606.17846`，44 页 PDF）的真实会话日志与当前仓库源码静态核查  
> **范围**：`apps/workspace/workspace/library/`、`apps/workspace/agent-hub/`、`skills/paper-reading/`、`docs/`

---

## 1. 核心结论与实测基线

### 1.1 一句话结论

在 Siling 论文工作区里发出 `"介绍下这篇工作"` 后，Agent 之所以跑了 **74 次工具调用、消耗 843,933 tokens、耗时 23.9 分钟**并最终因网络中断失败，主要不是因为论文太大，而是因为 **`paper.source` 单页返回 + `offset` 参数歧义 + 强制 `[pX-bY]` 引用协议 + 缺少预处理 Markdown 与绝对路径** 共同把一个本应几轮完成的轻量导读，拖成了 44 页逐页抓取、重复回读与多次看图复核。

- **客观体量**：该 44 页 PDF 带 `[pX-bY]` 块号的全量文本为 **184,171 字符**（不含标签 176,419 字符，共 697 块，单页平均 4,010 字符，最大页 5,664 字符，**没有任何一页超过 14,000 字符上限**）。
- **实际消耗**：工具返回总文本 **262,146 字符**（比全文多出 ~42%），其中仅重复拉取页面就占 **52,403 字符（占 MCP 输出 20.5%）**。

### 1.2 实测会话拆解

#### 主样本：`"介绍下这篇工作"`（分支前 Turn 1）
来源：`Data/data/runtime/dsh-siling/harness/uaw/inherited-turns/a6e6bcb4cb9a8f089561613afe3ef2e642709279.json`（`2026-12-26T13:42:57Z` → `14:06:49Z`）

| 指标 | 实测值 |
| --- | --- |
| 总耗时 | `1,432,411 ms`（约 **23.9 分钟**） |
| 总 Token | **843,933**（`input: 214,016` / `cachedInput: 615,815` / `output: 14,102` / `reasoning: 5,330`） |
| 工具调用总数 | **74 次**（另含 7 段 reasoning） |
| 最终结果 | 网络断开（`There was a network issue connecting to the server`），未输出总结 |

按调用类型拆分：

| 调用类别 | 次数 | 返回字符数 | 备注 |
| --- | ---: | ---: | --- |
| `paper.source`（唯一页，1–44） | 44 | 201,828 | 无批量页范围、无目录，被迫逐页读取 |
| `paper.source`（第 1 页重复） | **8** | **32,204** | `offset=1..8` 被当字符偏移，`section` 回退为 1 |
| `paper.source`（其他页重复） | **4** | **20,199** | 第 14 页 ×2、第 15 页 ×3、第 33 页 ×2 |
| `paper.context` | 1 | 1,538 | 与首轮 `<workspace_context>` 高度重叠 |
| `read_file`（PDF 页面图片） | **11** | 1,533（占位文本，另有视觉 token） | 第 11/12/17/20/32/36 页（多页重复读 2–3 次） |
| `read_file`（MCP schema / Skill / 导读规范） | 5 | 4,689 | 3 个 MCP JSON + `SKILL.md` + `PAPER_READING_GUIDE.md` |
| Shell（`ls`/`find` 找 PDF 路径） | 1 | 155 | 因返回相对路径导致找错目录 |
| **合计** | **74** | **262,146** | **真正终端命令仅 1 条** |

#### 关联样本
- **前序下载会话 `"下载并介绍Qwen-RobotManip"`**（`Data/data/runtime/dsh-siling/harness/uaw/session-cache/0d5ffcaff95d891728cf9843f7cc10a130c872aa.json`）：共 36 项，出现反复 `backend.cli --help`/`config`/`process --help`、`curl`、Python 解析 HTML、`search_web`、`pypdf`，甚至直接用 `python3 -c "from backend.db import connect..."` 绕过 CLI 查库（违反 `AGENTS.md` 边界）；同时下载了 `16 MB` PDF 到 `Data/papers/inbox/193fff...pdf`，随后工作台 `pdfDownload` 又在 `Data/data/user/paper-pdfs/a7c36337-arxiv_2606.17846.pdf` 保存了**第二份完全相同的 16 MB PDF**（合计 32 MB）。
- **内置 DSH 会话 `dsh:local:siling-paper-a7c36337b5d4d7170ea842cc`**（`session-cache/e458b9858884c21f3094115e4d7f21e47dffe392.json`）：3 次失败均为模型路由配置 404（`magpie knows no model "codex/gpt-6.2-sol"`），**不属于**阅读流程设计问题。

---

## 2. 问题清单与根因定位

### P0（直接造成巨量 Token / 耗时浪费）

#### 问题 1：`paper.source` 强制单页返回 + 参数语义歧义 + 无目录/分页提示
- **代码位置**：
  - [library-bridge.mjs](../apps/workspace/workspace/library/library-bridge.mjs)：描述仅为 `参数: { paper, section?, query?, offset?, format?: "pdf"|"markdown", target? }`，未说明 `section` 是 **1-indexed 页码**、未说明 `offset` 是**字符偏移量**。
  - [research.mjs](../apps/workspace/workspace/library/research.mjs)：`section = Math.max(1, Math.floor(Number(q.section) || 1))`，未传 `section` 时静默回退到第 1 页。
  - [paper-catalog.mjs](../apps/workspace/workspace/library/paper-catalog.mjs)：无 `query` 时硬编码 `units.slice(Math.max(0, section - 1), Math.max(0, section - 1) + 1)`，一次只返回 1 页；返回体无 `toc`、`hasMore`、`nextPage` 或图表页提示。
- **直接后果**：
  - 模型把 `offset` 当成翻页偏移传 `1..8`，Siling 静默返回第 1 页并每次从开头多裁 1 个字符（`[p1-b1]` → `p1-b1]` → `1-b1]` → `-b1]` → `June 18...`），白白浪费 **8 次调用 / 32,204 字符**。
  - 无法一次批量读多页，44 页必须发数十次 MCP 往返，且每一轮都把历史输出重新带入上下文计费（推高 `cachedInputTokens` 到 615K）。
  - 没有目录/章节索引，模型无法跳过附录/参考文献或定位 Method/Experiments，只能从头扫到尾。

#### 问题 2：引用协议把“轻量介绍”强绑死到 `paper.source`
- **代码位置**：[prompts.mjs](../apps/workspace/workspace/library/prompts.mjs)（`paper.session`）与 `<workspace_context>` 首轮注入文本。
- **表现**：首轮上下文统一要求已有本地 PDF 时关键原文引用必须用 `[第 X 页](https://pdf.local/cite?p=X&b=Y)`，且 `Y` 取自 `paper.source` 返回的 `[pX-bY]`。
- **直接后果**：即便用户只是口头问“介绍下这篇工作”，模型也不敢使用自身高效的批量 PDF 读取工具（如 `read_file` 一次读 10–100 页文本），而是绕道 `paper.source` 逐页抓完全篇以获取块号。

#### 问题 3：`pdfDownload` 未触发预处理解析，原始 PDF 块文本迫使大量看图回读
- **代码位置**：[research.mjs](../apps/workspace/workspace/library/research.mjs)（`pdfDownload`）与 [pdf-index.py](../apps/workspace/workspace/library/pdf-index.py)。
- **表现**：
  - `uaw_workspace_context` 返回 `"markdown": false`。`pdfDownload` 只将 PDF 存入 `data/user/paper-pdfs/` 并写 `pdfBinding`，不调用 `backend.cli ingest/process` 生成干净的 Markdown / sections / chunks。
  - PyMuPDF 原始块提取会把公式打碎（如 `[p14-b2] ts h = MLPs(sh) + etem`）、把首页流程图词块乱序拼成 `[p1-b7]`，也无法还原表格对齐关系。
- **直接后果**：模型扫完 44 页纯文本后仍无法确认公式和图表数值，被迫再调 **11 次 `read_file` 读取 PDF 页面图片**，带来额外的视觉 token 和多轮耗时。

---

### P1（明显增加往返次数、困惑度与维护成本）

#### 问题 4：返回相对路径且未明确 `SILING_HOME` 基准目录
- **代码位置**：`paper.source` 返回 `"source": "data/user/paper-pdfs/a7c36337-arxiv_2606.17846.pdf"`；`uaw_workspace_context` 同理。
- **表现**：外部 Agent（如工作目录为 `Siling/Data` 或 `Siling`）容易把 `data/user/...` 拼成 `Siling/Data/user/...`（实际应为 `Siling/Data/data/user/...`）。
- **直接后果**：上一轮实际触发了 1 次失败的 `ls` + 兜底 `find` 扫描仓库找文件。

#### 问题 5：桥接上下文冗余、双重 JSON 转义与旧工具名未适配
- **实测证据**：
  1. **`paper.context` 与首轮 `<workspace_context>` 重叠**：首轮已注入元信息与 14 个 `paper.*` 动作，但模型仍习惯性再调一次 `paper.context`（1,538 字符）。
  2. **`promptGuide` 残留旧工具名 `siling_research`**：[hub-workspace-bridge.mjs](../apps/workspace/agent-hub/hub-workspace-bridge.mjs) 的 `_adaptWorkspaceGuideForExternalRuntime` 仅作用在首轮注入的 `<workspace_context>` 上，**没有作用在**主动调用 `uaw_workspace_context` 的返回值上。
  3. **`summaryText` 双重序列化**：`uaw_workspace_context` 把 JSON 对象先 `JSON.stringify` 成字符串塞进 `summaryText`，再整体 JSON 序列化返回，增加转义字符与解析负担；同时 `availableActions` 又原样重复了 14 个动作定义。
  4. **`uaw_workspace_list` 返回体过大**：实测单次返回 **20,400 字节（532 行）**，在仅需要 `library/paper` 时倾倒了全部模块（clip/notes/journal/meeting/survey/news/queue/research_notes）的动作定义。

#### 问题 6：缺少一站式“查重 + 下载 + 入库 + 预处理”动作，且产生双份 PDF
- **表现**：前序会话 `"下载并介绍Qwen-RobotManip"` 中，Agent 只能手拼 `curl`、HTML 正则解析、`backend.cli --help` / `process --help`、`pypdf` 等命令；且因为 `pdfDownload` 写入 `Data/data/user/paper-pdfs/` 而 `SINGLE_PAPER_WORKFLOW.md` 规定写入 `Data/papers/inbox/<sha256>.pdf`，磁盘上现已存在**两份相同的 16 MB PDF**（`193fff...pdf` 与 `a7c36337-arxiv_2606.17846.pdf`）。

---

### P2（文档陈旧、Prompt 错配与体验观感）

#### 问题 7：规范文档多跳、路径过期与 `paper.skill` 返回错配
- `"介绍下这篇工作"` 需要先读 [SKILL.md](../skills/paper-reading/SKILL.md) 再读 [PAPER_READING_GUIDE.md](../docs/PAPER_READING_GUIDE.md)（2 跳）。
- [SINGLE_PAPER_WORKFLOW.md](../docs/SINGLE_PAPER_WORKFLOW.md) 仍写着过期环境变量 **`PYTHONPATH=code`**（实际为 `PYTHONPATH=services/library-api`），易误导 Agent 多走排查弯路。
- `paper.skill({ kind: "impression" })` 实测返回里 `prompt` 塞了整份 `PAPER_NOTE_GUIDE.md`、`body` 塞了 `SKILL.md`、`readingPrompt` 为空字符串 `""`；需要确保只返回对应任务最小必要规范。

#### 问题 8：边界区分（非 Siling 缺陷，避免误改）
- **UAW 时间线显示失真**：`uaw_workspace_action` MCP 调用在会话时间线中被统一记录/展示为 `command_execution`（`MCP Tool uaw_workspace_action`），放大了“执行了好多终端命令”的观感（实际仅有 1 条 shell 命令）。属于前端/adapter 展示分类问题，建议顺手优化但与 token 浪费无关。
- **Antigravity 懒加载 MCP schema**：开局 3 次 `read_file` 读取 `uaw-bridge/*.json` 是客户端自身 MCP 机制，非 Siling 造成。
- **重复读图与末尾重查**：第 11/12/20/32/36 页图片被读 2–3 次以及末尾重查第 14/15/33 页文本，属于长上下文下模型自身核验行为；但前序冗余文本越长，该现象越容易触发。
- **内置 DSH 模型 404**：属网关模型名配置问题，需单独修正模型配置。

---

## 3. 解决方案设计

### S1（P0）：升级 `paper.source` 为批量、自描述、防误用接口

修改范围：[library-bridge.mjs](../apps/workspace/workspace/library/library-bridge.mjs)、[research.mjs](../apps/workspace/workspace/library/research.mjs)、[paper-catalog.mjs](../apps/workspace/workspace/library/paper-catalog.mjs)。

1. **支持批量页范围与清晰参数名**（向后兼容旧 `section`）：
   ```text
   paper.source 参数：
   {
     paper: string,
     mode?: "pages" | "toc" | "search",  // 默认：有 query 时 search，否则 pages
     page?: number,                      // 1-indexed 起始页（别名兼容 section）
     endPage?: number,                   // 1-indexed 结束页（含），默认 = page；建议单次上限如 8–10 页或 32k 字符预算
     pages?: string,                     // 可选简写，如 "1-6" 或 "1,11-12,20"
     query?: string,                     // 字面检索词
     charOffset?: number,                // 单项超长时的字符偏移（兼容旧 offset，明确不是页偏移）
     format?: "auto" | "pdf" | "markdown",
     target?: string
   }
   ```
2. **新增误用防护（Hard Guard）**：
   - 若同时满足“未传 `page`/`section`/`pages`/`query`”且 `offset > 0 && offset < 200`（典型把 `offset` 当页码的误用），直接返回明确错误提示：`offset 是字符偏移而非页码；请使用 page/endPage 或 pages 读取指定页`——宁可报错一次也不静默切片返回 8 次第 1 页。
   - 若 `page` 和 `section` 同时未传、仅想探测论文结构，可鼓励优先调用 `mode: "toc"`。
3. **新增 `mode: "toc"` 轻量目录模式**：
   - 从 PyMuPDF PDF outline（若存在）或标题正则（`HEADING_RE`）生成结构化页码目录：每节标题、起始页、粗略字符数、是否检测到公式/图表密集（`hasFigures`/`hasEquations`），单次返回通常 < 2 KB。
4. **增强返回值与字符预算保护**：
   - 单次批量请求按字符预算（如 `30,000` 字符，可调）截断，返回明确分页字段：
     ```json
     {
       "totalPages": 44,
       "returnedPages": [1, 2, 3, 4, 5, 6],
       "hasMore": true,
       "nextPage": 7,
       "kind": "pdf",
       "indexed": true,
       "source": "data/user/paper-pdfs/a7c36337-arxiv_2606.17846.pdf",
       "absPath": "<REPO_ROOT>/Data/data/user/paper-pdfs/a7c36337-arxiv_2606.17846.pdf",
       "silingHome": "<REPO_ROOT>/Data",
       "items": [...],
       "visualPagesHint": [1, 11, 12, 17, 20, 32, 36]
     }
     ```
   - 保留 `[pX-bY]` 块号格式，兼容现有前端点击高亮跳转。
5. **Markdown 段落同步改进**：对 `markdown` 模式同样返回 `totalSections`、`hasMore`、`nextPage` 与 `absPath`。

---

### S2（P0）：解耦“快速导读”与“全量逐块引用”，把好钢用在刀刃上

修改范围：[prompts.mjs](../apps/workspace/workspace/library/prompts.mjs)（`paper.session`）与 [hub-workspace-bridge.mjs](../apps/workspace/agent-hub/hub-workspace-bridge.mjs)。

1. **分级读取指引**：
   - **快速导读 / 口头问答（默认）**：明确告知外部 Agent（若具备本地文件读取能力），可以直接用原生 `read_file` 批量读取 `absPath` 指向的 PDF（文本层 + 对关键公式/图表页按需看图）；引用只需标注 `[第 X 页](https://pdf.local/cite?p=X)` 或对最关键的 3–5 处论断用 `paper.source(query=...)` 补查 `[pX-bY]` 块号。**无需为了拿块号把整篇 PDF 经 MCP 逐页抓一遍。**
   - **精读笔记 / 核验依据 / 比较矩阵（`paper.note` / `paper.verify` / `paper.delta`）**：维持严格 `[pX-bY]` 与页码核验，使用 S1 的批量 `paper.source(pages=...)` + `mode: "toc"` 高效读完目标章节。
2. **避免冗余工具调用提示**：在首轮 `<workspace_context>` 注明“当前摘要已为实时快照，除非用户切换页面/更新状态或需要额外字段，无需立即重复调用 `paper.context`”。

---

### S3（P0/P1）：绝对路径、PDF 去重与按需/后台预处理管线

修改范围：[research.mjs](../apps/workspace/workspace/library/research.mjs)、[pdf-binding.mjs](../apps/workspace/workspace/library/pdf-binding.mjs)、[paper-catalog.mjs](../apps/workspace/workspace/library/paper-catalog.mjs)。

1. **统一返回 `absPath` 与 `silingHome`**：
   - `uaw_workspace_context`（`paper` 模块）和 `paper.source` 均返回真实绝对路径 `pdfAbsPath` / `absPath` 与 `silingHome`，消除外部 Agent 猜测相对路径的 `ls`/`find` 试错。
2. **PDF 内容哈希去重**：
   - `pdfDownload` 与 `savePdfBytesForPaper` 下载前计算 SHA-256（或优先通过 `PaperCatalog` 查找 `papers/inbox/<sha256>.pdf`、`data/processed/documents/`），命中已存在同内容文件时**直接绑定既有路径**，不再落第二份 16 MB 副本。
   - 长期建议：统一新下载 PDF 的规范落点（保留 `papers/inbox/<sha256>.pdf` 为单一来源，`data/user/paper-pdfs/` 仅用于人工上传或未哈希绑定）。
3. **可选/后台 `process` 预处理（解决公式/图表乱码与 `markdown: false`）**：
   - 为 `paper` 增加 `paper.prepare`（或 `pdfDownload` 附带 `process?: boolean` / 后台异步任务）：通过 `backend.cli ingest/process` 生成结构化 Markdown、sections 与 chunks（不阻塞 GUI 下载完成），完成后自动更新 `src.markdown`。
   - **短期兜底**（在未启用重型 MinerU 解析前）：在 [pdf-index.py](../apps/workspace/workspace/library/pdf-index.py) 提取阶段顺手标记每页 `hasImages`、`imageCount`、`formulaHint`（如数学符号/希腊字母密度）以及微块聚类数（流程图特征），通过 `toc` / `visualPagesHint` 提示 Agent “哪些页直接看图比读损坏文本更省 token”。
   - 对于已存在 `src.markdown` 的论文，允许 `paper.source` 在 `format: "auto"` 下优先返回结构更清晰的 Markdown 章节（带页码映射），需要精确高亮再按 `query` 查 `[pX-bY]`。

---

### S4（P1）：给 `uaw_workspace_context` 与 `uaw_workspace_list` 瘦身并消除协议不一致

修改范围：[hub-workspace-bridge.mjs](../apps/workspace/agent-hub/hub-workspace-bridge.mjs)、[cross-agent-mcp.mjs](../apps/workspace/agent-hub/cross-agent-mcp.mjs)、[library-bridge.mjs](../apps/workspace/workspace/library/library-bridge.mjs)。

1. **统一外部工具名适配**：在 `uaw_workspace_context` 返回路径中也调用 `_adaptWorkspaceGuideForExternalRuntime`，彻底消除返回给外部 Agent 的 `promptGuide` 里仍出现 `siling_research` 的问题。
2. **去掉双重 JSON 序列化**：将 `summaryText` 改为结构化字段（如 `summary` 对象），或者在保留向后兼容 `summaryText` 的前提下紧凑输出，避免转义 `\"` 膨胀 token。
3. **避免重复下发 `availableActions`**：`uaw_workspace_context` 增加 `include_actions?: boolean`（默认 `false` 当已有 `<workspace_context>` 首轮注入，或仅返回紧凑的 `actionNames` 数组），完整参数 schema 按需查 `uaw_workspace_list`。
4. **`uaw_workspace_list` 支持 `module` 过滤**：新增可选参数 `module`（如 `workspace: "library", module: "paper"`），将单次 20,400 字节 / 532 行的全量响应压缩到 ~2–3 KB。
5. **内联关键参数说明**：在首轮 `<workspace_context>` 的 `paper.source` 一行直接写明 `page/endPage`（1-indexed 页码）和 `charOffset`（非页偏移），减少模型因懒加载或猜参数名踩坑。

---

### S5（P1/P2）：一站式入库动作、文档修正与 UI 展示修正

1. **新增一站式入库动作（针对前序 `"下载并介绍..."` 浪费）**：
   - 在 `library-bridge.mjs` 提供 `paper.ingest`（或扩展 `queue.add` / `pdfDownload`）：接收 `url` / `arxivId`，内部自动查重（调用 `PaperCatalog` + 现有 CLI `search`）→ 下载校验 `%PDF-` 至 `papers/inbox/<sha256>.pdf` → 可选 `ingest + process` → 绑定并返回 `{ paperId, pdfAbsPath, markdownPath, pageCount, reusedExisting }`。避免外部 Agent 自己跑 `--help`、`curl`、HTML 正则和越界查 SQLite。
2. **修正过期文档与 Skill 返回**：
   - 将 [SINGLE_PAPER_WORKFLOW.md](../docs/SINGLE_PAPER_WORKFLOW.md) 中的 `PYTHONPATH=code` 修正为 `PYTHONPATH=services/library-api`，并补上 MCP 优先路径说明。
   - 在 [research.mjs](../apps/workspace/workspace/library/research.mjs) 检查 `skill(kind)`: 对 `impression` 避免返回整份与 Layer 1 无关的 Layer 2 规范；明确区分 `deep`（`PAPER_READING_GUIDE.md`）与 `note`（`PAPER_NOTE_GUIDE.md` + 模板）。
3. **优化 UAW 时间线展示分类**（纯 UX 改善，不改 token 消耗）：
   - 在 Antigravity provider 适配层将 `MCP Tool uaw_workspace_action` 等 MCP 调用归类为 `tool_call`（显示实际动作名如 `paper.source (p1–6)`），而非 `command_execution`，避免用户误判为跑了大量终端命令。

---

## 4. 实施优先级与验收指标

### 4.1 分阶段路线

| 阶段 | 内容 | 涉及文件 | 预估风险 | 预期收益 |
| --- | --- | --- | --- | --- |
| **Phase 1（止血）** | S1（批量页范围 + `page`/`endPage`/`pages` + `charOffset` 防误用 + `toc` + 字符预算）+ S2（解耦快速导读引用协议）+ S3.1（`absPath`/`silingHome`）+ S4.1–4.5（桥接瘦身与工具名适配） | `research.mjs`、`paper-catalog.mjs`、`library-bridge.mjs`、`prompts.mjs`、`hub-workspace-bridge.mjs`、`cross-agent-mcp.mjs` | 低（完全向后兼容旧参数） | **直接消除 ~80% 工具轮次和全部重复切片浪费** |
| **Phase 2（质量与去重）** | S3.2（PDF SHA-256 去重）+ S3.3（图表/公式页提示 + 可选 `process` 管线）+ S5.2（修正 `SINGLE_PAPER_WORKFLOW.md` 与 `paper.skill` 精简） | `pdf-binding.mjs`、`pdf-index.py`、`research.mjs`、`docs/SINGLE_PAPER_WORKFLOW.md` | 中 | 减少盲目看图与重复 16 MB PDF 落盘 |
| **Phase 3（闭环与体验）** | S5.1（一站式 `paper.ingest` 动作）+ S5.3（时间线 MCP 工具展示修正） | `library-bridge.mjs`、`agent-plugins/antigravity/` | 中 | 消除下载入库时的 CLI 试错与 UI 误解 |

### 4.2 量化验收基准（以 `Qwen-RobotManip` 44 页 PDF 复测）

| 指标 | 优化前实测 | Phase 1 目标 |
| --- | ---: | ---: |
| `"介绍下这篇工作"` 工具调用总数 | 74 次 | **≤ 8–12 次**（目录/批量读取 + 必要图页 + 少量引用补查） |
| 重复页面文本浪费字符数 | 52,403 字符（20.5%） | **0 字符** |
| 相对路径找错触发 Shell `find` | 1 次 | **0 次** |
| `uaw_workspace_context` 含旧工具名 `siling_research` | 存在 | **无** |
| `uaw_workspace_list(workspace="library", module="paper")` 响应体积 | 20,400 字节 | **≤ 3,500 字节** |
| 端到端耗时 | 23.9 分钟（且中断） | **≤ 2–4 分钟完成输出** |
| 回归校验 | — | 保留 `[pX-bY]` 点击高亮跳转；`apps/workspace` 通过 `npm run build && npm run check:arch && npm test` |

---

## 5. 待确认设计取舍（Open Questions）

实施前建议确认以下 3 个边界决策：

1. **`paper.source` 的旧 `offset` 兼容性**：当未传 `page`/`section`/`pages`/`query` 且 `0 < offset < 200` 时，是否直接报错阻断（推荐，防止静默切片），还是仅附加 warning 字段？
2. **快速导读默认引用粒度**：口头问答（非 `paper.note`/`paper.verify`）是否接受仅带 `?p=X` 页码跳转，而仅在关键数字/公式/核心结论上补查 `&b=Y` 块号？
3. **`pdfDownload` 是否默认触发 `backend.cli process`**：考虑本地硬件资源敏感性（`AGENTS.md` 要求控制常驻进程与 CPU/内存），建议默认**不阻塞、按需触发或后台轻量提取**（PyMuPDF 目录+图公式页标记），仅在用户点击“深度解析”或精读时才运行完整 `process`/MinerU。
