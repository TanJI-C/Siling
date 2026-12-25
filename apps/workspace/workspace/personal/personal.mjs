import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { StorageHost } from './storage-host.mjs'
import { getDefaultPromptText } from '../library/prompts.mjs'
import {
  addDays,
  advanceCycleDate,
  computeDriftMetrics,
  computeEventSpan,
  computeSubscriptionMetrics,
  CYCLE_LABELS,
  DEFAULT_FX_RATES,
  detectTimeConflicts,
  diffDays,
  ENERGY_LEVELS,
  expandCalendarWindow,
  findDuplicateHint,
  GOAL_HORIZONS,
  GOAL_STATUSES,
  inferSubscriptionCategory,
  isValidDateStr,
  ITEM_KINDS,
  ITEM_STATUSES,
  KIND_LABELS,
  parseQuickCapture,
  PRIORITIES,
  RECURRENCES,
  SUB_CYCLES,
  SUB_STATUSES,
  timeInShanghai,
  timeToMinutes,
  todayInShanghai,
} from './personal-parser.mjs'

export const PERSONAL_SESSION_RE = /^siling-personal-[a-f0-9-]{36}$/

export const DEFAULT_SETTINGS = {
  baseCurrency: 'CNY',
  fxRates: { ...DEFAULT_FX_RATES },
  dailyFocusLimit: 3,
  staleGoalDays: 7,
  upcomingDays: 7,
}

const MAX_ITEMS = 2000
const MAX_SUBS = 300
const MAX_GOALS = 80
const MAX_CHECKINS = 400
const MAX_PROPOSALS = 30
const VALID_PROPOSAL_OPS = new Set([
  'add_item',
  'update_item',
  'reschedule_item',
  'complete_item',
  'snooze_item',
  'delete_item',
  'add_subscription',
  'update_subscription',
  'add_goal',
  'log_checkin',
])
const VALID_PROPOSAL_SOURCES = new Set([
  'triage',
  'morning_plan',
  'evening_review',
  'bill_import',
  'drift_check',
  'calendar_plan',
  'chat',
])

function nowIso() {
  return new Date().toISOString()
}

function clampStr(v, max = 400) {
  return String(v ?? '').trim().slice(0, max)
}

function clampTags(arr) {
  if (!Array.isArray(arr)) return []
  const out = []
  for (const raw of arr) {
    const tag = clampStr(raw, 32).replace(/^#/, '')
    if (tag && !out.includes(tag)) out.push(tag)
    if (out.length >= 12) break
  }
  return out
}

function sanitizeTime(v) {
  const s = String(v ?? '').trim()
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : ''
}

function sanitizeDate(v) {
  const s = String(v ?? '').trim()
  return isValidDateStr(s) ? s : ''
}

function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const fx = { ...DEFAULT_FX_RATES }
  if (src.fxRates && typeof src.fxRates === 'object') {
    for (const [k, v] of Object.entries(src.fxRates)) {
      const code = String(k).toUpperCase().slice(0, 6)
      const num = Number(v)
      if (code && Number.isFinite(num) && num > 0 && num < 100000) fx[code] = num
    }
  }
  const baseCurrency = Object.keys(fx).includes(String(src.baseCurrency || '').toUpperCase())
    ? String(src.baseCurrency).toUpperCase()
    : DEFAULT_SETTINGS.baseCurrency
  const dailyFocusLimit = Math.min(8, Math.max(1, Number(src.dailyFocusLimit) || DEFAULT_SETTINGS.dailyFocusLimit))
  const staleGoalDays = Math.min(60, Math.max(2, Number(src.staleGoalDays) || DEFAULT_SETTINGS.staleGoalDays))
  const upcomingDays = Math.min(30, Math.max(3, Number(src.upcomingDays) || DEFAULT_SETTINGS.upcomingDays))
  return { baseCurrency, fxRates: fx, dailyFocusLimit, staleGoalDays, upcomingDays }
}

function createEmptyState() {
  return {
    version: 1,
    revision: 1,
    chatSessionId: 'siling-personal-' + randomUUID(),
    settings: sanitizeSettings(DEFAULT_SETTINGS),
    items: [],
    subscriptions: [],
    goals: [],
    checkins: [],
    proposals: [],
  }
}

async function atomicWriteFile(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = filePath + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, filePath)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

async function readJsonOrNull(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch (e) {
    if (e?.code === 'ENOENT') return null
    throw e
  }
}

function parseIsoDateTimeField(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return { date: '', time: '' }
  // If an explicit timezone offset (Z or ±HH:MM / ±HHMM) is present, convert into Asia/Shanghai.
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const dt = new Date(s)
    if (!Number.isNaN(dt.getTime())) {
      const date = todayInShanghai(dt)
      const time = timeInShanghai(dt)
      return { date: isValidDateStr(date) ? date : '', time: sanitizeTime(time) }
    }
  }
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s]([01]\d|2[0-3]):([0-5]\d))?/)
  if (!m) return { date: '', time: '' }
  const date = isValidDateStr(m[1]) ? m[1] : ''
  const time = m[2] && m[3] ? `${m[2]}:${m[3]}` : ''
  return { date, time }
}

function formatConflictHint(conflicts) {
  if (!Array.isArray(conflicts) || !conflicts.length) return ''
  return conflicts
    .slice(0, 2)
    .map((c) => `${c.dueTime}–${c.endTime}「${c.title}」`)
    .join('、')
}

function normalizeItemInput(payload = {}, existing = null) {
  const ts = nowIso()
  const kind = ITEM_KINDS.includes(payload.kind) ? payload.kind : existing?.kind || 'todo'
  const title = clampStr(payload.title ?? existing?.title, 200)
  if (!title) throw Error('事项标题不能为空')
  const status = ITEM_STATUSES.includes(payload.status) ? payload.status : existing?.status || 'open'
  const priority = PRIORITIES.includes(payload.priority) ? payload.priority : existing?.priority || 'normal'

  const startParsed = payload.start !== undefined ? parseIsoDateTimeField(payload.start) : null
  const endParsed = payload.end !== undefined ? parseIsoDateTimeField(payload.end) : null

  const rawDueDate =
    payload.dueDate !== undefined
      ? payload.dueDate
      : payload.date !== undefined
        ? payload.date
        : startParsed !== null
          ? startParsed.date
          : undefined
  const dueDate = rawDueDate !== undefined ? sanitizeDate(rawDueDate) : existing?.dueDate || ''

  const explicitAllDay = typeof payload.allDay === 'boolean' ? payload.allDay : null
  const rawDueTime =
    payload.dueTime !== undefined
      ? payload.dueTime
      : payload.startTime !== undefined
        ? payload.startTime
        : startParsed !== null
          ? startParsed.time
          : undefined
  let dueTime =
    explicitAllDay === true
      ? ''
      : rawDueTime !== undefined
        ? sanitizeTime(rawDueTime)
        : existing?.dueTime || ''
  if (!dueDate) dueTime = ''

  const rawEndTime =
    payload.endTime !== undefined
      ? sanitizeTime(payload.endTime)
      : endParsed?.time
        ? sanitizeTime(endParsed.time)
        : ''

  let durationMin
  if (!dueTime) {
    durationMin = null
  } else if (payload.durationMin !== undefined) {
    durationMin =
      payload.durationMin === null || payload.durationMin === ''
        ? kind === 'event'
          ? 60
          : null
        : Math.min(720, Math.max(5, Math.round(Number(payload.durationMin) || 60)))
  } else if (rawEndTime) {
    const sMin = timeToMinutes(dueTime)
    const eMin = timeToMinutes(rawEndTime)
    const daySpan =
      endParsed?.date && dueDate && endParsed.date > dueDate
        ? Math.max(0, diffDays(dueDate, endParsed.date) || 0)
        : 0
    let diff = sMin !== null && eMin !== null ? daySpan * 1440 + eMin - sMin : 0
    // Allow concise overnight endTime (e.g. 23:00 -> 01:00) when within 12h cap
    if (diff <= 0 && daySpan === 0 && sMin !== null && eMin !== null) {
      const overnight = eMin + 1440 - sMin
      if (overnight >= 5 && overnight <= 720) diff = overnight
    }
    if (diff < 5) {
      throw Error('结束时间必须晚于开始时间（或跨越午夜不超过 12 小时）')
    }
    durationMin = Math.min(720, diff)
  } else {
    durationMin = existing?.durationMin ?? (kind === 'event' ? 60 : null)
  }

  const rawEndDate =
    payload.endDate !== undefined
      ? payload.endDate
      : endParsed !== null && !endParsed.time
        ? endParsed.date
        : undefined
  let endDate =
    rawEndDate !== undefined
      ? sanitizeDate(rawEndDate)
      : dueDate === existing?.dueDate
        ? existing?.endDate || ''
        : ''
  if (!dueDate || !endDate || endDate <= dueDate || dueTime) endDate = ''

  const allDay = !dueTime
  const location = payload.location !== undefined ? clampStr(payload.location, 120) : existing?.location || ''
  const recurrence = RECURRENCES.includes(payload.recurrence) ? payload.recurrence : existing?.recurrence || 'none'
  const reminderDays =
    payload.reminderDays !== undefined
      ? Math.min(365, Math.max(0, Math.round(Number(payload.reminderDays) || 0)))
      : existing?.reminderDays || 0
  const person = payload.person !== undefined ? clampStr(payload.person, 60) : existing?.person || ''
  let direction =
    payload.direction === 'mine' || payload.direction === 'theirs' || payload.direction === ''
      ? payload.direction
      : existing?.direction || ''
  if (kind === 'commitment' && !direction) direction = 'mine'
  if (kind === 'waiting' && !direction) direction = 'theirs'
  const focusToday =
    typeof payload.focusToday === 'boolean' ? payload.focusToday : Boolean(existing?.focusToday)
  const goalId = payload.goalId !== undefined ? clampStr(payload.goalId, 80) : existing?.goalId || ''
  const notes = payload.notes !== undefined ? clampStr(payload.notes, 4000) : existing?.notes || ''
  const tags = payload.tags !== undefined ? clampTags(payload.tags) : existing?.tags || []
  const rawInput = existing?.rawInput || clampStr(payload.rawInput, 500)

  let completedAt = existing?.completedAt || ''
  if (status === 'done' && !completedAt) completedAt = ts
  if (status !== 'done' && status !== 'archived') completedAt = ''

  return {
    id: existing?.id || 'pm-item-' + randomUUID(),
    kind,
    title,
    notes,
    status,
    focusToday: status === 'done' || status === 'archived' ? false : focusToday,
    priority,
    dueDate,
    endDate,
    dueTime,
    durationMin,
    allDay,
    location,
    person,
    direction,
    recurrence,
    reminderDays,
    goalId,
    tags,
    rawInput,
    createdAt: existing?.createdAt || ts,
    updatedAt: ts,
    completedAt,
    nextGeneratedId: existing?.nextGeneratedId || '',
  }
}

