---
name: research-library
description: "本地文献检索、原文定位、入库准备、证据核验、研究调研、阅读反馈、偏好审阅和安全清理。"
---

# Siling

遵循仓库 AGENTS.md。符号链接安装时先解析技能真实目录。按任务选择规范：
- 论文导读、笔记、研究增量比较 → `paper-reading`。
- 新论文入库与准备 → [SINGLE_PAPER_WORKFLOW.md](../../docs/SINGLE_PAPER_WORKFLOW.md)。
- 领域深度调研 → [RESEARCH_SURVEY_GUIDE.md](../../docs/RESEARCH_SURVEY_GUIDE.md)。
- 每日阅读 → [CODEX_WORKFLOW.md](../../docs/CODEX_WORKFLOW.md)。
- 普通笔记 CRUD → `research-notes`；资料转写/会议 → `source-to-markdown`。

## 库操作

从仓库根目录设 `PYTHONPATH=services/library-api`（数据根默认自动识别 `Data/` 或 `SILING_HOME`），用 `python3 -m backend.cli --help` 或公开 Web API（默认 `http://127.0.0.1:8787`）；契约见 [INTERFACES.md](../../docs/INTERFACES.md)。

- **检索和证据**：`search`（keyword / semantic / hybrid）、`ingest`、`process`；按稳定 paper_id 查询，阅读实际 Markdown/chunk，必要时核对 PDF 原页。无页界标 `non-page-aware`。可用 `analyze` 或 `/api/papers/<paper_id>/context`（full / section / keyword）及 `/glossary`；划词/批注 `is_source=false`。
- **反馈**：`feedback`、`recommend`、`profile`；按真实行为或明确意图记录 `viewed`、`opened`、`liked`、`saved`、`disliked`、`skipped`、`not_relevant`。`starred`、`unliked`、`unsaved`、`unstarred` 走 `/api/papers/<paper_id>/events`，不把 starred 映射为 saved。
- **记忆**：先读 `data/user/memory.md`，用 `memory list/pending/propose/accept/reject/consolidate/history`。人工文件与后端冲突时展示两者；仅按用户明确认可接受提案。保留来源、提案 ID 和审计。
- **清理**：先通过只读接口列候选、paper_id、龄期、路径及保护状态，遵循 AGENTS.md 的保护规则；核验后才调用 `cleanup`，报告跳过与失败项。
