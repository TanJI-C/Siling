const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
const SHANGHAI_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export const ITEM_KINDS = ['todo', 'event', 'commitment', 'waiting', 'life']
export const ITEM_STATUSES = ['inbox', 'open', 'done', 'archived']
export const PRIORITIES = ['high', 'normal', 'low']
export const RECURRENCES = ['none', 'daily', 'weekly', 'biweekly', 'monthly', 'quarterly', 'yearly']
export const SUB_CYCLES = ['monthly', 'yearly', 'quarterly', 'weekly', 'once']
export const SUB_STATUSES = ['active', 'cancel_watch', 'paused', 'canceled']
export const GOAL_HORIZONS = ['weekly', 'monthly', 'quarterly', 'ongoing']
export const GOAL_STATUSES = ['active', 'paused', 'done']
export const ENERGY_LEVELS = ['high', 'medium', 'low']

export const DEFAULT_FX_RATES = {
  CNY: 1,
  USD: 7.2,
  EUR: 7.8,
  HKD: 0.92,
  JPY: 0.048,
  GBP: 9.1,
}

export const CURRENCY_SYMBOLS = {
  CNY: '¥',
  USD: '$',
  EUR: '€',
  HKD: 'HK$',
  JPY: 'JP¥',
  GBP: '£',
}

export const KIND_LABELS = {
  todo: '待办',
  event: '日程',
  commitment: '承诺 · 我欠谁',
  waiting: '等待 · 谁欠我',
  life: '生活事务',
  subscription: '账户订阅',
}

export const CYCLE_LABELS = {
  monthly: '每月',
  yearly: '每年',
  quarterly: '每季',
  weekly: '每周',
  once: '一次性',
}

const WEEKDAY_MAP = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
}

const STOP_PERSONS = new Set([
  '我',
  '自己',
  '一下',
  '一个',
  '这个',
  '那个',
  '大家',
  '他们',
  '她们',
  '别人',
  '今天',
  '明天',
  '后天',
  '下周',
  '本周',
  '这周',
  '提醒',
  '确认',
  '回复',
  '时间',
  '邮件',
  '信息',
  '消息',
])

const SUB_CATEGORIES = [
  { name: 'AI 与算力', re: /\b(openai|chatgpt|gpt|claude|anthropic|cursor|copilot|gemini|deepseek|perplexity|midjourney|poe|runpod|modal|huggingface|hf|colab|api)\b|AI|大模型|算力|会员/i },
  { name: '云与开发', re: /\b(github|vercel|cloudflare|aws|gcp|azure|aliyun|tencent|vps|hetzner|digitalocean|railway|fly\.io|supabase|domain|icloud|dropbox|onedrive|google one|1password|bitwarden)\b|域名|服务器|云盘|网盘|主机|梯子|机场|代理|VPN/i },
  { name: '效率软件', re: /\b(notion|obsidian|raycast|linear|figma|readwise|sunsama|todoist|things|setapp|adobe|office|microsoft 365|wps|craft|bear|arc)\b|笔记|效率|办公/i },
  { name: '影音内容', re: /\b(netflix|spotify|youtube|apple music|bilibili|disney|hbo|steam|xbox|playstation|kindle|weread|audible|substack|medium)\b|B站|大会员|视频|音乐|会员|网易云|QQ音乐|微信读书|极客时间|得到/i },
  { name: '生活固定', re: /房租|宽带|话费|手机套餐|电费|水费|燃气|物业|健身房|医保|保险|车位|停车/i },
]

export function todayInShanghai(now = new Date()) {
  return SHANGHAI_DATE_FMT.format(now)
}

export function timeInShanghai(now = new Date()) {
  return SHANGHAI_TIME_FMT.format(now)
}

export function isValidDateStr(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false
  const [y, m, d] = str.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function toUtcDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d))
}

