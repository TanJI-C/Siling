---
type: design_spec
title: "论文阅读工作流极简方案与 Prompt 精简审计"
short_title: "论文阅读极简方案与 Prompt 审计"
updated_at: "2026-12-26"
topics:
  - paper-reading-workflow
  - prompt-engineering
  - context-engineering
  - workspace-bridge
tags:
  - simplification
  - prompt-audit
  - parse-once
  - token-efficiency
  - uaw-bridge
research_problems:
  - "How to replace complex multi-page MCP reading with a single parse-once reusable file workflow"
  - "Which constraints in Siling's paper-reading prompts and docs actually help research quality versus causing unnecessary tool calls, token waste, and confusion"
retrieval_summary: "替代复杂分页协议的极简论文阅读方案（一次解析落盘、后续全程复用同一份文件）与全链路 Prompt 约束审计。基于实测字符数（首轮 workspace_context 2,512 字符、AGENTS.md 6,245 字符其中开发规则占 2,526 字符）指出重复注入、双轨动作混淆、强制 [pX-bY] 诱导逐页调用、begin 全量拉取、impression 错塞 Layer 2 规范等问题，并给出保留核心护栏后的 Before/After 精简草案与最小改动清单。"
retrieval_keywords:
  - parse-once
  - paper.md
  - pdf-bbox-cache
  - workspace_context
  - paper.session
  - paper.deep
  - paper.impression
  - begin
  - AGENTS.md
  - prompt-bloat
retrieval_questions:
  - "如何在 Siling 里用极简的“解析一次、复用同一份文件”替代复杂分页读取？"
  - "Siling 论文阅读流程的 Prompt 和规范里有哪些不必要或过度硬性的约束？"
  - "精简后的 <workspace_context> 和 paper.session 应该怎么写才不浪费 token 又不丢科研质量？"
---

# 论文阅读工作流极简方案与 Prompt 精简审计

> **定位**：本文档替代 [PAPER_READING_EFFICIENCY_DIAGNOSIS.md](PAPER_READING_EFFICIENCY_DIAGNOSIS.md) 中偏复杂的分页协议设计（`toc` / `pages` / `hasMore` / `nextPage` 等不再建议优先做），聚焦两件 ROI 最高的事：**① 一次解析落盘、后面复用同一份文件；② 砍掉 Prompt 和约束里的冗余与误导，只留真正提升科研质量的部分。**  
> **实测依据**：`Qwen-RobotManip`（`a7c36337b5d4d7170ea842cc` / `arxiv:2606.17846`，44 页 PDF）真实执行日志（74 次工具调用、843,933 tokens、23.9 分钟后中断）与仓库现有 Prompt/源码静态审计。

---

## 一、极简读取方案：一次解析，全程复用

### 1.1 现状其实已经具备两套“一次解析”产物

不需要新造复杂协议，Siling 里现成就有：

1. **`backend.cli process`（含 MinerU）**：`Data/data/processed/documents/` 下已有 **125 篇**解析好的 `paper.md` + `mineru_assets/`。例如 `arxiv_2609.10226/paper.md` 仅 **47 KB / 371 行**，结构干净，**1 次 `read_file` 就能读完**。
2. **`pdf-index.py` 的 `pdf-bbox-cache`**：即便未跑 MinerU，这篇 44 页的 Qwen-RobotManip 也已被一次性解析并缓存在 `Data/data/tmp/pdf-bbox-cache/166bd5bb8ad0bdef2d33e77a14f7176c.json`（288 KB，含全部 697 个 `[pX-bY]` 文本块与坐标）。

**浪费的根因**不是没解析，而是：**没把一次解析的产物直接暴露成一个可读文件路径**，反而强迫 Agent 隔着 `paper.source` 单页 JSON 接口一页一页抓（加上 `offset` 参数歧义导致第 1 页重复拉了 9 次）。

### 1.2 只需要做 3 件小事