function normalizeSubscriptionInput(payload = {}, existing = null, today = todayInShanghai()) {
  const ts = nowIso()
  const name = clampStr(payload.name ?? existing?.name, 100)
  if (!name) throw Error('订阅或账单名称不能为空')
  const amount = Number(payload.amount ?? existing?.amount)
  if (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000) {
    throw Error('金额必须是有效的非负数字')
  }
  const currency = String(payload.currency ?? existing?.currency ?? 'CNY').toUpperCase().slice(0, 6)
  const cycle = SUB_CYCLES.includes(payload.cycle) ? payload.cycle : existing?.cycle || 'monthly'
  const status = SUB_STATUSES.includes(payload.status) ? payload.status : existing?.status || 'active'
  const nextBillingDate =
    payload.nextBillingDate !== undefined
      ? sanitizeDate(payload.nextBillingDate)
      : existing?.nextBillingDate || advanceCycleDate(today, cycle, today)
  const reminderDays =
    payload.reminderDays !== undefined
      ? Math.min(180, Math.max(0, Math.round(Number(payload.reminderDays) || 0)))
      : existing?.reminderDays ?? (cycle === 'yearly' ? 14 : 3)
  const category =
    payload.category !== undefined
      ? clampStr(payload.category, 40) || inferSubscriptionCategory(name)
      : existing?.category || inferSubscriptionCategory(name)
  const account = payload.account !== undefined ? clampStr(payload.account, 80) : existing?.account || ''
  const autoRenew =
    typeof payload.autoRenew === 'boolean' ? payload.autoRenew : existing?.autoRenew ?? true
  const url = payload.url !== undefined ? clampStr(payload.url, 500) : existing?.url || ''
  const notes = payload.notes !== undefined ? clampStr(payload.notes, 2000) : existing?.notes || ''
  const lastPaidDate =
    payload.lastPaidDate !== undefined ? sanitizeDate(payload.lastPaidDate) : existing?.lastPaidDate || ''

  return {
    id: existing?.id || 'pm-sub-' + randomUUID(),
    name,
    category,
    amount: Math.round(amount * 100) / 100,
    currency: currency || 'CNY',
    cycle,
    nextBillingDate,
    reminderDays,
    account,
    autoRenew,
    status,
    url,
    notes,
    lastPaidDate,
    createdAt: existing?.createdAt || ts,
    updatedAt: ts,
  }
}

function normalizeGoalInput(payload = {}, existing = null) {
  const ts = nowIso()
  const title = clampStr(payload.title ?? existing?.title, 120)
  if (!title) throw Error('目标名称不能为空')
  const horizon = GOAL_HORIZONS.includes(payload.horizon) ? payload.horizon : existing?.horizon || 'monthly'
  const status = GOAL_STATUSES.includes(payload.status) ? payload.status : existing?.status || 'active'
  const area = payload.area !== undefined ? clampStr(payload.area, 24) || '主线' : existing?.area || '主线'
  const targetNote =
    payload.targetNote !== undefined ? clampStr(payload.targetNote, 600) : existing?.targetNote || ''
  const keywords = payload.keywords !== undefined ? clampTags(payload.keywords) : existing?.keywords || []

  return {
    id: existing?.id || 'pm-goal-' + randomUUID(),
    title,
    horizon,
    area,
    targetNote,
    status,
    keywords,
    createdAt: existing?.createdAt || ts,
    updatedAt: ts,
  }
}

function buildTodayView(state, subMetrics, driftMetrics, today) {
  const upcomingWindow = Math.max(3, Number(state.settings?.upcomingDays) || 7)
  const openItems = state.items.filter((i) => i.status === 'open' || i.status === 'inbox')
  const inboxItems = state.items.filter((i) => i.status === 'inbox')

  const todayCal = expandCalendarWindow({
    items: state.items,
    from: today,
    to: today,
    includeKinds: ['event'],
    includeDone: false,
    includeSubscriptions: false,
    includeRecurringPreview: true,
  })
  const itemsById = new Map(state.items.map((i) => [i.id, i]))
  const seenTodayEv = new Set()
  const todayEvents = []
  for (const ev of todayCal.events) {
    if (seenTodayEv.has(ev.sourceItemId)) continue
    seenTodayEv.add(ev.sourceItemId)
    const raw = itemsById.get(ev.sourceItemId)
    if (raw) {
      todayEvents.push({ ...raw, endTime: ev.endTime || '' })
    }
  }
  todayEvents.sort((a, b) => (a.dueTime || '00:00').localeCompare(b.dueTime || '00:00'))

  const focusItems = openItems
    .filter((i) => i.kind !== 'event' && (i.focusToday || i.dueDate === today || (i.dueDate && i.dueDate < today)))
    .sort((a, b) => {
      if (a.focusToday !== b.focusToday) return a.focusToday ? -1 : 1
      const prioRank = { high: 0, normal: 1, low: 2 }
      if (prioRank[a.priority] !== prioRank[b.priority]) return prioRank[a.priority] - prioRank[b.priority]
      return (a.dueDate || '9999-99-99').localeCompare(b.dueDate || '9999-99-99')
    })

  const commitmentRadar = openItems
    .filter((i) => {
      if (i.kind !== 'commitment' && i.kind !== 'waiting') return false
      if (!i.dueDate) return true
      const d = diffDays(today, i.dueDate)
      return d !== null && d <= upcomingWindow
    })
    .map((i) => ({ ...i, daysUntil: i.dueDate ? diffDays(today, i.dueDate) : null }))
    .sort((a, b) => (a.daysUntil ?? 999) - (b.daysUntil ?? 999))

  const lifeDueSoon = openItems
    .filter((i) => {
      if (i.kind !== 'life' || !i.dueDate) return false
      const d = diffDays(today, i.dueDate)
      const window = Math.max(upcomingWindow, Number(i.reminderDays) || 0, 14)
      return d !== null && d <= window
    })
    .map((i) => ({ ...i, daysUntil: diffDays(today, i.dueDate) }))
    .sort((a, b) => (a.daysUntil ?? 999) - (b.daysUntil ?? 999))

  const overdueCount = openItems.filter((i) => i.dueDate && i.dueDate < today).length
  const todayCheckin = state.checkins.find((c) => c.date === today) || null
  const pendingProposals = state.proposals.filter((p) => p.status === 'pending')

  return {
    today,
    todayEvents,
    focusItems,
    focusCount: openItems.filter((i) => i.focusToday).length,
    inboxCount: inboxItems.length,
    overdueCount,
    openCount: openItems.length,
    commitmentRadar,
    lifeDueSoon,
    dueSoonSubscriptions: subMetrics.dueSoon,
    todayCheckin,
    pendingProposalCount: pendingProposals.length,
    driftAlertCount: driftMetrics.alerts.length,
  }
}