function formatUtcDate(dt) {
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function addDays(dateStr, days) {
  if (!isValidDateStr(dateStr)) return ''
  const dt = toUtcDate(dateStr)
  dt.setUTCDate(dt.getUTCDate() + days)
  return formatUtcDate(dt)
}

export function addMonthsClamped(dateStr, months) {
  if (!isValidDateStr(dateStr)) return ''
  const [y, m, d] = dateStr.split('-').map(Number)
  const totalMonths = y * 12 + (m - 1) + months
  const ny = Math.floor(totalMonths / 12)
  const nm = ((totalMonths % 12) + 12) % 12
  const maxDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate()
  return formatUtcDate(new Date(Date.UTC(ny, nm, Math.min(d, maxDay))))
}

export function diffDays(fromDateStr, toDateStr) {
  if (!isValidDateStr(fromDateStr) || !isValidDateStr(toDateStr)) return null
  const ms = toUtcDate(toDateStr).getTime() - toUtcDate(fromDateStr).getTime()
  return Math.round(ms / 86_400_000)
}

export function weekdayOf(dateStr) {
  if (!isValidDateStr(dateStr)) return 0
  return toUtcDate(dateStr).getUTCDay()
}

export function weekdayLabel(dateStr) {
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return isValidDateStr(dateStr) ? names[weekdayOf(dateStr)] : ''
}

export function advanceCycleDate(dateStr, cycle, fallbackToday = todayInShanghai()) {
  const base = isValidDateStr(dateStr) ? dateStr : fallbackToday
  if (cycle === 'daily') return addDays(base, 1)
  if (cycle === 'weekly') return addDays(base, 7)
  if (cycle === 'biweekly') return addDays(base, 14)
  if (cycle === 'monthly') return addMonthsClamped(base, 1)
  if (cycle === 'quarterly') return addMonthsClamped(base, 3)
  if (cycle === 'yearly') return addMonthsClamped(base, 12)
  return base
}

function nextDayOfMonth(dayNum, today) {
  const [y, m, d] = today.split('-').map(Number)
  const clampedThis = Math.min(dayNum, new Date(Date.UTC(y, m, 0)).getUTCDate())
  if (clampedThis >= d) {
    return formatUtcDate(new Date(Date.UTC(y, m - 1, clampedThis)))
  }
  const nextMonthFirst = addMonthsClamped(`${y}-${String(m).padStart(2, '0')}-01`, 1)
  const [ny, nm] = nextMonthFirst.split('-').map(Number)
  const clampedNext = Math.min(dayNum, new Date(Date.UTC(ny, nm, 0)).getUTCDate())
  return formatUtcDate(new Date(Date.UTC(ny, nm - 1, clampedNext)))
}

function resolveMonthDay(yearOpt, month, day, today) {
  const [ty] = today.split('-').map(Number)
  const y = yearOpt || ty
  const maxDay = new Date(Date.UTC(y, month, 0)).getUTCDate()
  const candidate = formatUtcDate(new Date(Date.UTC(y, month - 1, Math.min(day, maxDay))))
  if (!yearOpt) {
    const delta = diffDays(today, candidate)
    if (delta !== null && delta < -30) {
      const ny = ty + 1
      const maxNext = new Date(Date.UTC(ny, month, 0)).getUTCDate()
      return formatUtcDate(new Date(Date.UTC(ny, month - 1, Math.min(day, maxNext))))
    }
  }
  return candidate
}

function resolveWeekday(prefix, dayChar, today) {
  const target = WEEKDAY_MAP[dayChar]
  if (target === undefined) return ''
  const todayWd = weekdayOf(today)
  // Convert Sunday=0 to Monday-based week index (Mon=1..Sun=7) for Chinese "本周/下周" semantics.
  const todayMon = todayWd === 0 ? 7 : todayWd
  const targetMon = target === 0 ? 7 : target
  if (prefix === '下周' || prefix === '下星期') {
    const delta = 7 - todayMon + targetMon
    return addDays(today, delta)
  }
  if (prefix === '本周' || prefix === '这周') {
    return addDays(today, targetMon - todayMon)
  }
  // Bare "周X" / "星期X": pick today or next upcoming occurrence.
  let delta = target - todayWd
  if (delta < 0) delta += 7
  return addDays(today, delta)
}

function extractTags(text) {
  const tags = []
  const cleaned = text.replace(/(^|\s)#([A-Za-z0-9_\-\u4e00-\u9fff]{1,24})/g, (_, lead, tag) => {
    if (!/^\d+$/.test(tag) && !tags.includes(tag)) tags.push(tag)
    return lead
  })
  return { tags, cleaned }
}

function extractTime(text) {
  let dueTime = ''
  // Explicit 24h HH:MM
  const hhmm = text.match(/(?:^|[^\d:])([01]?\d|2[0-3]):([0-5]\d)(?!\d)/)
  if (hhmm) {
    dueTime = `${String(Number(hhmm[1])).padStart(2, '0')}:${hhmm[2]}`
    return { dueTime, matched: hhmm[0] }
  }
  // Chinese clock expression: 下午3点半 / 上午10点15分 / 今晚8点 / 15点
  const zh = text.match(/(今早|明早|早上|上午|中午|下午|傍晚|晚上|今晚|明晚)?\s*([0-2]?\d)\s*点(?:(半)|([0-5]?\d)\s*分?)?/)
  if (zh) {
    const period = zh[1] || ''
    let hour = Number(zh[2])
    const minute = zh[3] ? 30 : zh[4] ? Number(zh[4]) : 0
    if (hour <= 23 && minute <= 59) {
      if ((period === '下午' || period === '傍晚' || period === '晚上' || period === '今晚' || period === '明晚') && hour >= 1 && hour <= 11) {
        hour += 12
      } else if (period === '中午' && hour >= 1 && hour <= 5) {
        hour += 12
      }
      dueTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
      return { dueTime, matched: zh[0], period }
    }
  }
  return { dueTime: '', matched: '', period: '' }
}