| 编号 | 改动 | 效果 |
| --- | --- | --- |
| **R1** | **统一“一份可复用全文文件”** | 已有 `data/processed/documents/<id>/paper.md` 直接用；没有则从已有的 `pdf-bbox-cache` 顺手导出一份带 `[pX-bY]` 标记的单文件（如 `paper-blocks.md`，毫秒级、零重复解析）。PDF 下载按 SHA-256 去重，避免 `papers/inbox/` 与 `data/user/paper-pdfs/` 双份 16 MB 副本。 |
| **R2** | **上下文直接给绝对路径** | 在 `<workspace_context>` 直接提供 `parsedPath`（解析后的单文件绝对路径）与 `pdfAbsPath`（原 PDF 绝对路径）。Agent 读整篇直接用原生 `read_file`（天然支持大文件分段）；后续追问、写笔记、比较、换 DSH/Codex/Antigravity 全都复用这一份。 |
| **R3** | **`paper.source` 退居二线，只修 `offset` 坑** | 只用于按 `query` 查 `[pX-bY]` 精确定位或给无本地文件权限的环境兜底。明确说明 `offset` 是字符偏移而非页码（未传 `section`/`query` 却传入 `0 < offset < 200` 时直接报错提示）。**不做复杂的 `toc` / `pages` / `hasMore` 协议改造。** |

> **两个已知小边界（不必过度设计）**：
> - `pdf-bbox-cache` 导出的文本保不住复杂公式和图内数值，关键图表/公式仍需用 `read_file` 按页查看原 PDF 图片（若已跑 MinerU 的 `paper.md` 则质量高得多）。
> - MinerU 产出的 `paper.md` 本身不含页码和 `[pX-bY]`；需要点击跳 PDF 高亮时，引用带 `&q=原文短句`（工作台已支持）或仅对最关键的 3–5 处用 `paper.source(query=...)` 补查块号即可。

---

## 二、Prompt 与约束全面审计

### 2.1 实测体量统计

每次在 Library 论文工作台打开外部 Agent 会话（如 Antigravity / Codex）并读规范时，实际进入上下文的 Siling 文本如下：

| 来源 | 实测长度 | 说明 |
| --- | ---: | --- |
| `<workspace_context>`（首轮注入） | **2,512 字符** | 由 [hub-workspace-bridge.mjs](../apps/workspace/agent-hub/hub-workspace-bridge.mjs) + [library-bridge.mjs](../apps/workspace/workspace/library/library-bridge.mjs) + `paper.session` 拼装 |
| `AGENTS.md`（宿主机自动加载） | **6,245 字符** | 其中 `## Development only` 独占 **2,526 字符（40.4%）**，与日常读论文完全无关 |
| `skills/paper-reading/SKILL.md` | **649 字符**（14 行） | 纯路由跳板，无实质方法 |
| `docs/PAPER_READING_GUIDE.md` | **1,487 字符**（34 行） | 五段式导读核心方法，密度高、质量好 |
| `docs/PAPER_NOTE_GUIDE.md` | **2,219 字符**（41 行） | 仅生成精读笔记/比较笔记时需要 |
| `docs/PAPER_NOTE_TEMPLATE.md` | **1,144 字符**（86 行） | 仅生成精读笔记时需要 |

---

### 2.2 逐层诊断：哪些约束没必要 / 反而帮倒忙？

#### A. 首轮 `<workspace_context>`（最大冗余源，2,512 字符）

1. **同一信息重复 2–3 遍**
   - `paperId` 与 `title` 同时出现在 `当前对象：...`、JSON 快照、`session_id` 三处。
   - “不要只停留在对话里”重复出现 2 次（`paper.session` 一次 + `【工作区动作】` 一次）。
2. **通用套话串台**
   - `【工作区动作】` 把整个 Library 通用的话术（“发布调研、整理纪要、加入待读”）无差别塞进了论文详情页会话，增加无关干扰。
3. **一次性倾倒 14 个动作 + 双轨 API 并存**
   - 动作清单占了 `<workspace_context>` 一半以上，哪怕用户只是口头提问“介绍下这篇工作”，也把 `related` / `matrix` / `insight` / `propose_note` / `edit_draft` / `begin` / `publish` / `mark_read` / `save_to_notes` 全部塞进首轮。
   - **`propose_note` / `insight` / `matrix` 与 `begin + publish` 是两套重叠入口**，同时列给模型会让它困惑该走哪一套。
   - 反倒是真正容易出错的 `paper.source` 参数语义（`section` = 1-indexed 页码、`offset` = 字符偏移）没写清楚。
