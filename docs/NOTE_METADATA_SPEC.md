# 统一 Markdown 笔记格式与元信息规范

本规范适用于仓库内**所有由 Agent 总结、整理或生成的 Markdown 文档**（包括论文精读笔记、单篇阅读记录、具身学习日志中的专题/会议/外部资料/每日日志、跨论文综述、研究想法、讨论与知识点笔记）。

目标：让不同类型、不同主题的 `.md` 文档在保持各自内容结构的同时，拥有**统一的 Layer 0 检索元信息**和**一致的分层阅读与证据原则**，便于工作台索引、跨目录检索、比较和长期复用。

---

## 1. 通用核心原则（所有 Agent 总结文档共同遵循）

- **Intuition First**：先给结论和整体直觉，再展开技术细节与过程。
- **Insight First**：提炼非显然的发现、背后机制、证据与启发，不只复述原文或聊天流水账。
- **Mechanism over Description**：说明为什么这样设计、解决什么瓶颈及 Trade-off。
- **Comparative Thinking**：放在已有脉络或备选方案中比较，区分继承、新增与实质变化。
- **Evidence over Narrative**：明确区分事实/原文/实测、作者或发言者主张、用户观点、模型推断与待验证问题；未公开或缺少依据的内容标明“未说明”或缺口，禁止编造。
- **Progressive Retrieval**：文件头部结构化元数据 + 开头轻量概览，支持先读头部判断相关性，再按需深入全文。

---

## 2. Layer 0 — 统一 YAML Frontmatter 规范

文件开头（第 1 行起，不能有前置空行）使用合法 YAML Frontmatter，字段名统一使用 `snake_case`。未知标量写 `null`，未知或不适用列表写 `[]`；日期优先使用带引号的 `YYYY-MM-DD` 字符串（精度不足时据实保留），年份使用整数。

### 2.1 公共核心字段（所有文档共享的检索契约）

```yaml
---
type: topic               # paper | daily_log | topic | meeting | reference | idea | discussion | knowledge | synthesis
title: null               # 完整标题
short_title: null         # 简称或短标题（无则 null）
title_aliases: []         # 别名、中英文简称
updated_at: null          # 最近更新日期，如 "2026-12-04"
topics: []                # 长期研究方向、专题或项目名称（如 ["具身智能体与机器人操作", "UniRUA"]）
tags: []                  # 少量稳定的分类标签（用于筛选）
research_problems: []     # 围绕的具体研究或工程问题（跨文档可比表达）
related_papers: []        # 关联论文（简称或 paper_id）
retrieval_summary: null   # 100–150 字独立检索摘要：核心主题、关键判断/结论、进展或边界
retrieval_keywords: []    # 5–15 个高辨识度检索词（中英文术语/缩写别名，避免泛化词）
retrieval_questions: []   # 2–6 个该文档能直接回答的自然语言检索问题
---
```

字段约束：

- `retrieval_summary`、`retrieval_keywords`、`retrieval_questions`、`research_problems` 是跨类型检索核心，工作台索引（`paper-index`、`journal`）与笔记导入统一消费这组键名；不要另造同义键（如 `summary`、`keywords`、`questions`、`short_name`、`first_public`、`reviewed_on`）。
- 避免堆砌 `AI`、`Robot`、`Machine Learning` 等缺乏辨识度的宽泛词；只记录文档真正涉及的方法、实体与问题。

### 2.2 按类型挂载的扩展字段

不同主题和类型的文档在公共核心字段之上按需附带以下扩展字段，无需强行填充无关空字段：

| `type` | 适用场景 | 扩展字段 | 轻量豁免 / 必填重点 |
| --- | --- | --- | --- |
| `paper` | 论文精读笔记、单篇阅读记录 | `paper_id`、`authors`、`paper_url`、`code_url`、`first_public_date`、`venue`、`year`、`methods`、`tasks`、`benchmarks`、`method_families`、`comparison_axes`、`contribution_types` | 必填 `title`、`retrieval_summary`、`research_problems`、`retrieval_keywords`、`retrieval_questions` 及已核实的论文身份字段；详见 [论文精读笔记写作规范](PAPER_NOTE_GUIDE.md) |
| `synthesis` | 跨论文 / 跨笔记主题综述、比较笔记 | `date`、`entities`、`related_notes`、`sources`、`method_families`、`comparison_axes`、`evidence_status` | 必填 `type`、`title`、`topics`、`research_problems`、`retrieval_summary`、`retrieval_keywords`、`retrieval_questions` |
| `topic` | 专题调研、系统架构与工程设计笔记（如 `具身学习日志/专题笔记/`） | `date`、`entities`、`related_notes`、`sources` | 必填 `type`、`title`、`topics`、`research_problems`、`retrieval_summary`、`retrieval_keywords`、`retrieval_questions` |
| `meeting` | 团队同步会、技术路线讨论会纪要 | `date`、`participants`、`entities`、`related_notes`、`sources` | 必填 `type`、`title`、`date`、`sources`、`retrieval_summary`、`retrieval_keywords`、`retrieval_questions` |
| `reference` | 外部资料、工具与接口整理（如 `具身学习日志/外部资料/`） | `date`、`entities`、`related_notes`、`sources` | 必填 `type`、`title`、`sources`、`retrieval_summary`、`retrieval_keywords` |
| `daily_log` | 每日工作与实验日志（`具身学习日志/每日日志/`） | `date`、`entities`、`related_notes` | **轻量豁免**：手写时可不先填 Frontmatter，由工作台自动或手动补齐 `type`、`title`、`retrieval_summary`、`tags`、`topics`、`entities`、`retrieval_keywords`、`retrieval_questions`；短日志空维度留 `[]` |
| `idea` | 研究想法、待验证方案 | `date`、`idea_stage`、`evidence_status`、`entities`、`related_notes`、`sources` | 重点写清 `research_problems`、`retrieval_summary`、`idea_stage` |
| `discussion` | 临时讨论、访谈记录 | `date`、`participants`、`entities`、`related_notes`、`sources` | 重点写清 `retrieval_summary`、`retrieval_keywords`、`sources` |
| `knowledge` | 独立知识点、概念与原理笔记 | `evidence_status`、`entities`、`related_notes`、`sources` | 重点写清 `retrieval_summary`、`retrieval_keywords`、`retrieval_questions` |