function renderOverviewMarkdown(state, todayView, subMetrics, driftMetrics) {
  const ts = nowIso()
  const lines = [
    '---',
    'type: daily',
    'title: "个人管理实时概览"',
    `date: "${todayView.today}"`,
    `updated_at: "${ts}"`,
    'topics: ["personal-manager"]',
    'tags: ["schedule", "commitments", "subscriptions", "goals"]',
    'research_problems: []',
    `retrieval_summary: "截至 ${todayView.today}：待办/事务 ${todayView.openCount} 项（收件箱 ${todayView.inboxCount} 项），月固定订阅 ${subMetrics.currencySymbol}${subMetrics.monthlyBurn}，活跃主线目标 ${driftMetrics.goals.filter((g) => g.status === 'active').length} 个。"`,
    'retrieval_keywords: ["个人管理", "日程", "承诺", "订阅", "目标防偏航"]',
    'retrieval_questions: ["今天有哪些日程和聚焦待办？", "近期有哪些承诺与即将续费的订阅？", "最近是否偏离主线目标？"]',
    '---',
    '',
    `# 个人管理实时概览（${todayView.today}）`,
    '',
    '> 此文件由 Personal Manager 自动投影生成，供本地检索与只读查看；权威状态存储在 `data/user/personal-manager/state.json`。',
    '',
    '## 今日聚焦与日程',
  ]
  if (todayView.todayEvents.length) {
    for (const ev of todayView.todayEvents) {
      lines.push(`- **${ev.dueTime || '全天'}** ${ev.title}`)
    }
  }
  if (todayView.focusItems.length) {
    for (const it of todayView.focusItems.slice(0, 12)) {
      const tag = it.focusToday ? '★ ' : ''
      const due = it.dueDate ? ` (${it.dueDate})` : ''
      lines.push(`- [ ] ${tag}${it.title}${due}`)
    }
  }
  if (!todayView.todayEvents.length && !todayView.focusItems.length) {
    lines.push('- 今日暂无待处理日程或聚焦事项。')
  }

  lines.push('', '## 承诺与等待雷达')
  if (todayView.commitmentRadar.length) {
    for (const c of todayView.commitmentRadar) {
      const role = c.kind === 'waiting' ? `等 ${c.person || '对方'}` : `对 ${c.person || '对方'}`
      lines.push(`- [${KIND_LABELS[c.kind]}] ${c.title}（${role}${c.dueDate ? ' · ' + c.dueDate : ''}）`)
    }
  } else {
    lines.push('- 近期无未闭环承诺或等待项。')
  }

  lines.push(
    '',
    `## 账户订阅（月均 ${subMetrics.currencySymbol}${subMetrics.monthlyBurn} / 年化 ${subMetrics.currencySymbol}${subMetrics.annualBurn}）`,
  )
  if (subMetrics.dueSoon.length) {
    for (const s of subMetrics.dueSoon) {
      lines.push(`- ${s.name}: ${s.currency} ${s.amount}（${CYCLE_LABELS[s.cycle] || s.cycle} · 下次 ${s.nextBillingDate}）`)
    }
  } else {
    lines.push(`- 共 ${subMetrics.activeCount} 项活跃订阅，近期无紧急续费。`)
  }

  lines.push('', '## 主线目标与防偏航')
  if (driftMetrics.goals.length) {
    for (const g of driftMetrics.goals) {
      lines.push(`- **${g.title}**（${g.area} · 近7天完成 ${g.done7d} 项 · 停滞 ${g.staleDays} 天 · 状态 ${g.health}）`)
    }
  } else {
    lines.push('- 尚未设置主线目标。')
  }
  if (driftMetrics.alerts.length) {
    lines.push('', '### 偏航预警')
    for (const a of driftMetrics.alerts) lines.push(`- ${a.text}`)
  }
  lines.push('')
  return lines.join('\n')
}

export async function scanLibraryActivity(root, today = todayInShanghai()) {
  const spaces = [
    { dir: '具身学习日志', label: '具身日志' },
    { dir: '普通笔记', label: '普通笔记' },
  ]
  const recentFiles = []
  let edits7d = 0
  let edits14d = 0

  async function walk(baseDir, currentDir, spaceLabel, depth = 0) {
    if (depth > 3) return
    let entries = []
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'attachments' || ent.name === '.trash') continue
      const full = join(currentDir, ent.name)
      if (ent.isDirectory()) {
        await walk(baseDir, full, spaceLabel, depth + 1)
      } else if (ent.isFile() && extname(ent.name).toLowerCase() === '.md' && ent.name !== '目录说明.md') {
        try {
          const st = await stat(full)
          const updatedDate = todayInShanghai(st.mtime)
          const age = diffDays(updatedDate, today)
          if (age !== null && age >= 0 && age <= 14) {
            edits14d += 1
            if (age < 7) edits7d += 1
            const relGroup = dirname(full.slice(baseDir.length + 1))
            recentFiles.push({
              title: basename(ent.name, '.md'),
              space: spaceLabel,
              group: relGroup === '.' ? '' : relGroup,
              updatedDate,
              mtimeMs: st.mtimeMs,
            })
          }
        } catch {
          // ignore unreadable file
        }
      }
    }
  }

  for (const sp of spaces) {
    await walk(join(root, sp.dir), join(root, sp.dir), sp.label)
  }

  recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)

  // Optional pending reading queue count
  let unreadPapers = 0
  try {
    const queueMd = await readFile(join(root, 'papers/待读/待读清单.md'), 'utf8')
    const matches = queueMd.match(/^\|\s*\[\s*\]\s*\|/gm) || queueMd.match(/^\s*-\s*\[\s*\]\s+/gm)
    unreadPapers = matches ? matches.length : 0
  } catch {
    unreadPapers = 0
  }

  return {
    edits7d,
    edits14d,
    unreadPapers,
    recentFiles: recentFiles.slice(0, 12).map(({ mtimeMs: _m, ...rest }) => rest),
  }
}

export class PersonalStore {
  constructor(root, options = {}) {
    this.root = root
    this.dir = options.storageDir || join(root, 'data/user/personal-manager')
    this.stateFile = join(this.dir, 'state.json')
    this.overviewFile = join(this.dir, 'overview.md')
    this.todayProvider = options.todayProvider || todayInShanghai
    this.loaded = false
    this.lastMtimeMs = 0
    this.state = createEmptyState()
    this._queue = Promise.resolve()
    this._libCache = { at: 0, data: null }
  }

  today() {
    return this.todayProvider()
  }

  _serialize(fn) {
    const next = this._queue.then(fn, fn)
    this._queue = next.catch(() => {})
    return next
  }

  async ensureFresh() {
    let diskMtime = 0
    try {
      const st = await stat(this.stateFile)
      diskMtime = st.mtimeMs
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e
    }
    if (this.loaded && diskMtime === this.lastMtimeMs) return
    const raw = await readJsonOrNull(this.stateFile).catch(() => null)
    if (raw && typeof raw === 'object') {
      this.state = {
        version: 1,
        revision: Number.isSafeInteger(raw.revision) ? raw.revision : 1,
        chatSessionId:
          typeof raw.chatSessionId === 'string' && PERSONAL_SESSION_RE.test(raw.chatSessionId)
            ? raw.chatSessionId
            : 'siling-personal-' + randomUUID(),
        settings: sanitizeSettings(raw.settings),
        items: Array.isArray(raw.items) ? raw.items.slice(0, MAX_ITEMS) : [],
        subscriptions: Array.isArray(raw.subscriptions) ? raw.subscriptions.slice(0, MAX_SUBS) : [],
        goals: Array.isArray(raw.goals) ? raw.goals.slice(0, MAX_GOALS) : [],
        checkins: Array.isArray(raw.checkins) ? raw.checkins.slice(0, MAX_CHECKINS) : [],
        proposals: Array.isArray(raw.proposals) ? raw.proposals.slice(0, MAX_PROPOSALS) : [],
      }
    } else if (!this.loaded) {
      this.state = createEmptyState()
    }
    this.lastMtimeMs = diskMtime
    this.loaded = true
  }

  async getLibraryActivity(force = false) {
    const now = Date.now()
    if (!force && this._libCache.data && now - this._libCache.at < 30_000) {
      return this._libCache.data
    }
    const data = await scanLibraryActivity(this.root, this.today())
    this._libCache = { at: now, data }
    return data
  }

  async _persist() {
    this.state.revision = (this.state.revision || 0) + 1
    await atomicWriteFile(this.stateFile, JSON.stringify(this.state, null, 2) + '\n')
    try {
      const st = await stat(this.stateFile)
      this.lastMtimeMs = st.mtimeMs
    } catch {
      // ignore stat race
    }
    // Best-effort readable Markdown projection
    try {
      const today = this.today()
      const subMetrics = computeSubscriptionMetrics(this.state.subscriptions, this.state.settings, today)
      const driftMetrics = computeDriftMetrics({
        items: this.state.items,
        goals: this.state.goals,
        checkins: this.state.checkins,
        libraryActivity: this._libCache.data,
        settings: this.state.settings,
        today,
      })
      const todayView = buildTodayView(this.state, subMetrics, driftMetrics, today)
      await atomicWriteFile(this.overviewFile, renderOverviewMarkdown(this.state, todayView, subMetrics, driftMetrics))
    } catch {
      // Projection failure never breaks authoritative state
    }
  }

  snapshotSync() {
    const today = this.today()
    const subMetrics = computeSubscriptionMetrics(this.state.subscriptions, this.state.settings, today)
    const driftMetrics = computeDriftMetrics({
      items: this.state.items,
      goals: this.state.goals,
      checkins: this.state.checkins,
      libraryActivity: this._libCache.data,
      settings: this.state.settings,
      today,
    })
    const todayView = buildTodayView(this.state, subMetrics, driftMetrics, today)
    return {
      revision: this.state.revision,
      today,
      chatSessionId: this.state.chatSessionId,
      settings: this.state.settings,
      items: this.state.items,
      subscriptions: this.state.subscriptions,
      goals: this.state.goals,
      checkins: this.state.checkins,
      proposals: this.state.proposals,
      todayView,
      subscriptionMetrics: subMetrics,
      driftMetrics,
      libraryActivity: this._libCache.data || { edits7d: 0, edits14d: 0, unreadPapers: 0, recentFiles: [] },
      root: this.root,
    }
  }

