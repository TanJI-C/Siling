const JUNK_SUMMARY_RE = /^(?:tl;?dr\.?|[\d.]+\s*总判断|总判断|摘要|summary|null|tbd|todo)$/i
const LEAD_LABEL_RE =
  /^(?:TL;?DR[.：:\s]*|核心结论[：:\s]*|一句话定位[：:\s]*|1\.\s*为什么做\s*|1\.\s*核心问题与结论\s*)/i

export const SEARCH_STRATEGIES = ['auto', 'hierarchical', 'compact']
export const AUTO_COMPACT_MAX_PAPERS = 80
export const AUTO_COMPACT_MAX_CHARS = 28000
export const COARSE_BATCH_SIZE = 160
export const FINE_COMPACT_THRESHOLD = 24

export function cleanText(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isUsableText(value) {
  const text = cleanText(value)
  return text.length >= 12 && !JUNK_SUMMARY_RE.test(text)
}

function overlaps(a, b) {
  const na = cleanText(a).toLowerCase()
  const nb = cleanText(b).toLowerCase()
  if (!na || !nb) return false
  const probeA = na.slice(0, Math.min(48, na.length))
  const probeB = nb.slice(0, Math.min(48, nb.length))
  return nb.includes(probeA) || na.includes(probeB)
}

export function cleanTags(card, max = 8) {
  const out = []
  const seen = new Set()
  const m = card.metadata || {}
  const raw = [
    ...(Array.isArray(m.topics) ? m.topics : []),
    ...(Array.isArray(card.tags) ? card.tags : []),
    ...(Array.isArray(m.methods) ? m.methods : []),
    ...(Array.isArray(m.method_families) ? m.method_families : []),
  ]
  for (const item of raw) {
    const s = cleanText(item)
    if (!s || s.length > 42 || /[？?]$/.test(s)) continue
    const key = s.toLowerCase().replace(/[-_\s]+/g, ' ')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(s)
    if (out.length >= max) break
  }
  return out
}

export function bestOneLineSummary(card, maxChars = 115) {
  const h = card.highlights || {}
  const candidates = [card.summary, h.first, h.digest, h.insight, h.takeaway, h.inference, card.queryHints]
  for (const raw of candidates) {
    if (!isUsableText(raw)) continue
    const stripped = cleanText(raw).replace(LEAD_LABEL_RE, '').trim()
    if (stripped.length >= 10) return stripped.slice(0, maxChars)
  }
  return ''
}

export function hasRichDetail(card, l1SummaryChars = 115) {
  const h = card.highlights || {}
  const extraLen =
    Math.max(0, cleanText(card.summary).length - l1SummaryChars) +
    cleanText(h.first).length +
    cleanText(h.digest).length +
    cleanText(h.insight).length +
    cleanText(h.takeaway).length +
    cleanText(h.inference).length +
    (card.observations?.length || 0) * 80 +
    Math.min(cleanText(card.queryHints).length, 300)
  return extraLen > 120
}

export function buildL1Row(card, shortId, summaryChars = 115) {
  const tags = cleanTags(card, 6)
  const meta = [card.metadata?.year, card.status].filter(Boolean).join('/')
  const sum = bestOneLineSummary(card, summaryChars)
  const rich = hasRichDetail(card, summaryChars)
  const parts = [`${shortId}${rich ? '+' : ''} | ${card.title}`]
  if (meta) parts.push(`[${meta}]`)
  if (tags.length) parts.push(`#${tags.join(',')}`)
  if (sum) parts.push(`— ${sum}`)
  return parts.join(' ')
}

export function buildCompactCard(card, shortId) {
  const h = card.highlights || {}
  const tags = cleanTags(card, 8)
  const meta = [card.metadata?.year, card.status].filter(Boolean).join('/')
  const lines = [`${shortId} | ${card.title}${meta ? ` [${meta}]` : ''}${tags.length ? ' #' + tags.join(',') : ''}`]
  const kept = []
  const push = (label, raw, max) => {
    if (!isUsableText(raw)) return
    const text = cleanText(raw).slice(0, max)
    if (kept.some((prev) => overlaps(text, prev))) return
    kept.push(text)
    lines.push(`  ${label}: ${text}`)
  }
  push('sum', card.summary, 240)
  push('key', h.first || h.digest, 200)
  push('ins', h.insight || h.takeaway || h.inference, 220)
  if (!kept.length) push('q', card.queryHints, 160)
  return lines.join('\n')
}

export function buildL2Detail(card, shortId) {
  const h = card.highlights || {}
  const m = card.metadata || {}
  const lines = [`[${shortId}] ${card.title}`]
  const metaBits = [
    m.year && `year:${m.year}`,
    m.venue && `venue:${cleanText(m.venue).slice(0, 40)}`,
    card.status && `status:${card.status}`,
  ].filter(Boolean)
  if (metaBits.length) lines.push('  meta: ' + metaBits.join(' | '))
  const tags = cleanTags(card, 12)
  if (tags.length) lines.push('  tags: ' + tags.join(', '))
  if (Array.isArray(m.benchmarks) && m.benchmarks.length) {
    lines.push('  benchmarks: ' + m.benchmarks.slice(0, 6).map(cleanText).filter(Boolean).join(', '))
  }
  const kept = []
  const addUnique = (label, raw, max = 380) => {
    if (!isUsableText(raw)) return
    const text = cleanText(raw).slice(0, max)
    if (kept.some((prev) => overlaps(text, prev))) return
    kept.push(text)
    lines.push(`  ${label}: ${text}`)
  }
  addUnique('summary', card.summary, 420)
  addUnique('first_impression', h.first, 360)
  addUnique('digest', h.digest, 360)
  addUnique('insights', h.insight, 360)
  addUnique('takeaway', h.takeaway, 260)
  addUnique('inference', h.inference, 300)
  if (Array.isArray(card.observations) && card.observations.length) {
    const obs = card.observations
      .slice(-3)
      .map((o) => `${o.type || 'obs'}:${cleanText(o.text).slice(0, 140)}`)
      .join(' ; ')
    if (obs) lines.push('  observations: ' + obs)
  }
  addUnique('notes_q', card.queryHints, 260)
  return lines.join('\n')
}

export function buildToolL1Entry(card, shortId) {
  const tags = cleanTags(card, 6)
  const summary = bestOneLineSummary(card, 115)
  return {
    shortId,
    id: card.id,
    title: card.title,
    status: card.status,
    ...(card.metadata?.year ? { year: card.metadata.year } : {}),
    ...(tags.length ? { tags } : {}),
    ...(summary ? { summary } : {}),
    hasDetail: hasRichDetail(card, 115),
  }
}

export function buildToolL2Entry(card, shortId) {
  const h = card.highlights || {}
  const m = card.metadata || {}
  const kept = []
  const pick = (raw, max) => {
    if (!isUsableText(raw)) return ''
    const text = cleanText(raw).slice(0, max)
    if (kept.some((prev) => overlaps(text, prev))) return ''
    kept.push(text)
    return text
  }
  const summary = pick(card.summary, 420)
  const first = pick(h.first, 360)
  const digest = pick(h.digest, 360)
  const insight = pick(h.insight, 360)
  const takeaway = pick(h.takeaway, 260)
  const inference = pick(h.inference, 300)
  const notesQ = pick(card.queryHints, 260)
  const observations = (card.observations || [])
    .slice(-3)
    .map((o) => ({ type: o.type || '', text: cleanText(o.text).slice(0, 160) }))
    .filter((o) => o.text)
  return {
    shortId,
    id: card.id,
    title: card.title,
    status: card.status,
    ...(m.year ? { year: m.year } : {}),
    ...(m.venue ? { venue: cleanText(m.venue).slice(0, 48) } : {}),
    tags: cleanTags(card, 12),
    ...(Array.isArray(m.benchmarks) && m.benchmarks.length ? { benchmarks: m.benchmarks.slice(0, 6) } : {}),
    ...(summary ? { summary } : {}),
    ...(first ? { firstImpression: first } : {}),
    ...(digest ? { digest } : {}),
    ...(insight ? { insights: insight } : {}),
    ...(takeaway ? { takeaway } : {}),
    ...(inference ? { inference } : {}),
    ...(observations.length ? { observations } : {}),
    ...(notesQ ? { questions: notesQ } : {}),
  }
}

export function prepareSearchCatalog(cards) {
  const entries = cards.map((card, index) => {
    const shortId = `p${index + 1}`
    const l1 = buildL1Row(card, shortId, 115)
    const compact = buildCompactCard(card, shortId)
    return {
      shortId,
      id: card.id,
      card,
      l1,
      compact,
      rich: hasRichDetail(card, 115),
    }
  })
  const byShort = new Map(entries.map((e) => [e.shortId, e]))
  const byId = new Map(entries.map((e) => [e.id, e]))
  const compactChars = entries.reduce((sum, e) => sum + e.compact.length + 1, 0)
  const l1Chars = entries.reduce((sum, e) => sum + e.l1.length + 1, 0)
  return { entries, byShort, byId, compactChars, l1Chars }
}

export function resolveStrategy(prepared, requested = 'auto') {
  const normalized = SEARCH_STRATEGIES.includes(requested) ? requested : 'auto'
  if (normalized === 'compact' || normalized === 'hierarchical') return normalized
  if (prepared.entries.length <= AUTO_COMPACT_MAX_PAPERS && prepared.compactChars <= AUTO_COMPACT_MAX_CHARS) {
    return 'compact'
  }
  return 'hierarchical'
}

export function parseJsonLoose(text) {
  const raw = String(text ?? '').trim()
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = (fenced ? fenced[1] : raw).trim()
  try {
    return JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1))
    throw Error('检索模型未返回合法 JSON 结果')
  }
}

