# 用户发来一篇新论文

适用于用户发送 PDF、arXiv/DOI/论文网页链接并要求解读、精读或入库。即时执行：后台准备材料，当前 Agent 直接阅读，不调用后台模型代写、不启动全库 worker 或前端。

## 入口与范围

从实际仓库根目录执行，先读 `AGENTS.md`，设置 `PYTHONPATH=services/library-api`。默认完成单篇入库、准备、解读和本地阅读归档。
若当前会话位于 Siling 论文工作台内且上下文已提供 `parsedPath` / `uaw-bridge` MCP，优先直接复用已解析全文文件与工作区动作；本流程命令行入库仅用于新论文登记、MinerU 解析或离线归档。
用户明确要求仅临时阅读、不入库或只解释某一段时，按其范围执行。
沿用当前任务模型，不因阅读自动切换模型。只有论文身份、版本或附件无法确认且影响
解读时才询问；能从材料确定的信息自行核实。没有可访问文件时，不声称附件已经落盘。

## 1. 确认论文与去重

记录用户提供的文件/网址、标题、作者、原文页和 PDF 来源、版本及关注问题。
链接需要打开原始页面核对；PDF 以首页及正文为准，不依据文件名猜元数据。
用 CLI `search --query '<标题或标识>' --mode keyword --limit 20` 检查已有论文，
必要时通过已有 API 或本地清单补查。搜索无结果不能单独证明未入库。
匹配标题、作者、DOI/arXiv ID 和版本，复用既有 `paper_id` 和正文。
新 arXiv 记录沿用 `arxiv:<不含版本的编号>`，版本保存在 `external_id` 和笔记中；
无已确认稳定外部 ID 的 PDF 沿用项目种子规则 `local:<PDF SHA256 前20位>`。
不要将同名论文或不同版本默默混用，也不要用不完整元数据重新 ingest 已有记录。

## 2. 获取与登记

已有库内 PDF 保留原路径。新附件或下载的 PDF 复制/保存至
`papers/inbox/<PDF SHA256>.pdf`，不移动用户原件，不覆盖不同内容。
非 arXiv 链接先定位合法可访问的官方 PDF；登录或下载不可用时保留来源和已取得材料，
按实际覆盖范围继续，不把摘要解读称为全文解读。

当前 `ingest` 没有 `--url` 或 `--pdf-url` 参数，因此新 URL 论文先取得本地 PDF，
再通过实际路径登记；原文与 PDF URL 同时写入阅读笔记。不要把网址传给 `--path`。
命令骨架如下，运行时替换为已核实值，未知可选字段省略：

```bash
python3 -m backend.cli ingest --id '<paper_id>' --title '<title>' --path '<absolute PDF path>'
python3 -m backend.cli process --paper-id '<paper_id>'
```

可选元数据参数为 `--source`、`--external-id`、`--doi`、`--authors`、`--abstract`、
`--tags`、`--venue`、`--published-at`；以当前 `ingest --help` 为准。
只给新记录登记，不批量 seed 全库。已有论文直接 process 复用缓存；发现版本变化时
先保留旧正文和版本信息，再按已核实接口处理，不默认 `--force` 覆盖旧材料。

## 3. 准备证据与阅读

保留 process 输出，从返回的 `markdown_path`、`pdf_path`、`sections`、`chunks`
取得实际文件路径和引用定位，不猜生成文件名。正文缺失或乱码时检查 PDF，保留部分
产物并记录失败步骤。`process` 提供解析与片段持久化，不等同于已完成语义索引；
需要检索时使用现有 search，失败则读取 Markdown/片段，不能声称索引成功。

按问题、方法、实验、局限阅读正文，长文分批读取。针对图、表、公式检查 PDF
原页，并使用可用的 PDF 阅读技能；提取文本与图像不一致时说明差异。
记录实际读过的章节/页码、附录覆盖和未读内容，不用摘要代替实验核验。

## 4. 解读与交付

遵循 [论文深度导读指南](PAPER_READING_GUIDE.md) 与 AGENTS.md 的证据及解释原则。
本地独立阅读记录使用 [统一元信息规范](NOTE_METADATA_SPEC.md)（type: paper）；完整精读笔记另按 [PAPER_NOTE_GUIDE.md](PAPER_NOTE_GUIDE.md) 与 [PAPER_NOTE_TEMPLATE.md](PAPER_NOTE_TEMPLATE.md)。
正文开头提供「原文」「官方 PDF」（可用时）和实际存在的「本地 Markdown 正文」绝对路径链接，缺失项明确标注。
完整解读保存至 `data/output/readings/<safe-paper-id>/<北京时间日期时间含微秒>/reading.md`。
`safe-paper-id` 将非字母数字及 `._-` 字符替换成 `_`，使用同一目录内元数据核对身份。
创建全新运行目录，冲突时加随机后缀。后续解读保留历史版本。

同目录保存 `context.json`，包括 paper_id、标题、版本、来源 URL、本地 PDF/Markdown
路径、用户问题、处理时间、已读范围、缺口和 `completed`/`partial` 状态；process
返回结果保存为 `process.json`（成功时）。失败时记录错误及保留下来的材料。
这些是本地阅读产物，不是新的后台接口；不要直接写数据库，也不要用按日期覆盖的
`archive-report` 归档单篇笔记，以免替换日报。

最终回复给出核心理解、阅读范围或缺口，以及原文、本地正文和完整解读链接。
交付前确认链接文件存在、身份/版本一致、术语已解释、事实可追溯。

## 5. 追问与反馈

追问先读取该论文的已有笔记和证据，再补读相关章节；新的实质解读另存运行目录。
没有用户要求不自动扩展成全库比较。真实打开/阅读可记录 opened/viewed；喜欢、收藏
等仅按用户明确意图，使用 `feedback --no-model --note`，避免触发后台模型调用。
长期偏好推断只经 `memory propose` 进入待审提案，保留来源，不自动接受。
具体反馈参数和提案格式见 [每日工作流](CODEX_WORKFLOW.md) 的反馈与偏好部分。

单篇笔记暂不自动进入日报的去重记录或后台 analysis 结果表；以后日报需要引用时
可读取这些笔记并核对原文，不把本地保存描述成已完成数据库分析归档。
