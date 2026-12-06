# 笔记操作参考

从仓库根目录运行 `PYTHONPATH=code python3 -m backend.cli notes`（下文简称 `notes`，不是 shell 别名）；也可用本 Skill 实际路径下的 `scripts/notes.py`。首次使用先看相应 `--help`；库搬迁用 `--library-root` 或 `RESEARCH_LIBRARY_ROOT` 指定，不在错误目录新建库。无需启动 Web 服务。

## 数据与字段

权威状态：现有应用数据库里的 research_notes / research_note_revisions / research_note_requests；只能通过 CLI 读写。
可重建阅读文件：`data/user/notes/views/<note_id>.md`；目录：`data/user/notes/views/index.md`。
版本阅读文件：`views/history/<note_id>/r<revision>.md`。不要编辑这些生成文件。
备份默认位于 `data/user/notes/exports/<唯一时间目录>/`。原始资料仍保持原位置。

`create/update --file` 接受一个 JSON 对象，不是命令 envelope：

```json
{
  "title": "基数估计误差如何影响连接顺序？",
  "summary": "记录误差影响计划选择的机制与适用边界。",
  "body": "## 一句话解释\n……\n\n## 例子\n……\n\n## 适用边界\n……",
  "type": "knowledge",
  "state": "organized",
  "topics": ["查询优化"],
  "projects": [],
  "tags": [],
  "paper_ids": [],
  "sources": [{"kind": "chat", "label": "本次讨论（当前可见范围）"}],
  "origin": {"channel": "codex", "capture": "visible_context_summary", "user_request": "把刚才的知识点记下来"},
  "authorship": "codex_assisted"
}
```

`update` 只传实际修改的字段。完整列表：title、summary、body、type、state、topics、projects、tags、paper_ids、sources、relations、idea_stage、evidence_status、origin、authorship、favorite、pinned。
数组字段是替换，不是自动追加；添加来源、主题或关联前读旧值并保留。

- type：idea / discussion / knowledge / paper / synthesis。
- state：inbox / draft / organized / archived。
- idea_stage：空值或 evaluate / validate / experiment / supported / paused / refuted；只用于 idea。
- evidence_status：unreviewed（默认）/ supported / disputed / refuted；是提示字段，论断的具体范围仍写在正文。
- relations：`[{"kind":"derived_from","note_id":"实际 ID","revision":1}]`。kind 可为 related / derived_from / explains / supports / questions / applies_to；revision 可选。
- sources：kind 为 chat / file / url / experience / note / paper。file 使用真实绝对 path；url 使用 http(s) url；note 必须带 note_id 与 revision。
- paper 来源可带 paper_id、chunk_id、page_start、page_end、quote、artifact_sha256；CLI 核验新来源的论文身份、片段、页码与摘录；笔记关联不会自动保护原 PDF，用户要求保留时走论文收藏接口。已有引用在源文件变化后仍保留并在检查时报告。

## 常用命令

```text
notes overview
notes create --file /绝对路径/字段.json --request-id 本次唯一操作ID
notes search --query "基数估计" --type knowledge --limit 5
notes list --state inbox --limit 20 --offset 0
notes list --topic "查询优化" --paper-id 实际论文ID
notes show 完整note_id
notes update 完整note_id --revision 当前版本 --file /绝对路径/增量字段.json --request-id 唯一操作ID
notes append 完整note_id --revision 当前版本 --file /绝对路径/补充.md --request-id 唯一操作ID
notes history 完整note_id
notes show 完整note_id --revision 历史版本
notes delete 完整note_id --revision 当前版本 --request-id 唯一操作ID
notes list --deleted trash
notes restore 完整note_id --revision 当前版本 --request-id 唯一操作ID
notes restore 完整note_id --revision 当前版本 --from-revision 历史版本 --request-id 唯一操作ID
```

归档使用 `update` 设置 `state=archived`；收藏/置顶用 favorite/pinned。恢复历史内容会形成新版本，不抹去之后发生的修改。撤销新建可以软删除；撤销更新先看历史，选择操作前版本。

create/update/append/delete/restore 支持 request_id 幂等；同一 ID 与同一输入重试不产生额外记录，不同输入重用 ID 会拒绝。request_id 不能仅用日期或标题。revision 冲突须重读当前版本、重做适用增量；存在实质分歧时保留输入并请用户选择。重放回执 current_revision 更新时先读最新版本。

搜索是 Unicode 大小写无关的精确子串检索，以空格分隔的多个词必须全部命中。它不是语义搜索；无结果时换同义词或主题。结果带 total/offset/limit，单页上限 100，按相关度、置顶、更新时间排序。

## 读取、比较和关系维护

`show` 返回正文、结构化来源、反链、材料状态和生成的实际路径；`history` 返回版本与变更原因。比较时分别读取两个版本，按实际内容解释差异。

提炼笔记用 `relations` 指向原记录，并在 `sources` 固定原 note_id/revision。合并写入新 synthesis，链接所有输入版本；用户没有要求时不改源笔记状态。回收站内容依然可读，删除不级联影响其他笔记或论文。

## 导入旧 Markdown

```text
notes import-markdown --file /绝对路径/已有笔记.md --type discussion --topic "主题"
notes import-markdown --file /绝对路径/已有笔记.md --type discussion --topic "主题" --apply --request-id 唯一操作ID
```

第一步预览，不移动文件；第二步写入。用户明确要求导入即已授权按预览执行，不要求再确认一次。同一路径通过 source_key 去重；源文件后来变化时返回 source_changed_review_required，读取来源与当前笔记后通过普通 update 审慎合并，不静默覆盖。

导入单篇 reading.md 时先读 context.json 验证身份，再按需要附真实 paper_id 与来源。批量导入先列清单，逐项保存结果；不要把 papers/ 内的解析全文全部当成人工笔记。

## 导出与恢复

```text
notes export
notes export --output /绝对路径/全新目录
notes import-bundle --file /绝对路径/导出目录/bundle.json
notes import-bundle --file /绝对路径/导出目录/bundle.json --apply
```

导出包含所有笔记（含回收站）、完整修订、来源映射、请求去重记录，以及可直接阅读的 Markdown。它是“笔记备份”，不包含源 PDF、其他聊天原件、外部源文件、研究库其余数据库状态或模型密钥；不能声称是全库备份。

恢复默认只预览；checksum、历史链、身份和冲突均校验。`--apply` 只导入无冲突新笔记，完全相同的记录跳过，有冲突则整个导入拒绝，原数据保留。用户要求恢复时可先在隔离数据库验证，再导入运行库；不能用旧包覆盖新版本。

隔离检查使用 helper 的 `--db /绝对路径/临时目录/library.db`；自定义 DB 的阅读文件自动写在该 DB 旁，避免覆盖真实笔记目录。也可用 `--notes-dir` 显式指定。

## 检查与修复

`notes doctor` 检查缺失/变化的本地来源、失效引用、阅读投影和版本链。Web 来源只保留 URL，doctor 不发网络请求，也不保证网页仍可访问。
`notes rebuild` 从数据库重建全部当前阅读文件和目录，不改正文、版本或来源。source_issues 需要进一步核对，重建视图不会修好不存在的 PDF。

返回 JSON envelope 为 `{ok,data,error}`。`saved=true` 且有 view_error 表示数据库已保存而展示文件未更新；不要重复 create。保留输入，尝试 rebuild，并如实提供聊天内正文。无 saved 成功结果时不报告“已记入”。