function resolveCandidateEntry(prepared, rawId) {
  if (typeof rawId !== 'string') return null
  const key = rawId.trim().replace(/\+$/, '')
  return prepared.byShort.get(key) || prepared.byId.get(key) || null
}

function normalizeMatches(prepared, rawMatches) {
  if (!Array.isArray(rawMatches)) throw Error('检索模型返回格式缺少 matches 数组')
  const seen = new Set()
  const out = []
  for (const item of rawMatches) {
    if (!item || typeof item !== 'object') continue
    const entry = resolveCandidateEntry(prepared, item.id)
    if (!entry || seen.has(entry.id)) continue
    const reason = cleanText(item.reason).slice(0, 500)
    if (!reason) continue
    seen.add(entry.id)
    out.push({ id: entry.id, shortId: entry.shortId, reason })
  }
  return out
}

function addUsage(acc, usage) {
  if (!usage || typeof usage !== 'object') return
  const input = Number(usage.inputTokens ?? usage.input ?? 0) || 0
  const cacheRead = Number(usage.cacheReadTokens ?? usage.cacheRead ?? 0) || 0
  const cacheWrite = Number(usage.cacheWriteTokens ?? usage.cacheWrite ?? 0) || 0
  const output = Number(usage.outputTokens ?? usage.output ?? 0) || 0
  const total = Number(usage.totalTokens ?? 0) || input + cacheRead + cacheWrite + output
  acc.inputTokens += input
  acc.cacheReadTokens += cacheRead
  acc.cacheWriteTokens += cacheWrite
  acc.outputTokens += output
  acc.totalTokens += total
}

