# Library Workspace for DeepSeek Harness

## 使用

在 macOS 上打开同目录的 `打开工作台.command`。也可以在此目录运行 `python3 launch.py`。启动器复用或启动本机 Library API（8787），从项目内已构建的 `code/deepseek-harness` 子模块启动专用 Web 实例（3081），并用 DSH 生成的入口打开默认浏览器。重开时使用同一启动器。DSH 源码在其他位置时，传入 `--dsh /path/to/deepseek-harness`。

新会话默认使用 DSH「普通对话」。在新会话首页选择「Library 工作台」即可打开论文库。点首页右下角的「研究助手」即可打开论文库对话。工作台顶部的「普通对话」可切回原生聊天。可直接检索和勾选论文、阅读原文或进入比较。打开一篇论文后，浮动的研究助手连接该论文自己的持续会话。「研究动作」直接运行 DSH Agent，结果进入对应的主区视图。生成的阅读笔记和比较笔记均可先编辑、查看差异，再确认保存。Agent 使用 DSH 配置的提供商。

完整的交互、服务接口、数据归属、验收结果与运行截图见[论文工作台实现报告](RESEARCH-WORKSPACE.md)。

## 具身学习日志

在「Library 工作台」左栏打开「学习日志」。可以按日期、专题、外部资料浏览，或搜标题和正文并跳到命中的小节。正文使用本地打包的 [CodeMirror 6](https://codemirror.net/) Markdown 编辑器，点进文档即可输入。停笔约 650 毫秒后自动写回原文件，切换文档时也会保存。⌘/Ctrl+S 可立即保存，⌘/Ctrl+Z 撤销，⌘/Ctrl+B 和 I 设置粗体、斜体。正文采用单栏原位排版。点击段落或列表项即可在原处编辑，移到下一段后，上一段会恢复排版。图片、公式和表格在文中显示。点击单元格可直接改值，Tab 和 Shift+Tab 切换单元格，Enter 结束该格输入。按住 Option/Alt 点击表格可编辑整张表的 Markdown。已排版的双链可以直接打开，在当前输入段内可用 ⌘/Ctrl+单击打开已索引的链接。

「写今天」按上海日期打开当天的 Markdown，并将光标放到末尾。首次输入有效内容后创建文件。选中日志原文后，从「补到专题」选择目标，点「插入到专题」会追加选段和来源双链。

阅读器支持 Markdown 相对链接、Obsidian 双链和嵌图。正文下方列出反向引用和按原文链接明确匹配的馆藏论文；论文速览也能回到引用它的学习记录。指向应用内研究笔记的链接通过公开 notes CLI 读取。日志正文继续由 `具身学习日志/` 的原 Markdown 保存，目录内媒体及办公附件按需预览或下载。

日志对话复用浮动研究助手。Host 向当前日志会话提供正在看的文档和所选段落。Agent 工具 `library_journal` 可检索、分页阅读或提议追加，后者在主区生成待审阅草稿。编辑中的草稿保存在当前标签页的 sessionStorage；尚未打开审阅的 Agent 提案保存在当前服务进程中。自动保存会校验原文件版本。遇到外部改动时，编辑器保留本地输入并暂停写入，可比较差异、继续合并或采用磁盘版本。助手建议经「采纳到正文」后才进入自动保存。

工作树版可直接双击同目录的「打开工作台.command」。启动器在没有新版后端代码的工作树中会自动定位主 Library，默认使用本机 3082 的独立 DSH Web 实例；主工作台默认使用 3081。也可运行 `python3 launch.py --library /path/to/Library --port 3082`。两个入口可以同时使用同一套原始资料。新实例的 DSH 会话、模型配置和端口信息存放在工作树自己的运行目录。

Host 的 `POST /api/library.journal` 处理列表与正文、论文反向引用、选区上下文、审阅和保存，`GET /api/library.journal-asset` 读取日志附件。运行 `npm test` 验证插件，`node tests/browser-smoke.mjs --journal` 使用临时资料库和测试模型验证 GUI 写入与 Agent 提案。

## 历史工作区

从 DSH 会话历史打开标记为旧工作区的会话，可继续使用原有选择和草稿。「返回论文库」切回新界面。下文的「连接 Library 会话」「起草比较问题」及旧版插件接口适用于该兼容入口。

第一次可以直接检索、比较和保存笔记。要使用自然语言，点击右边的「连接 Library 会话」，在 DSH 的模型设置中配置自己的提供商。浏览时勾选两篇论文，进入「论文比较」，再点「起草比较问题」。问题会出现在原生输入框中，用户可以补充条件后发送。也可以只打开一份笔记，起草相关工作检索问题。

「核对原文片段」使用论文原文中的术语。结果标明原始定位。对比表可转成综合笔记草稿，确认保存后，在「笔记审阅」中查看正文、继续修订或检查逐行差异。Agent 可以提案，工作台的保存动作由用户确认。

## 待读与笔记整理

左侧「待读清单」读取 `papers/待读/待读清单.md`。可按状态筛选，勾选或取消勾选都会更新原来的行。展开事项可查看主读材料、关联材料、本地附件和已关联的研究笔记。清单的手动编辑与其他会话的写入也会在页面中刷新。

- 在研究助手点「新增待读」，在该任务标签中粘贴多个链接、拖入附件或输入本地文件路径，再发送。Agent 会将同一主读材料的来源和附件归到一项。纯链接可以直接入清单，后来补充附件会沿用已有事项。
- 点「整理笔记」，在该标签发送笔记、论文附件或文件路径。Agent 分论文调用 Library 笔记 CLI 保存正文和来源。匹配到清单里的主读材料时，工作台勾选原行并加上笔记链接。未入清单的论文也可以保存笔记。
- 论文对话、历史工作区对话和两种任务共用一个研究助手窗口。点击窗口内的标签切换会话，草稿、附件和模型选择由各自的 DSH 会话保管。最小化后可从右下角继续当前会话。要另起一批材料，点任务标签内的「新建会话」。已发送的任务可从 DSH 会话历史重新打开。自动整理需要可用模型。

Host 工具 `library_reading_queue` 的 `list` 提供当前清单与会话附件。`add` 和 `organize` 分别作用于对应的整理会话。GUI 使用 `queue`、`markRead`、`queueNote`，已登记的本地附件通过 `GET /api/library.queue-file` 按事项和材料位置读取。写入串行，读完状态只在笔记 CLI 确认保存后联动。来源匹配支持 arXiv/alphaXiv 版本链接、DOI、原网址、主文件和精确题名。

## 调研与取舍

本次调研的基线为 DSH `841f76d3`。Library 的单篇工作流会将同一论文的多次导读分别归档，复读时经常只讨论一个机制或一个实验。调研时 `data/output/readings/` 有 25 个论文目录、112 份 reading.md。它们带有不同时期的 context.json 和章节名称。这批归档没有使用当前 Skill 的 First Impression 标题。默认每篇展示一个版本，检索可以召回命中问题的旧版本，阅读器保留版本切换。

| 材料及约定 | 工作台中的作用 |
| --- | --- |
| papers/ 的手工分类和 PDF、data/catalog/ 的库存 | 作为语料和盘点资料。档案页的篇数只统计有可索引阅读笔记的论文。 |
| data/output/readings/ 的 reading.md 和 context.json | 用真实标题、问题、出处与版本组织候选。历史笔记只提取原有章节中的摘录。 |
| paper-reading-note Skill 的 Metadata、First Impression 与正文 | 以标题、检索摘要、标签、问题和首层字段筛选，选中后才加载完整 Markdown。对比单元格保留缺项。 |
| code/backend/ 的检索、处理及分析服务，data/processed/ 的本地正文 | 已实现的 paper context API 提供 paper_id、chunk_id 和可用页码。索引缺失时核对归档明确登记的本地原文并返回文件行号。 |
| research-notes 的 CLI、data/user/notes/views/ 和历史版本 | CLI 管理笔记、历史、幂等写入及阅读副本。插件保存源文件引用和关联论文。 |
| 每日日志、专题笔记、会议材料、日报与 skills/ | 日志按日追踪经历，专题笔记综合多个来源，日报表现某一天的推荐。只有符合阅读模板的专题笔记参加论文召回。 |

研究依据见 [Library 架构](../../docs/ARCHITECTURE.md)、[接口](../../docs/INTERFACES.md)、[单篇阅读流程](../../docs/SINGLE_PAPER_WORKFLOW.md) 和 [阅读笔记模板](../../skills/paper-reading-note/assets/note-template.md)。

## 布局与优先级

主区负责查找候选、跨版本阅读、原文核对、并排比较和审阅。研究助手在首页从按钮唤出，默认以浮动窗口显示，保留 DSH 原生会话的输入、消息、模型选择和工具执行展示。拖动标题栏移动窗口，拖动边缘或角调整宽高，浏览器会记住浮窗的位置和尺寸。将窗口拖到工作区右边缘，出现停靠提示后松手，即可变成右侧栏。向左拖出侧栏可恢复浮窗，也可以用标题栏的停靠或悬浮按钮。标题栏支持最大化和还原，最小化后点右下角「研究助手」唤回。切换窗口状态会保留会话和未发送的输入。用键盘可在标题和右下角缩放控件上按方向键移动或调整大小，停靠后也可用方向键调整分隔条。工作区与浮窗直接使用 DSH 主题，跟随「外观」中的浅色、深色或系统设置。宽屏初次进入时收起 DSH 会话导航，原生侧栏仍可打开。主区呈现原始材料和写入结果，归纳、追问和跨材料解释交给 Agent。

| 顺序 | 场景 | 交付范围及理由 |
| --- | --- | --- |
| P0 · 已实现 | 找到可比较的论文，读旧笔记，核对原文，再形成一份可修订的比较笔记 | 阅读归档已经有多轮上下文。并排核对和回溯原文直接降低复读成本，同一组选区也可交给 Agent。 |
| P1 | 全库相关工作发现 | 把 Library 既有混合检索结果与阅读档案关联，展示“只入库、已处理、有笔记”三种覆盖状态。现有界面只对笔记轻量层做词项匹配。 |
| 已接入 | 从学习日志回溯研究问题 | 工作台按日期与专题浏览原文，沿手工引用跳转到实验记录和馆藏论文。 |
| 后续 | Skill 管理、任务概览和主题图 | DSH 已有能力目录与任务记录。跨论文关系需要明确证据和关系类型，新增页面应由具体研究问题驱动。 |

## 插件和数据流

`paper-index/index.mjs` 是可独立加载的 Host 插件。它通过 Cordis 发布 `ctx.libraryPapers`，提供 `search`、`detail`、`compare`、`evidence`。服务按需检查文件清单、mtime 和大小，仅重新解析变动项。候选检索读取每份笔记前 32 KiB。完整正文只在阅读时打开。索引位于内存，源文件仍归 Library 管理。

`workspace/index.mjs` 声明所需的 Host 服务，通过 DSH Connection 的 owner-only Fetch 接口提供 `POST /api/library.workspace`，并向工具注册表注册 `library_workspace`。两个入口调用同一个 Workspace 实例。浏览器的查询、打开的版本、所选笔记、草稿和修订号按会话隔离。已确认的笔记通过公开 notes CLI 写入，先前版本和其他字段由 Library 保留。插件入口与前端分开构建，DSH 原仓库无需补丁。

`workspace/client.jsx` 通过带优先级的 `main.conversation` 扩展槽提供主布局，并在侧栏渲染 `conversation.content` Factory。DSH 的通用 `rightbar` 随主 Conversation 的激活状态切换，直接把聊天移入该槽容易在切换全局面板时失去会话绑定。专用 Web 配置将分栏放在一个已绑定 Session 的主槽内，从而复用原生编辑器、消息和审批。卸载该组合即可恢复 DSH 默认呈现。

| 方向 | 接口及结果 |
| --- | --- |
| GUI → Host | `view`、`detail`、`matrix`、`savedNote` 和 `act`。界面操作带预期修订号，过期操作可见地失败。 |
| Host → Agent | `systemPrompt.context` 在 Library 会话的请求上下文中加入当前页、查询、候选、已选版本、文档与原文定位。选区只作为用户上下文。 |
| Agent → GUI | 工具可以检索、阅读、展示对比、查原文、生成或修订草稿。操作先在 Host 落定，浏览器按修订号刷新；未变化时只返回状态标识。 |
| 人 → Library | 新建或修订由审阅界面确认。notes CLI 的 request_id 用于重试，更新带预期笔记版本，发生版本冲突时草稿仍然可读。 |

DSH 的原生扩展说明见 [Web Client](../deepseek-harness/docs/subsystems/web-client.md)、[Slots](../deepseek-harness/docs/subsystems/slots.md) 与 [Conversation Factory](../deepseek-harness/packages/client/ui-conversation/README.md)。

## 运行、验证与边界

构建需要 DSH 源码支持的 Node.js 和 pnpm。首次启动自动安装本插件锁文件中的依赖并生成浏览器包。两个插件以显式 overlay 加载，用独立 DSH home 保存会话和模型设置。工作台的宿主与日志位于 Library 的 `data/runtime/dsh-library/`。Web 入口含 DSH 的本地访问凭据，启动器直接交给浏览器。

在插件目录运行下列验证。浏览器用例需要项目内已构建的 DSH、本机 Chrome（macOS）或 Playwright Chromium，以及适配 DSH 的 Node。它使用临时 DSH home，通过原生工具调度检查双向联动，以隔离的数据库和阅读副本验证笔记变更。不会调用收费模型。

```sh
npm ci
npm test
npm run build
node tests/browser-smoke.mjs
node tests/browser-smoke.mjs --queue
```

归档及 API 存在真实覆盖差异。缺失页码不补造；只有登记且位于受支持目录中的 Markdown 原文可用于行号降级。笔记本身的数字、页码或推断照原文展示，不能替代原文核对。当前定时轻量检查以秒计同步，尚未实现全库向量召回、跨论文实验口径自动对齐，以及对任意历史研究笔记的通用批量编辑。
