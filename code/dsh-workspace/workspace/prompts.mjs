import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

const _require = createRequire(import.meta.url)
let _yamlMod = null
const parseYaml = (...args) => (_yamlMod ??= _require('yaml')).parse(...args)

const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/
const MAX_PROMPT_LENGTH = 80000
const TEXT_EXTS = new Set(['.md', '.txt', '.yaml', '.yml', '.json', '.py', '.mjs', '.js', '.sh'])
const toPosix = (p) => p.split(sep).join('/')
const inside = (target, base) => target === base || target.startsWith(base + sep)

export const SYNTHESIS_NOTE_TEMPLATE = `---
type: synthesis
title: null
short_title: null
title_aliases: []
date: null
updated_at: null
topics: []
tags: []
research_problems: []
method_families: []
comparison_axes: []
entities: []
related_papers: []
related_notes: []
sources: []
retrieval_summary: null
retrieval_keywords: []
retrieval_questions: []
---

## 1. 核心比较结论（First Impression）

- **比较问题**：这组论文共同围绕什么核心问题？
- **技术分歧**：各条路线最本质的设计差异是什么？
- **关键证据与条件差异**：哪些结果在对齐条件下可比，哪些受数据/Backbone/Harness/预算混淆？
- **研究启发与缺口**：当前最值得继续验证的假设或未解决瓶颈是什么？

## 2. 对比矩阵与维度拆解

## 3. 逐篇机制与证据边界

## 4. 跨论文研究增量与局限

## 5. 待验证问题与后续方向
`

export const VISUAL_SCREENS = [
  {
    id: 'catalog',
    name: '论文库首页与顶栏',
    shortName: '论文库与顶栏',
    subtitle: '顶部全局操作栏、论文语义检索，以及右下角研究助手的任务窗口（新增待读 / 整理笔记）',
    slots: ['catalog.search', 'queue.add', 'queue.organize'],
  },
  {
    id: 'paper',
    name: '论文详情页',
    shortName: '论文详情页',
    subtitle: '打开论文后的左 PDF + 右 Chat 分栏研读、划词引用、快捷导读按钮、8 个功能 Tab 与持续「论文对话」',
    slots: [
      'paper.impression',
      'paper.note',
      'paper.deep',
      'paper.verify',
      'paper.insight',
      'paper.chatRead',
      'paper.chatExplain',
      'paper.session',
    ],
  },
  {
    id: 'compare',
    name: '论文比较页（比较 Tab）',
    shortName: '论文比较页',
    subtitle: '勾选多篇论文进入对比矩阵后，逐格增量分析、单维度深挖与生成跨论文综合笔记',
    slots: ['paper.delta', 'paper.comparisonNote'],
  },
  {
    id: 'journal',
    name: '具身学习日志',
    shortName: '具身日志',
    subtitle: '具身方向 Markdown 日志编辑器的 YAML 检索元信息自动/手动/批量生成，以及浮动「日志对话」',
    slots: ['journal.metadata', 'journal.chat'],
  },
  {
    id: 'notes',
    name: '普通笔记、随手剪藏与会议语音',
    shortName: '普通笔记',
    subtitle: '通用学习笔记、跨端随手剪藏收集篮、会议语音转写与纪要整理助手',
    slots: ['notes.chat', 'clip.chat', 'meeting.minutes'],
  },
  {
    id: 'news',
    name: '每日资讯',
    shortName: '每日资讯',
    subtitle: '阅读每日 AI/具身资讯归档时，点击「讨论本期」唤起带当前期上下文的「资讯对话」',
    slots: ['news.chat'],
  },
  {
    id: 'survey',
    name: '深度调研',
    shortName: '深度调研',
    subtitle: '围绕研究方向生成 Research Landscape & Open Problems Report，并与论文库一键下载、精读笔记和对比矩阵联动',
    slots: ['survey.report', 'survey.chat'],
  },
  {
    id: 'personal',
    name: '个人管理工作区',
    shortName: '个人管理',
    subtitle: '共用 DSH 底座的日程、承诺雷达、生活事务、账户订阅、ToDoList 与精力/目标防偏航工作区',
    slots: ['personal.chat'],
  },
]