function extractDateAndRecurrence(text, today) {
  let dueDate = ''
  let recurrence = 'none'
  let reminderDays = 0
  const dateSignals = []

  // Reminder lead time: 提前2个月 / 提前14天 / 提前1周
  const rem = text.match(/提前\s*(\d{1,3})\s*(天|日|周|星期|个月|月)/)
  if (rem) {
    const n = Number(rem[1])
    const unit = rem[2]
    reminderDays = unit.includes('月') ? n * 30 : unit.includes('周') || unit.includes('星期') ? n * 7 : n
    dateSignals.push(`提前${n}${unit}提醒`)
  }

  // Recurrence cues
  if (/每天|每日/.test(text)) recurrence = 'daily'
  else if (/每两周|隔周/.test(text)) recurrence = 'biweekly'
  else if (/每周|每星期|\/周/.test(text)) recurrence = 'weekly'
  else if (/每季度|每季|季付|\/季/.test(text)) recurrence = 'quarterly'
  else if (/每年|年付|年费|\/年|yearly|annual/i.test(text)) recurrence = 'yearly'
  else if (/每月|月付|月费|\/月|monthly/i.test(text)) recurrence = 'monthly'

  // 1. ISO date
  const iso = text.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/)
  if (iso) {
    const cand = `${iso[1]}-${String(Number(iso[2])).padStart(2, '0')}-${String(Number(iso[3])).padStart(2, '0')}`
    if (isValidDateStr(cand)) dueDate = cand
  }

  // 2. YYYY年M月D日/号
  if (!dueDate) {
    const ymd = text.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*[日号]?)?/)
    if (ymd) {
      const m = Number(ymd[2])
      const d = ymd[3] ? Number(ymd[3]) : 1
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        dueDate = resolveMonthDay(Number(ymd[1]), m, d, today)
      }
    }
  }

  // 3. 明年M月(D日/号)?
  if (!dueDate) {
    const nextYr = text.match(/明年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*[日号]?)?/)
    if (nextYr) {
      const ty = Number(today.slice(0, 4)) + 1
      const m = Number(nextYr[1])
      const d = nextYr[2] ? Number(nextYr[2]) : 1
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        dueDate = resolveMonthDay(ty, m, d, today)
      }
    }
  }

  // 4. 每月D号/日 or D号扣款/续费
  if (!dueDate) {
    const dom = text.match(/(?:每月|下个月)?\s*(\d{1,2})\s*[号日](?:扣款|扣费|续费|交|还|到期)?/)
    if (dom) {
      const dayNum = Number(dom[1])
      const prefixMonthly = /每月/.test(dom[0])
      const prefixNextMonth = /下个月/.test(dom[0])
      const billingCue = /扣款|扣费|续费|交|还|到期/.test(dom[0])
      if (dayNum >= 1 && dayNum <= 31 && (prefixMonthly || prefixNextMonth || billingCue)) {
        if (prefixNextMonth) {
          const nm = addMonthsClamped(today.slice(0, 8) + '01', 1)
          const [ny, nmo] = nm.split('-').map(Number)
          const clamped = Math.min(dayNum, new Date(Date.UTC(ny, nmo, 0)).getUTCDate())
          dueDate = formatUtcDate(new Date(Date.UTC(ny, nmo - 1, clamped)))
        } else {
          dueDate = nextDayOfMonth(dayNum, today)
        }
        if (prefixMonthly && recurrence === 'none') recurrence = 'monthly'
      }
    }
  }

  // 5. M月D日/号
  if (!dueDate) {
    const md = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/)
    if (md) {
      const m = Number(md[1])
      const d = Number(md[2])
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        dueDate = resolveMonthDay(null, m, d, today)
      }
    }
  }

  // 6. Relative offset: N天后 / N周后 / N个月后
  if (!dueDate) {
    const rel = text.match(/(\d{1,3})\s*(天|日|周|星期|个月|月)(?:后|之后|以后)/)
    if (rel) {
      const n = Number(rel[1])
      const unit = rel[2]
      if (unit.includes('月')) dueDate = addMonthsClamped(today, n)
      else if (unit.includes('周') || unit.includes('星期')) dueDate = addDays(today, n * 7)
      else dueDate = addDays(today, n)
    }
  }

  // 7. Weekday: 下周三 / 本周五 / 周四
  if (!dueDate) {
    const wd = text.match(/(下周|下星期|本周|这周|周|星期)([一二三四五六日天])/)
    if (wd) {
      dueDate = resolveWeekday(wd[1], wd[2], today)
    }
  }

  // 8. Today / Tomorrow / Day after tomorrow
  if (!dueDate) {
    if (/大后天/.test(text)) dueDate = addDays(today, 3)
    else if (/后天/.test(text)) dueDate = addDays(today, 2)
    else if (/明天|明日|明早|明晚/.test(text)) dueDate = addDays(today, 1)
    else if (/今天|今日|今早|今晚|月底/.test(text)) {
      if (/月底/.test(text)) {
        const [y, m] = today.split('-').map(Number)
        const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
        dueDate = formatUtcDate(new Date(Date.UTC(y, m - 1, last)))
      } else {
        dueDate = today
      }
    }
  }

  return { dueDate, recurrence, reminderDays, dateSignals }
}

