import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

const _require = createRequire(import.meta.url)
let _yamlMod = null
const parse = (...args) => (_yamlMod ??= _require('yaml')).parse(...args)

const roots = ['data/output/readings', 'papers', 'data/output/notes', '具身学习日志/专题笔记', '普通笔记/专题笔记']
const fields = [
  'Problem',
  'Prior Paradigm & Bottleneck',
  'Core Idea',
  'Method in a Nutshell',
  'Research Delta',
  'Key Findings',
  'Scope & Limitations',
  'Research Takeaway',
]
const idOf = (path) => createHash('sha256').update(path).digest('hex').slice(0, 24)
const asText = (x) => (typeof x === 'string' ? x.trim() : '')
export const cleanExcerpt = (text) =>
  text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|[-*]|>)\s+/gm, '')
    .replace(/[*#`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
const inside = (path, base) => path.startsWith(base + sep)
const safeUrl = (value) => {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) ? url.href : ''
  } catch {
    return ''
  }
}

async function* walk(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(path)
    else if (entry.isFile() && /\.md$/i.test(entry.name)) yield path
  }
}

// Search reads only the beginning of the note. Complete bodies are loaded when opened.
async function prefix(path, length = 32768) {
  const file = await open(path)
  try {
    const bytes = Buffer.alloc(length)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    return bytes.subarray(0, bytesRead).toString()
  } finally {
    await file.close()
  }
}