function buildGuidanceSuffix(customPrompt) {
  const text = cleanText(customPrompt)
  if (!text) return ''
  // Keep user's custom relevance criteria from Prompt Management without letting legacy pagination text break JSON output.
  return `\n\n用户附加相关性偏好（仅作语义判断参考，仍须严格遵守上述 JSON 输出格式，不调用工具）：\n${text.slice(0, 1200)}`
}

export async function runStructuredSearch({
  prepared,
  query,
  strategy: requestedStrategy = 'auto',
  customPrompt = '',
  callModel,
  signal,
  onProgress,
}) {
  const startedAt = Date.now()
  const strategy = resolveStrategy(prepared, requestedStrategy)
  const total = prepared.entries.length
  const stats = {
    requestedStrategy: SEARCH_STRATEGIES.includes(requestedStrategy) ? requestedStrategy : 'auto',
    strategy,
    total,
    shortlisted: 0,
    inspected: 0,
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    durationMs: 0,
    model: '',
  }

  if (!total) {
    stats.durationMs = Date.now() - startedAt
    return { matches: [], stats }
  }

  const extra = buildGuidanceSuffix(customPrompt)
  const invoke = async ({ system, user, maxTokens }) => {
    if (signal?.aborted) throw Object.assign(Error('本次检索已停止'), { name: 'AbortError' })
    const res = await callModel({ system, user, maxTokens, signal })
    stats.calls += 1
    if (res.model) stats.model = res.model
    addUsage(stats, res.usage)
    return res
  }

  if (strategy === 'compact') {
    onProgress?.({ phase: 'ranking', stats: { ...stats, inspected: total } })
    const system =
      '你是论文库语义检索排序器。请依据每篇论文的标题、标签、摘要与核心洞察判断与查询的语义相关性，严格剔除不相关项（不要仅因待读/简短条目暂无完整笔记就忽略明显相关的论文）。按相关性从高到低输出 JSON：{"matches":[{"id":"p1","reason":"15-35字精准中文理由"}]}；无匹配输出 {"matches":[]}。严格只输出单个 JSON 对象，不要输出 Markdown 代码块或额外说明。' +
      extra
    const user =
      `查询：${query}\n\n候选论文（去重精简版，共 ${total} 篇）：\n` +
      prepared.entries.map((e) => e.compact).join('\n')
    const res = await invoke({ system, user, maxTokens: 2800 })
    const parsed = parseJsonLoose(res.text)
    const matches = normalizeMatches(prepared, parsed.matches)
    stats.shortlisted = total
    stats.inspected = total
    stats.durationMs = Date.now() - startedAt
    return { matches, stats }
  }

  // Hierarchical two-stage coarse-to-fine: Stage 1 L1 coarse screen (parallel batches if >200) -> Stage 2 selective L2 fine rank.
  onProgress?.({ phase: 'coarse', stats: { ...stats } })
  const coarseSystem =
    '你是论文库分层语义检索的粗筛器。每行给出编号（带+表示有详细笔记）、标题、年份/状态、标签及一句话摘要。请以高召回为原则，筛出所有直接相关、机制相邻或可能相关的论文编号（含仅凭标题看似相关的待读/简短条目）。严格只输出 JSON：{"shortlist":["p1",...]}；完全无关输出 {"shortlist":[]}。不要输出 Markdown 代码块或额外解释。' +
    extra

  const batches = []
  for (let i = 0; i < total; i += COARSE_BATCH_SIZE) {
    batches.push(prepared.entries.slice(i, i + COARSE_BATCH_SIZE))
  }

  const batchResponses = await Promise.all(
    batches.map((batch, idx) => {
      const header =
        batches.length > 1
          ? `查询：${query}\n\n候选索引分片 ${idx + 1}/${batches.length}（本片 ${batch.length} 篇，全库共 ${total} 篇）：\n`
          : `查询：${query}\n\n候选索引（共 ${total} 篇）：\n`
      return invoke({
        system: coarseSystem,
        user: header + batch.map((e) => e.l1).join('\n'),
        maxTokens: 1000,
      })
    }),
  )

  const shortlistSet = new Set()
  const shortlistEntries = []
  for (const res of batchResponses) {
    const parsed = parseJsonLoose(res.text)
    const list = Array.isArray(parsed.shortlist) ? parsed.shortlist : []
    for (const rawId of list) {
      const entry = resolveCandidateEntry(prepared, rawId)
      if (!entry || shortlistSet.has(entry.id)) continue
      shortlistSet.add(entry.id)
      shortlistEntries.push(entry)
    }
  }

  stats.shortlisted = shortlistEntries.length
  if (!shortlistEntries.length) {
    stats.durationMs = Date.now() - startedAt
    return { matches: [], stats }
  }

  const richEntries = shortlistEntries.filter((e) => e.rich)
  const thinEntries = shortlistEntries.filter((e) => !e.rich)
  stats.inspected = richEntries.length
  onProgress?.({ phase: 'fine', stats: { ...stats } })

  const useCompactDetail = richEntries.length > FINE_COMPACT_THRESHOLD
  const richBlocks = richEntries.map((e) =>
    useCompactDetail ? e.compact : buildL2Detail(e.card, e.shortId),
  )
  const thinBlocks = thinEntries.map((e) => e.l1)

  const fineSystem =
    '你是论文库语义检索的细筛与排序器。请根据候选的详细笔记（研究问题、机制、洞察、实验与局限）以及简短条目的标题/摘要，严格核验相关性：保留真正匹配的论文（注意不要仅因待读/简短条目暂无笔记就丢弃明显相关的论文），剔除主题偏差或仅表面词重合的误召回项；机制相邻但有参考价值的排在直接匹配之后。按相关性从高到低输出 JSON：{"matches":[{"id":"p1","reason":"15-35字精准中文理由"}]}；无匹配输出 {"matches":[]}。严格只输出单个 JSON 对象。' +
    extra

  const fineUser =
    `查询：${query}\n\n` +
    (richBlocks.length ? `详细笔记候选（${richBlocks.length} 篇）：\n${richBlocks.join('\n\n')}` : '') +
    (thinBlocks.length
      ? `${richBlocks.length ? '\n\n' : ''}待读/简短条目候选（暂无完整笔记，请结合标题与摘要判断，共 ${thinBlocks.length} 篇）：\n${thinBlocks.join('\n')}`
      : '')

  const fineRes = await invoke({ system: fineSystem, user: fineUser, maxTokens: 2800 })
  const fineParsed = parseJsonLoose(fineRes.text)
  const matches = normalizeMatches(prepared, fineParsed.matches)
  stats.durationMs = Date.now() - startedAt
  return { matches, stats }
}