4. **强引用格式诱导“为了块号逐页抓 PDF”**
   - 原文：`已有本地 PDF 时，关键原文引用使用 [第 X 页](https://pdf.local/cite?p=X&b=Y)；Y 取自 source 返回的 [pX-bY]`
   - 虽然句尾补了“块号未知时仅用 `?p=X`”，但前半句会强烈诱导严谨推理模型先去逐页调用 `paper.source` 获取块号再回答，直接引爆 44 页 MCP 抓取。
5. **内部字段名与工具名残留**
   - `paper.session` 里仍写 `page.selection`、`page.excerpts`（DSH 内部 JSON 字段名），与外部 `<workspace_context>` 实际字段不一致。
   - 主动调用 `uaw_workspace_context` 返回的 `promptGuide` 还没经过 `_adaptWorkspaceGuideForExternalRuntime`，**仍写死旧工具名 `siling_research`**，与首轮的 `paper.*` 矛盾。
   - `uaw_workspace_context` 的 `summaryText` 还是双重 JSON 转义字符串，且 `availableActions` 把 14 个动作又原样发了一遍。

#### B. 动作 Prompt 与服务端拼接（[prompts.mjs](../apps/workspace/workspace/library/prompts.mjs) & [research.mjs](../apps/workspace/workspace/library/research.mjs)）

| 位置 | 当前约束 | 问题 | 建议 |
| --- | --- | --- | --- |
| `research.mjs` `begin` 统一后缀 | `用 siling_research 读取 context、source；按动作补齐尚未加载的 skill 规范和 discussion、note、preview。纯链接论文用可用来源核验。用 publish 提交当前 run。` | **太僵硬**：不管什么动作，都命令模型把 `context/source/skill/discussion/note/preview` 全拉一遍；且硬编码了 `siling_research`。 | 改成按 `kind` 精准提示最小输入（例如 `impression` 不拉 `discussion/note/preview`）。 |
| `paper.deep` | 强制先调 `skill(kind: "deep")` 拿 `PAPER_READING_GUIDE.md`；在对话快捷按钮里又由前端额外拼一句“无需调用 begin/publish”。 | **职责耦合 + 多一跳**：同一个槽位既管结构化发布又管对话回复，还多一次无谓 tool call。 | 对话快捷按钮可直接用精简导读指令；结构化动作再调 `begin/publish`。若能直接给路径或内联核心要点，可省掉 `skill` 一跳。 |
| `paper.note` | “读取原文、相关讨论（分页至结束）、旧笔记、洞察及相关工作” | “分页至结束”在长会话里会拉爆上下文；且 `research.mjs` 服务端有 YAML + 标题正则硬校验，但 Prompt 没把 3 个最小校验项说清，容易写完 8000 字被拒后重写。 | 明确“仅在存在旧笔记/讨论时读取”；在返回模板里标明 3 个必填校验点（YAML Frontmatter、`## 1. First Impression` 八项、`## 2. Key Insights` 等正文标题）。 |
| `paper.impression` | 指令写“仅按 Layer 1 与模板输出，不生成完整笔记”，但 `paper.skill(kind: "impression")` 却把整份 `PAPER_NOTE_GUIDE.md`（含 Layer 2 完整笔记、Research Delta、comparisonNote）和 `SKILL.md` 全塞回去了。 | **指令与工具返回自相矛盾**，白塞两千多字符无关约束。 | `paper.skill(kind: "impression")` 只返回 Layer 1 模板 + 4–5 行写法要点，不再塞整份 `PAPER_NOTE_GUIDE.md`。 |

#### C. Skill 与全局文档