function extractMoney(text) {
  const patterns = [
    { re: /(?:US\$|\$)\s*(\d+(?:\.\d{1,2})?)/i, currency: 'USD' },
    { re: /HK\$\s*(\d+(?:\.\d{1,2})?)/i, currency: 'HKD' },
    { re: /(?:¥|￥)\s*(\d+(?:\.\d{1,2})?)/, currency: 'CNY' },
    { re: /€\s*(\d+(?:\.\d{1,2})?)/, currency: 'EUR' },
    { re: /£\s*(\d+(?:\.\d{1,2})?)/, currency: 'GBP' },
    { re: /(\d+(?:\.\d{1,2})?)\s*(?:美元|美金|刀|USD\b)/i, currency: 'USD' },
    { re: /(\d+(?:\.\d{1,2})?)\s*(?:欧元|EUR\b)/i, currency: 'EUR' },
    { re: /(\d+(?:\.\d{1,2})?)\s*(?:港币|港元|HKD\b)/i, currency: 'HKD' },
    { re: /(\d+(?:\.\d{1,2})?)\s*(?:英镑|GBP\b)/i, currency: 'GBP' },
    { re: /(\d+(?:\.\d{1,2})?)\s*(?:日元|JPY\b)/i, currency: 'JPY' },
    { re: /(\d+(?:\.\d{1,2})?)\s*(?:元|块钱|块|RMB\b|CNY\b)/i, currency: 'CNY' },
  ]
  for (const p of patterns) {
    const m = text.match(p.re)
    if (m) {
      const amount = Number(m[1])
      if (Number.isFinite(amount) && amount > 0) {
        return { amount, currency: p.currency, matched: m[0] }
      }
    }
  }
  return { amount: 0, currency: 'CNY', matched: '' }
}

function cleanPersonCandidate(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^(一下|一个|给|向|找)/, '')
    .replace(/(说好|确认|回复|发|交|批完|审批|联系|反馈|的|前|后|那边|那里).*$/, '')
    .trim()
  if (!cleaned || cleaned.length > 14 || STOP_PERSONS.has(cleaned)) return ''
  return cleaned
}

function extractPersonAndRelation(text) {
  // Explicit @person
  const at = text.match(/(?:^|\s)@([A-Za-z0-9_\-\u4e00-\u9fff]{1,16})/)
  const explicitAt = at ? cleanPersonCandidate(at[1]) : ''

  // Waiting on someone ("等 OpenAI 批完...", "等王老师回复", "催一下财务报销")
  const waitPatterns = [
    /(?:等待|等)\s*([A-Za-z0-9_\-\u4e00-\u9fff]{1,14}?)\s*(?:回复|反馈|确认|审批|批完|批复|通过|审核|发来|发我|给|回|通知|消息|结果|开源|上线|签字)/,
    /(?:催一下|催|跟进)\s*([A-Za-z0-9_\-\u4e00-\u9fff]{1,12})/,
  ]
  for (const re of waitPatterns) {
    const m = text.match(re)
    if (m) {
      const person = cleanPersonCandidate(m[1]) || explicitAt
      return { kindHint: 'waiting', direction: 'theirs', person }
    }
  }
  if (/等待.*回复|等.*结果|还没动静就催|等.*批/.test(text)) {
    return { kindHint: 'waiting', direction: 'theirs', person: explicitAt }
  }

  // Commitment to someone ("把数据发给王老师", "答应小李周五前交稿", "回复张教授邮件")
  const commitPatterns = [
    /(?:发给|交给|提交给|同步给|转给|寄给|还给|反馈给|汇报给|回复给)\s*([A-Za-z0-9_\-\u4e00-\u9fff]{1,12})/,
    /(?:答应|承诺)\s*([A-Za-z0-9_\-\u4e00-\u9fff]{1,10})/,
    /跟\s*([A-Za-z0-9_\-\u4e00-\u9fff]{1,10})\s*(?:说好|约好|承诺)/,
    /回复\s*([A-Za-z0-9_\-\u4e00-\u9fff]{1,10}?)(?:的?邮件|消息|微信|一下|$|[，,。])/,
  ]
  for (const re of commitPatterns) {
    const m = text.match(re)
    if (m) {
      const person = cleanPersonCandidate(m[1]) || explicitAt
      if (person || /答应|承诺|说好/.test(text)) {
        return { kindHint: 'commitment', direction: 'mine', person }
      }
    }
  }

  return { kindHint: '', direction: '', person: explicitAt }
}