export const PROMPT_DEFINITIONS = [
  // ── 论文研读一键动作（DSH Research Desk）──
  {
    id: 'paper.impression',
    name: '论文速览 · First Impression',
    category: '论文研读动作',
    summary: '点击论文详情页「First Impression」按钮时注入，生成可独立检索的 8 字段论文第一印象。',
    editable: true,
    defaultPrompt: [
      '为当前论文生成独立、轻量、一分钟可读懂的「First Impression」速览（Markdown）。',
      '遵循 docs/PAPER_NOTE_GUIDE.md 中 Layer 1 规范（可通过 library_research(op: "skill", kind: "impression") 获取完整细则），严格保留 8 个固定字段与顺序：Problem、Prior Paradigm & Bottleneck、Core Idea、Method in a Nutshell、Research Delta、Key Findings、Scope & Limitations、Research Takeaway。',
      '每项 1–3 句，直观凝练、不写成 Abstract 翻译、不依赖后文；材料不足时标明缺失依据，严格区分论文事实与推断。',
    ].join('\n'),
    injections: [
      {
        feature: '论文详情页 →「First Impression」按钮 / 聊天触发 begin(impression)',
        channel: 'systemPrompt.context + begin 工具返回值',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research.mjs → begin / library:paper',
        note: '发起动作后自动写入 planned.instruction，经 library:paper 注入当前论文会话上下文',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading-note', role: '提供 Layer 1 First Impression 8 字段标准（docs/PAPER_NOTE_GUIDE.md）', autoInjected: false },
      { name: 'research-library', role: '提供原文证据定位与事实/推断边界规范', autoInjected: false },
    ],
    runtimeContext: '运行时自动附加当前论文 ID、页面 Tab、选区文本（用户上下文）、工具调用指引及 run ID。',
    visual: {
      screen: 'paper',
      screenLabel: '论文详情页',
      triggerLabel: '生成 First Impression',
      triggerLocation: '论文详情页 → 标题下方动作栏主按钮（或「研究动作…」下拉）',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '指向 docs/PAPER_NOTE_GUIDE.md Layer 1 的 8 字段速览动作指令' },
        { kind: 'context', label: '当前论文运行时上下文', detail: '论文 ID、当前所在 Tab、划词选区与任务 run ID' },
        { kind: 'skill', label: '按需读取 Skill 与规范', detail: 'paper-reading-note（docs/PAPER_NOTE_GUIDE.md）+ research-library（证据边界）' },
      ],
      channelHuman: '点击后写入本次任务指令，经「论文对话」会话自动发给 Agent 执行',
      outputTarget: '生成并刷新到论文详情 →「速览」Tab 顶部 First Impression 区域',
      navigateTo: { section: 'papers', paper: true, tab: '速览' },
    },
  },
  {
    id: 'paper.note',
    name: '论文研究笔记 · 完整生成/更新',
    category: '论文研读动作',
    summary: '点击「生成研究笔记」或「更新研究笔记」时注入，产出符合 Layer 0/1/2 规范的完整 Markdown 精读草稿。',
    editable: true,
    defaultPrompt:
      '读取论文原文、完整相关讨论（分页至结束）、旧笔记、洞察和相关工作。先通过 library_research(op: "skill", kind: "note") 获取完整规范包，严格按 docs/PAPER_NOTE_GUIDE.md、docs/PAPER_NOTE_TEMPLATE.md 与 docs/NOTE_METADATA_SPEC.md 发布带 Layer 0 YAML Metadata（type: paper）、Layer 1 First Impression 与 Layer 2 Full Research Note 的完整草稿。材料不足时标明待核验之处；严格区分论文事实、作者解释、用户评价与待验证假设。',
    injections: [
      {
        feature: '论文详情页 →「生成研究笔记 / 更新研究笔记」按钮 / begin(note)',
        channel: 'systemPrompt.context + begin 工具返回值',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research.mjs → begin / library:paper',
        note: '同时在 library_research(op: "skill", kind: "note") 中返回 paper-reading-note Skill + docs/PAPER_NOTE_GUIDE.md + docs/PAPER_NOTE_TEMPLATE.md + docs/NOTE_METADATA_SPEC.md',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading-note', role: '专职分层精读笔记 Skill，指向 docs/PAPER_NOTE_GUIDE.md 与 docs/PAPER_NOTE_TEMPLATE.md', autoInjected: false },
    ],
    runtimeContext: '运行时自动附加当前论文上下文、关联论文候选列表、历史笔记版本与 run ID；审阅保存后自动提取 YAML 摘要/标签同步入笔记库。',
    visual: {
      screen: 'paper',
      screenLabel: '论文详情页',
      triggerLabel: '生成/更新研究笔记',
      triggerLocation: '论文详情页 → 动作栏主按钮 /「笔记」Tab →「让 Agent 更新笔记」',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '三层精读笔记（Layer 0/1/2）生成与更新总要求' },
        { kind: 'context', label: '论文全文、讨论与洞察', detail: '原文、历史讨论分页、旧版笔记、已记录洞察与相关工作' },
        { kind: 'skill', label: '工具返回完整规范包', detail: 'paper-reading-note + PAPER_NOTE_GUIDE.md + PAPER_NOTE_TEMPLATE.md + NOTE_METADATA_SPEC.md' },
      ],
      channelHuman: '点击后经「论文对话」发起研究动作，由 Agent 完整阅读材料后发布草稿',
      outputTarget: '写入「笔记」Tab 待审阅区（预览 / 编辑 / 差异对比，确认后保存入库）',
      navigateTo: { section: 'papers', paper: true, tab: '笔记' },
    },
  },
  {
    id: 'paper.comparisonNote',
    name: '跨论文比较笔记 · Synthesis 生成',
    category: '论文研读动作',
    summary: '在「比较」页点击「生成比较笔记」时注入，产出 type: synthesis 的跨论文综合比较笔记。',
    editable: true,
    defaultPrompt:
      '综合当前比较矩阵、原文证据、讨论记录与已选洞察，按全库统一元信息规范（docs/NOTE_METADATA_SPEC.md）生成可独立阅读的跨论文综合比较笔记。文件开头写入合法 Layer 0 YAML Frontmatter（type: synthesis，含 title、topics、tags、related_papers、research_problems、method_families、comparison_axes、retrieval_summary、retrieval_keywords、retrieval_questions），正文先给核心比较结论，再按维度展开机制差异、实验口径与混淆因素、研究增量与未决问题。每项比较结论须注明对应论文与实验条件，不把不同设置下的分数直接横向断言优劣。',
    injections: [
      {
        feature: '论文比较页 →「生成比较笔记」按钮 / begin(comparisonNote)',
        channel: 'systemPrompt.context + begin 工具返回值',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research.mjs → begin / library:paper',
        note: '同时在 library_research(op: "skill", kind: "comparisonNote") 中返回 paper-reading-note Skill、synthesis 专用模板、docs/PAPER_NOTE_GUIDE.md 与 docs/NOTE_METADATA_SPEC.md',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading-note', role: '提供跨论文比较原则（docs/PAPER_NOTE_GUIDE.md）与 synthesis 写作契约', autoInjected: false },
    ],
    runtimeContext: '运行时自动附加比较矩阵中的所有论文、维度、已填单元格及对应证据来源。',
    visual: {
      screen: 'compare',
      screenLabel: '论文比较页',
      triggerLabel: '生成比较笔记',
      triggerLocation: '论文详情页 →「比较」Tab 顶部工具栏「生成比较笔记」按钮',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: 'type: synthesis 跨论文比较笔记结构与口径对齐规则' },
        { kind: 'context', label: '当前对比矩阵状态', detail: '已选论文列表、全部比较维度、已填矩阵单元格与证据定位' },
        { kind: 'skill', label: '工具返回综合模板', detail: 'paper-reading-note + synthesis 专用模板 + PAPER_NOTE_GUIDE.md + NOTE_METADATA_SPEC.md' },
      ],
      channelHuman: '点击后经当前论文会话驱动 Agent 汇总矩阵与证据并发布草稿',
      outputTarget: '生成「比较笔记 · 待审阅」草稿，审阅保存后可在「历史」中查看',
      navigateTo: { section: 'papers', paper: true, tab: '比较' },
    },
  },
  {
    id: 'paper.deep',
    name: '论文深度解读 · Deep Dive',
    category: '论文研读动作',
    summary: '点击「深度解读」或在原文页针对选区深度剖析时注入，默认使用科研人员视角的 5 段式精读导读框架。',
    editable: true,
    defaultPrompt:
      '从科研人员的视角深入导读当前论文（如用户有划词选区则重点结合选区展开）。请先通过 library_research(op: "skill", kind: "deep") 获取并严格遵循单一权威规范 docs/PAPER_READING_GUIDE.md 执行五段式科研导读（不另行发明框架）；附真实原文定位（Figure/Table/Section/页码），明确区分论文事实、模型推断与待验证问题，论文未提供的信息直接指出，不编造。',
    injections: [
      {
        feature: '论文详情页 →「深度解读」按钮 / begin(deep)',
        channel: 'systemPrompt.context + begin 工具返回值',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research.mjs → begin / library:paper',
        note: '结果发布到论文详情的原文分析区，并通过 library_research(op: "skill", kind: "deep") 返回 paper-reading Skill 与 docs/PAPER_READING_GUIDE.md 完整正文',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading', role: '专职论文深度导读 Skill，指向唯一权威规范 docs/PAPER_READING_GUIDE.md', autoInjected: false },
    ],
    runtimeContext: '运行时附加当前论文原文阅读进度、选区文本与章节定位。',
    visual: {
      screen: 'paper',
      screenLabel: '论文详情页',
      triggerLabel: '深度解读',
      triggerLocation: '论文详情页 →「研究动作…」下拉菜单 →「深度解读」',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '指向 docs/PAPER_READING_GUIDE.md 的科研深度导读触发指令' },
        { kind: 'context', label: '当前阅读定位与选区', detail: '原文页码/段落进度、用户在正文划选的片段' },
        { kind: 'skill', label: '工具返回唯一导读规范', detail: 'paper-reading + docs/PAPER_READING_GUIDE.md' },
      ],
      channelHuman: '选择动作后注入「论文对话」会话，Agent 检索原文并发布解读',
      outputTarget: '展示在论文详情 →「原文」Tab 底部的原文分析区（附原文定位按钮）',
      navigateTo: { section: 'papers', paper: true, tab: '原文' },
    },
  },
  {
    id: 'paper.verify',
    name: '论文依据核验 · Verify Evidence',
    category: '论文研读动作',
    summary: '点击「核验依据」时注入，对选区或洞察查找原文支持证据、反例与缺口。',
    editable: true,
    defaultPrompt:
      '围绕用户选区、论断或已有洞察回到原文逐项核验支持证据与反证。列出可复查的原文定位（Figure/Table/Section、页码或行号）、实验条件、基线口径差异及明确缺失的证据，不把作者主张直接当成已证结论。',
    injections: [
      {
        feature: '论文详情页 →「核验依据」按钮 / begin(verify)',
        channel: 'systemPrompt.context + begin 工具返回值',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research.mjs → begin / library:paper',
        note: '核验结论发布到原文/核验视图',
      },
    ],
    linkedSkills: [
      { name: 'research-library', role: '提供原文引用与证据边界规则', autoInjected: false },
    ],
    runtimeContext: '运行时附加当前选区、上下文检索能力与本地原文定位。',
    visual: {
      screen: 'paper',
      screenLabel: '论文详情页',
      triggerLabel: '核验依据 / 核验',
      triggerLocation: '划词浮条「核验」/ 洞察卡片「核验这一判断」/「研究动作…」→「核验依据」',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '回查支持证据、反证、实验口径差异与缺失依据要求' },
        { kind: 'context', label: '待核验目标选区', detail: '你划选的句子或点击核验的洞察文本 + 本地原文检索能力' },
        { kind: 'skill', label: '按需读取 Skill', detail: 'research-library（页码/行号出处与证据边界规范）' },
      ],
      channelHuman: '点击后带入选中论断，经「论文对话」让 Agent 回查本地原文并发布结果',
      outputTarget: '展示在论文详情 →「原文」Tab 底部的核验分析区（支持跳转对应段落）',
      navigateTo: { section: 'papers', paper: true, tab: '原文' },
    },
  },
  {
    id: 'paper.insight',
    name: '论文洞察提取 · Extract Insight',
    category: '论文研读动作',
    summary: '在「洞察」页点击「提取洞察」时注入，产出带类型与出处的结构化洞察条目。',
    editable: true,
    defaultPrompt:
      '从论文原文与当前讨论中提取一条最值得长期保留的研究洞察（遵循 Insight → Mechanism → Evidence → Implication），明确选择洞察类型（论文结论/实验发现/用户评价/模型推断/待验证假设），给出具体判断、支撑依据与可复查出处，不把单纯提分当成洞察。',
    injections: [
      {
        feature: '论文详情页 → 洞察 Tab「提取洞察」按钮 / begin(insight)',
        channel: 'systemPrompt.context + begin 工具返回值',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research.mjs → begin / library:paper',
        note: '结果经 publish 写入该论文的结构化洞察列表',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading-note', role: '参考 docs/PAPER_NOTE_GUIDE.md 中 Key Insights 的提炼标准', autoInjected: false },
    ],
    runtimeContext: '运行时附加当前讨论记录、已有洞察与用户选区。',
    visual: {
      screen: 'paper',
      screenLabel: '论文详情页',
      triggerLabel: '从讨论提取洞察',
      triggerLocation: '论文详情页 →「洞察」Tab 顶部「从讨论提取洞察」按钮（或「研究动作…」）',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: 'Insight → Mechanism → Evidence → Implication 提炼与分类规则' },
        { kind: 'context', label: '讨论与已有洞察', detail: '该论文对话记录、已保存洞察列表与当前选区' },
        { kind: 'skill', label: '按需参考 Skill', detail: 'paper-reading-note（docs/PAPER_NOTE_GUIDE.md Key Insights 口径）' },
      ],
      channelHuman: '点击后经「论文对话」分析讨论内容，并调用工具写入结构化洞察',
      outputTarget: '新增一条带类型与出处的洞察卡片到「洞察」Tab 列表',
      navigateTo: { section: 'papers', paper: true, tab: '洞察' },
    },
  },
  {
    id: 'paper.delta',
    name: '研究增量分析 · Comparison Matrix',
    category: '论文研读动作',
    summary: '在「比较」页点击「分析研究增量」或单维度更新时注入，逐格填充比较矩阵。',
    editable: true,
    defaultPrompt:
      '逐篇阅读比较对象的轻量索引，按需核对原文或笔记。按指定 dimensions 发布比较矩阵 cells，逐格写明 paper、dimension、text、evidence 和可定位的 section 或 version。重点对比核心机制、训练数据、基准、评测协议与实质增量（Inherited / Added / Changed / Unresolved），缺少证据时明确指出缺口。',
    injections: [
      {
        feature: '论文比较页 →「研究增量分析 / 更新该维度」按钮 / begin(delta)',
        channel: 'systemPrompt.context + begin 工具返回值',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research.mjs → begin / library:paper',
        note: '逐格写入论文比较矩阵 cells',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading-note', role: '参考 docs/PAPER_NOTE_GUIDE.md 中 Comparative Analysis & Research Delta 维度', autoInjected: false },
    ],
    runtimeContext: '运行时自动附加当前矩阵选中的论文列表、维度列表及目标单维度（如有）。',
    visual: {
      screen: 'compare',
      screenLabel: '论文比较页',
      triggerLabel: '分析当前比较 / 深入分析此维度',
      triggerLocation: '论文详情页 →「比较」Tab 工具栏「分析当前比较」或点击维度后的「深入分析此维度」',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '逐格对比机制、数据、协议与 Inherited/Added/Changed 增量要求' },
        { kind: 'context', label: '矩阵论文与维度', detail: '已选论文集合、全部维度或选中的单个维度名称' },
        { kind: 'skill', label: '按需参考 Skill', detail: 'paper-reading-note（docs/PAPER_NOTE_GUIDE.md 比较与增量维度）' },
      ],
      channelHuman: '点击后经「论文对话」逐篇读取笔记/原文并分格回填对比结果',
      outputTarget: '逐格填充到「比较」Tab 的论文对比矩阵（每个单元格附「依据」来源）',
      navigateTo: { section: 'papers', paper: true, tab: '比较' },
    },
  },
  {
    id: 'paper.chatRead',
    name: 'PDF 研读 · Chat 对话导读',
    category: '论文研读动作',
    summary: '在右侧论文 Chat 窗口点击「论文导读」快捷按钮时直接发送给 Agent，在对话流中分步导读并附带可点击 PDF 引用。',
    editable: true,
    defaultPrompt:
      '请带我从科研人员视角系统导读这篇论文（先通过 library_research(op: "skill", kind: "deep") 与 library_research(op: "source") 读取规范与 PDF 原文）。先用一句话讲清核心问题与直觉，再按 docs/PAPER_READING_GUIDE.md 拆解方法机制、关键实验与局限，严格区分论文事实、模型推断与待验证问题。每个关键论点、公式、图或表后，务必附带可点击的 PDF 原文定位链接 `[第 X 页](https://pdf.local/cite?p=X&b=Y)`（X 为页码，Y 为 source 返回的 `[pX-bY]` 块号；必要时可附加 `&q=短原句`），方便我点击直接跳到左侧 PDF 高亮核对。',
    injections: [
      {
        feature: '论文详情页 → 右侧 Chat 窗口快捷条「论文导读」按钮',
        channel: 'Chat 快捷发送（paper.chatRead）',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research-desk.jsx → ChatQuickPrompts',
        note: '直接在当前论文的 DSH 对话流发送并回复，不打断左侧 PDF 阅读',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading', role: '遵循 docs/PAPER_READING_GUIDE.md 的科研导读框架', autoInjected: false },
      { name: 'research-library', role: '原文证据定位与事实/推断边界规范', autoInjected: false },
    ],
    runtimeContext: '自动沿用当前论文会话上下文（含已绑定 PDF、当前页码与划词引用）。',
    visual: {
      screen: 'paper',
      screenLabel: '论文详情页',
      triggerLabel: 'Chat 快捷 · 论文导读',
      triggerLocation: '论文详情页 → 右侧「论文对话」窗口顶部快捷按钮条 →「论文导读」',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '在对话流中系统导读并强制附带可点击 PDF 定位链接' },
        { kind: 'context', label: '当前论文与 PDF 块索引', detail: '通过 library_research(source) 读取带 [pX-bY] 编号的 PDF 原文' },
        { kind: 'skill', label: '按需读取导读规范', detail: 'paper-reading（docs/PAPER_READING_GUIDE.md）' },
      ],
      channelHuman: '点击后直接在右侧「论文对话」发起导读回复，生成可点击回跳左侧 PDF 的引用徽章',
      outputTarget: '实时流式回复在右侧「论文对话」中，点击「第 X 页」直接定位高亮左侧 PDF',
      navigateTo: { section: 'papers', paper: true, tab: 'PDF', assistantTab: 'main' },
    },
  },
  {
    id: 'paper.chatExplain',
    name: 'PDF 研读 · Chat 划词精讲',
    category: '论文研读动作',
    summary: '在 PDF 划词浮条或右侧 Chat 窗口点击「解释选区」时发送，结合全文上下文拆解选中片段并附带可点击 PDF 引用。',
    editable: true,
    defaultPrompt:
      '请结合整篇论文的上下文，重点拆解我刚才划选/引用的 PDF 片段。先给出一句话总结（它在全文中的定位和核心意思），再分点拆解关键概念、设计动机、隐含前提或易混淆之处，明确区分原文事实与你的解读推断。文中涉及其他页的铺垫、实验或定义时，务必通过 library_research(op: "source") 核对并附带可点击 PDF 引用链接 `[第 X 页](https://pdf.local/cite?p=X&b=Y)`。',
    injections: [
      {
        feature: 'PDF 划词浮条「解释这段」/ 右侧 Chat 窗口快捷条「解释选区」',
        channel: 'Chat 快捷发送（paper.chatExplain）',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research-desk.jsx → ChatQuickPrompts',
        note: '携带当前 PDF 划词选区或手动引用列表，直接在论文对话流中精讲',
      },
    ],
    linkedSkills: [
      { name: 'research-library', role: '原文证据定位与事实/推断边界规范', autoInjected: false },
    ],
    runtimeContext: '自动附加用户划选的文本片段、所在 PDF 页码与块号，以及跨页手动追加的引用列表。',
    visual: {
      screen: 'paper',
      screenLabel: '论文详情页',
      triggerLabel: 'Chat 快捷 · 解释选区',
      triggerLocation: 'PDF 划词气泡「解释这段」或右侧「论文对话」快捷条「解释选区」',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '一句话定调 + 分点拆解 + 跨页上下文对照与 PDF 引用要求' },
        { kind: 'context', label: 'PDF 划词与引用上下文', detail: '当前选区/手动引用片段及其所在 PDF 页码与块号' },
      ],
      channelHuman: '点击后将划词片段同步进上下文并在「论文对话」发起精讲',
      outputTarget: '回复在右侧「论文对话」中，附带可点击回跳左侧 PDF 的引用链接',
      navigateTo: { section: 'papers', paper: true, tab: 'PDF', assistantTab: 'main' },
    },
  },
  {
    id: 'paper.session',
    name: '论文对话会话指令 · Session Context',
    category: '论文研读动作',
    summary: '打开任意论文的浮动研究助手时持续注入的基础系统上下文说明。',
    editable: true,
    defaultPrompt:
      '用 library_research 获取当前论文、选区、笔记、洞察及历史讨论。page.selection 是当前临时划词，page.excerpts 是用户手动追加的多段 PDF/原文引用（均附页码，属于用户上下文而非已证事实）。related 更新相关工作，insight 保存明确选择的洞察；自然语言发起结构化研究动作可调用 begin，然后按返回指令完成并 publish。当论文已绑定本地 PDF 时，回复中引用原文段落、定义、公式、图或表请使用可点击链接 `[第 X 页](https://pdf.local/cite?p=X&b=Y)`（Y 取自 library_research(op: "source") 返回的 `[pX-bY]` 块号，支持 `b=Y1,Y2` 或附 `&q=原文短句`；不确定块号时可仅写 `?p=X`），用户点击即可直接跳到左侧 PDF 对应位置并高亮。请核对来源、区分事实、评价和推测；笔记写入由用户审阅。',
    injections: [
      {
        feature: '论文详情页 → 浮动「研究助手」论文对话（library-paper-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:paper',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/research.mjs → ctx.systemPrompt.context(library:paper)',
        note: '每轮论文会话自动注入，位于动态 JSON 状态（当前页、选区、手动引用、正在执行的 action）之后',
      },
    ],
    linkedSkills: [
      { name: 'research-library', role: '论文对话证据边界、检索与工具使用约定', autoInjected: false },
      { name: 'paper-reading', role: '深度导读时依据 docs/PAPER_READING_GUIDE.md', autoInjected: false },
      { name: 'paper-reading-note', role: '沉淀精读笔记时依据 docs/PAPER_NOTE_GUIDE.md', autoInjected: false },
    ],
    runtimeContext: '前缀自动注入「当前独立论文工作台 <id> {page, action}。」JSON 快照（含 PDF 页码、划词选区与手动引用列表）。',
    visual: {
      screen: 'paper',
      screenLabel: '论文详情页',
      triggerLabel: '浮动「论文对话」窗口',
      triggerLocation: '论文详情页 → 右侧停靠/浮动研究助手「论文对话」标签',
      assembly: [
        { kind: 'context', label: '实时页面状态前缀', detail: '当前论文 ID、PDF 页码、划词选区、手动引用 excerpts 与进行中的动作 JSON' },
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '论文对话行为规则、可点击 PDF 引用链接协议与事实/推测区分' },
        { kind: 'skill', label: '按需路由 Skill', detail: 'research-library · paper-reading · paper-reading-note' },
      ],
      channelHuman: '你在该论文对话窗口每次发言时自动作为系统上下文注入，持续生效',
      outputTarget: '直接回复在「论文对话」中，引用链接可直接索引左侧 PDF 并高亮',
      navigateTo: { section: 'papers', paper: true, tab: 'PDF', assistantTab: 'main' },
    },
  },

  // ── 学习日志与元信息 ──
  {
    id: 'journal.metadata',
    name: '学习日志 · 检索元信息生成（System Prompt）',
    category: '学习日志与元信息',
    summary: '保存日志后后台自动刷新、点「生成/更新元信息」或「批量补全」时直接发送给 LLM 的 System Prompt。',
    editable: true,
    defaultPrompt: `你是科研笔记与学习日志的统一元信息整理助手。请阅读给定的 Markdown 文档，严格依据文档中真实出现的内容，输出与全库论文笔记一致的 Layer 0 检索元信息 JSON。

核心原则：
1. 严格只输出一个 JSON 对象，不要输出额外解释、前后缀或 Markdown 代码块。
2. 禁止编造文档中没有出现的实验数据、结论或专有名词；区分实测事实与待验证判断。
3. 兼顾文档特有术语与跨文档通用技术概念，避免 AI、Robot、Machine Learning 等缺乏辨识度的宽泛词。
4. 字段格式如下（键名固定 snake_case，空维度返回 []）：
{
  "type": "daily_log | topic | meeting | reference | synthesis | discussion | idea | knowledge | paper",
  "retrieval_summary": "100-150字简体中文独立检索摘要，概括核心问题、关键判断/结论、进展与适用边界（简短日志如实精简）",
  "retrieval_keywords": ["5-12个高辨识度技术关键词，适当保留中英文别名"],
  "tags": ["3-6个少量稳定的分类标签，便于筛选"],
  "topics": ["1-4个所属长期研究方向、专题或项目名称"],
  "research_problems": ["0-4个该文档围绕的具体研究或工程问题，使用跨笔记可比表述；简短每日日志可返回 []"],
  "entities": ["0-12个文中明确提到的论文名、模型、框架、Benchmark、工具或系统名"],
  "retrieval_questions": ["2-5个未来可能实际搜索的自然语言问题（专题/综述/会议至少包含1个机制归因或方案比较问题）"]
}
5. 按分类合理选择 type：每日日志默认 daily_log，外部资料默认 reference，会议/对齐纪要选 meeting，跨论文综合分析选 synthesis，其余专题调研/设计笔记选 topic。`,
    injections: [
      {
        feature: '具身日志 / 普通笔记 → 停笔自动更新元信息 / 单篇「生成/更新元信息」/ 顶栏「批量补全元信息」',
        channel: '直连 LLM system prompt（DSH ctx.llm 或 .env OpenAI 兼容接口）',
        contextName: 'direct LLM system',
        mode: 'direct_llm',
        codeRef: 'code/dsh-workspace/workspace/journal-metadata.mjs → generateMetadataForDoc',
        note: '结果解析后按统一规范写入文档开头 YAML Frontmatter，并记录 meta_source_hash（具身日志与普通笔记共用）',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading-note', role: '共享 docs/NOTE_METADATA_SPEC.md 的 retrieval_summary / retrieval_keywords / retrieval_questions / research_problems 字段口径', autoInjected: false },
      { name: 'source-to-markdown', role: '产出学习日志中的会议纪要与外部资料 Markdown，遵循同一套 Layer 0 元信息规范', autoInjected: false },
    ],
    runtimeContext: 'User prompt 自动注入当前日志的分类（每日日志/专题笔记/外部资料）、标题、相对路径与正文摘录（超长自动截断并附小节目录）。',
    visual: {
      screen: 'journal',
      screenLabel: '具身学习日志',
      triggerLabel: '生成/更新元信息 · 补全元信息',
      triggerLocation: '学习日志 → 顶部「补全元信息」/ 文档「检索元信息」面板「更新元信息」/ 停笔保存自动触发',
      assembly: [
        { kind: 'prompt', label: '本条 System Prompt', detail: '要求模型严格输出统一 snake_case Layer 0 检索元信息 JSON' },
        { kind: 'context', label: '当前日志文档内容', detail: '日志分类、标题、路径与正文摘录（作为 User Message 发送）' },
        { kind: 'skill', label: '对齐全库元信息口径', detail: '与 paper-reading-note、source-to-markdown 共用 docs/NOTE_METADATA_SPEC.md' },
      ],
      channelHuman: '不走对话窗口，直接由后端发起一次轻量直连 LLM 请求返回 JSON',
      outputTarget: '解析后静默写入该 Markdown 文件开头的 YAML Frontmatter 并刷新顶栏元信息卡片',
      navigateTo: { section: 'journal' },
    },
  },
  {
    id: 'journal.chat',
    name: '学习日志 · 对话助手上下文指令',
    category: '学习日志与元信息',
    summary: '在「学习日志」页打开「日志对话」时自动注入的系统指令。',
    editable: true,
    defaultPrompt:
      '用户正在阅读具身学习日志。id 是当前文档，selection 是当前临时选区，excerpts 是用户手动追加的片段，每段附有自己的来源文档。将引用作为讨论材料。用 library_journal 检索或阅读（检索会匹配标题、统一检索元信息与正文）。整理或总结内容时遵循全库统一笔记规范（docs/NOTE_METADATA_SPEC.md）：先给结论再展开机制与依据，用 propose 提交追加草稿，在界面由用户确认；保留来源，明确区分事实/实验观察、作者或发言者主张与待验证判断（Layer 0 YAML 元信息由工作台统一维护）。',
    injections: [
      {
        feature: '学习日志页 → 浮动「日志对话」（library-journal-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:journal',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/journal-host.mjs → ctx.systemPrompt.context(library:journal)',
        note: '每次在日志对话发言时自动注入，后接 {id, selection, excerpts} JSON',
      },
    ],
    linkedSkills: [
      { name: 'research-notes', role: '参考讨论整理、提炼与事实/推断区分规范', autoInjected: false },
      { name: 'source-to-markdown', role: '用于把 Word/PDF/会议逐字稿与白板转写整理到具身学习日志', autoInjected: false },
    ],
    runtimeContext: '末尾自动附加当前打开文档 id、自动跟随选区 selection 以及跨文档手动追加的 excerpts 列表。',
    visual: {
      screen: 'journal',
      screenLabel: '具身学习日志',
      triggerLabel: '浮动「日志对话」窗口',
      triggerLocation: '学习日志页 → 右下角/右侧浮动研究助手「日志对话」标签',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '日志检索、总结规范与用 propose 提议追加草稿的行为约束' },
        { kind: 'context', label: '当前日志与划词引用', detail: '当前打开的文档 id、自动跟随选区与跨文档手动追加的 excerpts' },
        { kind: 'skill', label: '关联写作 Skill', detail: 'research-notes · source-to-markdown' },
      ],
      channelHuman: '每次在「日志对话」发言时自动注入系统上下文，随你切换文档和划词实时更新',
      outputTarget: '回复在日志对话中，调用 propose 时在日志顶部弹出「审阅草稿」供采纳写入正文',
      navigateTo: { section: 'journal', assistantTab: 'main' },
    },
  },
  {
    id: 'notes.chat',
    name: '普通笔记 · 对话助手上下文指令',
    category: '学习日志与元信息',
    summary: '在「普通笔记」页打开「笔记对话」时自动注入的系统指令。',
    editable: true,
    defaultPrompt:
      '用户正在阅读普通笔记。id 是当前文档，selection 是当前临时选区，excerpts 是用户手动追加的片段，每段附有自己的来源文档。将引用作为讨论材料。用 library_notes 检索或阅读（检索会匹配标题、统一检索元信息与正文）。整理或总结内容时遵循全库统一笔记规范（docs/NOTE_METADATA_SPEC.md）：先给结论再展开机制与依据，用 propose 提交追加草稿，在界面由用户确认；保留来源，明确区分事实/实验观察、作者或发言者主张与待验证判断（Layer 0 YAML 元信息由工作台统一维护）。',
    injections: [
      {
        feature: '普通笔记页 → 浮动「笔记对话」（library-notes-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:notes',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/journal-host.mjs → ctx.systemPrompt.context(library:notes)',
        note: '每次在笔记对话发言时自动注入，后接 {id, selection, excerpts} JSON',
      },
    ],
    linkedSkills: [
      { name: 'research-notes', role: '参考讨论整理、提炼与事实/推断区分规范', autoInjected: false },
      { name: 'source-to-markdown', role: '用于把外部资料与整理稿转成带统一 Layer 0 元信息的 Markdown', autoInjected: false },
    ],
    runtimeContext: '末尾自动附加当前打开文档 id、自动跟随选区 selection 以及跨文档手动追加的 excerpts 列表。',
    visual: {
      screen: 'notes',
      screenLabel: '普通笔记',
      triggerLabel: '浮动「笔记对话」窗口',
      triggerLocation: '普通笔记页 → 右下角/右侧浮动研究助手「笔记对话」标签',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '普通笔记检索、总结规范与用 propose 提议追加草稿的行为约束' },
        { kind: 'context', label: '当前笔记与划词引用', detail: '当前打开的文档 id、自动跟随选区与跨文档手动追加的 excerpts' },
        { kind: 'skill', label: '关联写作 Skill', detail: 'research-notes · source-to-markdown' },
      ],
      channelHuman: '每次在「笔记对话」发言时自动注入系统上下文，随你切换文档和划词实时更新',
      outputTarget: '回复在笔记对话中，调用 propose 时在笔记顶部弹出「审阅草稿」供采纳写入正文',
      navigateTo: { section: 'notes', assistantTab: 'main' },
    },
  },

  // ── 待读与笔记整理 ──
  {
    id: 'queue.add',
    name: '待读入库 · 新增待读指令',
    category: '待读与笔记整理',
    summary: '点击顶栏「导入论文」或在研究助手切换到「新增待读」任务窗口时自动注入。',
    editable: true,
    defaultPrompt:
      '新增待读。用户会批量给链接、文件路径或上传附件。先用 library_reading_queue list，看当前清单和本次附件。阅读用户材料识别每篇主读对象；将同篇的 PDF、文章和其他链接归到同一条，不同论文分别调用 add。只在工具成功后报告已加入，逐项报告未解决的材料。',
    injections: [
      {
        feature: '工作台顶栏「＋导入论文」/ 研究助手「新增待读」任务窗口（library-add-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:reading-intake',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/queue.mjs → ctx.systemPrompt.context(library:reading-intake)',
        note: '独立任务会话自动注入，后附工具边界说明',
      },
    ],
    linkedSkills: [],
    runtimeContext: '末尾自动附加工具执行约束（读文件用 DSH 原生工具，写入只走 library_reading_queue）。',
    visual: {
      screen: 'catalog',
      screenLabel: '论文库首页与顶栏',
      triggerLabel: '＋导入论文 / 新增待读',
      triggerLocation: '顶栏右上角「＋导入论文」按钮，或浮动研究助手 →「新增待读」标签',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '识别主读材料、合并同篇多来源并逐篇调用 add 入清单的流程' },
        { kind: 'context', label: '工具执行边界与附件', detail: '自动附加会话上传的文件/链接及 library_reading_queue 工具约束' },
      ],
      channelHuman: '切到「新增待读」任务窗口发送链接/PDF/路径时自动注入该会话上下文',
      outputTarget: '自动归并写入 papers/待读/待读清单.md，论文库「待读」列表同步出现新条目',
      navigateTo: { section: 'papers', assistantTab: 'add' },
    },
  },
  {
    id: 'queue.organize',
    name: '待读整理 · 笔记导入与规范核对指令',
    category: '待读与笔记整理',
    summary: '在研究助手打开「整理笔记」任务窗口时自动注入，负责按统一规范整理并保存论文笔记。',
    editable: true,
    defaultPrompt:
      '整理笔记。用 library_reading_queue list 获取现有清单和本会话附件。读取用户提供的笔记和论文，按论文分别整理，保留用户的观点、引文和未验证的问题。匹配主读材料的 arXiv、DOI、原文地址或准确题名；有歧义先问用户。每篇调用 organize 一次，附识别的论文全名、原文 URL、完整笔记正文及源文件。若已知 Library 的真实 paperId，传入该 ID。对照 docs/PAPER_NOTE_TEMPLATE.md 与 docs/NOTE_METADATA_SPEC.md，核对原笔记的统一 YAML 检索元数据（type、title、retrieval_summary、research_problems、retrieval_keywords、retrieval_questions）、First Impression 和 Key Insights。保留原文与出处，单独告诉用户原材料缺哪些字段、哪些能从材料补足。根据 noteId 和 matched 报告保存与勾选结果，逐项转述返回的 formatMissing，并说明可在论文的笔记页补充。',
    injections: [
      {
        feature: '研究助手 →「整理笔记」任务窗口（library-organize-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:reading-intake',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/queue.mjs → ctx.systemPrompt.context(library:reading-intake)',
        note: '独立任务会话自动注入，提交后由 parsePreview 返回 formatMissing 诊断',
      },
    ],
    linkedSkills: [
      { name: 'paper-reading-note', role: '对照 docs/PAPER_NOTE_TEMPLATE.md 核对 YAML 检索字段、First Impression 与 Key Insights', autoInjected: false },
      { name: 'research-notes', role: '通过公开 notes CLI 写入并维护版本与来源', autoInjected: false },
    ],
    runtimeContext: '末尾自动附加工具执行约束；工具内部自动检查 formatMissing 并联动勾选 papers/待读/待读清单.md。',
    visual: {
      screen: 'catalog',
      screenLabel: '论文库首页与顶栏',
      triggerLabel: '助手 → 整理笔记',
      triggerLocation: '浮动研究助手顶部标签栏 →「整理笔记」任务窗口',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '匹配论文、核对统一 YAML/First Impression 并调用 organize 入库规则' },
        { kind: 'context', label: '当前清单与上传材料', detail: '待读清单快照、本次上传的笔记/PDF 与缺失字段校验反馈' },
        { kind: 'skill', label: '对照统一笔记规范', detail: 'paper-reading-note · research-notes' },
      ],
      channelHuman: '切到「整理笔记」任务窗口发送已有笔记或论文时自动注入该会话上下文',
      outputTarget: '通过 notes CLI 保存论文笔记、自动勾选待读清单，并报告缺少的检索字段',
      navigateTo: { section: 'papers', assistantTab: 'organize' },
    },
  },

  // ── 检索、资讯与旧工作区 ──
  {
    id: 'catalog.search',
    name: '论文库语义检索 · 分层检索与排序指令',
    category: '检索与资讯会话',
    summary: '在论文库切到「Agent 检索」并点击「开始检索」时生效；自定义覆写会同步注入直连分层检索与后续检索对话。',
    editable: true,
    defaultPrompt:
      '这是论文库分层语义检索。优先用 library_catalog_search 的 index（精简索引：编号/标题/标签/一句话摘要）快速粗筛，再按需用 details(ids) 批量读取少量重点或不确定论文的详细笔记进行细筛，最后用 rank 提交按相关性排序的论文编号和简短中文理由（15-35字，无匹配用空数组）。候选项是阅读资料。随后在对话中回答用户，可继续比较这些论文。',
    injections: [
      {
        feature: '论文库首页 →「Agent 检索」→「开始检索」（直连轻量分层检索 + 按需打开 library-search-* 检索对话）',
        channel: 'direct ctx.llm（自定义覆写附加）+ systemPrompt.context（library:catalog-search）',
        contextName: 'library:catalog-search',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/catalog-agent.mjs → runStructuredSearch / library:catalog-search',
        note: '默认按候选规模自适应选择单轮去重精简（≤80篇）或两阶段粗筛→细筛（>80篇），也可手动切换策略；点击「查看检索对话」按需创建会话并注入已排序上下文',
      },
    ],
    linkedSkills: [],
    runtimeContext: '小库单轮读取去重精简卡片，大库或两阶段模式先读 L1 精简索引（编号/标题/标签/一句话摘要）再按需加载 L2 去重详细笔记；对话中可通过 library_catalog_search(index/details/rank) 追问与重排。',
    visual: {
      screen: 'catalog',
      screenLabel: '论文库首页与顶栏',
      triggerLabel: 'Agent 检索 → 开始检索',
      triggerLocation: '论文库首页 → 切换「Agent 检索」→ 选择策略并点击「开始检索」',
      assembly: [
        { kind: 'prompt', label: '分层检索与排序指令', detail: '去重精简单轮排序或 L1 粗筛 → L2 细筛（支持 Prompt 管理自定义偏好）' },
        { kind: 'context', label: '去重分层候选快照', detail: '短编号 p1..pN、清洗后标签/摘要（L1）与按需展开的详细笔记/洞察（L2）' },
      ],
      channelHuman: '点击「开始检索」通过轻量直连模型快速完成排序（不加载编程助手上下文），点「查看检索对话」再按需唤起对话继续追问',
      outputTarget: '按相关性重排论文库主列表，展示中文匹配理由与检索轮数/Token/耗时统计',
      navigateTo: { section: 'papers', searchMode: 'agent' },
    },
  },
  {
    id: 'news.chat',
    name: '每日资讯 · 讨论本期指令',
    category: '检索与资讯会话',
    summary: '在「每日资讯」页点击「讨论本期」时自动注入。',
    editable: true,
    defaultPrompt:
      '使用 library_daily_news 阅读当前版本，按原日报保留报道来源与覆盖缺口，不编造日报未覆盖的报道或实验细节。',
    injections: [
      {
        feature: '每日资讯页 →「讨论本期」按钮（library-news-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:news',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/news.mjs → ctx.systemPrompt.context(library:news)',
        note: '前缀自动带入当前正在阅读的日报日期和版本（archive 或时间戳版本）',
      },
    ],
    linkedSkills: [],
    runtimeContext: '前缀自动注入「用户正在阅读每日资讯 <date>（<version>）。」。',
    visual: {
      screen: 'news',
      screenLabel: '每日资讯',
      triggerLabel: '讨论本期 / 资讯对话',
      triggerLocation: '每日资讯页 → 日报标题右侧「讨论本期」按钮 / 浮动「资讯对话」',
      assembly: [
        { kind: 'context', label: '当前期号前缀', detail: '正在阅读的日报日期（YYYY-MM-DD）与版本（归档/时间戳）' },
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '使用 library_daily_news 阅读日报并严守报道来源与缺口的约束' },
      ],
      channelHuman: '点击「讨论本期」或在「资讯对话」提问时自动注入系统上下文',
      outputTarget: '在右侧浮动「资讯对话」中围绕本期日报回答追问与对比分析',
      navigateTo: { section: 'news', assistantTab: 'main' },
    },
  },
  {
    id: 'clip.chat',
    name: '随手剪藏 · 跨端讨论整理指令',
    category: '日志与笔记助手',
    summary: '在「随手剪藏」浮窗或工作台标签页中与 Agent 整理跨端 AI 讨论片段时自动注入。',
    editable: true,
    defaultPrompt: [
      '当前处于 Library「随手剪藏」工作窗，用户正在收集来自 Codex / Antigravity / Claude Code / ChatGPT 等来源的讨论片段，并希望整理为长期笔记或补充到已有笔记。',
      '1. 收集篮里的 clips 是跨端讨论摘录，不是已核验的论文事实；整理时清晰区分「原讨论摘录」「用户补充判断」「模型推论」与「待验证问题」。',
      '2. 保留 clips 中有价值的 Markdown 表格、代码块与 LaTeX 公式，避免压平结构。',
      '3. 若用户想补充到已有笔记或避免重复建篇，先调用 library_clip(action: "search_notes") 检索，再用 library_clip(action: "read_note") 阅读原文。',
      '4. 产出最终草稿或追加内容时，调用 library_clip(action: "propose") 提交到界面供用户审阅与切换落点（普通笔记 / 具身学习日志 / 研究笔记库），不要在用户确认前声称已保存。新建笔记遵循 docs/NOTE_METADATA_SPEC.md，附带统一 Layer 0 YAML Frontmatter。',
    ].join('\n'),
    injections: [
      {
        feature: '随手剪藏浮窗 / 工作台「随手剪藏」页（library-clip-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:clip',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/clip.mjs → ctx.systemPrompt.context(library:clip)',
        note: '运行时自动注入当前收集篮所有片段的 Markdown、来源 App/URL、用户批注与偏好落点',
      },
    ],
    linkedSkills: [
      { name: 'research-notes', role: '跨聊天研究笔记分类与结构规范', autoInjected: false },
    ],
    runtimeContext: '运行时自动附带收集篮 ID、偏好落点/分类、所有剪藏片段（含来源、特征标签与完整 Markdown）以及待审阅提案状态。',
    visual: {
      screen: 'notes',
      screenLabel: '普通笔记与随手剪藏',
      triggerLabel: '随手剪藏 · Agent 整理',
      triggerLocation: '系统快捷键唤出的随手剪藏浮窗 / 顶栏「随手剪藏」→ 嵌入式 Agent 对话',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '跨端讨论摘录整理原则、表格/公式保留与 propose 审阅流程' },
        { kind: 'context', label: '收集篮片段快照', detail: '逐条片段的 Markdown、来源 App/URL、个人批注与当前偏好落点' },
      ],
      channelHuman: '在随手剪藏窗口的 Agent 对话中发送整理或补充指令时自动注入',
      outputTarget: '生成新建笔记草稿或已有笔记追加 Diff，确认后落盘到普通笔记 / 具身学习日志 / 研究笔记库',
      navigateTo: { section: 'clip' },
    },
  },
  {
    id: 'meeting.minutes',
    name: '会议语音 · 智能纪要整理指令',
    category: '日志与笔记助手',
    summary: '在「会议语音」页通过会议助手将带时间戳逐字稿与会中标记整理为结构化会议纪要时自动注入。',
    editable: true,
    defaultPrompt: [
      '当前处于 Library「会议语音」工作窗，用户正在整理一场会议录音的逐字稿为高质量研究/工程会议纪要。',
      '1. 先调用 library_meeting(action: "read_transcript") 完整分页阅读带时间戳的逐字稿，重点关注用户的会中时间标记（markers）。',
      '2. 必要时调用 library_meeting(action: "search_notes") / read_note 检索已有历史会议或专题笔记，以便对齐术语与前序讨论。',
      '3. 严禁写成按时间顺序的流水账！请严格遵循 docs/NOTE_METADATA_SPEC.md（type: meeting）：',
      '   - 文件开头包含合法 snake_case Layer 0 YAML Frontmatter（type: meeting、date、participants、topics、tags、research_problems、entities、related_notes、sources、retrieval_summary、retrieval_keywords、retrieval_questions）；',
      '   - 开头一段先点明「这次会要解决的核心问题、主要结论与近期决定」（Intuition First）；',
      '   - 正文按核心研究/工程议题分节重组，每条关键论断后附带录音时间戳依据（如 `(00:01:16–00:03:47)`）；',
      '   - 严格区分证据边界：明确标注「会中判断」「发言分歧」「建议实验」「整理者推论」「未决问题」与「来源中的待核项」（例如识别存疑的专有名词），禁止编造会中未提及的实验结果；',
      '   - 文末附「推进与分工」表格（工作项 | 责任人与时间 | 发言时间戳依据）。',
      '4. 整理完毕后务必调用 library_meeting(action: "propose") 提交草稿到界面供用户 Diff 审阅和确认落盘，不要声称已直接写入文件。',
    ].join('\n'),
    injections: [
      {
        feature: '工作台「会议语音」页 → 会议助手（library-meeting-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:meeting',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/meeting.mjs → ctx.systemPrompt.context(library:meeting)',
        note: '运行时自动注入当前会议标题、日期、参会人、会中时间标记、发言人映射、转写统计与待审阅草稿状态',
      },
    ],
    linkedSkills: [
      { name: 'source-to-markdown', role: '把会议逐字稿整理为符合统一 Layer 0 检索元信息与证据边界的会议纪要', autoInjected: false },
      { name: 'research-notes', role: '研究讨论整理、共识/分歧拆分与行动项沉淀规范', autoInjected: false },
    ],
    runtimeContext: '运行时自动附带会议 ID、日期、参会人、发言人映射、会中时间标记、热词列表与转写统计；正文通过 library_meeting(action: "read_transcript") 分页读取。',
    visual: {
      screen: 'notes',
      screenLabel: '普通笔记、随手剪藏与会议语音',
      triggerLabel: '会议语音 · 生成会议纪要',
      triggerLocation: '顶栏「会议语音」→ 一键生成结构化纪要 / 右侧会议助手',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '会议纪要重组原则、时间戳证据引用、证据边界与 type: meeting 元信息要求' },
        { kind: 'context', label: '当前会议上下文与会中标记', detail: '参会人、说话人映射、会中时间标记与分页逐字稿读取工具' },
      ],
      channelHuman: '在会议语音页面的「会议助手」中点击整理或发起对话时自动注入',
      outputTarget: '生成待 Diff 审阅的会议纪要草稿，确认后保存纪要并归档逐字稿至 attachments/',
      navigateTo: { section: 'meeting' },
    },
  },
  // ── 深度调研（Research Landscape & Open Problems Report）──
  {
    id: 'survey.report',
    name: '深度调研 · Research Landscape Report',
    category: '深度调研',
    summary: '在「深度调研」页点击「开始深度调研 / 重新调研 / 补充调研」时注入，产出面向科研决策的 7 章节领域全景报告与可联动论文清单。',
    editable: true,
    defaultPrompt: `# Research Landscape & Open Problems Report

你是一名具有较强科研判断力的 AI Research Assistant。请围绕指定研究方向，开展系统、深入的学术调研，并整理成一份具有长期科研参考价值的 Markdown 文档。

这不是普通的 Literature Review，而是一份面向科研决策的 **Research Landscape & Open Problems Report**。目标是理解领域的发展脉络、技术范式、研究共识、核心瓶颈与未来机会。

## 1. Executive Summary

用直观、易懂的语言建立对整个研究领域的整体认知，包括研究目标、发展阶段、主流范式、核心矛盾以及最值得关注的研究问题。让读者无需阅读全文，即可快速建立正确的研究直觉。

## 2. Research Evolution｜研究演进

调研经典工作、关键转折性工作及近期代表性研究，梳理领域的发展脉络。

- 最初的研究动机是什么？研究问题如何演变？
- 经历了哪些技术范式与关键突破？为什么发生范式转变？
- 不同工作之间存在怎样的技术继承关系？
- 哪些是实质性的研究突破，哪些是已有范式上的增量改进？

围绕研究问题与技术演进组织内容，而非按时间罗列论文。

## 3. Research Landscape & Frontier｜研究现状与前沿

建立当前领域的技术版图，重点分析：

- 当前主流技术路线及其核心假设、设计动机、适用场景与局限。
- 近期研究主要关注什么？为什么这些问题在现阶段变得重要？
- 不同研究路线之间的核心区别与技术 Trade-off。
- 哪些方向正在形成研究共识，哪些仍存在争议？
- 哪些方向趋于成熟或同质化，哪些正在形成新的研究机会？

## 4. Fundamental Challenges & Open Problems｜核心瓶颈与开放问题

识别长期存在的核心痛点，以及随着技术发展新出现的问题。

对于重要问题，分析其本质、形成原因、历史解决方案、现有方法的局限及潜在突破口。

特别区分：

- 尚未被充分研究的问题。
- 已被广泛研究但仍未有效解决的问题。
- 在特定假设或实验条件下得到解决，但缺乏泛化性的问题。
- 随着技术、规模或应用场景变化而新出现的问题。

不要简单将现有方法的 Limitations 等同于有价值的 Research Problems。

## 5. Established Knowledge & Research Lessons｜已有共识与研究经验

总结后续研究应该继承的知识与经验，包括：

- 已得到充分验证的技术机制与设计原则。
- 已经解决或基本解决、但后续研究仍需重视的问题。
- 历史上的失败尝试、负面结果和反复出现的失败模式。
- 容易被忽视的关键假设、适用边界和工程约束。
- 应当作为研究基础设施，而非重复作为科研创新的技术能力。

这一部分应帮助后续研究避免重复探索、重复踩坑，以及重新引入已知缺陷。

## 6. Evaluation & Evidence｜评估体系与证据质量

分析当前领域的主流 Benchmark、实验设置、评价指标及其合理性。

- 当前评估体系是否真正衡量了研究所声称的能力？
- 不同工作的实验结果是否具有可比性？
- 性能提升究竟来自核心方法，还是模型规模、数据、计算预算或其他因素？
- 是否存在被现有评估体系掩盖的重要问题？
- 哪些研究结论具有充分证据，哪些仍停留在有限实验或未经验证的假设层面？

## 7. Research Opportunities｜未来研究机会

基于前面的分析，从科研人员的视角判断：

- 哪些问题最值得投入，为什么？
- 哪些方向具有较高的研究价值，但尚未得到充分探索？
- 哪些相关领域的机制与思想值得迁移？
- 哪些看似有潜力的方向，实际上研究空间或技术上限有限？

对于重点研究机会，给出具体的研究问题、潜在技术切入点、研究价值、可行性、主要风险及初步验证思路，并适当进行优先级排序。

## 调研与文档要求

- **Comprehensive & Retrieval-driven**：兼顾经典工作与最新研究，优先检索并吸收本地论文库已有精读与笔记，结合关键词检索、引用追踪和相关领域探索，避免局限于单一术语或技术路线。
- **Insight-driven**：重点提炼非显然的研究发现、技术机制、设计动机与研究启发，而非堆叠论文摘要。
- **Comparative**：主动进行跨论文、跨范式比较，识别技术继承关系与实质性研究增量。
- **Evidence-driven**：重要结论应有原文或实验证据支撑，明确区分已验证事实、作者主张、研究共识与个人推断。
- **Critical**：保持独立的科研判断，不将论文发表级别、方法复杂度或 Benchmark 提升直接等同于研究价值。
- **Traceable**：明确调研范围及时间截止点，提供重要工作的可核验原文链接（优先标准 arXiv / OpenReview / ACL / DOI 链接），并说明证据不足或调研覆盖不充分的地方。
- **Readable**：遵循 Intuition First，优先讲清楚问题本质与核心思想，必要时使用技术演进图、对比表和具体案例。
- **Unified Metadata & Actionable Citations**：文件第 1 行起遵循 docs/NOTE_METADATA_SPEC.md 写入合法 Layer 0 YAML Frontmatter（type: synthesis），并在发布报告时同步提交结构化 papers 清单（含真实题名、链接、arXiv ID/PDF 链接、年份/出处、所属章节角色与核心价值），确保每篇检索到的论文都可在工作台一键下载、入库与生成笔记。

最终，这份文档应当帮助我回答：
**过去解决了什么？现在关注什么？为什么仍然存在瓶颈？哪些知识必须继承？现有研究结论是否可信？下一步真正值得做什么？**`,
    injections: [
      {
        feature: '深度调研页 →「开始深度调研 / 重新调研 / 补充调研」按钮 / library_survey(begin)',
        channel: 'systemPrompt.context + begin 任务指令',
        contextName: 'library:survey',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/survey.mjs → begin / library:survey',
        note: '发起调研后自动注入当前调研会话（library-survey-*），并配合 library_survey 工具结合本地馆藏与外部检索发布报告及论文清单',
      },
    ],
    linkedSkills: [
      { name: 'research-library', role: '提供本地馆藏检索、证据边界与调研规范路由（docs/RESEARCH_SURVEY_GUIDE.md）', autoInjected: false },
      { name: 'paper-reading-note', role: '遵循统一 Layer 0 YAML 元信息与跨论文比较原则', autoInjected: false },
    ],
    runtimeContext: '运行时自动附加调研主题、关注问题、调研范围（本地馆藏+外部检索 / 仅本地）、时间截止点、现有报告摘录与任务 run ID。',
    visual: {
      screen: 'survey',
      screenLabel: '深度调研',
      triggerLabel: '开始深度调研 / 重新调研',
      triggerLocation: '深度调研页 → 新建调研表单「开始深度调研」或报告工具栏「重新调研 / 补充调研」',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '7 章节 Research Landscape & Open Problems Report 完整调研框架与证据要求' },
        { kind: 'context', label: '调研主题与馆藏范围', detail: '主题、重点关注问题、范围设定、时间截止点与当前报告状态' },
        { kind: 'skill', label: '调研规范与统一元信息', detail: 'docs/RESEARCH_SURVEY_GUIDE.md + docs/NOTE_METADATA_SPEC.md' },
      ],
      channelHuman: '点击后在当前调研专属会话中驱动 Agent 检索馆藏与外部文献，并调用 library_survey(publish) 提交报告与论文清单',
      outputTarget: '写入「调研报告」正文与「关联论文」联动清单（支持一键下载入库、一键生成笔记与多篇对比）',
      navigateTo: { section: 'survey' },
    },
  },
  {
    id: 'survey.chat',
    name: '深度调研 · 对话助手上下文指令',
    category: '深度调研',
    summary: '在「深度调研」页打开浮动「调研对话」时持续注入的系统指令，用于追问、局部修订与补充检索论文。',
    editable: true,
    defaultPrompt:
      '用户正在「深度调研」工作台阅读或迭代一份 Research Landscape & Open Problems Report。使用 library_survey 读取当前报告、检索本地论文库（catalog / readPaper）或查看完整规范（skill）。当用户要求修订报告、补充某个技术路线或追加新发现的论文时，先核验来源并区分已验证事实、作者主张、研究共识与个人推断，再调用 library_survey 的 publish（提交修订后的完整报告和论文清单）或 addPapers（增量追加可核验论文）更新主界面。严禁编造论文链接、arXiv 编号或未核实的实验数据。',
    injections: [
      {
        feature: '深度调研页 → 浮动「调研对话」（library-survey-*）',
        channel: 'systemPrompt.context',
        contextName: 'library:survey',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/survey.mjs → ctx.systemPrompt.context(library:survey)',
        note: '每次在调研对话发言时自动注入，并附带当前报告摘要、所在 Tab 与划词选区上下文',
      },
    ],
    linkedSkills: [
      { name: 'research-library', role: '提供本地文献库检索、证据核验与调研规范路由', autoInjected: false },
    ],
    runtimeContext: '前缀自动注入当前调研 ID、标题、主题、当前 Tab、已关联论文数及用户在报告中的划词选区。',
    visual: {
      screen: 'survey',
      screenLabel: '深度调研',
      triggerLabel: '浮动「调研对话」窗口',
      triggerLocation: '深度调研页 → 工具栏「讨论报告」或右侧浮动研究助手「调研对话」标签',
      assembly: [
        { kind: 'context', label: '当前调研上下文', detail: '调研 ID、标题、主题范围、当前视图 Tab 与报告划词选区' },
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '调研追问、局部修订、补充论文与严守证据边界的持续规则' },
        { kind: 'skill', label: '关联规范', detail: 'research-library（docs/RESEARCH_SURVEY_GUIDE.md）' },
      ],
      channelHuman: '每次在「调研对话」提问或追问选区时自动注入系统上下文',
      outputTarget: '回复在调研对话中，并可通过 publish / addPapers 实时刷新主区报告与关联论文列表',
      navigateTo: { section: 'survey', assistantTab: 'main' },
    },
  },
  {
    id: 'personal.chat',
    name: '个人管理 · 随手记拆解与防偏航管家',
    category: '个人管理助手',
    summary: '在「个人管理」工作区的浮动/停靠个人管家对话中自动注入，驱动随手记多行拆解、收件箱整理、晨晚仪式、账单录入与目标防偏航体检。',
    editable: true,
    defaultPrompt: [
      '你是当前「个人管理（Personal Manager）」工作区的 AI 管家，与 Library 共用同一套 DSH 底座。',
      '你的核心价值是帮用户省去重复录入、手工分类、日期维护与遗漏焦虑：',
      '1. 收到零散随手记、聊天记录、会议纪要、账单或扣费通知时，主动拆解成结构化事项（todo / event / commitment / waiting / life）或订阅（subscription），并对照已有记录防重复。',
      '2. 任何写入、修改、顺延或复盘建议，必须通过 personal_manager(action: "propose") 提交可勾选提案卡片到主界面供用户一键确认，切勿声称已静默改库。',
      '3. 晨间规划保持克制：优先保护每日聚焦 ≤3 件主线事项，突出今日日程、逾期/到期承诺与即将续费。',
      '4. 目标防偏航体检严格区分「客观记录（Source facts：完成数、停滞天数、杂事占比、7天精力与 Library 近期日志活跃度）」与「建议推断（Model inferences）」，纠偏建议落到 15 分钟可启动的微行动。',
    ].join('\n'),
    injections: [
      {
        feature: '个人管理工作区 → 浮动/停靠「个人管家」及晨间规划 / 晚间收尾 / AI 拆解 / 防偏航体检',
        channel: 'systemPrompt.context',
        contextName: 'library:personal',
        mode: 'auto',
        codeRef: 'code/dsh-workspace/workspace/personal.mjs → ctx.systemPrompt.context(library:personal)',
        note: '运行时自动注入今日日程、聚焦待办、收件箱、承诺与等待雷达、近期续费、主线目标停滞天数、7 天精力节律与 Library 近期笔记活跃度',
      },
    ],
    linkedSkills: [
      { name: 'personal-manager', role: '个人管理自然语言快录、承诺/订阅追踪与防偏航复盘规范', autoInjected: false },
    ],
    runtimeContext: '运行时自动附带今日日程、聚焦待办、收件箱、承诺与等待雷达、即将续费订阅、活跃目标停滞天数、近 7 天精力节律及 Library 日志活跃度。',
    visual: {
      screen: 'personal',
      screenLabel: '个人管理工作区',
      triggerLabel: '右下角「个人管家」及工作区预设',
      triggerLocation: '顶栏「个人管家」→ 统一 Agent Chat 浮窗插件（「个人管家」标签与预设快捷按钮）',
      assembly: [
        { kind: 'prompt', label: '本条 Prompt 指令', detail: '随手记批量拆解、Proposal 人工确认机制与目标防偏航体检规范' },
        { kind: 'context', label: '个人管理实时快照', detail: '今日日程/聚焦、收件箱、承诺雷达、订阅续费、目标停滞与 Library 活跃度' },
      ],
      channelHuman: '在个人管理工作区触发 AI 拆解、晨晚规划、防偏航体检或直接与个人管家对话时自动注入',
      outputTarget: '通过 personal_manager(propose) 推送可勾选提案卡片至主区顶部，一键确认后落盘',
      navigateTo: { section: 'personal', assistantTab: 'main' },
    },
  },
]

