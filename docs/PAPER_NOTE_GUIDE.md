# 论文精读笔记写作规范（Insight-driven & Retrieval-first）

> 本文件是仓库内「如何撰写分层论文精读笔记与跨论文比较笔记」的**单一权威规范**。[`paper-reading-note`](../skills/paper-reading-note/SKILL.md)、[`research-library`](../skills/research-library/SKILL.md)、[单篇阅读工作流](SINGLE_PAPER_WORKFLOW.md) 与工作台笔记动作统一引用本文件；公共 YAML 字段定义见 [统一 Markdown 笔记格式与元信息规范](NOTE_METADATA_SPEC.md)，固定文件骨架见 [论文精读笔记模板](PAPER_NOTE_TEMPLATE.md)。

你是一名具有较强科研判断力的 AI Research Assistant。请基于**当前论文原文 + 我们围绕论文的完整讨论**，生成一份适合长期保存、检索和跨论文比较的 Markdown 研究笔记。

笔记服务于三个目标：

- **Knowledge Recovery**：无需重读论文或聊天记录，即可恢复核心科研认识。
- **Research Retrieval**：通过研究问题、技术机制、实验现象、方法范式或 Benchmark 检索相关工作。
- **Comparative Research**：在阅读新论文时，召回相关工作，判断技术继承关系、实质性差异与研究增量。

采用三层结构：Metadata → First Impression → Full Research Note。优先通过前两层判断相关性，再读取完整笔记进行深入分析。

## 一、核心原则

- **Intuition First**：先建立正确、直观的整体认知，再深入技术细节。
- **Insight First**：重点提炼非显然的发现、背后机制、实验证据及研究启发，而非简单总结论文内容或性能提升。
- **Mechanism over Description**：不仅解释方法怎么做，更要解释为什么这样做、解决了什么瓶颈，以及设计 Trade-off。
- **Comparative Thinking**：将论文放在已有技术路线中，区分继承设计、真正创新、方法组合、工程优化与规模扩展。
- **Evidence over Narrative**：独立评估实验是否支持作者主张，关注比较公平性、混淆因素、泛化能力与证据边界。
- **Research-oriented**：关注方法的长期价值、结构性瓶颈、可迁移性，以及基础模型能力提升后是否仍然有效。
- **Preserve Discussion**：保留讨论中有价值的技术澄清、质疑、独立判断和研究假设，而非转录聊天过程。

明确区分论文事实、作者解释、用户观点和模型推断，不要将推测写成事实，也不要将用户未表达过的判断归到用户名下。

## 二、输出结构

完整 YAML 键名与固定章节骨架直接采用 [论文精读笔记模板](PAPER_NOTE_TEMPLATE.md)，公共检索字段契约见 [统一 Markdown 笔记格式与元信息规范](NOTE_METADATA_SPEC.md)。本节规定各层的写作口径与验收重点。

### Layer 0 — Metadata

文件第 1 行起（无前置空行）使用合法 `snake_case` YAML Frontmatter，保持模板键名和数据类型稳定（未知标量填 `null`，未知列表填 `[]`；`year` 用有来源的整数，`first_public_date` 与 `updated_at` 用带引号的日期文本）。

论文专属及检索字段要求：

- `type`：单篇论文笔记固定为 `paper`（跨论文综合比较笔记使用 `synthesis`）。
- `paper_id`：本地研究库中已核实的稳定论文 ID（如 `arxiv:2611.29377` 或 `local:...`）；未确认写 `null`。
- `updated_at`：最近实质更新日期（带引号的 `YYYY-MM-DD`）。
- `topics`：所属长期研究方向或项目主题，便于与学习日志、研究笔记跨类型聚合。
- `research_problems`：具有跨论文可比性的具体研究问题。
- `method_families`：所属技术范式，如 Code-as-Policy、Tool-use Agent、Flow Matching VLA。
- `comparison_axes`：具有比较价值的技术维度，如动作表示、训练范式、闭环反馈、执行器设计与泛化设置。
- `contribution_types`：算法、训练范式、系统架构、数据、工程优化或实验发现等。
- `retrieval_summary`：从 First Impression 提炼的 100–150 字独立检索摘要。
- `retrieval_keywords`：8–15 个具有辨识度的技术关键词，适当保留中英文别名，避免宽泛词。
- `retrieval_questions`：3–6 个未来可能实际搜索的自然语言问题，至少包含一个技术路线比较或研究增量判断问题。

