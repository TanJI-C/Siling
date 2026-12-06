# Research Landscape & Open Problems Report

面向科研决策的领域全景报告，而非论文摘要合集。遵循 AGENTS.md 的 Evidence and trust 与 NOTE_METADATA_SPEC.md。以研究问题和技术演进组织内容。

## 0. Layer 0 — Metadata

遵循 [NOTE_METADATA_SPEC.md](NOTE_METADATA_SPEC.md) 的 `type: synthesis` 契约；另填 `date`、`cutoff_date`、`survey_scope`、`method_families`、`entities`、`related_papers`、`sources`。摘要须独立概括研究方向、核心矛盾和机会。

## 1. Executive Summary

用直观语言说明研究目标、发展阶段、主流范式、核心矛盾及最重要的问题；无需阅读全文即可建立研究直觉。

## 2. Research Evolution｜研究演进

梳理经典、转折性和近期代表工作：问题如何演变，范式为何转变，技术继承与实质突破是什么。避免按年份罗列。

## 3. Research Landscape & Frontier｜研究现状与前沿

建立主流路线版图，比较假设、动机、机制、适用条件与 Trade-off。近期关注什么、为何此时重要？哪些已有共识、仍有争议、趋于成熟或形成新机会？

## 4. Fundamental Challenges & Open Problems｜核心瓶颈与开放问题

分析本质、成因、历史解法、现有边界与突破口。区分研究不足、长期未解、条件性解决但缺泛化，以及因规模或场景变化产生的新问题。不把每篇论文的 Limitations 等同于值得研究的问题。

## 5. Established Knowledge & Research Lessons｜已有共识与研究经验

提炼已验证机制、已解决但仍需维护的约束、失败尝试和负面结果、反复踩坑的原因及应当视为基础设施而非再次宣称创新的能力。说明后续研究为什么必须继承这些知识。

## 6. Evaluation & Evidence｜评估体系与证据质量

分析 Benchmark、指标和实验口径：是否测到声称的能力、跨工作是否可比、收益真正来自什么、现有评估掩盖什么问题。区分充分验证、局部实验支持和未验证主张；参考 PAPER_READING_GUIDE.md 第 4 节的比较方法。

## 7. Research Opportunities｜未来研究机会

对少量有价值的方向给出具体问题、技术切入点、价值、可行性、风险及最小验证思路并排序。考虑相邻领域可迁移机制，同时识别实际研究空间有限的方向。

## 调研与验收

按用户指定范围和截止点，先检索本地已有笔记的 Metadata/First Impression，再核对相关全文；允许外部检索时结合学术关键词、引用追踪和相邻领域，兼顾经典、近期、负面结果与代表性路线。重要结论追溯原文或实验证据；研究共识说明覆盖基础，不把发表级别、方法复杂度或提分视为价值。

给出已核实的标准 arXiv/OpenReview/ACL/DOI 或官方原文链接，注明来源覆盖及未验证缺口。必要时用演进图、比较表或例子。工作台发布协议与论文清单字段由运行时工具负责，不在本指南重写。

最终应回答：过去解决了什么？现在关注什么？瓶颈为何仍在？什么必须继承？结论可信到何种程度？下一步值得做什么？