export function inferSubscriptionCategory(text) {
  for (const cat of SUB_CATEGORIES) {
    if (cat.re.test(text)) return cat.name
  }
  return '其他订阅'
}

function extractSubscriptionName(text, moneyMatched, accountMatched = '') {
  let s = text
  if (moneyMatched) s = s.replace(moneyMatched, ' ')
  if (accountMatched) s = s.replace(accountMatched, ' ')
  s = s
    .replace(/^(?:新增|添加|记一下|记录)?\s*(?:订阅|会员|账单)[:：]?\s*/, '')
    .replace(/(?:放|归类到?|分类[:：]?)\s*[^\s，,。；;]+/g, ' ')
    .replace(/(?:用|走|扣)\s*[^\s，,。；;]*(?:卡|支付宝|微信|Apple Pay|PayPal|信用卡)/gi, ' ')
    .replace(/提前\s*\d+\s*(?:天|日|周|个月|月)(?:提醒)?/g, ' ')
    .replace(/(?:每月|每年|每季度|每季|每周|月付|年付|季付|自动续费|续费|扣款|扣费|账单|\/月|\/年|\/季|\/周)/gi, ' ')
    .replace(/(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}月\d{1,2}[日号]|\d{1,2}[号日])/g, ' ')
    .replace(/[，,。；;、()（）]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.slice(0, 64) || text.slice(0, 48).trim()
}

function extractAccountHint(text) {
  const m = text.match(/(?:用|走|绑定|付款方式[:：]?)\s*([A-Za-z0-9\u4e00-\u9fff._\-+@]{2,24}(?:卡|支付宝|微信|PayPal|Apple Pay|Stripe|招行|工行|建行|中行)?)/i)
  if (m) return m[1].trim()
  const known = text.match(/(招商信用卡|招行卡|支付宝|微信支付|Apple Pay|PayPal|Visa|Mastercard)/i)
  return known ? known[1] : ''
}

function extractCategoryOverride(text) {
  const m = text.match(/(?:放|归类到?|分类[:：]?)\s*([A-Za-z0-9\u4e00-\u9fff/&_-]{2,18})/)
  return m ? m[1].trim() : ''
}

export function looksComplexForAI(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return { complex: false, reason: '' }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length >= 2) {
    return { complex: true, reason: `检测到 ${lines.length} 行内容，适合用 AI 批量拆解为多条提案` }
  }
  if (text.length >= 90) {
    return { complex: true, reason: '较长自然段，可用 AI 拆解出隐含待办、承诺与日程' }
  }
  const clauseCount = text.split(/[，,；;。]/).map((s) => s.trim()).filter((s) => s.length >= 6).length
  if (clauseCount >= 3 && /顺便|另外|还有|并且|同时|以及/.test(text)) {
    return { complex: true, reason: '包含多个并列事项，建议用 AI 拆分为独立条目' }
  }
  return { complex: false, reason: '' }
}