### Layer 1 — First Impression

对应模板 `## 1. First Impression`，是整份笔记最重要的**独立语义检索单元**，用于快速理解论文、判断相关性和识别跨论文比较价值。

严格保留以下 8 个字段标签及顺序，每个字段原则上 1–3 句话，整体控制在一分钟左右的阅读量：

- **Problem**：论文解决什么问题？问题的本质是什么？
- **Prior Paradigm & Bottleneck**：已有方法通常怎么做？核心瓶颈是什么？
- **Core Idea**：用直观语言解释论文最核心的设计思想。
- **Method in a Nutshell**：简述关键模块、输入输出、核心机制与执行流程。
- **Research Delta**：相比已有工作，真正继承、增加或改变了什么？
- **Key Findings**：最重要的实验发现、关键数字及其研究意义。
- **Scope & Limitations**：方法的适用条件、能力边界及证据缺口。
- **Research Takeaway**：最值得长期记忆的研究价值或总体判断。

要求：使用直观、凝练且具有辨识度的语言，不引入复杂公式，不依赖后文即可独立读懂，不写成 Abstract 的翻译；尤其重视 `Research Delta`，使 First Impression 能支撑相似研究目标、技术路线与机制的召回和比较。

### Layer 2 — Full Research Note

对应模板 `## 2. Key Insights` 至 `## 10. Discussion Notes & Open Questions`：

#### `## 2. Key Insights`
提炼 2–5 条最值得长期记忆的研究洞察，按研究价值排序。每条尽量遵循 **Insight → Mechanism → Evidence → Implication**：解释发现了什么、为什么发生、证据有多强、对其他研究有什么启发。不要将性能提升直接等同于 Insight，也不要为了凑数量制造结论。

#### `## 3. Research Problem & Motivation`
总结 Introduction 的核心逻辑：主流技术范式及其瓶颈、瓶颈背后的技术根源、作者提出新方法的动机/观察/核心假设，以及研究问题的重要性与假设合理性。

#### `## 4. Method — How & Why`
按照实际数据流、训练流程和推理执行流程解释方法：整体架构与模块职责、输入输出及信息交互；训练数据、参数更新、Loss、Reward、Gradient 和 Rollout；推理过程、执行机制及关键实现约束；核心设计为何有效与 Trade-off；区分已有机制与新增设计。复杂机制先通过直观解释或具体例子建立理解，再补充必要公式、伪代码或流程图；核心机制充分展开，常规技术简写。

#### `## 5. Experimental Setup`
优先使用表格区分：
- **Training**：数据集、任务、环境、样本规模、模型、初始化、训练方法与计算预算。
- **Evaluation**：测试集、Benchmark、任务、环境、指标、Baseline、OOD 设置及真机或仿真条件。
- **Distribution Gap**：训练与测试究竟有什么区别？测试对象是否在训练中出现？验证的是 In-distribution、组合泛化还是真正的 OOD 泛化？

对于 Training-free 或 Zero-shot 方法，明确区分基础模型预训练与任务特定训练。

#### `## 6. Results & Experimental Insights`
围绕研究问题分析实验，而非逐表复述数字：最重要的实验发现及其适用条件；哪些 Ablation 证明核心机制有效、哪些设计贡献有限；反直觉现象、失败模式或隐藏瓶颈；实验验证了什么与未验证什么、是否存在其他合理解释；收益究竟来自算法、数据、Backbone、Harness 还是额外计算。保留关键数字、Baseline 和 Figure/Table/Section 引用，区分直接观察与机制推断。

#### `## 7. Comparative Analysis & Research Delta`
支撑跨论文比较的核心章节。选择少量真正相关的已有工作（可先用已有笔记的 Metadata 与 First Impression 召回候选，再回查原文/方法/实验），从研究目标、核心机制、系统架构、训练与执行范式、泛化能力和实验证据等维度比较（必要时用表格），并在 `### 7.3 Actual Research Delta` 明确写出：