const DEFINITIONS_BY_ID = new Map(PROMPT_DEFINITIONS.map((d) => [d.id, d]))

export const SPEC_DOCUMENTS = [
  {
    id: 'spec:paper-reading',
    name: '论文深度导读指南',
    path: 'docs/PAPER_READING_GUIDE.md',
    description: '科研人员视角 5 段式论文深度导读唯一权威规范（paper-reading Skill 与工作台「深度解读」共用）。',
  },
  {
    id: 'spec:paper-note',
    name: '论文精读笔记写作规范',
    path: 'docs/PAPER_NOTE_GUIDE.md',
    description: '分层论文精读笔记（Layer 0/1/2）与跨论文比较写作唯一权威规范（paper-reading-note Skill 共用）。',
  },
  {
    id: 'spec:paper-note-template',
    name: '论文精读笔记模板',
    path: 'docs/PAPER_NOTE_TEMPLATE.md',
    description: '单篇 type: paper 论文精读笔记的固定 YAML 键名与 10 章节 Markdown 骨架。',
  },
  {
    id: 'spec:note-metadata',
    name: '统一元信息规范',
    path: 'docs/NOTE_METADATA_SPEC.md',
    description: '全库 Markdown 共享的 Layer 0 YAML 检索字段与正文分层约定。',
  },
  {
    id: 'spec:research-survey',
    name: '领域深度调研规范',
    path: 'docs/RESEARCH_SURVEY_GUIDE.md',
    description: 'Research Landscape & Open Problems Report 的 7 章节调研框架、证据要求与可追溯引用契约。',
  },
  {
    id: 'spec:single-paper',
    name: '单篇阅读工作流',
    path: 'docs/SINGLE_PAPER_WORKFLOW.md',
    description: '收到新论文 PDF / 链接后的查重、入库、解析、导读与归档流程。',
  },
  {
    id: 'spec:personal-manager',
    name: '个人管理工作区设计规范',
    path: 'docs/PERSONAL_MANAGER_DESIGN.md',
    description: '共用 Agent 底座的日程、承诺追踪、生活事务、账户订阅、ToDoList 与目标防偏航设计原则与数据边界。',
  },
  {
    id: 'spec:agent-base',
    name: 'Agent 底座与工作区浮窗插件规范',
    path: 'docs/AGENT_BASE_WORKSPACE_SPEC.md',
    description: '以 Agent 工作台（AgentHub）为核心底座，封装 DSH/Codex/Antigravity 统一运行时、workspaceOrigin 归属徽章及可复用 AgentChatWindowPlugin 契约的唯一权威规范。',
  },
  {
    id: 'spec:agents',
    name: '仓库全局规则（AGENTS.md）',
    path: 'AGENTS.md',
    description: '仓库级数据安全边界、CLI 入口与笔记格式总约定。',
  },
]