  async snapshot({ forceLibrary = false } = {}) {
    await this.ensureFresh()
    await this.getLibraryActivity(forceLibrary)
    return this.snapshotSync()
  }

  quickCapture(rawText, overrides = {}) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const today = this.today()
      const parsed = parseQuickCapture(rawText, { today })
      if (parsed.empty) throw Error('请输入要记录的内容')

      const recordType = overrides.recordType || parsed.recordType
      let created
      if (recordType === 'subscription') {
        if (this.state.subscriptions.length >= MAX_SUBS) throw Error(`订阅数量已达上限（${MAX_SUBS}）`)
        created = normalizeSubscriptionInput({ ...parsed.fields, ...overrides }, null, today)
        this.state.subscriptions.unshift(created)
      } else {
        if (this.state.items.length >= MAX_ITEMS) throw Error(`事项数量已达上限（${MAX_ITEMS}）`)
        const kind = ITEM_KINDS.includes(overrides.kind) ? overrides.kind : parsed.kind
        const merged = { ...parsed.fields, ...overrides, kind }
        if (kind === 'commitment' && !merged.direction) merged.direction = 'mine'
        if (kind === 'waiting' && !merged.direction) merged.direction = 'theirs'
        created = normalizeItemInput(merged, null)
        this.state.items.unshift(created)
      }
      await this._persist()
      return {
        recordType,
        created,
        parsed,
        snapshot: await this.snapshot(),
      }
    })
  }

  addItem(payload) {
    return this._serialize(async () => {
      await this.ensureFresh()
      if (this.state.items.length >= MAX_ITEMS) throw Error(`事项数量已达上限（${MAX_ITEMS}）`)
      const item = normalizeItemInput(payload, null)
      this.state.items.unshift(item)
      await this._persist()
      return { item, snapshot: await this.snapshot() }
    })
  }

  updateItem(id, patch) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const idx = this.state.items.findIndex((x) => x.id === id)
      if (idx < 0) throw Error('找不到该事项')
      const updated = normalizeItemInput(patch, this.state.items[idx])
      this.state.items[idx] = updated
      await this._persist()
      return { item: updated, snapshot: await this.snapshot() }
    })
  }

  toggleDone(id) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const idx = this.state.items.findIndex((x) => x.id === id)
      if (idx < 0) throw Error('找不到该事项')
      const current = this.state.items[idx]
      const nextStatus = current.status === 'done' ? 'open' : 'done'
      const updated = normalizeItemInput({ status: nextStatus }, current)
      let spawned = null
      if (nextStatus === 'done' && current.recurrence && current.recurrence !== 'none' && !current.nextGeneratedId) {
        const nextDue = advanceCycleDate(current.dueDate, current.recurrence, this.today())
        const spanDays =
          current.dueDate && current.endDate && current.endDate > current.dueDate
            ? Math.max(0, diffDays(current.dueDate, current.endDate) || 0)
            : 0
        const nextEndDate = spanDays > 0 && nextDue ? addDays(nextDue, spanDays) : ''
        spawned = normalizeItemInput(
          {
            kind: current.kind,
            title: current.title,
            notes: current.notes,
            status: 'open',
            focusToday: false,
            priority: current.priority,
            dueDate: nextDue,
            endDate: nextEndDate,
            dueTime: current.dueTime,
            durationMin: current.durationMin,
            allDay: current.allDay,
            location: current.location,
            person: current.person,
            direction: current.direction,
            recurrence: current.recurrence,
            reminderDays: current.reminderDays,
            goalId: current.goalId,
            tags: current.tags,
            rawInput: current.rawInput,
          },
          null,
        )
        updated.nextGeneratedId = spawned.id
        this.state.items.unshift(spawned)
        // Re-locate index after unshift
        this.state.items[idx + 1] = updated
      } else {
        this.state.items[idx] = updated
      }
      await this._persist()
      return { item: updated, spawned, snapshot: await this.snapshot() }
    })
  }

  snoozeItem(id, target = 'tomorrow') {
    return this._serialize(async () => {
      await this.ensureFresh()
      const idx = this.state.items.findIndex((x) => x.id === id)
      if (idx < 0) throw Error('找不到该事项')
      const current = this.state.items[idx]
      const today = this.today()
      let nextDate = ''
      let nextStatus = current.status === 'inbox' ? 'open' : current.status
      if (target === 'tomorrow') nextDate = addDays(today, 1)
      else if (target === 'next_week') nextDate = addDays(today, 7)
      else if (target === 'inbox') {
        nextDate = ''
        nextStatus = 'inbox'
      } else if (isValidDateStr(target)) {
        nextDate = target
      } else {
        throw Error('无效的顺延日期')
      }
      const spanDays =
        current.allDay && current.dueDate && current.endDate && current.endDate > current.dueDate
          ? Math.max(0, diffDays(current.dueDate, current.endDate) || 0)
          : 0
      const nextEndDate = nextDate && spanDays > 0 ? addDays(nextDate, spanDays) : ''
      const updated = normalizeItemInput(
        {
          dueDate: nextDate,
          endDate: nextEndDate,
          status: nextStatus,
          focusToday: nextDate === today ? current.focusToday : false,
        },
        current,
      )
      this.state.items[idx] = updated
      await this._persist()
      return { item: updated, snapshot: await this.snapshot() }
    })
  }

  deleteItem(id) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const before = this.state.items.length
      this.state.items = this.state.items.filter((x) => x.id !== id)
      if (this.state.items.length === before) throw Error('找不到该事项')
      await this._persist()
      return { snapshot: await this.snapshot() }
    })
  }

  archiveDone() {
    return this._serialize(async () => {
      await this.ensureFresh()
      let count = 0
      const ts = nowIso()
      for (const item of this.state.items) {
        if (item.status === 'done') {
          item.status = 'archived'
          item.updatedAt = ts
          count += 1
        }
      }
      if (count > 0) await this._persist()
      return { archivedCount: count, snapshot: await this.snapshot() }
    })
  }

  addSubscription(payload) {
    return this._serialize(async () => {
      await this.ensureFresh()
      if (this.state.subscriptions.length >= MAX_SUBS) throw Error(`订阅数量已达上限（${MAX_SUBS}）`)
      const sub = normalizeSubscriptionInput(payload, null, this.today())
      this.state.subscriptions.unshift(sub)
      await this._persist()
      return { subscription: sub, snapshot: await this.snapshot() }
    })
  }

  updateSubscription(id, patch) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const idx = this.state.subscriptions.findIndex((x) => x.id === id)
      if (idx < 0) throw Error('找不到该订阅记录')
      const updated = normalizeSubscriptionInput(patch, this.state.subscriptions[idx], this.today())
      this.state.subscriptions[idx] = updated
      await this._persist()
      return { subscription: updated, snapshot: await this.snapshot() }
    })
  }

  advanceSubscription(id) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const idx = this.state.subscriptions.findIndex((x) => x.id === id)
      if (idx < 0) throw Error('找不到该订阅记录')
      const current = this.state.subscriptions[idx]
      const today = this.today()
      const nextPatch =
        current.cycle === 'once'
          ? { lastPaidDate: today, status: 'canceled' }
          : {
              lastPaidDate: today,
              nextBillingDate: advanceCycleDate(current.nextBillingDate, current.cycle, today),
            }
      const updated = normalizeSubscriptionInput(nextPatch, current, today)
      this.state.subscriptions[idx] = updated
      await this._persist()
      return { subscription: updated, snapshot: await this.snapshot() }
    })
  }

  deleteSubscription(id) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const before = this.state.subscriptions.length
      this.state.subscriptions = this.state.subscriptions.filter((x) => x.id !== id)
      if (this.state.subscriptions.length === before) throw Error('找不到该订阅记录')
      await this._persist()
      return { snapshot: await this.snapshot() }
    })
  }

  addGoal(payload) {
    return this._serialize(async () => {
      await this.ensureFresh()
      if (this.state.goals.length >= MAX_GOALS) throw Error(`目标数量已达上限（${MAX_GOALS}）`)
      const goal = normalizeGoalInput(payload, null)
      this.state.goals.unshift(goal)
      await this._persist()
      return { goal, snapshot: await this.snapshot() }
    })
  }

  updateGoal(id, patch) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const idx = this.state.goals.findIndex((x) => x.id === id)
      if (idx < 0) throw Error('找不到该目标')
      const updated = normalizeGoalInput(patch, this.state.goals[idx])
      this.state.goals[idx] = updated
      await this._persist()
      return { goal: updated, snapshot: await this.snapshot() }
    })
  }

  deleteGoal(id) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const before = this.state.goals.length
      this.state.goals = this.state.goals.filter((x) => x.id !== id)
      if (this.state.goals.length === before) throw Error('找不到该目标')
      for (const item of this.state.items) {
        if (item.goalId === id) item.goalId = ''
      }
      await this._persist()
      return { snapshot: await this.snapshot() }
    })
  }

  setCheckin({ date, energy, note } = {}) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const targetDate = sanitizeDate(date) || this.today()
      if (!ENERGY_LEVELS.includes(energy)) throw Error('精力状态仅支持 high / medium / low')
      const cleanNote = clampStr(note, 600)
      const ts = nowIso()
      const idx = this.state.checkins.findIndex((c) => c.date === targetDate)
      const record = {
        date: targetDate,
        energy,
        note: cleanNote,
        updatedAt: ts,
      }
      if (idx >= 0) this.state.checkins[idx] = record
      else {
        this.state.checkins.unshift(record)
        this.state.checkins.sort((a, b) => b.date.localeCompare(a.date))
        this.state.checkins = this.state.checkins.slice(0, MAX_CHECKINS)
      }
      await this._persist()
      return { checkin: record, snapshot: await this.snapshot() }
    })
  }

  updateSettings(patch) {
    return this._serialize(async () => {
      await this.ensureFresh()
      this.state.settings = sanitizeSettings({
        ...this.state.settings,
        ...(patch || {}),
        fxRates: {
          ...this.state.settings.fxRates,
          ...(patch?.fxRates && typeof patch.fxRates === 'object' ? patch.fxRates : {}),
        },
      })
      await this._persist()
      return { snapshot: await this.snapshot() }
    })
  }

  resetChatSession() {
    return this._serialize(async () => {
      await this.ensureFresh()
      this.state.chatSessionId = 'siling-personal-' + randomUUID()
      await this._persist()
      return { snapshot: await this.snapshot() }
    })
  }

  search(query = '', { limit = 25 } = {}) {
    const q = String(query || '').trim().toLowerCase()
    const matchText = (...parts) => !q || parts.join(' ').toLowerCase().includes(q)
    const items = this.state.items
      .filter((i) => matchText(i.title, i.notes, i.person, i.kind, (i.tags || []).join(' ')))
      .slice(0, limit)
    const subscriptions = this.state.subscriptions
      .filter((s) => matchText(s.name, s.category, s.account, s.notes))
      .slice(0, limit)
    const goals = this.state.goals
      .filter((g) => matchText(g.title, g.area, g.targetNote, (g.keywords || []).join(' ')))
      .slice(0, limit)
    return { items, subscriptions, goals }
  }

  async queryCalendar({
    from,
    to,
    includeKinds = null,
    includeAllKinds = true,
    includeDone = false,
    includeSubscriptions = true,
    includeRecurringPreview = true,
  } = {}) {
    await this.ensureFresh()
    const today = this.today()
    const safeFrom = sanitizeDate(from) || addDays(today, -1)
    const safeTo = sanitizeDate(to) && sanitizeDate(to) >= safeFrom ? sanitizeDate(to) : addDays(safeFrom, 14)
    const kinds =
      Array.isArray(includeKinds) && includeKinds.length
        ? includeKinds.filter((k) => ITEM_KINDS.includes(k))
        : includeAllKinds === false
          ? ['event']
          : null
    const win = expandCalendarWindow({
      items: this.state.items,
      subscriptions: this.state.subscriptions,
      from: safeFrom,
      to: safeTo,
      includeKinds: kinds,
      includeDone: Boolean(includeDone),
      includeSubscriptions: Boolean(includeSubscriptions),
      includeRecurringPreview: includeRecurringPreview !== false,
    })
    return { today, ...win }
  }

  scheduleEvent(payload = {}) {
    return this._serialize(async () => {
      await this.ensureFresh()
      if (this.state.items.length >= MAX_ITEMS) throw Error(`事项数量已达上限（${MAX_ITEMS}）`)
      const today = this.today()
      const merged = {
        ...payload,
        kind: ITEM_KINDS.includes(payload.kind) ? payload.kind : 'event',
        status: ITEM_STATUSES.includes(payload.status) ? payload.status : 'open',
      }
      const startParsed = merged.start !== undefined ? parseIsoDateTimeField(merged.start) : null
      const hasDate = sanitizeDate(merged.dueDate || merged.date || startParsed?.date || '')
      const hasTime = sanitizeTime(merged.dueTime || merged.startTime || startParsed?.time || '')
      if (!hasDate) {
        if (hasTime) merged.dueDate = today
        else throw Error('日程必须包含有效日期（YYYY-MM-DD）')
      }
      const event = normalizeItemInput(merged, null)
      const openTitles = this.state.items
        .filter((i) => i.status === 'open' || i.status === 'inbox')
        .map((i) => i.title)
      const duplicateHint = findDuplicateHint(event.title, openTitles)
      const conflicts = detectTimeConflicts(event, this.state.items)
      this.state.items.unshift(event)
      await this._persist()
      return {
        event,
        span: computeEventSpan(event),
        conflicts,
        duplicateHint,
        snapshot: await this.snapshot(),
      }
    })
  }

  addProposal({ title, summary = '', source = 'chat', actions = [] } = {}) {
    return this._serialize(async () => {
      await this.ensureFresh()
      if (!Array.isArray(actions) || actions.length === 0) {
        throw Error('提案至少需要包含一条可执行动作')
      }
      const existingItemTitles = this.state.items
        .filter((i) => i.status === 'open' || i.status === 'inbox')
        .map((i) => i.title)
      const existingSubNames = this.state.subscriptions
        .filter((s) => s.status !== 'canceled')
        .map((s) => s.name)

      const normalizedActions = []
      for (const raw of actions.slice(0, 30)) {
        if (!raw || typeof raw !== 'object' || !VALID_PROPOSAL_OPS.has(raw.op)) continue
        const payload = raw.payload && typeof raw.payload === 'object' ? { ...raw.payload } : {}
        let duplicateHint = ''
        let conflictHint = ''
        if (raw.op === 'add_item' && payload.title) {
          duplicateHint = findDuplicateHint(payload.title, existingItemTitles)
          try {
            const preview = normalizeItemInput(payload, null)
            conflictHint = formatConflictHint(detectTimeConflicts(preview, this.state.items))
          } catch {
            // ignore validation preview issues until apply
          }
        } else if ((raw.op === 'update_item' || raw.op === 'reschedule_item') && payload.id) {
          const target = this.state.items.find((x) => x.id === payload.id)
          if (target) {
            try {
              const preview = normalizeItemInput(payload, target)
              conflictHint = formatConflictHint(detectTimeConflicts(preview, this.state.items, target.id))
            } catch {
              // ignore preview errors
            }
          }
        } else if (raw.op === 'add_subscription' && payload.name) {
          duplicateHint = findDuplicateHint(payload.name, existingSubNames)
        }

        let fallbackLabel = payload.title || payload.name || payload.note || raw.op
        if ((raw.op === 'reschedule_item' || raw.op === 'delete_item') && payload.id) {
          const target = this.state.items.find((x) => x.id === payload.id)
          if (target) {
            if (raw.op === 'reschedule_item') {
              const nextDate = sanitizeDate(payload.dueDate || payload.date || parseIsoDateTimeField(payload.start).date) || target.dueDate
              const nextTime = payload.allDay ? '全天' : sanitizeTime(payload.dueTime || payload.startTime || parseIsoDateTimeField(payload.start).time) || target.dueTime || '全天'
              fallbackLabel = `${target.title} → ${nextDate} ${nextTime}`.trim()
            } else {
              fallbackLabel = `删除「${target.title}」`
            }
          }
        }
        const label = clampStr(raw.label, 200) || clampStr(fallbackLabel, 200)
        normalizedActions.push({
          id: 'pm-act-' + randomUUID(),
          op: raw.op,
          label,
          reason: clampStr(raw.reason, 240),
          payload,
          duplicateHint,
          conflictHint,
          applied: false,
          createdId: '',
        })
      }
      if (!normalizedActions.length) {
        throw Error('提案中没有合法的动作类型')
      }

      const proposal = {
        id: 'pm-prop-' + randomUUID(),
        title: clampStr(title, 140) || 'AI 整理提案',
        summary: clampStr(summary, 500),
        source: VALID_PROPOSAL_SOURCES.has(source) ? source : 'chat',
        status: 'pending',
        createdAt: nowIso(),
        actions: normalizedActions,
      }
      this.state.proposals.unshift(proposal)
      this.state.proposals = this.state.proposals.slice(0, MAX_PROPOSALS)
      await this._persist()
      return { proposal, snapshot: await this.snapshot() }
    })
  }

  applyProposal(proposalId, selectedActionIds = null) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const proposal = this.state.proposals.find((p) => p.id === proposalId)
      if (!proposal) throw Error('找不到该提案')
      if (proposal.status !== 'pending') throw Error('该提案已处理')

      const selectedSet = Array.isArray(selectedActionIds) ? new Set(selectedActionIds) : null
      const today = this.today()
      const applied = []
      const errors = []

      for (const act of proposal.actions) {
        if (selectedSet && !selectedSet.has(act.id)) continue
        try {
          if (act.op === 'add_item') {
            const item = normalizeItemInput(act.payload, null)
            this.state.items.unshift(item)
            act.applied = true
            act.createdId = item.id
            applied.push({ actionId: act.id, op: act.op, id: item.id, title: item.title, dueDate: item.dueDate })
          } else if (act.op === 'update_item') {
            const idx = this.state.items.findIndex((x) => x.id === act.payload.id)
            if (idx < 0) throw Error('找不到要更新的事项 ' + act.payload.id)
            const updated = normalizeItemInput(act.payload, this.state.items[idx])
            this.state.items[idx] = updated
            act.applied = true
            act.createdId = updated.id
            applied.push({ actionId: act.id, op: act.op, id: updated.id, title: updated.title, dueDate: updated.dueDate })
          } else if (act.op === 'reschedule_item') {
            const idx = this.state.items.findIndex((x) => x.id === act.payload.id)
            if (idx < 0) throw Error('找不到要改期的事项 ' + act.payload.id)
            const prev = this.state.items[idx]
            const updated = normalizeItemInput(
              {
                ...act.payload,
                status: prev.status === 'inbox' ? 'open' : prev.status,
              },
              prev,
            )
            this.state.items[idx] = updated
            act.applied = true
            act.createdId = updated.id
            applied.push({ actionId: act.id, op: act.op, id: updated.id, title: updated.title, dueDate: updated.dueDate })
          } else if (act.op === 'delete_item') {
            const idx = this.state.items.findIndex((x) => x.id === act.payload.id)
            if (idx < 0) throw Error('找不到要删除的事项 ' + act.payload.id)
            const removed = this.state.items[idx]
            this.state.items.splice(idx, 1)
            act.applied = true
            act.createdId = removed.id
            applied.push({ actionId: act.id, op: act.op, id: removed.id, title: removed.title })
          } else if (act.op === 'complete_item') {
            const idx = this.state.items.findIndex((x) => x.id === act.payload.id)
            if (idx < 0) throw Error('找不到要完成的事项 ' + act.payload.id)
            const updated = normalizeItemInput({ status: 'done' }, this.state.items[idx])
            this.state.items[idx] = updated
            act.applied = true
            act.createdId = updated.id
            applied.push({ actionId: act.id, op: act.op, id: updated.id, title: updated.title })
          } else if (act.op === 'snooze_item') {
            const idx = this.state.items.findIndex((x) => x.id === act.payload.id)
            if (idx < 0) throw Error('找不到要顺延的事项 ' + act.payload.id)
            const prev = this.state.items[idx]
            const target = act.payload.dueDate || addDays(today, 1)
            const nextDate = target === 'tomorrow' ? addDays(today, 1) : target === 'next_week' ? addDays(today, 7) : target
            const spanDays =
              prev.allDay && prev.dueDate && prev.endDate && prev.endDate > prev.dueDate
                ? Math.max(0, diffDays(prev.dueDate, prev.endDate) || 0)
                : 0
            const nextEndDate = nextDate && spanDays > 0 ? addDays(nextDate, spanDays) : ''
            const updated = normalizeItemInput(
              { dueDate: nextDate, endDate: nextEndDate, focusToday: nextDate === today ? prev.focusToday : false },
              prev,
            )
            this.state.items[idx] = updated
            act.applied = true
            act.createdId = updated.id
            applied.push({ actionId: act.id, op: act.op, id: updated.id, title: updated.title, dueDate: updated.dueDate })
          } else if (act.op === 'add_subscription') {
            const sub = normalizeSubscriptionInput(act.payload, null, today)
            this.state.subscriptions.unshift(sub)
            act.applied = true
            act.createdId = sub.id
            applied.push({ actionId: act.id, op: act.op, id: sub.id, title: sub.name })
          } else if (act.op === 'update_subscription') {
            const idx = this.state.subscriptions.findIndex((x) => x.id === act.payload.id)
            if (idx < 0) throw Error('找不到要更新的订阅 ' + act.payload.id)
            const updated = normalizeSubscriptionInput(act.payload, this.state.subscriptions[idx], today)
            this.state.subscriptions[idx] = updated
            act.applied = true
            act.createdId = updated.id
            applied.push({ actionId: act.id, op: act.op, id: updated.id, title: updated.name })
          } else if (act.op === 'add_goal') {
            const goal = normalizeGoalInput(act.payload, null)
            this.state.goals.unshift(goal)
            act.applied = true
            act.createdId = goal.id
            applied.push({ actionId: act.id, op: act.op, id: goal.id, title: goal.title })
          } else if (act.op === 'log_checkin') {
            const targetDate = sanitizeDate(act.payload.date) || today
            const energy = ENERGY_LEVELS.includes(act.payload.energy) ? act.payload.energy : 'medium'
            const cleanNote = clampStr(act.payload.note, 600)
            const record = { date: targetDate, energy, note: cleanNote, updatedAt: nowIso() }
            const idx = this.state.checkins.findIndex((c) => c.date === targetDate)
            if (idx >= 0) this.state.checkins[idx] = record
            else {
              this.state.checkins.unshift(record)
              this.state.checkins.sort((a, b) => b.date.localeCompare(a.date))
            }
            act.applied = true
            act.createdId = targetDate
            applied.push({ actionId: act.id, op: act.op, id: targetDate, title: `精力 ${energy}` })
          }
        } catch (err) {
          errors.push({ actionId: act.id, error: err.message })
        }
      }

      if (applied.length > 0) {
        proposal.status = 'applied'
        proposal.appliedAt = nowIso()
      } else if (errors.length === 0) {
        proposal.status = 'dismissed'
        proposal.appliedAt = nowIso()
      }
      await this._persist()
      return { applied, errors, snapshot: await this.snapshot() }
    })
  }

  dismissProposal(proposalId) {
    return this._serialize(async () => {
      await this.ensureFresh()
      const proposal = this.state.proposals.find((p) => p.id === proposalId)
      if (!proposal) throw Error('找不到该提案')
      proposal.status = 'dismissed'
      proposal.dismissedAt = nowIso()
      await this._persist()
      return { snapshot: await this.snapshot() }
    })
  }
}