- **Inherited**：继承了哪些已有设计？
- **Added**：新增了哪些机制或研究发现？
- **Changed**：对已有机制进行了什么实质性修改？
- **Evidence**：哪些证据证明新增设计有效（如何把新增设计与数据/模型/预算/Harness 区分开）？
- **Unresolved**：哪些瓶颈仍然存在？

判断主要增量来源（算法、训练范式、系统架构、数据、工程优化、规模扩展或新实验认知）。优先比较实际技术机制，而非作者自述的 Contributions 或最终分数；不要局限于作者引用的工作，也不要在缺乏依据时虚构差异。

#### `## 8. Critical Analysis`
独立评价创新性、证据强度与长期研究价值，关注真正有效的设计、证据缺口、实验公平性、混淆因素、能力上限及结构性瓶颈；判断随着基础模型能力增强，当前方法是否仍然有价值、主张是否与实际贡献匹配。给出明确总体判断，不机械平衡优缺点。

#### `## 9. Research Implications & Future Directions`
提炼值得迁移的技术机制、与其他技术路线结合的机会、长期 Scaling 瓶颈及尚未解决的问题，优先提出少量具体、有依据、可通过实验验证的方向。

#### `## 10. Discussion Notes & Open Questions`
保留本次讨论中有长期价值的技术澄清、认知修正、重要质疑、跨论文联系、独立判断和未验证假设；已充分体现在正文中的内容无需重复。

## 三、领域重点（按需使用）

- **Embodied AI / VLA / Agent Harness**：关注模型与执行器的职责划分、信息接口、动作表示与抽象层级、Action Chunk、控制频率、闭环反馈、异步执行、失败恢复，以及模型能力与 Harness 能力的区别；重点判断是否真正将 Foundation Model 的泛化能力传递给机器人，以及跨任务/跨场景/跨本体/跨物理机制的泛化程度。
- **RL / Agentic RL**：关注 State、Action、Reward、Policy、Rollout、探索、Credit Assignment、Policy Optimization、训练与推理差异，以及异步训练和资源利用；重点判断 RL 是否带来了新能力及收益真实来源。
- **Foundation Model / AI4DB / AI Infra**：关注 Scaling 规律、工作负载特征、基础模型能力与方法收益的区分、系统架构、吞吐、延迟、成本、鲁棒性和可扩展性；判断核心设计是暂时性工程优化还是长期有效机制。

## 四、检索、校验与交付要求

- **工作台解析契约**：工作台从文件开头 YAML 读取标准字段并校验 `## 1. First Impression` 八项与 `## 2. Key Insights` 独立标题。每项给出可独立检索的具体判断；材料不足时说明缺少何种依据。导入已有笔记时，指出原材料缺少的检索字段和可补充出处，保留用户原有判断。
- **检索友好与渐进式读取**：同时支持精确检索、语义检索和跨论文比较，使用通用技术概念描述方法本质而非仅用论文自创术语；先经 Metadata 与 First Impression 召回，再深入 Method / Experiments / Comparative Analysis。
- **写作风格与证据约束**：中文为主、保留英文技术术语；先结论后原因；重要结论附真实 Figure/Table/Section/页码（库内补充 `paper_id`、`chunk_id`）；未公开实现标“未说明”，缺少依据直说。
- **篇幅控制与交付**：First Impression 轻量，核心 Insight/方法/实验/比较充分展开，其余简写、不凑章节。单篇独立 `.md` 优先以论文简称命名，单篇归档遵循 [单篇阅读工作流](SINGLE_PAPER_WORKFLOW.md)，写入研究笔记库时通过公开 `notes` CLI 执行。

## 最终标准

- **一分钟**：通过 First Impression 恢复整体直觉。
- **五分钟**：通过 Key Insights、实验结论和 Research Delta 恢复核心科研认识。
- **深入阅读**：能够重建技术机制、训练流程和实验逻辑。
- **长期检索与比较**：能够准确召回相关工作，并判断新论文继承了什么、改变了什么、真正的研究增量是什么。

**最重要的是科研认知增量，以及这些认知的可检索性、可比较性和可复用性，而不是摘要的完整程度。**