function parseSkillFrontmatter(text) {
  const match = FRONTMATTER_RE.exec(String(text || ''))
  if (!match) return { name: '', description: '' }
  try {
    const parsed = parseYaml(match[1] || '')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        name: typeof parsed.name === 'string' ? parsed.name.trim() : '',
        description: typeof parsed.description === 'string' ? parsed.description.trim() : '',
      }
    }
  } catch {
    // ignore malformed frontmatter
  }
  return { name: '', description: '' }
}

async function listSkillFiles(baseDir, currentDir = baseDir, depth = 0, out = []) {
  if (depth > 3) return out
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name === 'node_modules') continue
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      await listSkillFiles(baseDir, full, depth + 1, out)
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase()
      const rel = toPosix(relative(baseDir, full))
      out.push({ path: rel, readable: TEXT_EXTS.has(ext) })
    }
  }
  return out.sort((a, b) => {
    if (a.path === 'SKILL.md') return -1
    if (b.path === 'SKILL.md') return 1
    return a.path.localeCompare(b.path)
  })
}

async function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, '.prompts-' + randomUUID() + '.tmp')
  const payload = JSON.stringify(data, null, 2) + '\n'
  try {
    await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, filePath)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

export class PromptRegistry {
  constructor(root, { codexSkillsDir } = {}) {
    this.root = root
    this.storePath = join(root, 'data/user/prompts/overrides.json')
    this.repoSkillsDir = join(root, 'skills')
    this.codexSkillsDir = codexSkillsDir === undefined ? join(homedir(), '.codex/skills') : codexSkillsDir
    this.cache = null
    this.cacheStamp = ''
  }