function pruneEmptyFields(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === '' || v === null || v === undefined || v === false) continue
    if (Array.isArray(v) && v.length === 0) continue
    out[k] = v
  }
  return out
}

function compactContextForAgent(snap, { compact = false } = {}) {
  const calendarWin = expandCalendarWindow({
    items: snap.items,
    subscriptions: snap.subscriptions,
    from: snap.today,
    to: addDays(snap.today, 13),
    includeDone: false,
    includeSubscriptions: false,
    includeRecurringPreview: true,
  })

  const summary = {
    openItems: snap.todayView.openCount,
    dailyFocusLimit: snap.settings.dailyFocusLimit,
  }
  if (snap.todayView.inboxCount > 0) summary.inboxCount = snap.todayView.inboxCount
  if (snap.todayView.overdueCount > 0) summary.overdueCount = snap.todayView.overdueCount
  if (snap.todayView.focusCount > 0) summary.focusCount = snap.todayView.focusCount
  if (snap.subscriptionMetrics.monthlyBurn > 0) {
    summary.monthlyBurn = `${snap.subscriptionMetrics.currencySymbol}${snap.subscriptionMetrics.monthlyBurn}`
  }
  if (snap.subscriptionMetrics.annualBurn > 0) {
    summary.annualBurn = `${snap.subscriptionMetrics.currencySymbol}${snap.subscriptionMetrics.annualBurn}`
  }
  if (snap.subscriptionMetrics.upcoming30Count > 0) {
    summary.upcoming30Subs = snap.subscriptionMetrics.upcoming30Count
  }
  if (snap.driftMetrics.focusRatio > 0) summary.focusRatio7d = `${snap.driftMetrics.focusRatio}%`
  if (snap.driftMetrics.choreRatio > 0) summary.choreRatio7d = `${snap.driftMetrics.choreRatio}%`
  if (snap.driftMetrics.driftingCount > 0) summary.driftingGoals = snap.driftMetrics.driftingCount
  if (calendarWin.events.length > 0) summary.upcomingCalendarCount14d = calendarWin.events.length
  if (calendarWin.conflicts.length > 0) summary.calendarConflictCount14d = calendarWin.conflicts.length

  const out = {
    today: snap.today,
    summary,
  }

  if (snap.todayView.todayCheckin) {
    out.todayCheckin = pruneEmptyFields(snap.todayView.todayCheckin)
  }

  if (!compact && snap.todayView.todayEvents.length > 0) {
    out.todayEvents = snap.todayView.todayEvents.slice(0, 12).map((e) =>
      pruneEmptyFields({
        id: e.id,
        dueDate: e.dueDate,
        endDate: e.endDate || '',
        time: e.dueTime,
        endTime: e.endTime || '',
        durationMin: e.durationMin ?? null,
        allDay: Boolean(e.allDay || !e.dueTime),
        location: e.location || '',
        title: e.title,
        goalId: e.goalId,
      }),
    )
  }

  if (calendarWin.events.length > 0) {
    const calLimit = compact ? 12 : 36
    out.upcomingCalendar14d = calendarWin.events.slice(0, calLimit).map((e) =>
      pruneEmptyFields({
        id: e.sourceItemId,
        kind: e.kind,
        title: e.title,
        dueDate: e.dueDate,
        endDate: e.endDate || '',
        dueTime: e.dueTime,
        endTime: e.endTime,
        durationMin: e.durationMin,
        allDay: e.allDay,
        location: e.location,
        recurrence: e.recurrence && e.recurrence !== 'none' ? e.recurrence : '',
        isRecurringPreview: e.isRecurringPreview || false,
        goalId: e.goalId,
      }),
    )
    if (calendarWin.events.length > calLimit) {
      out.upcomingCalendarTruncated = calendarWin.events.length - calLimit
    }
  }

  if (calendarWin.conflicts.length > 0) {
    out.calendarConflicts14d = calendarWin.conflicts.slice(0, compact ? 8 : 12)
  }

  if (snap.todayView.focusItems.length > 0) {
    out.focusAndDueToday = snap.todayView.focusItems.slice(0, compact ? 10 : 16).map((i) =>
      pruneEmptyFields({
        id: i.id,
        kind: i.kind,
        title: i.title,
        dueDate: i.dueDate,
        priority: i.priority,
        focusToday: i.focusToday,
        person: i.person,
        goalId: i.goalId,
      }),
    )
  }

  const inboxItems = snap.items.filter((i) => i.status === 'inbox')
  if (inboxItems.length > 0) {
    out.inboxPreview = inboxItems.slice(0, compact ? 8 : 20).map((i) =>
      pruneEmptyFields({
        id: i.id,
        kind: i.kind,
        title: i.title,
        rawInput: i.rawInput && i.rawInput !== i.title ? i.rawInput : '',
      }),
    )
  }

  if (snap.todayView.commitmentRadar.length > 0) {
    out.commitmentAndWaitingRadar = snap.todayView.commitmentRadar.slice(0, compact ? 8 : 16).map((i) =>
      pruneEmptyFields({
        id: i.id,
        kind: i.kind,
        title: i.title,
        person: i.person,
        dueDate: i.dueDate,
        daysUntil: i.daysUntil,
      }),
    )
  }

  const dueSoonIds = new Set((snap.subscriptionMetrics.dueSoon || []).map((s) => s.id))
  if (!compact && snap.subscriptionMetrics.dueSoon.length > 0) {
    out.dueSoonSubscriptions = snap.subscriptionMetrics.dueSoon.slice(0, 12)
  }

  const activeSubs = snap.subscriptions.filter((s) => s.status !== 'canceled')
  if (activeSubs.length > 0) {
    const subLimit = compact ? 10 : 24
    out.activeSubscriptions = activeSubs.slice(0, subLimit).map((s) =>
      pruneEmptyFields({
        id: s.id,
        name: s.name,
        amount: s.amount,
        currency: s.currency,
        cycle: s.cycle,
        nextBillingDate: s.nextBillingDate,
        category: s.category,
        status: s.status !== 'active' ? s.status : '',
        dueSoon: compact && dueSoonIds.has(s.id) ? true : false,
      }),
    )
    if (activeSubs.length > subLimit) out.activeSubscriptionsTruncated = activeSubs.length - subLimit
  }

  const activeGoals = snap.driftMetrics.goals.filter((g) => g.status === 'active')
  if (activeGoals.length > 0) {
    out.activeGoals = activeGoals.map((g) =>
      pruneEmptyFields({
        id: g.id,
        title: g.title,
        area: g.area,
        openCount: g.openCount,
        done7d: g.done7d,
        libraryHits7d: g.libraryHits7d,
        staleDays: g.staleDays,
        health: g.health,
      }),
    )
  }

  if (snap.driftMetrics.alerts.length > 0) {
    out.driftAlerts = snap.driftMetrics.alerts
  }

  if (!compact) {
    out.energy7d = snap.driftMetrics.energyTrack
    out.libraryActivity = {
      edits7d: snap.libraryActivity?.edits7d || 0,
      unreadPapers: snap.libraryActivity?.unreadPapers || 0,
      recentNotes: (snap.libraryActivity?.recentFiles || []).slice(0, 6),
    }
  } else {
    const edits7d = snap.libraryActivity?.edits7d || 0
    const unreadPapers = snap.libraryActivity?.unreadPapers || 0
    if (edits7d > 0 || unreadPapers > 0) {
      out.libraryActivity = { edits7d, unreadPapers }
    }
  }

  const pendingProposals = snap.proposals.filter((p) => p.status === 'pending')
  if (pendingProposals.length > 0) {
    out.pendingProposals = pendingProposals.map((p) => ({
      id: p.id,
      title: p.title,
      actionCount: p.actions.length,
    }))
  }

  return out
}