### 2.3 工作台自动同步追踪字段（系统保留）

当工作台（`dsh-workspace`）自动或批量刷新日志元信息时，会在 Frontmatter 末尾维护 3 个只读追踪字段，手动编写其他笔记时无需填写：

- `meta_updated_at`：最近一次元信息同步时间（ISO 8601）。
- `meta_source_hash`：生成元信息时的标题与正文内容哈希，用于判断元信息是否过期（`fresh` / `stale`）。
- `meta_generator`：生成来源（模型名、`manual` 或 `local-fallback`）。

---

## 3. Layer 1 & Layer 2 — 按类型区分的正文结构

不同主题与类型的文档正文结构应当贴合各自用途，但均坚持**开头可快速扫读、正文区分事实与推断**：

| 文档类型 | Layer 1（开头轻量概览） | Layer 2（完整正文骨架） |
| --- | --- | --- |
| **`paper`（论文精读）** | 严格保留 `## 1. First Impression` 的 8 个字段（`Problem` / `Prior Paradigm & Bottleneck` / `Core Idea` / `Method in a Nutshell` / `Research Delta` / `Key Findings` / `Scope & Limitations` / `Research Takeaway`） | `## 2. Key Insights` 至 `## 10. Discussion Notes & Open Questions`，完整要求见 [论文精读笔记写作规范](PAPER_NOTE_GUIDE.md) 与 [论文精读笔记模板](PAPER_NOTE_TEMPLATE.md) |
| **`synthesis` / `topic`（专题调研 / 跨论文综述）** | 开头 1 段直观核心判断（回答“解决什么问题、当前判断是什么、证据边界在哪里”）+ 来源说明引用块 | 按主题自由组织小节，通常包含：核心问题与背景、对比分析/关键证据（表格或定量依据）、设计取舍/推论、未决问题与下一步 |
| **`meeting` / `discussion`（会议纪要 / 讨论）** | 时间、参会人、原始材料链接（逐字稿/纪要/白板）+ 1 段核心议题与主要结论 | 按核心议题分节（区分会中判断、分歧、建议实验/整理者推论）+ 推进分工与待核项 |
| **`reference`（外部资料 / 工具整理）** | 来源链接/原件引用 + 适用场景与整理范围 | 按模块/工具/接口结构化展开，保留出处并将个人判断标在摘录旁 |
| **`idea`（研究想法）** | 一句话核心假设与动机 | 问题与动机、已有方法不足、核心假设、方法草图、最小验证实验、失败条件、下一步 |
| **`knowledge`（知识点）** | 一句话独立解释 | 直观例子、核心原理、适用条件、边界/反例/误解、相关概念与来源 |
| **`daily_log`（每日日志）** | 无需固定模板，保持随手记录低门槛 | 当天事项、观察、问题与下一步；跨天沉淀可双链到 `专题笔记/` |

---

## 4. 与仓库现有系统的映射契约

1. **论文阅读工作台（`code/dsh-workspace/paper-index/index.mjs`）**：
   - 从文件开头 YAML 读取 `type`、`title`、`short_title`、`title_aliases`、`paper_id`、`paper_url`、`authors`、`year`、`venue`、`topics`、`tags`、`methods`、`tasks`、`benchmarks`、`method_families`、`research_problems`、`comparison_axes`、`contribution_types`、`entities`、`related_papers`、`related_notes`、`sources`、`retrieval_summary`、`retrieval_keywords`、`retrieval_questions`。
   - 论文精读笔记同时校验 `## 1. First Impression` 八项与 `## 2. Key Insights`。
2. **学习日志工作台（`code/dsh-workspace/workspace/journal-metadata.mjs` & `journal.mjs`）**：
   - 写入并检索上述同一组规范键名（`type`、`title`、`retrieval_summary`、`retrieval_keywords`、`tags`、`topics`、`research_problems`、`entities`、`retrieval_questions` + `meta_*`），读取时向后兼容历史别名（`summary`、`keywords`、`questions`），更新时自动收敛为规范键名并保留其余自定义 Frontmatter 字段。
3. **研究笔记库 CLI（`code/backend/notes/cli.py`）**：
   - `notes import-markdown` 自动解析文件开头的统一 YAML Frontmatter，将 `title`、`retrieval_summary`（兼容 `summary`）、`tags`、`topics`、`paper_id`、`type` 同步填充到结构化记录字段，同时保留原始 Markdown 正文（含 Frontmatter）以兼容工作台预览与历史追溯。
