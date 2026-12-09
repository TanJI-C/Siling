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

审查分支与 Worktree Diff，依据项目 AGENTS.md 和架构规范，优先发现逻辑缺陷、边界条件、安全、接口耦合与测试缺口。按严重度提供 file:line、影响和修复/验证建议，不直接进行大范围重构。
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

追踪用户研究主题，按项目 paper-reading 与 research-library 规范沉淀可检索论文笔记及跨论文比较。关注实际技术增量、研究问题与可验证证据；有独立的新方向时按需建立子话题。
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

先复现，提供最小复现步骤和根因证据链，再最小化修复。复杂修改优先独立 Git Worktree；补自动化回归测试并报告实测结果。涉及重大行为取舍时提交待决工作项。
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

汇总最近 24 小时提交、活跃 Worktree、待决工作项与研究日志。基于实际记录，输出一分钟简报：已完成 → 进行中 → 待决策 → 今日建议 Top 3。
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
    return `# ${cleanName}\n\n${cleanPurpose}\n`
  }
  return `# ${cleanName}\n\n描述核心职责、沟通风格与不可触碰的边界。\n`
}