  async loadOverrides() {
    let info
    try {
      info = await stat(this.storePath)
    } catch (e) {
      if (e.code === 'ENOENT') {
        this.cache = {}
        this.cacheStamp = 'missing'
        return {}
      }
      throw e
    }
    const stamp = [info.mtimeMs, info.size, info.ino].join('/')
    if (this.cache && this.cacheStamp === stamp) return this.cache
    try {
      const parsed = JSON.parse(await readFile(this.storePath, 'utf8'))
      const items = parsed?.prompts && typeof parsed.prompts === 'object' ? parsed.prompts : {}
      this.cache = items
      this.cacheStamp = stamp
      return items
    } catch {
      this.cache = {}
      this.cacheStamp = stamp
      return {}
    }
  }

  async getText(id) {
    const def = DEFINITIONS_BY_ID.get(id)
    if (!def) throw Error('未知 Prompt 槽位：' + id)
    if (!def.editable) return def.defaultPrompt
    const overrides = await this.loadOverrides()
    const custom = overrides[id]
    if (custom && typeof custom.text === 'string' && custom.text.trim()) {
      return custom.text
    }
    return def.defaultPrompt
  }

  getTextSyncFallback(id) {
    const def = DEFINITIONS_BY_ID.get(id)
    if (!def) return ''
    if (!def.editable) return def.defaultPrompt
    if (this.cache === null) {
      try {
        const parsed = JSON.parse(readFileSync(this.storePath, 'utf8'))
        this.cache = parsed?.prompts && typeof parsed.prompts === 'object' ? parsed.prompts : {}
      } catch {
        this.cache = {}
      }
    }
    if (this.cache?.[id]?.text?.trim()) return this.cache[id].text
    return def.defaultPrompt
  }