export function registerPersonal(ctx, papers, belongs, scope, options = {}) {
  const prompts = options.prompts || null
  const storage = options.storage || new StorageHost(papers.root)
  const store = new PersonalStore(papers.root, {
    storageDir: options.storageDir,
    todayProvider: options.todayProvider,
  })
  void store.snapshot().catch(() => {})
  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

  function authorize(session, op) {
    if (session === 'native-clipper' && (op === 'quickCapture' || op === 'view')) return 'native-clipper'
    return scope(session)
  }

  ctx.connection.fetch.register({
    path: '/api/siling.personal',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        authorize(q.session, q.op)
        if (q.op === 'storage') return json(await storage.handle(request, q.session, q.command))
        await store.ensureFresh()

        if (q.op === 'view') {
          if (Number.isSafeInteger(q.revision) && q.revision === store.state.revision && !q.force) {
            return json({ unchanged: true, revision: store.state.revision, today: store.today() })
          }
          return json(await store.snapshot({ forceLibrary: Boolean(q.force) }))
        }
        if (q.op === 'parsePreview') {
          return json(parseQuickCapture(q.text || '', { today: store.today() }))
        }
        if (q.op === 'quickCapture') {
          return json(await store.quickCapture(q.text || '', q.overrides || {}))
        }
        if (q.op === 'calendar') return json(await store.queryCalendar(q))
        if (q.op === 'scheduleEvent') return json(await store.scheduleEvent(q.event || q))
        if (q.op === 'addItem') return json(await store.addItem(q.item || q))
        if (q.op === 'updateItem') return json(await store.updateItem(q.id, q.patch || q))
        if (q.op === 'toggleDone') return json(await store.toggleDone(q.id))
        if (q.op === 'snoozeItem') return json(await store.snoozeItem(q.id, q.target || 'tomorrow'))
        if (q.op === 'deleteItem') return json(await store.deleteItem(q.id))
        if (q.op === 'archiveDone') return json(await store.archiveDone())
        if (q.op === 'addSubscription') return json(await store.addSubscription(q.subscription || q))
        if (q.op === 'updateSubscription') return json(await store.updateSubscription(q.id, q.patch || q))
        if (q.op === 'advanceSubscription') return json(await store.advanceSubscription(q.id))
        if (q.op === 'deleteSubscription') return json(await store.deleteSubscription(q.id))
        if (q.op === 'addGoal') return json(await store.addGoal(q.goal || q))
        if (q.op === 'updateGoal') return json(await store.updateGoal(q.id, q.patch || q))
        if (q.op === 'deleteGoal') return json(await store.deleteGoal(q.id))
        if (q.op === 'setCheckin') return json(await store.setCheckin(q))
        if (q.op === 'updateSettings') return json(await store.updateSettings(q.settings || q))
        if (q.op === 'applyProposal') return json(await store.applyProposal(q.proposalId, q.actionIds))
        if (q.op === 'dismissProposal') return json(await store.dismissProposal(q.proposalId))
        if (q.op === 'newChat') return json(await store.resetChatSession())
        throw Error('未知个人管理操作')
      } catch (e) {
        return json({ error: e.message }, 400)
      }
    },
  })

  ctx.systemPrompt.context({
    name: 'siling:personal',
    order: 130,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const session = agent?.session
      if (!belongs(session) || !PERSONAL_SESSION_RE.test(session.id)) return ''
      const snap = store.snapshotSync()
      const guide = prompts ? prompts.getTextSyncFallback('personal.chat') : getDefaultPromptText('personal.chat')
      return guide + '\n' + JSON.stringify(compactContextForAgent(snap, { compact: true }))
    },
  })

  const notifyPersonalHub = (action, entityId = '') => {
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    hub?.notifyWorkspaceUpdated?.({ workspace: 'personal', module: 'personal', action, entityId })
  }

  const PERSONAL_ACTION_SPECS = Object.freeze([
    {
      name: 'storage',
      module: 'personal',
      mutating: false,
      description: '只读查看本机存储摘要、缓存建议、可复制与清理候选、出门前缺少的项目数量和空间。未指定范围先请用户选择，文件清单及确认仅在存储管理界面操作。',
      params: '{}',
    },
    {
      name: 'snapshot',
      module: 'personal',
      mutating: false,
      description: '读取今日日程、聚焦待办、收件箱、承诺/等待雷达、近期续费、目标停滞天数、近 7 天精力节律与未来 14 天日历摘要',
      params: '{}',
    },
    {
      name: 'search',
      module: 'personal',
      mutating: false,
      description: '按关键词检索事项、承诺、等待、订阅与目标',
      params: '{ query }',
    },
    {
      name: 'calendar',
      module: 'personal',
      mutating: false,
      description: '查询指定日期区间的日历排期、周期实例、时间冲突与每日空闲/忙碌时段',
      params: '{ from?, to?, includeAllKinds?, includeDone?, includeSubscriptions? }',
    },
    {
      name: 'schedule',
      module: 'personal',
      mutating: true,
      humanGated: false,
      description: '在个人管家日历表上直接新增一条明确要求安排的结构化日程（自动同步 UI 并返回冲突检测）',
      params: '{ title, dueDate|date|start, endDate?, dueTime|startTime?, endTime|end?, durationMin?, allDay?, location?, person?, recurrence?, goalId?, kind?, priority?, notes? } | { event: {...} }',
    },
    {
      name: 'capture',
      module: 'personal',
      mutating: true,
      humanGated: false,
      description: '单条明确要求记录的自然语言随手记/待办/日程/承诺/订阅直接快录',
      params: '{ text, overrides?: { kind?, dueDate?, endDate?, dueTime?, durationMin?, allDay?, location?, startDate?, priority?, person?, goalId? } }',
    },
    {
      name: 'log_checkin',
      module: 'personal',
      mutating: true,
      humanGated: false,
      description: '记录用户明确提供的今日（或指定日期）精力状态与简短备注',
      params: '{ energy: "high"|"medium"|"low", date?, note? }',
    },
    {
      name: 'propose',
      module: 'personal',
      mutating: true,
      humanGated: true,
      description: '提交批量拆解、晨晚规划、日历改期/冲突重排/删除、收件箱整理、账单录入、顺延或防偏航调整提案卡片供界面勾选确认',
      params: '{ title, summary?, source: "triage"|"morning_plan"|"evening_review"|"bill_import"|"drift_check"|"calendar_plan"|"chat", actions: [{ op: "add_item"|"update_item"|"reschedule_item"|"complete_item"|"snooze_item"|"delete_item"|"add_subscription"|"update_subscription"|"add_goal"|"log_checkin", label?, reason?, payload: {} }] }',
    },
  ])

  async function executePersonalAction(args = {}) {
    if (args.action === 'storage') return storage.invoke({ op: 'summary' })
    if (args.action === 'snapshot') {
      const snap = await store.snapshot()
      return compactContextForAgent(snap)
    }
    if (args.action === 'search') {
      await store.ensureFresh()
      return store.search(args.query || '')
    }
    if (args.action === 'calendar') {
      return await store.queryCalendar({
        from: args.from,
        to: args.to,
        includeAllKinds: args.includeAllKinds,
        includeDone: args.includeDone,
        includeSubscriptions: args.includeSubscriptions,
      })
    }
    if (args.action === 'schedule') {
      const payload = args.event && typeof args.event === 'object' ? { ...args.event } : { ...args }
      delete payload.action
      delete payload.event
      const res = await store.scheduleEvent(payload)
      notifyPersonalHub('schedule', res.event.id)
      return {
        status: '已加入日历',
        id: res.event.id,
        kind: res.event.kind,
        title: res.event.title,
        dueDate: res.event.dueDate,
        endDate: res.event.endDate,
        dueTime: res.event.dueTime,
        endTime: res.span?.endTime || '',
        durationMin: res.event.durationMin,
        allDay: res.event.allDay,
        location: res.event.location,
        recurrence: res.event.recurrence,
        duplicateHint: res.duplicateHint,
        conflicts: res.conflicts,
      }
    }
    if (args.action === 'capture') {
      const res = await store.quickCapture(args.text || '', args.overrides || {})
      notifyPersonalHub('capture', res.created.id)
      const span = res.recordType === 'item' ? computeEventSpan(res.created) : null
      const conflicts =
        res.recordType === 'item'
          ? detectTimeConflicts(res.created, store.state.items, res.created.id)
          : []
      return {
        status: '已记入',
        recordType: res.recordType,
        id: res.created.id,
        title: res.recordType === 'subscription' ? res.created.name : res.created.title,
        dueDate: res.created.dueDate || '',
        endDate: res.created.endDate || '',
        dueTime: res.created.dueTime || '',
        endTime: span?.endTime || '',
        durationMin: res.created.durationMin ?? null,
        allDay: res.created.allDay,
        location: res.created.location || '',
        conflicts,
        signals: res.parsed.signals,
      }
    }
    if (args.action === 'log_checkin') {
      const res = await store.setCheckin({
        date: args.date,
        energy: args.energy,
        note: args.note || '',
      })
      notifyPersonalHub('log_checkin', res.checkin.date)
      return {
        status: '已记录精力打卡',
        checkin: res.checkin,
      }
    }
    if (args.action === 'propose') {
      const res = await store.addProposal({
        title: args.title,
        summary: args.summary,
        source: args.source,
        actions: args.actions,
      })
      notifyPersonalHub('propose', res.proposal.id)
      return {
        status: '已推送至界面待确认',
        proposalId: res.proposal.id,
        title: res.proposal.title,
        actionCount: res.proposal.actions.length,
        duplicates: res.proposal.actions
          .filter((a) => a.duplicateHint)
          .map((a) => ({ label: a.label, duplicateHint: a.duplicateHint })),
        conflicts: res.proposal.actions
          .filter((a) => a.conflictHint)
          .map((a) => ({ label: a.label, conflictHint: a.conflictHint })),
      }
    }
    throw Error(`未知个人管家动作: ${String(args.action)}`)
  }

  ctx.tools.register({
    name: 'personal_manager',
    description:
      'Operate the Personal Manager state and interactive schedule calendar. Use storage for a read-only disk and travel summary. Ask for scope when missing and direct users to 存储管理 for file lists and confirmations. Use snapshot/search/calendar to inspect tasks, events, free slots, and time conflicts; use schedule to directly add one explicitly requested calendar event (with date/time/duration/location/recurrence), capture for one natural-language item, or log_checkin for explicitly provided daily energy; use propose (including add_item, update_item, reschedule_item, delete_item, etc.) for batches, modifications, rescheduling, or deletions requiring GUI confirmation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['snapshot', 'search', 'storage', 'calendar', 'schedule', 'capture', 'log_checkin', 'propose'] },
        query: { type: 'string' },
        from: { type: 'string', description: 'Calendar query start date (YYYY-MM-DD)' },
        to: { type: 'string', description: 'Calendar query end date (YYYY-MM-DD)' },
        includeAllKinds: { type: 'boolean' },
        includeDone: { type: 'boolean' },
        includeSubscriptions: { type: 'boolean' },
        text: { type: 'string' },
        overrides: { type: 'object' },
        energy: { type: 'string', enum: ['high', 'medium', 'low'] },
        note: { type: 'string' },
        event: {
          type: 'object',
          description:
            'Structured calendar event payload for action="schedule": { title, dueDate|date|start, endDate, dueTime|startTime, endTime|end, durationMin, allDay, location, person, recurrence, goalId, priority, notes, kind }',
        },
        title: { type: 'string' },
        dueDate: { type: 'string' },
        date: { type: 'string' },
        endDate: { type: 'string' },
        dueTime: { type: 'string' },
        startTime: { type: 'string' },
        endTime: { type: 'string' },
        start: { type: 'string' },
        end: { type: 'string' },
        durationMin: { type: 'number' },
        allDay: { type: 'boolean' },
        location: { type: 'string' },
        person: { type: 'string' },
        recurrence: { type: 'string', enum: RECURRENCES },
        goalId: { type: 'string' },
        kind: { type: 'string', enum: ITEM_KINDS },
        priority: { type: 'string', enum: PRIORITIES },
        notes: { type: 'string' },
        summary: { type: 'string' },
        source: {
          type: 'string',
          enum: ['triage', 'morning_plan', 'evening_review', 'bill_import', 'drift_check', 'calendar_plan', 'chat'],
        },
        actions: {
          type: 'array',
          maxItems: 30,
          items: {
            type: 'object',
            required: ['op', 'payload'],
            properties: {
              op: {
                type: 'string',
                enum: [
                  'add_item',
                  'update_item',
                  'reschedule_item',
                  'complete_item',
                  'snooze_item',
                  'delete_item',
                  'add_subscription',
                  'update_subscription',
                  'add_goal',
                  'log_checkin',
                ],
              },
              label: { type: 'string' },
              reason: { type: 'string' },
              payload: { type: 'object' },
            },
          },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      if (!belongs(agent?.session)) throw Error('此工具仅供 Library 工作目录中的会话使用')
      const res = await executePersonalAction(args)
      return JSON.stringify(res)
    },
  })

  // Register cross-runtime WorkspaceAdapter with AgentHub when available
  // so Codex / Antigravity sessions opened inside Personal Manager receive
  // live state context and can submit human-confirmed proposals via MCP / bridge CLI.
  ctx.inject?.(['agentHub'], (hubCtx) => {
    const dispose = hubCtx.agentHub.registerWorkspaceAdapter('personal', {
      actions: PERSONAL_ACTION_SPECS.map((s) => s.name),
      actionSpecs: PERSONAL_ACTION_SPECS,
      async getContext({ module, extra }) {
        if (module === 'personal-general') return null
        const snap = await store.snapshot()
        const baseGuide = prompts?.getTextSyncFallback?.('personal.chat') || getDefaultPromptText('personal.chat')
        let skillBody = ''
        if (extra?.noLocalFiles) {
          skillBody = await readFile(join(papers.root, 'skills/personal-manager/SKILL.md'), 'utf8').catch(() => '')
        }
        return {
          promptGuide: skillBody ? `${baseGuide}\n\n${skillBody.trim()}` : baseGuide,
          summaryText: JSON.stringify(compactContextForAgent(snap, { compact: Boolean(extra?.promptCompact) })),
          availableActions: extra?.promptCompact
            ? PERSONAL_ACTION_SPECS.map(spec => spec.name === 'propose'
              ? { ...spec, params: '{ title, source, actions: [{ op, payload }] }' }
              : spec)
            : PERSONAL_ACTION_SPECS,
        }
      },
      async executeAction({ action, args = {} }) {
        return executePersonalAction({ ...args, action })
      },
    })
    hubCtx.effect?.(() => dispose)
  })

  return { store, executeAction: executePersonalAction }
}