export function parseQuickCapture(rawInput, options = {}) {
  const today = options.today || todayInShanghai()
  const raw = String(rawInput || '').trim()
  if (!raw) {
    return {
      empty: true,
      recordType: 'item',
      kind: 'todo',
      title: '',
      fields: {},
      signals: [],
      complexForAI: false,
      complexReason: '',
    }
  }

  const singleLine = raw
    .replace(/^[\s\-*•]+/, '')
    .replace(/^\[\s*\]\s*/, '')
    .replace(/^(?:记一下|提醒我|帮我记一下|待办[:：]?)\s*/, '')
    .trim()

  const { tags, cleaned: noTags } = extractTags(singleLine)
  const complexity = looksComplexForAI(raw)
  const money = extractMoney(noTags)
  const { dueDate, recurrence, reminderDays, dateSignals } = extractDateAndRecurrence(noTags, today)
  const { dueTime } = extractTime(noTags)
  const rel = extractPersonAndRelation(noTags)

  let priority = 'normal'
  if (/(?:^|\s)[!！]?p1\b|紧急|很急|必须|重要|!!|高优/i.test(noTags)) priority = 'high'
  else if (/(?:^|\s)p3\b|不急|有空再|顺便|低优/i.test(noTags)) priority = 'low'

  const focusToday = /今天必须|今日必做|今日聚焦|\*今日/.test(noTags) || (dueDate === today && priority === 'high')

  const subKeywords = /订阅|会员|续费|扣款|扣费|套餐|自动续费|月付|年付|季付|账单|宽带|话费|房租|\b(pro|plus|max|cloud|api|vps|gpt|claude|cursor|copilot|netflix|spotify|icloud|notion|github)\b/i
  const isSubscription =
    money.amount > 0 &&
    (recurrence !== 'none' || subKeywords.test(noTags)) &&
    !/(?:买|花了|报销|请客|打车|吃饭)/.test(noTags)

  const signals = []
  if (isSubscription) {
    const cycle = SUB_CYCLES.includes(recurrence) ? recurrence : /年/.test(noTags) ? 'yearly' : /季/.test(noTags) ? 'quarterly' : /周/.test(noTags) ? 'weekly' : 'monthly'
    const account = extractAccountHint(noTags)
    const name = extractSubscriptionName(noTags, money.matched, account)
    const category = extractCategoryOverride(noTags) || inferSubscriptionCategory(noTags)
    const nextBillingDate = dueDate || advanceCycleDate(today, cycle, today)
    const effectiveReminder = reminderDays || (cycle === 'yearly' ? 14 : 3)
    const sym = CURRENCY_SYMBOLS[money.currency] || `${money.currency} `
    signals.push('账户订阅')
    signals.push(`${sym}${money.amount}/${CYCLE_LABELS[cycle] || cycle}`)
    if (nextBillingDate) signals.push(`下次 ${nextBillingDate}`)
    if (category) signals.push(category)
    if (account) signals.push(account)
    return {
      empty: false,
      recordType: 'subscription',
      kind: 'subscription',
      title: name,
      fields: {
        name,
        amount: money.amount,
        currency: money.currency,
        cycle,
        nextBillingDate,
        reminderDays: effectiveReminder,
        category,
        account,
        autoRenew: !/不自动续费|手动续费/.test(noTags),
        status: /待取消|取消|退订/.test(noTags) ? 'cancel_watch' : 'active',
        notes: '',
      },
      signals,
      complexForAI: complexity.complex,
      complexReason: complexity.reason,
    }
  }

  // Classify item kind
  let kind = 'todo'
  let direction = ''
  let person = rel.person || ''

  const eventRe = /开会|例会|组会|1on1|1v1|约了|复诊|看牙|牙医|面试|答辩|航班|高铁|火车|聚餐|约饭|讲座|研讨会|会议|见面|体检/
  const lifeRe = /护照|签证|驾照|身份证|证件|换证|年检|房租|水电|燃气|物业|医保|社保|保险|保单|报销|发票|信用卡|还款|滤芯|快递|取件|理发|洗牙|体检|保修|续签|家务|打扫|维修|猫粮|狗粮|续费提醒|到期/

  if (rel.kindHint === 'waiting') {
    kind = 'waiting'
    direction = 'theirs'
  } else if (rel.kindHint === 'commitment') {
    kind = 'commitment'
    direction = 'mine'
  } else if (dueTime || eventRe.test(noTags)) {
    kind = 'event'
  } else if (lifeRe.test(noTags) || recurrence !== 'none' || reminderDays > 0) {
    kind = 'life'
  }

  // Keep title human-readable, removing only syntax metadata like p1/p3/#tags
  const title = noTags
    .replace(/(?:^|\s)[!！]?p[1-3]\b/gi, ' ')
    .replace(/\*今日/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180)

  signals.push(KIND_LABELS[kind] || '待办')
  if (dueDate) signals.push(dueTime ? `${dueDate} ${dueTime}` : dueDate)
  else if (dueTime) signals.push(dueTime)
  if (person) signals.push(kind === 'waiting' ? `等 ${person}` : `对象 ${person}`)
  if (recurrence !== 'none') signals.push(`周期:${CYCLE_LABELS[recurrence] || recurrence}`)
  if (priority === 'high') signals.push('高优')
  if (focusToday) signals.push('今日聚焦')
  for (const s of dateSignals) signals.push(s)
  for (const t of tags) signals.push('#' + t)

  const status = dueDate || dueTime || focusToday || kind !== 'todo' ? 'open' : 'inbox'

  return {
    empty: false,
    recordType: 'item',
    kind,
    title: title || raw.slice(0, 180),
    fields: {
      kind,
      title: title || raw.slice(0, 180),
      status,
      focusToday,
      priority,
      dueDate: dueDate || (dueTime ? today : ''),
      dueTime,
      person,
      direction,
      recurrence,
      reminderDays,
      tags,
      rawInput: raw,
    },
    signals,
    complexForAI: complexity.complex,
    complexReason: complexity.reason,
  }
}

export function normalizeToMonthly(amount, cycle) {
  const num = Number(amount) || 0
  if (num <= 0) return 0
  if (cycle === 'monthly') return num
  if (cycle === 'yearly') return num / 12
  if (cycle === 'quarterly') return num / 3
  if (cycle === 'weekly') return (num * 52) / 12
  return 0
}