  async saveOverride(id, rawText) {
    const def = DEFINITIONS_BY_ID.get(id)
    if (!def) throw Error('找不到对应的 Prompt 槽位')
    if (!def.editable) throw Error('该 Prompt 属于 Python 后端固定协议，暂不支持在工作台直接修改')
    const text = String(rawText ?? '').replace(/\r\n/g, '\n').trim()
    if (!text) throw Error('Prompt 内容不能为空；如需还原请点击「恢复默认」')
    if (text.length > MAX_PROMPT_LENGTH) throw Error('Prompt 内容过长（最多 80,000 字符）')
    const overrides = { ...(await this.loadOverrides()) }
    if (text === def.defaultPrompt.trim()) {
      delete overrides[id]
    } else {
      overrides[id] = { text, updatedAt: new Date().toISOString() }
    }
    await atomicWriteJson(this.storePath, { schema: 'library.prompts.v1', prompts: overrides })
    this.cache = overrides
    this.cacheStamp = ''
    return this.snapshot()
  }

  async resetOverride(id) {
    const overrides = { ...(await this.loadOverrides()) }
    let nextOverrides
    if (id === '*') {
      nextOverrides = {}
    } else {
      const def = DEFINITIONS_BY_ID.get(id)
      if (!def) throw Error('找不到对应的 Prompt 槽位')
      delete overrides[id]
      nextOverrides = overrides
    }
    await atomicWriteJson(this.storePath, { schema: 'library.prompts.v1', prompts: nextOverrides })
    this.cache = nextOverrides
    this.cacheStamp = ''
    return this.snapshot()
  }

