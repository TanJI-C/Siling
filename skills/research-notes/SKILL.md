---
name: research-notes
description: "记录、查找、补充、组织和维护本地研究想法、讨论、知识点及论文笔记；用于记一下、整理成笔记、找旧笔记、版本恢复或导入导出。普通研究讨论不自动保存。"
---

# Research Notes

使用仓库公开 notes CLI；具体参数、字段、版本、备份和修复见 [operations.md](references/operations.md)。遵循 AGENTS.md 的证据和操作边界。

## 意图与操作

- “记一下”即授权 CLI 保存，不重复询问；默认最近一个实质问题形成一篇。仅讨论或说值得记不自动保存。笔记类型按内容选 idea / discussion / knowledge / paper / synthesis；分类不确定留空。
- 补充/更新先 `show` 当前正文与 revision；同轮代词可复用刚保存的 ID，跨轮搜索；确有多个合理对象时询问。补充保留已有内容，纠正直接修改错误段并说明；历史留存旧表述。
- 搜索使用用户术语、同义词与已有主题，先展示少量候选，必要时读全文后判断；关键词无命中不等于没有，分页不等于读完全库。
- 整理/合并生成新综合笔记并关联源版本，不自动归档或覆盖原记录。收件箱整理可改明确分类、标题与关系；用户明确要求才软删除、恢复、归档或迁移。
- 复用已有项目/主题。使用 `create/update/append`，遵守 request_id、revision 及来源字段；输入放 `data/tmp/` 唯一文件，不把正文拼入 shell。按 operations.md 核实回执、处理冲突或视图错误。

## 写作与来源

独立 Markdown 遵循 `docs/NOTE_METADATA_SPEC.md`，完整论文笔记使用 `paper-reading` 的归档模式；普通笔记正文不重复顶层标题（由阅读视图生成）。CLI 的 `summary` 对应 `retrieval_summary`，同步 topics、tags、paper_ids 与 sources。
保留用户要求逐字记录的引用、否定、条件和反例；只使用实际可见对话范围，来源标 `visible_context_summary`，可核实的聊天 ID 才保存。其他笔记引用用 note_id + revision 并按需建立 relations；正文可用 `[S1]` 对应 sources 顺序。用户提及论文但无原文时明确待核验，仍可保存讨论。不从隐藏应用数据库读取聊天。

## 交付

成功后用真实路径回执：`已记入 [标题](绝对路径)`，必要时加类型、主题与 1–3 条关键内容；补充说明实际变化及旧版保留。搜索默认展示至多五条标题、摘要和类型；要求全文时直接呈现正文附链接。普通回顾不自动另建综述。确有下一步才提供 0–2 个实际可用的操作建议，不伪造控件。