export function convertCurrency(amount, currency, baseCurrency = 'CNY', fxRates = DEFAULT_FX_RATES) {
  const num = Number(amount) || 0
  const rates = { ...DEFAULT_FX_RATES, ...(fxRates || {}) }
  const fromRate = Number(rates[currency]) || 1
  const toRate = Number(rates[baseCurrency]) || 1
  if (toRate <= 0) return num
  return (num * fromRate) / toRate
}

export function computeSubscriptionMetrics(subscriptions = [], settings = {}, today = todayInShanghai()) {
  const baseCurrency = settings.baseCurrency || 'CNY'
  const fxRates = { ...DEFAULT_FX_RATES, ...(settings.fxRates || {}) }
  let monthlyBurn = 0
  let upcoming7Count = 0
  let upcoming30Count = 0
  let upcoming30Amount = 0
  const dueSoon = []
  const cancelWatch = []
  const byCategory = new Map()

  for (const sub of subscriptions) {
    if (!sub || sub.status === 'canceled') continue
    const activeBilling = sub.status === 'active' || sub.status === 'cancel_watch'
    const baseAmount = convertCurrency(sub.amount, sub.currency || 'CNY', baseCurrency, fxRates)
    const monthlyBase = activeBilling ? normalizeToMonthly(baseAmount, sub.cycle) : 0
    if (activeBilling) {
      monthlyBurn += monthlyBase
      const cat = sub.category || '其他订阅'
      byCategory.set(cat, (byCategory.get(cat) || 0) + monthlyBase)
    }
    if (sub.status === 'cancel_watch') {
      cancelWatch.push(sub)
    }
    if (activeBilling && isValidDateStr(sub.nextBillingDate)) {
      const daysUntil = diffDays(today, sub.nextBillingDate)
      if (daysUntil !== null) {
        if (daysUntil <= 7) upcoming7Count += 1
        if (daysUntil <= 30) {
          upcoming30Count += 1
          upcoming30Amount += baseAmount
        }
        const warnWindow = Math.max(Number(sub.reminderDays) || 7, 14)
        if (daysUntil <= warnWindow) {
          dueSoon.push({
            id: sub.id,
            name: sub.name,
            category: sub.category,
            amount: sub.amount,
            currency: sub.currency || 'CNY',
            baseAmount: Math.round(baseAmount * 100) / 100,
            cycle: sub.cycle,
            nextBillingDate: sub.nextBillingDate,
            daysUntil,
            status: sub.status,
            account: sub.account || '',
          })
        }
      }
    }
  }

  dueSoon.sort((a, b) => a.daysUntil - b.daysUntil)
  const categories = [...byCategory.entries()]
    .map(([name, monthly]) => ({
      name,
      monthly: Math.round(monthly * 100) / 100,
      share: monthlyBurn > 0 ? Math.round((monthly / monthlyBurn) * 100) : 0,
    }))
    .sort((a, b) => b.monthly - a.monthly)

  return {
    baseCurrency,
    currencySymbol: CURRENCY_SYMBOLS[baseCurrency] || baseCurrency + ' ',
    activeCount: subscriptions.filter((s) => s.status === 'active' || s.status === 'cancel_watch').length,
    monthlyBurn: Math.round(monthlyBurn * 100) / 100,
    annualBurn: Math.round(monthlyBurn * 12 * 100) / 100,
    upcoming7Count,
    upcoming30Count,
    upcoming30Amount: Math.round(upcoming30Amount * 100) / 100,
    dueSoon,
    cancelWatchCount: cancelWatch.length,
    categories,
  }
}