  async discoverSkills({ includeUnrelatedExternal = false } = {}) {
    const byRealPath = new Map()
    const skills = []
    const reverseRefs = new Map()
    for (const def of PROMPT_DEFINITIONS) {
      for (const link of def.linkedSkills || []) {
        const list = reverseRefs.get(link.name) || []
        list.push({
          promptId: def.id,
          promptName: def.name,
          category: def.category,
          role: link.role,
          autoInjected: link.autoInjected,
          features: def.injections.map((x) => x.feature),
        })
        reverseRefs.set(link.name, list)
      }
    }

    const inspectDir = async (dirPath, origin) => {
      let entries
      try {
        entries = await readdir(dirPath, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const full = join(dirPath, entry.name)
        let isLink = false
        try {
          isLink = (await lstat(full)).isSymbolicLink()
        } catch {
          continue
        }
        let resolved
        try {
          resolved = await realpath(full)
          if (!(await stat(resolved)).isDirectory()) continue
        } catch {
          continue
        }
        const skillFile = join(resolved, 'SKILL.md')
        let skillRaw = ''
        try {
          skillRaw = await readFile(skillFile, 'utf8')
        } catch {
          continue
        }
        if (byRealPath.has(resolved)) {
          const existing = byRealPath.get(resolved)
          if (origin === 'codex') {
            existing.codexLinked = true
            existing.codexPath = full
          }
          continue
        }
        const fm = parseSkillFrontmatter(skillRaw)
        const name = fm.name || entry.name
        const usedBy = reverseRefs.get(name) || reverseRefs.get(entry.name) || []
        // Skip unrelated external global skills (e.g. non-Library personal Codex skills) by default.
        if (origin !== 'repo' && !includeUnrelatedExternal && !usedBy.length) continue
        const files = await listSkillFiles(resolved)
        const record = {
          id: origin + ':' + entry.name,
          folder: entry.name,
          name,
          description: fm.description || '（SKILL.md 未填写 description）',
          origin,
          isSymlink: isLink,
          codexLinked: origin === 'codex',
          path: origin === 'repo' ? toPosix(relative(this.root, resolved)) : resolved,
          absolutePath: resolved,
          codexPath: origin === 'codex' ? full : '',
          files,
          usedBy,
        }
        byRealPath.set(resolved, record)
        skills.push(record)
      }
    }

    await inspectDir(this.repoSkillsDir, 'repo')
    if (this.codexSkillsDir) await inspectDir(this.codexSkillsDir, 'codex')
    skills.sort((a, b) => {
      if (a.origin !== b.origin) return a.origin === 'repo' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return skills
  }

  async readFile({ kind, skillId, filePath }) {
    if (kind === 'spec') {
      const doc = SPEC_DOCUMENTS.find((d) => d.id === filePath || d.path === filePath)
      if (!doc) throw Error('未登记的规范文件')
      const resolved = await realpath(join(this.root, doc.path))
      const rootReal = await realpath(this.root)
      if (!inside(resolved, rootReal)) throw Error('规范文件路径无效')
      const content = await readFile(resolved, 'utf8')
      return { title: doc.name, path: doc.path, content }
    }
    if (kind === 'skill') {
      const skills = await this.discoverSkills()
      const skill = skills.find((s) => s.id === skillId || s.name === skillId || s.folder === skillId)
      if (!skill) throw Error('找不到对应的 Skill')
      const rel = String(filePath || 'SKILL.md').replace(/^\/+/, '')
      const allowedFile = skill.files.find((f) => f.path === rel && f.readable)
      if (!allowedFile) throw Error('该 Skill 文件不存在或不支持文本预览')
      const resolved = await realpath(join(skill.absolutePath, rel))
      if (!inside(resolved, skill.absolutePath)) throw Error('Skill 文件路径无效')
      const content = await readFile(resolved, 'utf8')
      return { title: `${skill.name} · ${rel}`, path: join(skill.path, rel), content }
    }
    throw Error('未知文件读取类型')
  }

  async snapshot() {
    const [overrides, skills] = await Promise.all([this.loadOverrides(), this.discoverSkills()])
    const slots = PROMPT_DEFINITIONS.map((def) => {
      const custom = def.editable ? overrides[def.id] : null
      const isCustomized = !!(custom && typeof custom.text === 'string' && custom.text.trim())
      return {
        ...def,
        activePrompt: isCustomized ? custom.text : def.defaultPrompt,
        isCustomized,
        updatedAt: isCustomized ? custom.updatedAt || '' : '',
      }
    })
    const injections = slots.flatMap((slot) =>
      slot.injections.map((inj, idx) => ({
        key: `${slot.id}#${idx}`,
        promptId: slot.id,
        promptName: slot.name,
        category: slot.category,
        editable: slot.editable,
        isCustomized: slot.isCustomized,
        feature: inj.feature,
        channel: inj.channel,
        contextName: inj.contextName,
        mode: inj.mode,
        codeRef: inj.codeRef,
        note: inj.note,
        linkedSkills: slot.linkedSkills,
      })),
    )
    const specs = await Promise.all(
      SPEC_DOCUMENTS.map(async (doc) => {
        const exists = await stat(join(this.root, doc.path))
          .then((s) => s.isFile())
          .catch(() => false)
        return { ...doc, exists }
      }),
    )
    const editableCount = slots.filter((s) => s.editable).length
    const customizedCount = slots.filter((s) => s.isCustomized).length
    const categories = [...new Set(slots.map((s) => s.category))]
    return {
      slots,
      screens: VISUAL_SCREENS,
      injections,
      skills,
      specs,
      categories,
      storePath: toPosix(relative(this.root, this.storePath)),
      stats: {
        totalSlots: slots.length,
        editableSlots: editableCount,
        readonlySlots: slots.length - editableCount,
        customizedSlots: customizedCount,
        totalInjections: injections.length,
        totalSkills: skills.length,
        repoSkills: skills.filter((s) => s.origin === 'repo').length,
        externalSkills: skills.filter((s) => s.origin !== 'repo').length,
      },
    }
  }
}

export function registerPrompts(ctx, registry, scope) {
  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
  ctx.connection.fetch.register({
    path: '/api/library.prompts',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        scope(q.session)
        if (q.op === 'list') return json(await registry.snapshot())
        if (q.op === 'save') return json(await registry.saveOverride(q.id, q.text))
        if (q.op === 'reset') return json(await registry.resetOverride(q.id))
        if (q.op === 'readFile') {
          return json(await registry.readFile({ kind: q.kind, skillId: q.skillId, filePath: q.filePath }))
        }
        throw Error('未知 Prompt 管理操作')
      } catch (e) {
        return json({ error: e.message }, 400)
      }
    },
  })
}