| 文档 | 评估结论 | 建议 |
| --- | --- | --- |
| `skills/paper-reading/SKILL.md` | 只有 14 行、649 字符，**纯跳转跳板**（几乎没有方法论内容）。 | 若已在 Siling 论文工作台内，Prompt 直接指向 `PAPER_READING_GUIDE.md` / `PAPER_NOTE_GUIDE.md`，减少“读 SKILL → 再读 Guide”的多跳。 |
| `docs/PAPER_READING_GUIDE.md` | **质量很高（34 行 / 1,487 字符），不是浪费源。** “五段式框架 + 领域要点按需 + 图表公式必要时核对原页”都值得保留。 | 仅补一句“**篇幅随问题缩放**：用户只要一句话/快速介绍时聚焦核心结论，不必强行铺满五段长文”。 |
| `docs/PAPER_NOTE_GUIDE.md` | 规范清晰、工作台解析确实依赖这些标题。 | **不要删减其质量标准**，只需确保别在非笔记任务（如 `impression` / `insight` / 口头问答）下加载它。 |
| `docs/SINGLE_PAPER_WORKFLOW.md` | 仍写过期路径 `PYTHONPATH=code`（实际是 `services/library-api`）。 | 修正路径并补上 MCP 优先说明，避免下载入库会话走弯路。 |
| `AGENTS.md` | 6,245 字符里 `## Development only` 占 **2,526 字符（40.4%）**。在纯科研阅读会话（`cwd = Siling/Data`）里，测试命令、worktree、`check:arch`、`workspace-update` 全是噪音，稀释注意力并占用固定输入 token。 | 将 `## Development only` 拆分到独立开发文档（如 `CONTRIBUTING.md` 或代码目录 `apps/AGENTS.md`），让根 `AGENTS.md`（或 `Data/AGENTS.md`）只留科研与安全护栏。 |

---

### 2.3 一眼看清：该留 vs 该删/改

| 必须保留（真正保护科研质量） | 应该删除或改为按需（制造浪费与困惑） |
| --- | --- |
| 区分原文事实 / 作者主张 / 模型推断 / 未验证问题 | 首轮把 `[pX-bY]` 写成好像必须走 `paper.source` 取原文的硬约束 |
| 图、表、公式存疑时核对 PDF 原页 | 首轮一次性倾倒 14 个动作清单 + 通用 `【工作区动作】` 套话 |
| 修改/追加已有文档必须走审阅提案，不静默覆盖 | 重复 2–3 遍的 `paperId` / `title` / “不要只停留在对话里” |
| `PAPER_READING_GUIDE.md` 的核心五段分析视角 | `begin` 后缀无差别要求每个动作全拉 `context/source/skill/discussion/note/preview` |
| `paper.note` 的 Layer 0/1/2 结构（工作台索引依赖） | `paper.impression` 下返回整份 `PAPER_NOTE_GUIDE.md`（Layer 2） |
| 证据可追溯、不编造 ID/数字/引用 | 双轨 `begin+publish` 与一步动作同时塞进日常问答提示 |
| — | `promptGuide` 残留 `siling_research` / `page.selection`；`AGENTS.md` 里混入 2,526 字符开发规范 |

---

## 三、精简后的 Prompt 草案（Before → After）

### 3.1 首轮 `<workspace_context>`（目标从 **2,512 字符** 压到 **~700 字符**，降幅 >70%）