export function computeDriftMetrics({
  items = [],
  goals = [],
  checkins = [],
  libraryActivity = null,
  settings = {},
  today = todayInShanghai(),
} = {}) {
  const staleThreshold = Math.max(2, Number(settings.staleGoalDays) || 7)
  const activeGoalIds = new Set(goals.filter((g) => g.status === 'active').map((g) => g.id))

  let alignedDone7d = 0
  let unalignedDone7d = 0
  let totalDone7d = 0

  for (const item of items) {
    if (item.status !== 'done' || !item.completedAt) continue
    const doneDate = String(item.completedAt).slice(0, 10)
    const age = diffDays(doneDate, today)
    if (age !== null && age >= 0 && age < 7) {
      totalDone7d += 1
      if (item.goalId && activeGoalIds.has(item.goalId)) alignedDone7d += 1
      else unalignedDone7d += 1
    }
  }

  const choreRatio = totalDone7d > 0 ? Math.round((unalignedDone7d / totalDone7d) * 100) : 0
  const focusRatio = totalDone7d > 0 ? 100 - choreRatio : 0

  const goalStats = goals.map((goal) => {
    const linked = items.filter((it) => it.goalId === goal.id && it.status !== 'archived')
    const openItems = linked.filter((it) => it.status === 'open' || it.status === 'inbox')
    const doneItems = linked.filter((it) => it.status === 'done')
    const done7d = doneItems.filter((it) => {
      const age = diffDays(String(it.completedAt || '').slice(0, 10), today)
      return age !== null && age >= 0 && age < 7
    }).length
    const done14d = doneItems.filter((it) => {
      const age = diffDays(String(it.completedAt || '').slice(0, 10), today)
      return age !== null && age >= 0 && age < 14
    }).length

    // Also match Library notes/journal entries if goal defines keywords
    const kwList = Array.isArray(goal.keywords) ? goal.keywords.map((k) => k.toLowerCase()).filter(Boolean) : []
    const matchedLibraryDocs =
      kwList.length && Array.isArray(libraryActivity?.recentFiles)
        ? libraryActivity.recentFiles.filter((f) => {
            const hay = `${f.title || ''} ${f.space || ''} ${f.group || ''}`.toLowerCase()
            return kwList.some((kw) => hay.includes(kw))
          })
        : []

    // Most recent evidence of activity on this goal
    const timestamps = []
    for (const it of doneItems) {
      if (it.completedAt) timestamps.push(String(it.completedAt).slice(0, 10))
    }
    for (const doc of matchedLibraryDocs) {
      if (doc.updatedDate) timestamps.push(doc.updatedDate)
    }
    timestamps.sort()
    const lastActivityDate = timestamps[timestamps.length - 1] || ''
    const baseDate = lastActivityDate || String(goal.createdAt || '').slice(0, 10) || today
    const staleDays = Math.max(0, diffDays(baseDate, today) ?? 0)
    const totalCount = openItems.length + doneItems.length
    const progressPct = totalCount > 0 ? Math.round((doneItems.length / totalCount) * 100) : 0

    let health = 'on_track'
    if (goal.status !== 'active') health = goal.status
    else if (openItems.length === 0 && doneItems.length === 0 && matchedLibraryDocs.length === 0) health = 'no_tasks'
    else if (staleDays >= staleThreshold) health = 'drifting'
    else if (done7d === 0 && matchedLibraryDocs.length === 0 && staleDays >= Math.ceil(staleThreshold / 2)) health = 'slowing'

    return {
      id: goal.id,
      title: goal.title,
      area: goal.area || '主线',
      horizon: goal.horizon || 'monthly',
      status: goal.status,
      openCount: openItems.length,
      doneCount: doneItems.length,
      done7d,
      done14d,
      libraryHits7d: matchedLibraryDocs.length,
      lastActivityDate,
      staleDays,
      progressPct,
      health,
    }
  })

  const driftingGoals = goalStats.filter((g) => g.status === 'active' && g.health === 'drifting')
  const highChoreAlert = totalDone7d >= 3 && choreRatio >= 60

  // 7-day energy + completion sparkline
  const checkinByDate = new Map(checkins.map((c) => [c.date, c]))
  const energyTrack = []
  for (let offset = 6; offset >= 0; offset -= 1) {
    const d = addDays(today, -offset)
    const c = checkinByDate.get(d)
    const dayDone = items.filter((it) => it.status === 'done' && String(it.completedAt || '').slice(0, 10) === d).length
    energyTrack.push({
      date: d,
      label: offset === 0 ? '今天' : weekdayLabel(d),
      energy: c?.energy || '',
      note: c?.note || '',
      doneCount: dayDone,
    })
  }

  const alerts = []
  for (const dg of driftingGoals) {
    alerts.push({
      kind: 'stale_goal',
      goalId: dg.id,
      text: `主线目标「${dg.title}」已连续 ${dg.staleDays} 天无完成推进`,
    })
  }
  if (highChoreAlert) {
    alerts.push({
      kind: 'chore_ratio',
      text: `近 7 天完成的 ${totalDone7d} 项事务中，${choreRatio}% 未关联到活跃主线目标`,
    })
  }

  return {
    staleThreshold,
    totalDone7d,
    alignedDone7d,
    unalignedDone7d,
    focusRatio,
    choreRatio,
    highChoreAlert,
    driftingCount: driftingGoals.length,
    goals: goalStats,
    energyTrack,
    alerts,
  }
}

export function normalizeTitleForMatch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\-_—·.,，。!?！？:：()（）\[\]【】'"`]+/g, '')
    .trim()
}

export function findDuplicateHint(candidateText, existingNames = []) {
  const norm = normalizeTitleForMatch(candidateText)
  if (!norm || norm.length < 3) return ''
  for (const existing of existingNames) {
    const exNorm = normalizeTitleForMatch(existing)
    if (!exNorm || exNorm.length < 3) continue
    if (exNorm === norm || exNorm.includes(norm) || norm.includes(exNorm)) {
      return existing
    }
  }
  return ''
}
