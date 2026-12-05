---
name: paper-reading-note
description: "基于论文原文与相关讨论，生成、重写、更新、核对或导出分层 Markdown 论文精读研究笔记（type: paper）及跨论文综合比较笔记（type: synthesis）。用于沉淀可检索、可跨论文比较的长期研究笔记；首次精读讲解改用 paper-reading，文献库检索与管理改用 research-library。"
---

# Paper Reading Note（分层论文精读笔记）

本 Skill 专注做好一件事：**把论文原文与讨论沉淀为结构统一、可检索、可跨论文比较的长期 Markdown 研究笔记**。

## 权威依据（必读）

动笔前先按本 Skill 真实所在仓库读取以下三份单一规范文档，不在本文件重复叙述细则：

1. [论文精读笔记写作规范](../../docs/PAPER_NOTE_GUIDE.md) — 写作原则、三层结构要求、领域重点与验收标准。
2. [论文精读笔记模板](../../docs/PAPER_NOTE_TEMPLATE.md) — 单篇 `type: paper` 的固定 YAML 键名与正文骨架。
3. [统一 Markdown 笔记格式与元信息规范](../../docs/NOTE_METADATA_SPEC.md) — 全库共享的 Layer 0 YAML 检索契约（`type: paper` / `type: synthesis`）。

## 执行与验收步骤

1. **确认材料与范围**：核实目标论文身份、版本、可读原文/附录与本次讨论记录。材料有缺口时如实标明；用户未表达过的判断不归到用户名下。
2. **核对证据与跨论文增量**：先从方法、实验、消融和可比工作中提取支撑结论的真实出处（Figure / Table / Section / 页码，库内补 `paper_id` 与 `chunk_id`），厘清实质研究增量与混淆因素。
3. **按规范成稿与自检**：
   - YAML Frontmatter 从第 1 行起合法解析，键名与类型严格符合模板与规范；
   - `First Impression` 脱离后文 1 分钟可独立读懂，检索字段由其提炼；
   - `Key Insights`、实验结论与 `Actual Research Delta` 5 分钟可恢复核心认知，未公开实现标“未说明”。
4. **交付与归档**：
   - 独立 `.md` 优先以论文简称命名（如 `DexArena.md`），通过可打开的绝对路径链接交付；
   - 单篇导读归档按 [单篇阅读工作流](../../docs/SINGLE_PAPER_WORKFLOW.md) 执行；
   - 写入研究笔记库时通过 `research-notes` 的公开 `notes` CLI（或在工作台审阅界面由用户确认保存），不直接修改 SQLite 或生成视图。

## 职责边界与转交

- **首次精读 / 深度导读讲解** → 使用 `paper-reading`。
- **文献库检索、入库准备、反馈、记忆审阅与安全清理** → 使用 `research-library`。
- **普通想法 / 会议 / 知识点笔记 CRUD** → 使用 `research-notes`。