```xml
<workspace_context workspace="library" module="paper" label="Library · 论文">
paperId: a7c36337b5d4d7170ea842cc | arxiv:2606.17846 | Qwen-RobotManip｜多源异构操作数据三维对齐与 VLA Scaling
状态: 阅读中 | 当前页: PDF 第 1 页 (44 页)
全文文件(已解析): /abs/path/to/paper.md（或 paper-blocks.md，不存在则为空）
原 PDF: /abs/path/to/a7c36337-arxiv_2606.17846.pdf

阅读与引用：
- 优先直接用本地文件读取工具读全文文件（一次解析，全程复用）；关键图表/公式存疑时再看对应 PDF 原页图。
- 回复尽量带页码链接 `[第 X 页](https://pdf.local/cite?p=X)`；仅在需精确高亮块时补 `&q=原文短句` 或查 `paper.source(query=...)` 获取 `&b=Y`。
- 仅当用户要求落盘/同步界面时调用写动作（笔记草稿须走审阅，绝不静默覆盖）：
  - 只读/定位：paper.source(query|section=页码|charOffset)、paper.note、paper.context
  - 写入界面：paper.propose_note [审阅]、paper.edit_draft [审阅]、paper.insight、paper.related、paper.matrix、paper.save_to_notes
  - 其他参数按需查 uaw_workspace_list(workspace="library", module="paper")
  - session_id: siling-paper-a7c36337b5d4d7170ea842cc（调用 uaw_workspace_action 时传入）
</workspace_context>
```

> **主要变化**：
> - 去除了重复 3 遍的 `title`/`paperId`、通用 `【工作区动作】` 套话、旧的 `page.selection` 字段名和 `begin+publish` 双轨噪声；
> - 明确给出**绝对路径**（杜绝 `find` 找错目录）；
> - 把引用协议放宽为“默认 `?p=X`，按需补 `&q=`/`&b=`”，彻底解除“为了块号逐页抓 PDF”的诱因；
> - 明确区分 `section=页码` 和 `charOffset`；
> - 只有在真的涉及选区/引用时，才动态附加 `selection` / `excerpts` 段。

### 3.2 `paper.deep`（精简为“按需缩放”）

> **建议正文**：  
> 从科研人员视角解读当前论文，遵循 `docs/PAPER_READING_GUIDE.md` 的五段框架（直觉 → 动机 → 方法机制 → 实验与归因 → 实质增量与局限）。用户只要快速介绍或问局部问题时，按问题缩放篇幅，优先讲清核心结论与证据，不强行铺满五段长报告。

### 3.3 `research.mjs` 的 `begin` 指令后缀（按 `kind` 精准裁剪）

```text
// 替代原来无差别的“读取 context、source、skill、discussion、note、preview”
- impression: 读全文文件（必要时看首页/主实验表），仅输出 Layer 1 八项，无需拉 discussion/note/preview。
- insight: 基于当前讨论与对应原文段落提炼一条不重复洞察，无需全量重读论文。
- verify: 聚焦目标选区/论断回查对应页码原文及对照实验条件。
- note / comparisonNote: 按 template 必填校验点一次写齐 YAML Frontmatter + 固定标题，仅在存在旧笔记/讨论时读取。
- deep / delta: 按目标问题或矩阵维度按需读取相关章节与关联论文。
```

---

## 四、最小改动清单（不搞大工程）

### Phase 1（改动小、立竿见影）
1. **单文件导出 + 绝对路径**：在 [research.mjs](../apps/workspace/workspace/library/research.mjs) / [pdf-binding.mjs](../apps/workspace/workspace/library/pdf-binding.mjs) 中，当无 `paper.md` 但已有 `pdf-bbox-cache` 时，导出带 `[pX-bY]` 的单文件（按 PDF hash 复用）；上下文返回 `parsedPath` 与 `pdfAbsPath`。
2. **`paper.source` 最小止血**：说明 `section` = 页码、`offset` = 字符偏移；无页码且 `0 < offset < 200` 时直接返回错误提示。
3. **精简 `<workspace_context>` 与 `paper.session`**：按第 3.1 节瘦身；`uaw_workspace_context` 复用 `_adaptWorkspaceGuideForExternalRuntime`（消灭 `siling_research` 残留）并去掉重复 `availableActions` 与双重 JSON 转义。
4. **修正 `begin` 后缀与 `paper.skill(kind: "impression")`**：按 `kind` 返回最小必要规范，不再给 `impression` 塞整份 `PAPER_NOTE_GUIDE.md`。
5. **修正 [SINGLE_PAPER_WORKFLOW.md](../docs/SINGLE_PAPER_WORKFLOW.md)**：`PYTHONPATH=code` → `PYTHONPATH=services/library-api`。

### Phase 2（锦上添花）
6. **PDF SHA-256 去重**：`pdfDownload` 先查库内已有同内容 PDF，避免存两份 16 MB。
7. **拆分 `AGENTS.md` 中的 `## Development only`**（2,526 字符），让 `Data/` 科研会话不再默认背负开发测试发布规范。
8. **时间线展示修正**：将 MCP 工具调用从 `command_execution` 改为 `tool_call`，消除“跑了好多命令”的观感误解。

### 验收标准
- 用同一篇 `Qwen-RobotManip`（44 页）复测 `"介绍下这篇工作"`：
  - 首轮 `<workspace_context>` **≤ 900 字符**（原 2,512）；
  - 不出现重复页面拉取（原浪费 52,403 字符）；
  - 优先直接用 `read_file` 读单份 `parsedPath` 文件，总工具调用从 **74 次** 降到 **个位数**（按需补看几页关键图/公式）；
  - `uaw_workspace_context` 不再含 `siling_research`；
  - `paper.skill({ kind: "impression" })` 不再含 Layer 2 完整笔记规范；
  - `cd apps/workspace && npm run build && npm run check:arch && npm test` 全绿，且 PDF 点击跳转链接保持可用。
