---
name: research-library
description: "本地研究文献库（Library）的职责总览、功能操作与路由入口：负责论文检索与原文定位、入库准备、阅读反馈、偏好/记忆提案审阅、证据核验与安全清理，并将深度导读、精读笔记、单篇流程及接口协议路由到对应的单一权威文档与专职 Skill。"
---

# Research Library（本地文献库职责与功能路由）

本 Skill 只负责两件事：
1. 讲清楚本地研究文献库具备哪些**职责、核心能力与安全红线**；
2. 将具体阅读、笔记写作、单篇入库和协议细则**路由到对应的单一权威文档与专职 Skill**，不在本文件重复展开。

## 一、职责路由（一件事只看一份文档）

| 任务场景 | 专职 Skill | 单一权威文档 |
| --- | --- | --- |
| 首次精读 / 5 段式深度导读与机制剖析 | `paper-reading` | [论文深度导读指南](../../docs/PAPER_READING_GUIDE.md) |
| 生成、更新或核对分层论文精读笔记 / 跨论文比较笔记 | `paper-reading-note` | [论文精读笔记写作规范](../../docs/PAPER_NOTE_GUIDE.md)、[笔记模板](../../docs/PAPER_NOTE_TEMPLATE.md) |
| 领域全景调研 / Research Landscape & Open Problems Report | `research-library` | [领域深度调研规范](../../docs/RESEARCH_SURVEY_GUIDE.md) |
| 收到新论文 PDF / arXiv / DOI 链接（查重、入库、准备、归档） | `paper-reading` / `research-library` | [单篇阅读工作流](../../docs/SINGLE_PAPER_WORKFLOW.md) |
| 全库 Markdown 统一 YAML 元信息与分层结构契约 | 全部 Skill 共享 | [统一元信息规范](../../docs/NOTE_METADATA_SPEC.md) |
| 聊天式记录想法、讨论、知识点与笔记库维护 | `research-notes` | [笔记聊天工作流](../../docs/NOTES_CHAT_WORKFLOW.md) |
| Word / PDF / 会议逐字稿 / 白板转 Markdown | `source-to-markdown` | [统一元信息规范](../../docs/NOTE_METADATA_SPEC.md) |
| 每日抓取准备与日报工作流 | `research-library` | [每日工作流](../../docs/CODEX_WORKFLOW.md) |
| 后端 HTTP API、CLI 契约与渲染/数据 Schema | — | [接口契约](../../docs/INTERFACES.md) |
| 系统架构与目录存储边界 | — | [架构](../../docs/ARCHITECTURE.md)、[目录结构](../../docs/DIRECTORY_STRUCTURE.md) |

> 若本 Skill 通过符号链接安装，先解析本文件真实所在目录以定位仓库根路径和上述 `docs/` 文档。

## 二、文献库核心功能与入口

所有本地状态操作从仓库根目录执行（先设置 `export PYTHONPATH=code`），通过 `python3 -m backend.cli --help` 或本地 Web API（默认 `http://127.0.0.1:8787`，完整路由与数据 Schema 见 [接口契约](../../docs/INTERFACES.md)）完成。

### 1. 检索、入库准备与原文定位
- 常用 CLI：`search`（`keyword` / `semantic` / `hybrid`）、`ingest`、`process`。
- 先确定稳定 `paper_id`（arXiv 保留规范 ID 与版本信息），优先使用解析后的本地 Markdown 和带页码 `chunk` 进行分析；遇到图表、公式或抽取乱码时核对原 PDF。
- 若解析结果不含页码边界，明确标注为 `non-page-aware`，严禁猜测路径或编造页码。

### 2. 论文核验、讨论与证据边界
- 可通过 `analyze`（`summary` / `idea` / `discussion`）或 `/api/papers/<paper_id>/context`（`full` / `section` / `keyword`）及 `/glossary` 开展有据可查的核验与讨论。
- 凡涉及非平凡结论，清晰区分 `Source facts`、`Model inferences`、`Unverified questions`，关键事实附真实 `paper_id`、`chunk_id` 与可用页码。
- 用户划词选区、笔记、高亮和提示词只作上下文（`is_source=false`），不得当成论文原文证据。

### 3. 阅读反馈与推荐演化
- 常用 CLI：`feedback`、`recommend`、`profile`。
- 仅按真实行为或用户明确意图记录事件：`viewed`、`opened`、`liked`、`saved`、`disliked`、`skipped`、`not_relevant`。
- `starred` 及取消标记（`unliked` / `unsaved` / `unstarred`）通过 Web API `/api/papers/<paper_id>/events` 提交，不将 `starred` 静默映射为 `saved`。

### 4. 偏好与记忆审阅
- 查看或修改偏好前先读 `data/user/memory.md`，保持稳定偏好、当前研究兴趣、约束与待定假设分层可见。
- 记忆变更必须走可审计提案流：`memory list`、`memory pending`、`memory propose`、`memory accept`、`memory reject`、`memory consolidate`、`memory history`；不得直接改库或静默接受提案。
- 若 `memory.md` 与后端记录冲突，同时展示两边状态并交由用户确认，不静默覆盖。

### 5. 安全清理（Cleanup Guard）
- 任何基于时效的清理前，必须先通过只读 API/CLI 列出候选（`paper_id`、龄期、本地路径与来源）并核验保护状态。
- 凡带 `liked`、`saved`、`starred` 或其他受保护标记的论文及其 PDF、Markdown、索引与衍生工作区状态必须保留；无法获取保护状态时直接跳过删除。
- 仅在核验完成后调用 `python3 -m backend.cli cleanup`，严禁使用宽泛 `rm`，并在结束后报告跳过项与失败项。

## 三、通用安全与降级红线

- **严禁直连 SQLite**：数据库为应用私有状态，一律走公开 CLI 或 Web API。
- **不调用未实现接口**：[接口契约](../../docs/INTERFACES.md) 中标为 `proposed` 的接口尚未暴露，不得调用、不得宣称已完成，也不得用 ad-hoc SQL 绕过。
- **保护原始语料与部分产物**：常规操作不移动或删除 `papers/` 原文件；API、解析器、索引或 LLM 不可用时，降级到本地文件/CLI 并如实标注 `incomplete` 或 `fallback`，保留部分产物，绝不把超时或失败伪装成成功。
