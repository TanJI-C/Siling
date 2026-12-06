# 论文精读与跨论文比较笔记规范（Insight-driven & Retrieval-first）

目标：无需重读论文与聊天即可恢复科研认识；能从轻量索引召回相关工作，比较技术继承关系与真正的研究增量。

通用写作与检索契约见 [NOTE_METADATA_SPEC.md](NOTE_METADATA_SPEC.md)；论文机制、实验、公平比较与领域分析遵循 [PAPER_READING_GUIDE.md](PAPER_READING_GUIDE.md)。本文件仅规定归档笔记与结构化研究产物的专属要求。

## Layer 0 — Metadata

单篇 `type: paper` 使用 [PAPER_NOTE_TEMPLATE.md](PAPER_NOTE_TEMPLATE.md)，共享字段定义以 NOTE_METADATA_SPEC 为准。`paper_id` 使用已核实的稳定库内 ID；`method_families` 表示方法范式，`comparison_axes` 表示有比较价值的维度，`contribution_types` 表示算法、数据、训练范式、系统、工程优化或实验发现等增量类型。检索摘要从 First Impression 提炼；论文建议 8–15 个关键词、3–6 个检索问题，其中至少一个涉及技术路线或研究增量。

## Layer 1 — First Impression

固定标签、顺序和标题见模板 `## 1. First Impression`。每项 1–3 句，整体一分钟左右，不依赖后文，不写成 Abstract 翻译。尤其写清 `Research Delta`（继承、增加或改变）、`Key Findings`（关键发现与数字）、`Scope & Limitations`（适用条件、证据缺口）和 `Research Takeaway`（长期研究价值）。其他字段按导读指南解释问题、旧范式瓶颈、核心想法、机制与输入输出。

## Layer 2 — Full Research Note

保留模板固定标题。重要内容充分展开，非核心常规技术简写。

- **Key Insights**：通常 2–5 条，按研究价值排序。每条遵循 Insight → Mechanism → Evidence → Implication，解释非显然发现、原因、证据强度和可迁移启发，不把提分直接当洞察，不凑数。
- **Research Problem & Motivation / Method — How & Why**：按导读指南第 2–3 节，保留可重建机制的细节。
- **Experimental Setup / Results & Experimental Insights**：按导读指南第 4 节；设置优先表格化，区分 Training、Evaluation、Distribution Gap。
- **Comparative Analysis & Research Delta**：先通过 Metadata 与 First Impression 召回少量真正相关工作，再回查原文或完整笔记；不要局限于作者引用。分别说明 Research Lineage、Comparison with Related Work、Actual Research Delta。
- **Critical Analysis**：按导读指南第 5 节给出独立总体判断，说明贡献、证据边界、上限和长期价值。
- **Research Implications & Future Directions**：少量具体可迁移机制、组合机会、Scaling 瓶颈和可验证方向。
- **Discussion Notes & Open Questions**：保留讨论中的实质澄清、认知修正、用户质疑、跨论文联系和待验证假设；正文已覆盖的不重复，不替用户创造观点。

### Research Delta

Actual Research Delta 使用模板固定标签：
- **Inherited**：已有设计；
- **Added**：新增机制或发现；
- **Changed**：对已有机制的实质修改；
- **Evidence**：隔离新增设计与数据/模型/预算/Harness 的支持证据；
- **Unresolved**：仍存在的瓶颈。

比较矩阵与综合笔记同样遵循上述比较口径。`type: synthesis` 使用工作台提供的 `SYNTHESIS_NOTE_TEMPLATE`（其他入口可按其骨架或 NOTE_METADATA_SPEC 的 synthesis 结构）；先给独立比较结论，逐项说明对应论文、条件、混淆因素和未决问题。

## 验收与交付

工作台依赖模板的 YAML、`## 1. First Impression` 八项及 `## 2. Key Insights` 标题；不要改名。导入旧笔记时指出缺项和可补足依据，保留用户判断及来源。以 1 分钟恢复整体直觉、5 分钟恢复洞察和增量、深入阅读能重建机制和实验为目标。独立文件优先用论文简称；本地阅读归档走 SINGLE_PAPER_WORKFLOW，笔记库写入走 research-notes 或工作台审阅流程。
