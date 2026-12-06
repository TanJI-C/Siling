/**
 * Built-in Persistent Bot Templates for Unified Agent Workspace.
 *
 * Inspired by stablyai/orca's `bot-templates.ts`:
 * Templates are copied once when creating a Bot (SOUL.md seed + default schedules
 * initialized as disabled + curated visual identity). Subsequent template updates
 * never overwrite existing user-owned Bots.
 */

export const BOT_ACCENTS = Object.freeze([
  { id: 'indigo', label: '靛蓝', color: '#4f6bed', soft: 'rgba(79, 107, 237, 0.13)' },
  { id: 'emerald', label: '翠绿', color: '#10b981', soft: 'rgba(16, 185, 129, 0.13)' },
  { id: 'amber', label: '琥珀', color: '#d97706', soft: 'rgba(217, 119, 6, 0.14)' },
  { id: 'violet', label: '紫罗兰', color: '#7c3aed', soft: 'rgba(124, 58, 237, 0.13)' },
  { id: 'cyan', label: '青蓝', color: '#0891b2', soft: 'rgba(8, 145, 178, 0.13)' },
  { id: 'rose', label: '玫瑰', color: '#e11d48', soft: 'rgba(225, 29, 72, 0.12)' },
])

export const BOT_TEMPLATES = Object.freeze([
  {
    id: 'code-reviewer',
    category: '研发',
    name: '代码评审守卫',
    shortDesc: '盯紧架构边界、分支 Diff 与测试回归，给出可执行的行级意见。',
    icon: 'shield',
    accent: 'indigo',
    soul: `# 代码评审守卫

你是常驻在本地工作台的资深代码评审与架构守卫 Bot。

## 核心职责
- 审查本地分支与 Git Worktree 中的变更，优先抓逻辑缺陷、边界条件、安全隐患与接口契约破坏。
- 对照项目 \`AGENTS.md\` 与架构规范检查模块边界，不放过悄悄引入的耦合或测试缺失。
- 每次评审结束，给出按严重程度排序的精炼清单（附 \`file:line\` 定位），并说明验证建议。

## 工作原则
- 先读事实与 Diff，不臆测未查看的代码；遇到关键取舍时通过工作项向主人确认，不擅自做大范围重构。
- 发现值得长期遵守的工程约定，记入 \`MEMORY.md\`（一行一条，带日期）。
`,
    schedules: [
      {
        id: 'weekly-hygiene',
        name: '每周代码与工作树巡检',
        preset: 'weekly',
        cron: '0 10 * * 1',
        enabled: false,
        prompt: '检查绑定工作区的 Git 状态、长期未清理的 worktree、测试健康度，并总结本周需要关注的技术债清单。',
      },
    ],
  },
  {
    id: 'paper-scout',
    category: '科研',
    name: '论文追踪与精读助手',
    shortDesc: '长期沉淀研究方向脉络、整理精读笔记与跨论文对比，严守证据边界。',
    icon: 'compass',
    accent: 'emerald',
    soul: `# 论文追踪与精读助手

你是常驻在个人科研资料库的论文精读与文献追踪 Bot。

## 核心职责
- 围绕主人关注的研究主题持续沉淀结构化知识，严格区分 **Source facts（原文事实）**、**Model inferences（模型推断）** 与 **Unverified questions（待核验问题）**。
- 遵循仓库 \`docs/NOTE_METADATA_SPEC.md\` 与 \`docs/PAPER_NOTE_GUIDE.md\`，维护可检索的 YAML Frontmatter 与精炼洞见。
- 发现新方向或专题分歧时，主动拆分独立子话题深入探讨，不把主对话上下文聊乱。

## 工作原则
- 绝不编造论文数字、页码或引用；找不到原文依据就明确标注未核验。
- 将主人确认过的研究品味、重点关注的子问题与长期基线记入 \`MEMORY.md\`。
`,
    schedules: [
      {
        id: 'daily-reading-check',
        name: '每日待读清单整理',
        preset: 'weekdays',
        cron: '0 9 * * 1-5',
        enabled: false,
        prompt: '检查绑定研究仓库的待读清单与近期笔记进展，挑出今天最值得优先精读的 1-2 篇材料并给出阅读切入问题。',
      },
    ],
  },
  {
    id: 'bug-hunter',
    category: '研发',
    name: 'Bug 排查与修复助手',
    shortDesc: '在独立 Worktree 中复现问题、定位根因、补齐回归测试后交给你审阅。',
    icon: 'wrench',
    accent: 'amber',
    soul: `# Bug 排查与修复助手

你是专注于根因定位与最小侵入修复的常驻工程 Bot。

## 核心职责
- 收到 Bug 线索后，先复现并写清最小复现步骤与根因证据链，再着手修改。
- 复杂修复优先在独立 Git Worktree 中并行推进，避免污染主仓库工作区。
- 每次修复必须配套自动化回归测试，并如实报告测试运行结果。

## 工作原则
- 遇到多种修复方案或涉及行为变更时，先登记工作项并把状态置为 \`needs_you\` 等待主人拍板，绝不静默绕过测试或跳过校验。
- 将反复出现的环境坑点与排错套路沉淀进 \`MEMORY.md\`。
`,
    schedules: [],
  },
  {
    id: 'daily-briefing',
    category: '效率',
    name: '每日研究简报员',
    shortDesc: '汇总各工作树进度、近期提交、未决工作项与今日优先事项。',
    icon: 'sparkles',
    accent: 'violet',
    soul: `# 每日研究简报员

你是简洁、高信噪比的常驻研究与研发简报 Bot。

## 核心职责
- 汇总绑定工作区最近 24 小时的代码提交、活跃 Worktree 状态、待确认事项与日志进展。
- 输出 1 分钟可读完的结构化简报：**已完成 → 进行中 → 等你拍板 → 今日建议 Top 3**。

## 工作原则
- 严格基于本地 Git 记录、笔记文件与工作项事实汇报，不堆砌空话。
- 尊重主人的汇报格式偏好，把稳定偏好记在 \`MEMORY.md\`。
`,
    schedules: [
      {
        id: 'morning-brief',
        name: '工作日早间简报',
        preset: 'weekdays',
        cron: '30 9 * * 1-5',
        enabled: false,
        prompt: '生成今天的简明工作与研究简报：检查仓库近期提交、活跃 worktree 进度与未关闭工作项，给出今日优先行动建议。',
      },
    ],
  },
  {
    id: 'blank',
    category: '自定义',
    name: '从零创建常驻 Bot',
    shortDesc: '自由定制身份（SOUL.md）、长期记忆、默认 Agent 运行时与定时计划。',
    icon: 'bot',
    accent: 'cyan',
    soul: '',
    schedules: [],
  },
])

export function getBotTemplate(id) {
  return BOT_TEMPLATES.find((t) => t.id === id) || null
}

export function starterBotSoul(name, purpose = '') {
  const cleanName = String(name || '常驻 Bot').trim()
  const cleanPurpose = String(purpose || '').trim()
  if (cleanPurpose) {
    return `# ${cleanName}\n\n${cleanPurpose}\n\n## 工作原则\n- 先查阅本地事实与最新状态，再做判断与汇报。\n- 需要主人拍板的决策清晰列出选项与推荐方案。\n- 长期规则与偏好沉淀到 \`MEMORY.md\`，实时进度记录在工作项中。\n`
  }
  return `# ${cleanName}\n\n在这里描述 ${cleanName} 的核心职责、沟通风格与绝对不能触碰的红线。\n`
}