export function parsePreview(text) {
  const front = text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  let meta = {},
    warning = ''
  if (front) {
    try {
      const parsed = parse(front[1])
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed
    } catch {
      warning = 'Metadata 格式异常'
    }
  }
  const body = text.slice(front?.[0].length ?? 0)
  const start = /^##\s+(?:\d+[.)、]\s*)?First Impression\s*$/im.exec(body)
  const rest = start ? body.slice(start.index + start[0].length) : ''
  const impression = rest.split(/^##\s+/m)[0].trim()
  const axes = {}
  // Restrict boundaries to known labels so bold phrases inside a value survive.
  const marks = [...impression.matchAll(/^(?:#{3,4}[ \t]+|(?:[-*][ \t]+)?\*\*)([^*\n]+?)(?:\*\*|$)[:：]?[ \t]*/gm)]
    .map((m) => ({ match: m, key: fields.find((f) => f.toLowerCase() === m[1].replace(/[:：]$/, '').trim().toLowerCase()) }))
    .filter((m) => m.key)
  for (const [i, { match, key }] of marks.entries())
    axes[key] = impression.slice(match.index + match[0].length, marks[i + 1]?.match.index).trim()
  const headings = [...body.matchAll(/^##[ \t]+(.+)$/gm)]
  const section = (heading) => heading ? body.slice(heading.index + heading[0].length).split(/^##[ \t]+/m)[0].trim() : ''
  const insightsHeading = headings.find((h) => /^(?:\d+[.)、]\s*)?(?:key insights?|核心洞察|关键洞察|研究洞察)\s*$/i.test(h[1].trim()))
  const insightTitles = [...body.matchAll(/^#{2,4}[ \t]+(?:key )?insight[ \t]+\d+\s*[-—–:：.、]+[ \t]*(.+)$/gim)]
    .map((m) => cleanExcerpt(m[1]))
  const digest = /^#{1,2}[ \t]+(?:\d+[.)、]\s*)?TL;?DR[^\n]*$/im.exec(body)
  const overview = digest ? body.slice(digest.index + digest[0].length).trim().split(/\n\s*\n|\n#/)[0] : ''
  const insights = insightTitles.length ? insightTitles.slice(0, 3).join('\n') : cleanExcerpt(section(insightsHeading))

  const inferenceHeading = headings.find((h) => /model inferences|模型推断|我的判断/i.test(h[1]))
  const missing = []
  const meaningful = (x) => typeof x === 'string' && !!x.trim() && !/^(?:null|todo|tbd|待填[写充]?|[.…。—-]+)$/i.test(x.trim())
  if (!front || warning) missing.push(warning || 'YAML Metadata')
  for (const key of ['title', 'retrieval_summary'])
    if (!meaningful(meta[key])) missing.push(key)
  for (const key of ['research_problems', 'retrieval_keywords', 'retrieval_questions'])
    if (!Array.isArray(meta[key]) || !meta[key].length || !meta[key].every(meaningful)) missing.push(key)
  if (!start) missing.push('First Impression')
  else missing.push(...fields.filter((key) => !meaningful(axes[key])))
  if (!meaningful(insights)) missing.push('Key Insights')
  const legacy =
    headings.find((h) => /论文事实|source facts|直观理解|结论先行|研究问题|核心思路|主要结果/i.test(h[1])) ??
    headings[0]
  const excerpt = overview || section(legacy) || body.replace(/^# .+$/m, '').trim()
  const title = asText(meta.title) || body.match(/^#\s+(.+)$/m)?.[1] || ''
  const tags = [
    ...new Set(
      [
        'topics',
        'tags',
        'methods',
        'tasks',
        'research_problems',
        'method_families',
        'comparison_axes',
        'entities',
        'retrieval_keywords',
        'title_aliases',
        'benchmarks',
        'related_papers',
        'contribution_types',
        'retrieval_questions',
      ].flatMap((k) => (Array.isArray(meta[k]) ? meta[k].filter((x) => typeof x === 'string') : [])),
    ),
  ]
  const rawTags = Array.isArray(meta.tags) ? meta.tags.filter((x) => typeof x === 'string' && x.trim()) : []
  const rawTopics = Array.isArray(meta.topics) ? meta.topics.filter((x) => typeof x === 'string' && x.trim()) : []
  return {
    type: asText(meta.type),
    title,
    metadata: Object.fromEntries(
      [
        'type',
        'authors',
        'year',
        'venue',
        'updated_at',
        'topics',
        'methods',
        'tasks',
        'method_families',
        'research_problems',
        'entities',
        'benchmarks',
        'retrieval_keywords',
        'retrieval_questions',
      ]
        .filter((k) => meta[k] != null)
        .map((k) => [k, meta[k]]),
    ),
    tags,
    rawTags,
    topics: rawTopics,
    axes,
    impression,
    highlights: {
      first: cleanExcerpt(axes['Core Idea'] || axes.Problem || impression).slice(0, 440),
      digest: cleanExcerpt(overview).replace(/^TL;?DR[.:：]?\s*/i, '').slice(0, 400),
      takeaway: cleanExcerpt(axes['Research Takeaway'] || '').slice(0, 360),
      insight: insights.slice(0, 460),
      inference: cleanExcerpt(section(inferenceHeading)).slice(0, 360),
    },
    missing,
    structured: !!start,
    summary:
      asText(meta.retrieval_summary) ||
      asText(meta.summary) ||
      cleanExcerpt(axes['Core Idea'] || impression || excerpt).slice(0, 430),
    legacyHeading: legacy?.[1] || '',
    warning,
    paperId: asText(meta.paper_id),
    paperUrl: safeUrl(meta.paper_url),
    shortTitle: asText(meta.short_title),
  }
}

export class PaperIndex {
  constructor(root, api = 'http://127.0.0.1:8787') {
    this.root = root
    this.api = api
    this.cache = new Map()
    this.byId = new Map()
    this.nextScan = 0
    this.generation = 0
  }
  async refresh() {
    if (this.pending) return this.pending
    if (Date.now() < this.nextScan) return
    this.pending = this.scan().finally(() => {
      this.pending = null
    })
    return this.pending
  }
  async scan() {
    const next = new Map(),
      warnings = []
    for (const folder of roots) {
      const base = join(this.root, folder)
      for await (const path of walk(base)) {
        const archive = folder === roots[0]
        if (archive && basename(path) !== 'reading.md' && basename(path).toLowerCase() === 'readme.md')
          continue
        try {
          if (!inside(await realpath(path), this.root)) continue
          const info = await stat(path)
          const side = archive ? join(dirname(path), 'context.json') : ''
          let sideInfo
          if (side && inside(await realpath(side).catch(() => ''), base)) sideInfo = await stat(side)
          const key = [info.mtimeMs, info.size, sideInfo?.mtimeMs, sideInfo?.size].join('/')
          let row = this.cache.get(path)
          if (!row || row.key !== key) {
            const p = parsePreview(await prefix(path))
            if (!p.structured && (!archive || basename(path) !== 'reading.md')) {
              next.set(path, { key })
              continue
            }
            let ctx = {}
            if (sideInfo) {
              try {
                ctx = JSON.parse(await readFile(side, 'utf8'))
              } catch {
                p.warning = [p.warning, 'context.json 无法解析'].filter(Boolean).join(' · ')
              }
            }
            const source = relative(this.root, path)
            const paperId = p.paperId || asText(ctx.paper_id)
            const title = asText(ctx.title) || p.title || basename(path, '.md')
            const version = basename(dirname(path))
            row = {
              key,
              source,
              id: idOf(source),
              paperId,
              title,
              noteTitle: p.title,
              version,
              shortTitle: p.shortTitle,
              group: archive ? relative(this.root, dirname(dirname(path))) : paperId || p.paperUrl || source,
              metadata: p.metadata,
              pdfPath:
                [ctx.pdf_path, ctx.collection_pdf_path, ctx.local_pdf_path].find(
                  (v) => typeof v === 'string' && v.toLowerCase().endsWith('.pdf'),
                ) || '',
              markdownPath:
                [
                  ctx.markdown_path,
                  ctx.local_markdown_path,
                  ctx.local_markdown,
                  ctx.processed_markdown_path,
                ].find((x) => typeof x === 'string' && x.endsWith('.md')) || '',
              updated: info.mtime.toISOString(),
              date: asText(ctx.processed_at) || info.mtime.toISOString(),
              summary: p.summary || asText(ctx.user_question),
              question: asText(ctx.user_question),
              tags: p.tags,
              axes: p.axes,
              highlights: p.highlights,
              missing: p.missing,
              impression: p.impression,
              structured: p.structured,
              legacyHeading: p.legacyHeading,
              warning: p.warning,
              paperUrl: p.paperUrl || safeUrl(ctx.source_url),
            }
          }
          next.set(path, row)
        } catch (error) {
          warnings.push(relative(this.root, path) + ' · ' + error.message)
        }
      }
    }
    if (this.cache.size !== next.size || [...next].some(([p, v]) => v !== this.cache.get(p)))
      this.generation++
    this.cache = next
    this.byId = new Map([...next.values()].filter((r) => r.id).map((r) => [r.id, r]))
    this.warnings = warnings
    this.nextScan = Date.now() + 3500
  }
  lookup(id) {
    const row = this.byId.get(id)
    if (!row) throw new Error('该笔记已移走或不在阅读索引内')
    return row
  }
  card(r) {
    const { axes, impression, key, group, markdownPath, pdfPath, ...card } = r
    return card
  }
  search(query = '') {
    const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
    const groups = new Map()
    for (const row of this.byId.values()) {
      const rows = groups.get(row.group) ?? []
      rows.push(row)
      groups.set(row.group, rows)
    }
    const items = []
    for (const versions of groups.values()) {
      const ranked = versions
        .map((row) => {
          const title = (row.title + ' ' + row.shortTitle).toLowerCase(),
            tags = row.tags.join(' ').toLowerCase()
          const body = [row.summary, row.impression, row.question, row.noteTitle, row.paperId]
            .join(' ')
            .toLowerCase()
          const scores = words.map((w) =>
            title.includes(w) ? 5 : tags.includes(w) ? 3 : body.includes(w) ? 1 : 0,
          )
          return { row, score: scores.includes(0) ? -1 : scores.reduce((a, b) => a + b, 0) }
        })
        .filter((x) => x.score >= 0)
        .sort((a, b) => b.score - a.score || b.row.date.localeCompare(a.row.date))
      if (ranked.length)
        items.push({ ...this.card(ranked[0].row), versions: versions.length, score: ranked[0].score })
    }
    items.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
    return {
      items,
      groups: groups.size,
      notes: this.byId.size,
      structured: [...this.byId.values()].filter((r) => r.structured).length,
      warnings: this.warnings,
      generation: this.generation,
    }
  }
  async detail(id) {
    const row = this.lookup(id),
      path = await realpath(join(this.root, row.source))
    if (path !== join(this.root, row.source)) throw new Error('笔记已移出 Library')
    const markdown = await readFile(path, 'utf8')
    const versions = [...this.byId.values()]
      .filter((r) => r.group === row.group)
      .sort((a, b) => b.date.localeCompare(a.date))
    return {
      ...this.card(row),
      axes: row.axes,
      markdown,
      versions: versions.map((r) => ({
        id: r.id,
        title: r.noteTitle || r.title,
        date: r.date,
        source: r.source,
      })),
    }
  }
  compare(ids) {
    return ids.map((id) => {
      const r = this.lookup(id)
      return { ...this.card(r), axes: r.axes }
    })
  }
  async evidence(id, query, signal) {
    const r = this.lookup(id)
    if (!r.paperId) return { items: [], status: '这份笔记没有登记 paper_id。', paperId: '' }
    const url = new URL('/api/papers/' + encodeURIComponent(r.paperId) + '/context', this.api)
    url.search = new URLSearchParams({ mode: 'keyword', q: query, query, limit: '8' }).toString()
    try {
      const response = await fetch(url, {
        signal: AbortSignal.any([AbortSignal.timeout(12000), ...(signal ? [signal] : [])]),
      })
      const body = await response.json()
      if (!response.ok || !body.ok) throw new Error(body.error?.message || 'HTTP ' + response.status)
      const items = (body.data.items || [])
        .filter((x) => x.paper_id === r.paperId && x.chunk_id)
        .map((x) => ({
          paper_id: x.paper_id,
          chunk_id: x.chunk_id,
          page_start: x.page_start ?? null,
          page_end: x.page_end ?? null,
          section: x.section_title || '',
          text: (x.snippet || x.content || '').slice(0, 2800),
        }))
      if (items.length) return { paperId: r.paperId, items, status: '' }
      return await this.localEvidence(r, query, '原文索引没有匹配片段。')
    } catch (error) {
      if (signal?.aborted) throw error
      return await this.localEvidence(r, query, '原文接口暂不可用：' + error.message + '。')
    }
  }
  async localEvidence(row, query, status) {
    // A reading manifest can mention unrelated absolute paths. Only open registered,
    // local processed originals, and report Markdown line numbers as such.
    const base = join(this.root, 'data/processed/documents')
    const file = row.markdownPath && (await realpath(resolve(this.root, row.markdownPath)).catch(() => null))
    const alongside =
      file &&
      dirname(file) === dirname(join(this.root, row.source)) &&
      ['paper-extracted.md', 'paper.md'].includes(basename(file))
    if (!file || (!inside(file, base) && !alongside) || !file.endsWith('.md'))
      return { paperId: row.paperId, items: [], status }
    const lines = (await readFile(file, 'utf8')).split(/\r?\n/)
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
    const items = []
    let section = ''
    for (let i = 0; i < lines.length && items.length < 8; i++) {
      const line = lines[i].trim()
      if (/^#+\s/.test(line)) section = line.replace(/^#+\s+/, '')
      const lower = line.toLowerCase()
      if (tokens.length && tokens.every((t) => lower.includes(t))) {
        const offset = Math.max(0, lower.indexOf(tokens[0]) - 250)
        items.push({
          paper_id: row.paperId,
          chunk_id: null,
          page_start: null,
          page_end: null,
          source: relative(this.root, file),
          line: i + 1,
          section,
          text: line.slice(offset, offset + 1400),
        })
      }
    }
    return {
      paperId: row.paperId,
      items,
      status:
        status +
        (items.length
          ? '已从登记的本地 Markdown 原文找到匹配，定位到文件行。'
          : '本地 Markdown 原文也没有匹配。'),
    }
  }
}

export const name = 'library-paper-index'
export async function apply(ctx, config) {
  const root = await realpath(resolve(config.root))
  ctx.provide('libraryPapers', new PaperIndex(root, config.api))
}
