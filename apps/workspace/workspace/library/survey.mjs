import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { identity } from './paper-catalog.mjs'
import { resolveCodeRoot, resolveDocsDir } from '../../siling-paths.mjs'

const _require = createRequire(import.meta.url)
let _lockfile = null
const lockfile = { lock: (...args) => (_lockfile ??= (_require('proper-lockfile').default || _require('proper-lockfile'))).lock(...args) }
import { parsePreview } from '../../paper-index/index.mjs'
import { notesCli } from '../notes/notes.mjs'
import { queueCommand } from './queue.mjs'
import { PromptRegistry } from './prompts.mjs'

const paperScript = fileURLToPath(new URL('./survey_paper.py', import.meta.url))
const UUID_RE = /^[a-f0-9-]{36}$/
const ARXIV_ID_RE = /(?:^|\b)(?:arxiv:)?((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?)(?:\b|$)/i
const BARE_ARXIV_RE = /\barXiv[:：]\s*((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?)\b/gi
const GENERIC_LABELS = new Set([
  'arxiv',
  'pdf',
  'paper',
  'link',
  'html',
  'abs',
  'source',
  'official',
  'preprint',
  'openreview',
  'doi',
  'url',
  'here',
  '原文',
  '论文',
  '论文原文',
  '原文链接',
  '论文链接',
  '链接',
  '下载',
  '直达',
])
const ACADEMIC_HOSTS = new Set([
  'arxiv.org',
  'alphaxiv.org',
  'ar5iv.labs.arxiv.org',
  'openreview.net',
  'aclanthology.org',
  'proceedings.mlr.press',
  'papers.nips.cc',
  'proceedings.neurips.cc',
  'openaccess.thecvf.com',
  'ieeexplore.ieee.org',
  'dl.acm.org',
  'doi.org',
  'dx.doi.org',
  'semanticscholar.org',
  'nature.com',
  'science.org',
  'link.springer.com',
  'sciencedirect.com',
  'biorxiv.org',
  'medrxiv.org',
  'jmlr.org',
])
const owner = randomUUID()
const unchanged = Symbol('unchanged')
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })

export const surveySessionFor = (id) => 'siling-survey-' + id
const isSurveySession = (id) => /^siling-survey-[a-f0-9-]{36}$/.test(id || '')
const isDraftSurveySession = (id) => /^library-survey-new-[a-f0-9-]{36}$/.test(id || '')
const todayShanghai = () => dateFormat.format(new Date())
const bounded = (v, n = 20000) =>
  String(v ?? '')
    .trim()
    .slice(0, n)
const norm = (value) =>
  String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
const shortHash = (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 16)
const stripArxivVersion = (v) => String(v || '').replace(/v\d+$/i, '')

export function runSurveyPaper(root, input) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      'python3',
      [paperScript, root],
      { maxBuffer: 8 * 1024 * 1024, timeout: 180000 },
      (error, out, errOut) => {
        try {
          if (!out && error) throw new Error(errOut?.trim() || error.message)
          const result = JSON.parse(out)
          if (result.error || error) throw new Error(result.error || errOut?.trim() || error.message)
          resolvePromise(result.data)
        } catch (e) {
          reject(e)
        }
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
  })
}

export function extractArxivIdFromText(...values) {
  for (const raw of values) {
    const text = String(raw || '').trim()
    if (!text) continue
    if (/^(?:arxiv:)?(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?$/i.test(text)) {
      return text.replace(/^arxiv:/i, '')
    }
    try {
      const u = new URL(text)
      const host = u.hostname.toLowerCase().replace(/^www\./, '')
      const path = decodeURIComponent(u.pathname)
      if (['arxiv.org', 'alphaxiv.org', 'ar5iv.labs.arxiv.org', 'export.arxiv.org'].includes(host)) {
        const m = path.match(/^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/i)
        if (m && ARXIV_ID_RE.test(m[1])) return m[1]
      }
      if (host === 'huggingface.co') {
        const m = path.match(/^\/papers\/([^/]+)\/?$/i)
        if (m && ARXIV_ID_RE.test(m[1])) return m[1]
      }
    } catch {
      // ignore non-URL
    }
  }
  return ''
}

export function resolvePaperUrls({ url = '', pdfUrl = '', arxivId = '', doi = '' } = {}) {
  const cleanUrl = safeHttpUrl(url)
  const cleanPdf = safeHttpUrl(pdfUrl)
  const rawArxiv = extractArxivIdFromText(arxivId, cleanUrl, cleanPdf)
  let cleanDoi = String(doi || '')
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:/i, '')
  if (!cleanDoi && cleanUrl) {
    try {
      const u = new URL(cleanUrl)
      const host = u.hostname.toLowerCase().replace(/^www\./, '')
      if (host === 'doi.org' || host === 'dx.doi.org') {
        cleanDoi = decodeURIComponent(u.pathname.replace(/^\/+/, ''))
      }
    } catch {
      // ignore
    }
  }

  let canonicalUrl = cleanUrl
  let resolvedPdfUrl = cleanPdf
  let paperId = ''
  let identityKey = ''
  let downloadable = false

  if (rawArxiv) {
    const base = stripArxivVersion(rawArxiv).toLowerCase()
    paperId = 'arxiv:' + base
    identityKey = paperId
    canonicalUrl = canonicalUrl || `https://arxiv.org/abs/${rawArxiv}`
    resolvedPdfUrl = resolvedPdfUrl || `https://arxiv.org/pdf/${rawArxiv}.pdf`
    downloadable = true
  } else {
    if (cleanPdf) {
      resolvedPdfUrl = cleanPdf
      downloadable = true
    } else if (cleanUrl) {
      try {
        const u = new URL(cleanUrl)
        const host = u.hostname.toLowerCase().replace(/^www\./, '')
        if (host === 'openreview.net' && (u.pathname === '/forum' || u.pathname === '/pdf')) {
          const id = u.searchParams.get('id')
          if (id) {
            resolvedPdfUrl = `https://openreview.net/pdf?id=${encodeURIComponent(id)}`
            downloadable = true
          }
        } else if (host === 'aclanthology.org') {
          const trimmed = u.pathname.replace(/\/$/, '')
          if (trimmed && trimmed.split('/').filter(Boolean).length === 1) {
            resolvedPdfUrl = trimmed.endsWith('.pdf') ? cleanUrl : `https://aclanthology.org${trimmed}.pdf`
            downloadable = true
          }
        } else if (
          /\.pdf(?:$|\?)/i.test(u.pathname) ||
          ['proceedings.mlr.press', 'openaccess.thecvf.com', 'papers.nips.cc', 'proceedings.neurips.cc', 'jmlr.org'].includes(host)
        ) {
          resolvedPdfUrl = cleanUrl
          downloadable = true
        }
      } catch {
        // ignore
      }
    }
    if (!canonicalUrl && cleanDoi) {
      canonicalUrl = `https://doi.org/${cleanDoi}`
    }
    if (!canonicalUrl && resolvedPdfUrl) {
      canonicalUrl = resolvedPdfUrl
    }
    identityKey =
      (cleanDoi ? 'doi:' + cleanDoi.toLowerCase() : '') ||
      identity(canonicalUrl) ||
      identity(resolvedPdfUrl)
  }

  return {
    canonicalUrl,
    pdfUrl: resolvedPdfUrl,
    arxivId: rawArxiv,
    doi: cleanDoi,
    paperId,
    identityKey,
    downloadable,
  }
}

function safeHttpUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : ''
  } catch {
    return ''
  }
}

function isAcademicUrl(raw) {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    if (ACADEMIC_HOSTS.has(host)) return true
    if (host === 'huggingface.co' && /^\/papers\/[^/]+/i.test(u.pathname)) return true
    if (/\.pdf$/i.test(u.pathname)) return true
    return false
  } catch {
    return false
  }
}

function isGenericLabel(label) {
  const cleaned = String(label || '')
    .replace(/^[\[\(（【]+|[\]\)）】]+$/g, '')
    .trim()
    .toLowerCase()
  if (!cleaned) return true
  if (GENERIC_LABELS.has(cleaned)) return true
  if (/^\d+$/.test(cleaned)) return true
  if (/^https?:\/\//i.test(cleaned)) return true
  if (/^arxiv[:：]?\s*\d{4}\.\d{4,5}(?:v\d+)?$/i.test(cleaned)) return true
  return false
}

function inferTitleFromLine(line, linkStart, fallbackLabel) {
  const before = line.slice(0, linkStart)
  // Prefer bold phrase closest before the link: **Title** ([arXiv](...))
  const bolds = [...before.matchAll(/\*\*([^*]{3,200})\*\*/g)]
  if (bolds.length) {
    const candidate = bolds.at(-1)[1].replace(/[:：\-—]+$/, '').trim()
    if (!isGenericLabel(candidate)) return candidate
  }
  // Check table cell immediately before or in the first column
  if (line.trim().startsWith('|')) {
    const cols = line
      .split('|')
      .map((c) => c.replace(/\*\*/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim())
      .filter(Boolean)
    const candidate = cols.find((c) => c.length >= 3 && !isGenericLabel(c) && !/^\d{4}$/.test(c))
    if (candidate) return candidate.slice(0, 180)
  }
  // Strip list marker and trailing punctuation from preceding clause
  const stripped = before
    .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s+|#{1,6}\s+)/, '')
    .replace(/\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/[\(\[（【《"“]+$/, '')
    .replace(/[:：\-—–,，;；|\s]+$/, '')
    .trim()
  if (stripped && stripped.length >= 3 && stripped.length <= 200 && !isGenericLabel(stripped)) {
    return stripped
  }
  return fallbackLabel
}

export function extractPapersFromMarkdown(markdown) {
  const text = String(markdown || '')
  if (!text.trim()) return []
  const body = text.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
  const lines = body.split(/\r?\n/)
  let inFence = ''
  let currentSection = ''
  const byKey = new Map()

  const upsert = (entry) => {
    const resolved = resolvePaperUrls(entry)
    const key = resolved.identityKey || (entry.title ? 'title:' + norm(entry.title) : '')
    if (!key) return
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, {
        title: (entry.title || '').trim() || (resolved.arxivId ? `arXiv:${resolved.arxivId}` : resolved.canonicalUrl),
        url: resolved.canonicalUrl,
        pdfUrl: resolved.pdfUrl,
        arxivId: resolved.arxivId,
        doi: resolved.doi,
        section: entry.section || '',
        whyMatters: entry.whyMatters || '',
        source: 'markdown',
      })
    } else {
      if (isGenericLabel(existing.title) && entry.title && !isGenericLabel(entry.title)) {
        existing.title = entry.title.trim()
      }
      if (!existing.url && resolved.canonicalUrl) existing.url = resolved.canonicalUrl
      if (!existing.pdfUrl && resolved.pdfUrl) existing.pdfUrl = resolved.pdfUrl
      if (!existing.arxivId && resolved.arxivId) existing.arxivId = resolved.arxivId
      if (!existing.doi && resolved.doi) existing.doi = resolved.doi
      if (!existing.section && entry.section) existing.section = entry.section
    }
  }

  for (const line of lines) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (!inFence) inFence = fence[1][0]
      else if (fence[1][0] === inFence && /^\s*(`{3,}|~{3,})\s*$/.test(line)) inFence = ''
      continue
    }
    if (inFence) continue

    const heading = /^#{2,3}\s+(.+)$/.exec(line)
    if (heading) {
      currentSection = heading[1].replace(/\*\*/g, '').trim()
      continue
    }

    const matchedSpans = []
    // 1. Markdown links: [label](url) or [label](<url>)
    const linkRe = /\[([^\]]+)\]\((?:<([^>\s]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/g
    for (const m of line.matchAll(linkRe)) {
      const label = m[1].replace(/\*\*/g, '').trim()
      const href = (m[2] || m[3] || '').trim()
      if (!isAcademicUrl(href)) continue
      matchedSpans.push([m.index, m.index + m[0].length])
      const title = isGenericLabel(label) ? inferTitleFromLine(line, m.index, label) : label
      upsert({ title, url: href, section: currentSection })
    }

    // 2. Bare URLs not already inside a Markdown link
    const bareUrlRe = /https?:\/\/[^\s<>)\]"'，。；、]+/g
    for (const m of line.matchAll(bareUrlRe)) {
      if (matchedSpans.some(([a, b]) => m.index >= a && m.index < b)) continue
      const href = m[0].replace(/[.,;:!?)]+$/, '')
      if (!isAcademicUrl(href)) continue
      matchedSpans.push([m.index, m.index + href.length])
      const title = inferTitleFromLine(line, m.index, '')
      upsert({ title, url: href, section: currentSection })
    }

    // 3. Bare arXiv:YYMM.NNNNN citations
    for (const m of line.matchAll(BARE_ARXIV_RE)) {
      if (matchedSpans.some(([a, b]) => m.index >= a && m.index < b)) continue
      const arxivId = m[1]
      const title = inferTitleFromLine(line, m.index, `arXiv:${arxivId}`)
      upsert({ title, arxivId, section: currentSection })
    }
  }

  return [...byKey.values()]
}

function normalizeStructuredPaper(raw) {
  if (!raw || typeof raw !== 'object') return null
  const resolved = resolvePaperUrls({
    url: raw.url || raw.paperUrl || raw.paper_url || '',
    pdfUrl: raw.pdfUrl || raw.pdf_url || '',
    arxivId: raw.arxivId || raw.arxiv_id || '',
    doi: raw.doi || '',
  })
  const title = bounded(raw.title, 300) || (resolved.arxivId ? `arXiv:${resolved.arxivId}` : '')
  if (!title && !resolved.canonicalUrl) return null
  const authors = Array.isArray(raw.authors)
    ? raw.authors.map((a) => bounded(a, 120)).filter(Boolean).slice(0, 20)
    : typeof raw.authors === 'string' && raw.authors.trim()
      ? raw.authors
          .split(/[,，;；]/)
          .map((a) => a.trim())
          .filter(Boolean)
          .slice(0, 20)
      : []
  const year =
    raw.year != null && /^\d{4}$/.test(String(raw.year).trim()) ? Number(String(raw.year).trim()) : null
  return {
    title: title || resolved.canonicalUrl,
    url: resolved.canonicalUrl,
    pdfUrl: resolved.pdfUrl,
    arxivId: resolved.arxivId,
    doi: resolved.doi,
    authors,
    year,
    venue: bounded(raw.venue, 120),
    section: bounded(raw.section, 160),
    role: bounded(raw.role, 80),
    whyMatters: bounded(raw.whyMatters || raw.why_matters || raw.summary || '', 800),
    source: 'structured',
  }
}

export function matchCatalogPaper(paper, catalog) {
  if (!catalog?.items?.size) return null
  const resolved = resolvePaperUrls(paper)
  const targetKeys = new Set(
    [resolved.identityKey, resolved.paperId, identity(paper.url), identity(paper.pdfUrl)].filter(Boolean),
  )
  const targetTitle = norm(paper.title)
  let titleMatch = null
  for (const item of catalog.items.values()) {
    const itemKeys = new Set(
      [
        item.key,
        identity(item.paperId),
        ...item.urls.map(identity),
      ].filter(Boolean),
    )
    for (const k of targetKeys) {
      if (itemKeys.has(k)) return item
    }
    if (!titleMatch && targetTitle && targetTitle.length >= 4 && norm(item.title) === targetTitle) {
      titleMatch = item
    }
  }
  return titleMatch
}

export async function mergeAndEnrichPapers(structuredPapers, markdown, work) {
  const byKey = new Map()
  const addMerged = (item, priority) => {
    const resolved = resolvePaperUrls(item)
    const key = resolved.identityKey || 'title:' + norm(item.title || '')
    if (!key || key === 'title:') return
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, {
        key,
        paperKey: shortHash(key),
        title: item.title || (resolved.arxivId ? `arXiv:${resolved.arxivId}` : resolved.canonicalUrl),
        url: resolved.canonicalUrl,
        pdfUrl: resolved.pdfUrl,
        arxivId: resolved.arxivId,
        doi: resolved.doi,
        paperId: resolved.paperId,
        downloadable: resolved.downloadable,
        authors: item.authors || [],
        year: item.year || null,
        venue: item.venue || '',
        section: item.section || '',
        role: item.role || '',
        whyMatters: item.whyMatters || '',
        origin: priority,
      })
      return
    }
    if (priority === 'structured') {
      if (item.title && !isGenericLabel(item.title)) existing.title = item.title
      if (item.authors?.length) existing.authors = item.authors
      if (item.year) existing.year = item.year
      if (item.venue) existing.venue = item.venue
      if (item.section) existing.section = item.section
      if (item.role) existing.role = item.role
      if (item.whyMatters) existing.whyMatters = item.whyMatters
      existing.origin = 'structured'
    } else {
      if (isGenericLabel(existing.title) && item.title && !isGenericLabel(item.title)) {
        existing.title = item.title
      }
      if (!existing.section && item.section) existing.section = item.section
    }
    if (!existing.url && resolved.canonicalUrl) existing.url = resolved.canonicalUrl
    if (!existing.pdfUrl && resolved.pdfUrl) {
      existing.pdfUrl = resolved.pdfUrl
      existing.downloadable = true
    }
    if (!existing.arxivId && resolved.arxivId) existing.arxivId = resolved.arxivId
    if (!existing.doi && resolved.doi) existing.doi = resolved.doi
    if (!existing.paperId && resolved.paperId) existing.paperId = resolved.paperId
    existing.downloadable = existing.downloadable || resolved.downloadable
  }

  for (const raw of structuredPapers || []) {
    const normalized = normalizeStructuredPaper(raw)
    if (normalized) addMerged(normalized, 'structured')
  }
  for (const extracted of extractPapersFromMarkdown(markdown)) {
    addMerged(extracted, 'markdown')
  }

  const list = [...byKey.values()]
  if (!work?.catalog) {
    return list.map((p) => ({
      ...p,
      inCatalog: false,
      catalogId: '',
      queued: false,
      done: false,
      hasPdf: false,
      hasMarkdown: false,
      hasNote: false,
      hasDraft: false,
      noteCount: 0,
      cardStatus: '未入库',
      taskRunning: '',
    }))
  }

  return Promise.all(
    list.map(async (p) => {
      const matched = matchCatalogPaper(p, work.catalog)
      if (!matched) {
        return {
          ...p,
          inCatalog: false,
          catalogId: '',
          queued: false,
          done: false,
          hasPdf: false,
          hasMarkdown: false,
          hasNote: false,
          hasDraft: false,
          noteCount: 0,
          cardStatus: '未入库',
          taskRunning: '',
        }
      }
      const [state, src] = await Promise.all([
        work.state(matched.id).catch(() => ({})),
        work.catalog.sources(matched).catch(() => ({ pdf: null, markdown: null, url: null })),
      ])
      const card = work.catalog.card(matched, state)
      return {
        ...p,
        title: isGenericLabel(p.title) ? matched.title : p.title,
        paperId: matched.paperId || p.paperId,
        inCatalog: true,
        catalogId: matched.id,
        queued: !!card.queued,
        done: !!card.done,
        hasPdf: !!src.pdf,
        hasMarkdown: !!src.markdown,
        hasNote: card.noteCount > 0 || card.status === '已归档',
        hasDraft: card.status === '待审阅',
        noteCount: card.noteCount || 0,
        cardStatus: card.status,
        taskRunning: state?.task?.status === 'running' ? state.task.kind || 'running' : '',
        summary: card.summary || p.whyMatters,
      }
    }),
  )
}

async function atomicWrite(path, content, mode = 0o600) {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, '.' + basename(path) + '.' + randomUUID() + '.tmp')
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode })
    await rename(tmp, path)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

function sanitizeFilename(title, fallback = '领域调研报告') {
  const cleaned = String(title || '')
    .replace(/\r?\n/g, ' ')
    .replace(/[/\\:*?"<>|\x00-\x1f\x7f]+/g, '·')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120)
  return cleaned || fallback
}

export class SurveyStore {
  constructor(root) {
    this.root = root
    this.dir = join(root, 'data/user/surveys')
    this.trashDir = join(this.dir, '.trash')
  }

  validateId(id) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw Error('无效的调研编号')
    return id
  }

  folder(id) {
    return join(this.dir, this.validateId(id))
  }

  metaPath(id) {
    return join(this.folder(id), 'meta.json')
  }

  reportPath(id) {
    return join(this.folder(id), 'report.md')
  }

  async read(id) {
    const metaFile = this.metaPath(id)
    const reportFile = this.reportPath(id)
    let rawMeta
    try {
      rawMeta = await readFile(metaFile, 'utf8')
    } catch (e) {
      if (e.code === 'ENOENT') throw Error('找不到该调研报告')
      throw e
    }
    const meta = JSON.parse(rawMeta)
    const body = await readFile(reportFile, 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e)))
    if (meta.task?.status === 'running' && meta.task.owner !== owner) {
      meta.task = { ...meta.task, status: 'failed', error: '服务已重启，可以重新发起调研' }
    }
    return { meta, body }
  }

  async list() {
    let entries
    try {
      entries = await readdir(this.dir, { withFileTypes: true })
    } catch (e) {
      if (e.code === 'ENOENT') return []
      throw e
    }
    const rows = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !UUID_RE.test(entry.name)) continue
      try {
        const { meta, body } = await this.read(entry.name)
        const extractedCount = extractPapersFromMarkdown(body).length
        const structuredCount = Array.isArray(meta.papers) ? meta.papers.length : 0
        const status =
          meta.task?.status === 'running'
            ? 'running'
            : body.trim()
              ? meta.task?.status === 'failed'
                ? 'failed'
                : 'ready'
              : meta.task?.status || 'draft'
        rows.push({
          id: meta.id,
          title: meta.title,
          topic: meta.topic,
          focus: meta.focus || '',
          scope: meta.scope || 'hybrid',
          cutoffDate: meta.cutoffDate || '',
          status,
          hasBody: !!body.trim(),
          paperCount: Math.max(structuredCount, extractedCount),
          rev: meta.rev || 0,
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          exported: meta.exported || {},
        })
      } catch {
        // skip corrupted or transient folders
      }
    }
    return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  }

  async create({ title, topic, focus = '', scope = 'hybrid', cutoffDate = '', body = '', papers = [] } = {}) {
    const cleanTopic = bounded(topic || title, 240)
    const cleanTitle = bounded(title || topic, 200)
    if (!cleanTitle) throw Error('请输入调研主题或报告标题')
    const id = randomUUID()
    const now = new Date().toISOString()
    const normalizedPapers = (Array.isArray(papers) ? papers : [])
      .map(normalizeStructuredPaper)
      .filter(Boolean)
    const meta = {
      id,
      rev: 1,
      title: cleanTitle,
      topic: cleanTopic,
      focus: bounded(focus, 4000),
      scope: ['hybrid', 'local'].includes(scope) ? scope : 'hybrid',
      cutoffDate: bounded(cutoffDate, 32) || todayShanghai(),
      createdAt: now,
      updatedAt: now,
      task: null,
      papers: normalizedPapers,
      exported: {},
    }
    await mkdir(this.folder(id), { recursive: true })
    await atomicWrite(this.reportPath(id), String(body || ''), 0o644)
    await atomicWrite(this.metaPath(id), JSON.stringify(meta, null, 2) + '\n', 0o600)
    return { meta, body: String(body || '') }
  }

  async change(id, fn) {
    const metaFile = this.metaPath(id)
    const reportFile = this.reportPath(id)
    await stat(metaFile).catch((e) => {
      if (e.code === 'ENOENT') throw Error('找不到该调研报告')
      throw e
    })
    const release = await lockfile.lock(metaFile, {
      realpath: false,
      retries: { retries: 25, minTimeout: 20, maxTimeout: 300 },
    })
    try {
      const meta = JSON.parse(await readFile(metaFile, 'utf8'))
      const body = await readFile(reportFile, 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e)))
      const state = { meta, body, bodyChanged: false }
      const result = await fn(state)
      if (result === unchanged) return { rev: meta.rev }
      meta.rev = (meta.rev || 0) + 1
      meta.updatedAt = new Date().toISOString()
      if (state.bodyChanged) {
        await atomicWrite(reportFile, state.body, 0o644)
      }
      await atomicWrite(metaFile, JSON.stringify(meta, null, 2) + '\n', 0o600)
      return result ?? { rev: meta.rev }
    } finally {
      await release()
    }
  }

  async remove(id) {
    const folderPath = this.folder(id)
    await stat(folderPath).catch((e) => {
      if (e.code === 'ENOENT') throw Error('找不到该调研报告')
      throw e
    })
    await mkdir(this.trashDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dest = join(this.trashDir, `${stamp}-${id}`)
    await rename(folderPath, dest)
    return { id, trashed: true }
  }
}

export function registerSurvey(ctx, papers, belongs, scope, prompts, options = {}) {
  const work = options.work || null
  const journals = options.journals || {}
  const store = options.store || new SurveyStore(papers.root)
  const registry = prompts || new PromptRegistry(papers.root)
  const downloadFn = options.downloadPaper || runSurveyPaper
  const queueFn = options.queueCommand || queueCommand
  const notesFn = options.notesCli || notesCli
  const viewContext = new Map()
  const planned = new Map()
  const plannedById = new Map()
  const activeRuns = new Map()
  const restore = new Map()

  const clearPlanned = (id, sid = surveySessionFor(id), runId = '') => {
    if (sid && (!runId || planned.get(sid)?.id === runId)) planned.delete(sid)
    if (id && (!runId || plannedById.get(id)?.id === runId)) plannedById.delete(id)
    if (sid && (!runId || activeRuns.get(sid) === runId)) activeRuns.delete(sid)
  }

  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

  async function detailPayload(id, previousStamp) {
    if (work?.catalog) {
      await work.catalog.refresh().catch(() => {})
    }
    const { meta, body } = await store.read(id)
    const stamp = `${meta.rev}/${work?.catalog?.fingerprint || '0'}`
    if (previousStamp && previousStamp === stamp) return { unchanged: true }
    const enrichedPapers = await mergeAndEnrichPapers(meta.papers, body, work)
    return {
      stamp,
      root: papers.root,
      session: surveySessionFor(id),
      survey: meta,
      body,
      papers: enrichedPapers,
      stats: {
        totalPapers: enrichedPapers.length,
        inCatalog: enrichedPapers.filter((p) => p.inCatalog).length,
        downloaded: enrichedPapers.filter((p) => p.hasPdf).length,
        withNote: enrichedPapers.filter((p) => p.hasNote).length,
        withDraft: enrichedPapers.filter((p) => p.hasDraft).length,
      },
    }
  }

  async function downloadOnePaper(paperInput) {
    const dl = await downloadFn(papers.root, {
      op: 'download',
      title: paperInput.title || '',
      url: paperInput.url || '',
      pdfUrl: paperInput.pdfUrl || '',
      arxivId: paperInput.arxivId || '',
      doi: paperInput.doi || '',
      authors: paperInput.authors || [],
      year: paperInput.year || '',
      venue: paperInput.venue || '',
      process: paperInput.process !== false,
    })
    let queueStatus = ''
    let queueError = ''
    try {
      const pdfName = sanitizeFilename(dl.title || paperInput.title || dl.paperId, 'paper') + '.pdf'
      const qRes = await queueFn(papers.root, {
        op: 'add',
        title: dl.title || paperInput.title || dl.paperId,
        url: dl.url || paperInput.url || '',
        files: [{ path: dl.pdfPath, name: pdfName }],
      })
      queueStatus = qRes?.status || '已整理'
    } catch (e) {
      queueError = e.message
    }
    let catalogId = ''
    let card = null
    if (work?.catalog) {
      work.catalog.invalidate()
      await work.catalog.refresh(true).catch(() => {})
      const matched = matchCatalogPaper(
        {
          title: dl.title || paperInput.title,
          url: dl.url || paperInput.url,
          pdfUrl: dl.pdfUrl,
          arxivId: paperInput.arxivId,
          doi: paperInput.doi,
        },
        work.catalog,
      )
      if (matched) {
        catalogId = matched.id
        card = work.catalog.card(matched, await work.state(matched.id).catch(() => ({})))
      }
    }
    return { ...dl, queueStatus, queueError, catalogId, card }
  }

  async function queueOnePaper(paperInput) {
    const resolved = resolvePaperUrls(paperInput)
    const title = bounded(paperInput.title, 300) || (resolved.arxivId ? `arXiv:${resolved.arxivId}` : '')
    const url = resolved.canonicalUrl
    if (!title || !url) throw Error('加入待读需要有效的论文标题和链接')
    const qRes = await queueFn(papers.root, { op: 'add', title, url })
    let catalogId = ''
    let card = null
    if (work?.catalog) {
      work.catalog.invalidate()
      await work.catalog.refresh(true).catch(() => {})
      const matched = matchCatalogPaper({ title, url, arxivId: resolved.arxivId, doi: resolved.doi }, work.catalog)
      if (matched) {
        catalogId = matched.id
        card = work.catalog.card(matched, await work.state(matched.id).catch(() => ({})))
      }
    }
    return {
      ok: true,
      title,
      url,
      paperId: resolved.paperId,
      queueStatus: qRes?.status || '已整理',
      catalogId,
      card,
    }
  }

  async function ensureOnePaper(paperInput, { downloadIfPossible = true } = {}) {
    if (work?.catalog) {
      await work.catalog.refresh().catch(() => {})
      const existing = matchCatalogPaper(paperInput, work.catalog)
      if (existing) {
        const src = await work.catalog.sources(existing).catch(() => ({ pdf: null }))
        if (src.pdf || !downloadIfPossible || !resolvePaperUrls(paperInput).downloadable) {
          const card = work.catalog.card(existing, await work.state(existing.id).catch(() => ({})))
          return {
            ok: true,
            catalogId: existing.id,
            paperId: existing.paperId || resolvePaperUrls(paperInput).paperId,
            downloaded: !!src.pdf,
            downloadWarning: '',
            card,
          }
        }
      }
    }
    const resolved = resolvePaperUrls(paperInput)
    let downloadWarning = ''
    if (downloadIfPossible && resolved.downloadable) {
      try {
        const dl = await downloadOnePaper(paperInput)
        if (dl.catalogId) {
          return {
            ok: true,
            catalogId: dl.catalogId,
            paperId: dl.paperId,
            downloaded: true,
            downloadWarning: dl.processError || dl.queueError || '',
            card: dl.card,
          }
        }
        downloadWarning = dl.queueError || '已下载 PDF，但未能自动匹配论文库条目'
      } catch (e) {
        downloadWarning = e.message
      }
    }
    const queued = await queueOnePaper(paperInput)
    if (!queued.catalogId) throw Error(downloadWarning || '未能将该论文加入论文库目录，请检查待读清单')
    return {
      ok: true,
      catalogId: queued.catalogId,
      paperId: queued.paperId,
      downloaded: false,
      downloadWarning,
      card: queued.card,
    }
  }

  function mergePaperEntries(existing, incoming) {
    const map = new Map()
    for (const raw of existing || []) {
      const p = normalizeStructuredPaper(raw)
      if (!p) continue
      const key = resolvePaperUrls(p).identityKey || 'title:' + norm(p.title)
      map.set(key, p)
    }
    for (const raw of incoming || []) {
      const p = normalizeStructuredPaper(raw)
      if (!p) continue
      const key = resolvePaperUrls(p).identityKey || 'title:' + norm(p.title)
      const prev = map.get(key)
      if (!prev) map.set(key, p)
      else {
        map.set(key, {
          ...prev,
          ...Object.fromEntries(
            Object.entries(p).filter(([, v]) => (Array.isArray(v) ? v.length > 0 : v !== '' && v != null)),
          ),
        })
      }
    }
    return [...map.values()]
  }

  ctx.connection.fetch.register({
    path: '/api/siling.survey',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(req) {
      try {
        const q = await req.json()
        scope(q.session)
        if (q.op === 'list') {
          return json({ root: papers.root, items: await store.list() })
        }
        if (q.op === 'create') {
          const created = await store.create(q)
          notifyHub('survey.create', created.meta.id)
          return json(await detailPayload(created.meta.id))
        }
        if (q.op === 'downloadPaper') {
          return json(await downloadOnePaper(q.paper || q))
        }
        if (q.op === 'queuePaper') {
          return json(await queueOnePaper(q.paper || q))
        }
        if (q.op === 'ensurePaper') {
          return json(await ensureOnePaper(q.paper || q, { downloadIfPossible: q.downloadIfPossible !== false }))
        }

        const id = store.validateId(q.id)
        if (q.op === 'detail') {
          return json(await detailPayload(id, q.stamp))
        }
        if (q.op === 'sessionExists') {
          const sid = surveySessionFor(id)
          if (ctx.sessions?.get?.(sid)) return json({ exists: true })
          const records = (await ctx.sessionQuery?.listSessions?.()) || []
          return json({ exists: records.some((r) => r.header.id === sid) })
        }
        if (q.op === 'context') {
          viewContext.set(id, {
            view: bounded(q.view, 80),
            selection: bounded(q.selection, 4000),
          })
          return json({ ok: true })
        }
        if (q.op === 'save') {
          await store.change(id, (s) => {
            if (q.rev != null && q.rev !== s.meta.rev) throw Error('调研报告已被其他操作更新，请刷新后重试')
            if (typeof q.title === 'string' && q.title.trim()) s.meta.title = bounded(q.title, 200)
            if (typeof q.topic === 'string' && q.topic.trim()) s.meta.topic = bounded(q.topic, 240)
            if (typeof q.focus === 'string') s.meta.focus = bounded(q.focus, 4000)
            if (q.scope && ['hybrid', 'local'].includes(q.scope)) s.meta.scope = q.scope
            if (typeof q.cutoffDate === 'string' && q.cutoffDate.trim()) s.meta.cutoffDate = bounded(q.cutoffDate, 32)
            if (typeof q.body === 'string') {
              if (q.body.length > 500000) throw Error('调研正文过长')
              s.body = q.body
              s.bodyChanged = true
            }
            if (Array.isArray(q.papers)) {
              s.meta.papers = q.papers.map(normalizeStructuredPaper).filter(Boolean)
            }
          })
          return json(await detailPayload(id))
        }
        if (q.op === 'delete') {
          const sid = surveySessionFor(id)
          clearPlanned(id, sid)
          ctx.agents?.get?.(sid)?.cancel?.({ kind: 'user' })
          return json(await store.remove(id))
        }
        if (q.op === 'begin') {
          const via = q.via === 'chat' ? 'chat' : 'direct'
          const force = Boolean(q.force)
          let override
          if (q.model) {
            if (!q.model.provider || !q.model.model) throw Error('请选择有效的调研模型')
            const agent = ctx.agents?.get?.(surveySessionFor(id))
            if (!agent?.model?.current?.()) throw Error('请先在研究助手中选择默认模型')
            override = { provider: bounded(q.model.provider, 180), model: bounded(q.model.model, 180) }
          }
          const kind = q.kind === 'supplement' ? 'supplement' : 'report'
          const extraFocus = bounded(q.focus, 4000)
          const run = randomUUID()
          const surveyPrompt = await registry.getText('survey.report')
          const started = await store.change(id, (s) => {
            if (!force && s.meta.task?.status === 'running' && s.meta.task.owner === owner) {
              throw Error('当前调研已有运行中的任务')
            }
            if (extraFocus && kind === 'report') s.meta.focus = extraFocus
            if (q.scope && ['hybrid', 'local'].includes(q.scope)) s.meta.scope = q.scope
            if (q.cutoffDate) s.meta.cutoffDate = bounded(q.cutoffDate, 32)
            s.meta.task = {
              id: run,
              owner,
              kind,
              via,
              status: 'running',
              focus: extraFocus || s.meta.focus || '',
              time: Date.now(),
            }
            return { meta: { ...s.meta }, hasBody: !!s.body.trim() }
          })
          const scopeDesc =
            started.meta.scope === 'local'
              ? '仅本地馆藏：使用 catalog/readPaper，不检索外部；说明覆盖缺口。'
              : '本地馆藏与外部学术来源；用 catalog/readPaper 优先召回馆藏，再补外部。'
          const modeNote =
            kind === 'supplement' && started.hasBody
              ? `本次为【局部补充与深化调研】：请先调用 siling_survey(op: "readSurvey") 阅读当前已有报告，围绕用户的补充焦点「${extraFocus || '深化分析与补全关键文献'}」进行增补修订，并调用 siling_survey(op: "publish", run: "${run}", ...) 发布更新后的完整报告与合并后的结构化 papers 清单。`
              : `本次为【完整深度调研】：请围绕研究方向「${started.meta.topic}」生成完整的 Research Landscape & Open Problems Report。调研截止日期：${started.meta.cutoffDate || todayShanghai()}。${started.meta.focus ? `重点关注问题：${started.meta.focus}。` : ''}`
          const instruction = [
            surveyPrompt,
            '',
            '---',
            '## 工作台执行指引',
            `- ${modeNote}`,
            `- 调研范围：${scopeDesc}`,
            '- 规范入口：siling_survey(op: "skill")。',
            `- 完成后必须调用 siling_survey(op: "publish", run: "${run}", title: "...", body: "<含 Layer 0 YAML Frontmatter 的完整 Markdown 报告>", papers: [...], scope: "...", cutoffDate: "${started.meta.cutoffDate || todayShanghai()}") 将结果提交到主界面。`,
            '- papers 数组中每篇论文尽量提供：title、url（标准 arXiv/OpenReview/ACL/DOI 链接）、pdfUrl（如有）、arxivId（如有）、authors、year、venue、section、role（经典奠基/范式转折/近期前沿/Benchmark/反例反思）、whyMatters。未知可选字段留空。',
          ].join('\n')
          const sid = surveySessionFor(id)
          const planEntry = { id: run, kind, via, focus: extraFocus || started.meta.focus || '', instruction, override }
          planned.set(sid, planEntry)
          plannedById.set(id, planEntry)
          notifyHub('survey.begin', id)
          return json({
            run,
            prompt:
              (kind === 'supplement' ? '深度调研 · 补充与深化 · ' : '深度调研 · ') +
              started.meta.title +
              (extraFocus && kind === 'supplement' ? `（${extraFocus.slice(0, 80)}）` : ''),
            instruction,
          })
        }
        if (q.op === 'cancel' || q.op === 'fail') {
          const sid = surveySessionFor(id)
          const res = await store.change(id, (s) => {
            if (s.meta.task?.id !== q.run || s.meta.task.status !== 'running') return unchanged
            Object.assign(s.meta.task, {
              status: q.op === 'cancel' ? 'canceled' : 'failed',
              error: bounded(q.error, 500),
            })
            return { rev: s.meta.rev + 1, canceled: q.op === 'cancel' }
          })
          clearPlanned(id, sid, q.run)
          if (q.op === 'cancel' && res?.canceled) ctx.agents?.get?.(sid)?.cancel?.({ kind: 'user' })
          notifyHub(`survey.${q.op}`, id)
          return json(res)
        }
        if (q.op === 'exportNote') {
          const detail = await detailPayload(id)
          if (!detail.body.trim()) throw Error('当前调研报告为空，请先生成或填写报告内容')
          const preview = parsePreview(detail.body)
          const paperIds = [...new Set(detail.papers.map((p) => p.paperId).filter((v) => v && /^arxiv:|^local:/i.test(v)))]
          const fields = {
            title: detail.survey.title,
            body: detail.body,
          }
          if (preview.summary) fields.summary = preview.summary
          if (preview.rawTags?.length) fields.tags = preview.rawTags
          if (preview.topics?.length) fields.topics = preview.topics
          const existingNoteId = detail.survey.exported?.noteId
          const existingRev = detail.survey.exported?.noteRevision
          const cmd = existingNoteId
            ? ['update', existingNoteId, '--revision', String(existingRev || 1)]
            : ['create']
          if (!existingNoteId) {
            Object.assign(fields, {
              type: 'synthesis',
              state: 'organized',
              authorship: 'user_reviewed',
              origin: { channel: 'dsh-siling', capture: 'research_survey' },
              paper_ids: paperIds,
              sources: [{ kind: 'file', path: resolve(store.reportPath(id)), label: detail.survey.title }],
            })
          }
          const reqId = `dsh-survey-${id}-r${detail.survey.rev}`
          let receipt
          try {
            receipt = await notesFn(
              papers.root,
              [...cmd, '--file', '-', '--request-id', reqId, '--reason', '深度调研报告归档'],
              {},
              fields,
            )
          } catch (e) {
            if (e.code !== 'unknown_paper') throw e
            fields.paper_ids = []
            receipt = await notesFn(
              papers.root,
              [...cmd, '--file', '-', '--request-id', reqId, '--reason', '深度调研报告归档'],
              {},
              fields,
            )
          }
          const saved = {
            noteId: receipt.note.note_id,
            noteRevision: receipt.note.revision,
            viewError: receipt.view_error || null,
          }
          await store.change(id, (s) => {
            s.meta.exported = { ...(s.meta.exported || {}), noteId: saved.noteId, noteRevision: saved.noteRevision }
          })
          return json(saved)
        }
        if (q.op === 'exportJournal') {
          const target = q.target === 'notes' ? 'notes' : 'journal'
          const targetJournal = journals[target]
          if (!targetJournal) throw Error(`未挂载${target === 'notes' ? '普通笔记' : '具身日志'}模块`)
          const { meta, body } = await store.read(id)
          if (!body.trim()) throw Error('当前调研报告为空，请先生成或填写报告内容')
          const baseTitle = sanitizeFilename(q.title || meta.title, '领域调研报告')
          let created = null
          for (const candidate of [baseTitle, `${baseTitle} (${todayShanghai()})`, `${baseTitle} (${id.slice(0, 6)})`]) {
            try {
              created = await targetJournal.create('专题笔记', candidate, body)
              break
            } catch (e) {
              if (!/已存在同名笔记/.test(e.message)) throw e
            }
          }
          if (!created) throw Error('专题笔记目录中已存在同名文件，请修改报告标题后重试')
          await store.change(id, (s) => {
            s.meta.exported = {
              ...(s.meta.exported || {}),
              ...(target === 'notes' ? { notesDocId: created.id } : { journalId: created.id }),
            }
          })
          return json({ target, docId: created.id, title: created.title })
        }

        throw Error('未知深度调研操作')
      } catch (e) {
        return json({ error: e.message }, 400)
      }
    },
  })

  ctx.systemPrompt.context({
    name: 'siling:survey',
    order: 128,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const sid = agent?.session?.id || ''
      if (!belongs(agent?.session)) return ''
      if (isDraftSurveySession(sid)) {
        const guide = registry.getTextSyncFallback('survey.chat')
        return [
          '当前位于深度调研工作台（尚未选中/新建具体调研报告）。',
          '',
          guide,
          '',
          '如果用户直接提出要调研的研究方向，请先调用 siling_survey(op: "create", topic: "...", title?: "...", focus?: "...", scope?: "hybrid"|"local") 创建调研报告并记录返回的 id，随后调用 siling_survey(op: "skill") 读取调研指南，再调用 siling_survey(op: "publish", surveyId: "<新 id>", ...) 发布完整报告与结构化论文清单。',
        ].join('\n')
      }
      if (!isSurveySession(sid)) return ''
      const id = sid.slice('siling-survey-'.length)
      const task = planned.get(sid) || plannedById.get(id)
      const view = viewContext.get(id) || {}
      const guide = registry.getTextSyncFallback('survey.chat')
      const header =
        '当前深度调研工作台 ' +
        id +
        ' ' +
        JSON.stringify({
          view: view.view || '调研报告',
          selection: view.selection || '',
          activeRun: task ? { id: task.id, kind: task.kind } : null,
        })
      if (task?.instruction) {
        return `${header}\n\n${guide}\n\n【当前正在执行的调研任务指令（run=${task.id}）】\n${task.instruction}`
      }
      return `${header}\n\n${guide}`
    },
  })

  const str = { type: 'string' }
  const num = { type: 'integer', minimum: 0 }
  const paperSchema = {
    type: 'object',
    required: ['title'],
    properties: {
      title: str,
      url: str,
      pdfUrl: str,
      arxivId: str,
      doi: str,
      authors: { type: 'array', items: str },
      year: { type: 'integer' },
      venue: str,
      section: str,
      role: str,
      whyMatters: str,
    },
  }

  const notifyHub = (action, entityId = '', targetModule = '') => {
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: 'survey', action, entityId })
    if (targetModule === 'notes' || targetModule === 'journal') {
      hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: targetModule, action, entityId })
    }
  }

  async function executeSurveyToolAction(args = {}, { sessionId = '' } = {}) {
    const sid = sessionId || ''
    const id =
      (typeof args.surveyId === 'string' && args.surveyId.trim()) ||
      (isSurveySession(sid) ? sid.slice('siling-survey-'.length) : '')
    if (args.op === 'skill') {
      const docsDir = resolveDocsDir(papers.root, resolveCodeRoot(import.meta.url))
      const [guide, metadataSpec] = await Promise.all([
        readFile(join(docsDir, 'RESEARCH_SURVEY_GUIDE.md'), 'utf8').catch(() => ''),
        readFile(join(docsDir, 'NOTE_METADATA_SPEC.md'), 'utf8').catch(() => ''),
      ])
      return { guide, metadataSpec }
    }
    if (args.op === 'listSurveys') {
      return { items: await store.list() }
    }
    if (args.op === 'create') {
      const created = await store.create({
        title: args.title,
        topic: args.topic || args.title,
        focus: args.focus || '',
        scope: args.scope || 'hybrid',
        cutoffDate: args.cutoffDate || '',
        body: args.body || '',
        papers: args.papers || [],
      })
      notifyHub('survey.create', created.meta.id)
      return {
        ok: true,
        id: created.meta.id,
        surveyId: created.meta.id,
        survey: created.meta,
        paperCount: Math.max(created.meta.papers.length, extractPapersFromMarkdown(created.body).length),
      }
    }
    if (args.op === 'catalog') {
      if (!work?.catalog) return { total: 0, items: [], next: null }
      await work.catalog.refresh().catch(() => {})
      const allCards = await work.cards()
      const qTerms = norm(args.query || '')
        .split(/\s+/)
        .filter(Boolean)
      const matched = qTerms.length
        ? allCards.filter((c) => {
            const hay = norm(
              [c.title, c.paperId, ...(c.tags || []), c.summary, c.queryHints, JSON.stringify(c.metadata || {})].join(
                ' ',
              ),
            )
            return qTerms.every((t) => hay.includes(t))
          })
        : allCards
      const start = Math.max(0, Number(args.offset) || 0)
      const slice = matched.slice(start, start + 10).map((c) => {
        const item = work.catalog.items.get(c.id)
        return {
          id: c.id,
          title: c.title,
          paperId: c.paperId,
          status: c.status,
          tags: c.tags.slice(0, 12),
          summary: c.summary,
          highlights: c.highlights,
          urls: item?.urls || [],
        }
      })
      return {
        total: matched.length,
        items: slice,
        next: start + 10 < matched.length ? start + 10 : null,
      }
    }
    if (args.op === 'readPaper') {
      if (!work?.catalog) throw Error('本地论文目录不可用')
      await work.catalog.refresh().catch(() => {})
      const target = work.catalog.get(args.paper)
      const detail = await work.detail(target)
      if (!detail.latest) {
        return {
          id: target.id,
          title: target.title,
          paperId: target.paperId,
          urls: target.urls,
          card: detail.card,
          body: '',
          total: 0,
        }
      }
      const note = await work.catalog.note(target, detail.latest)
      const start = Math.max(0, Number(args.offset) || 0)
      return {
        id: target.id,
        title: target.title,
        paperId: target.paperId,
        urls: target.urls,
        offset: start,
        total: note.body.length,
        text: note.body.slice(start, start + 12000),
      }
    }
    if (!id) throw Error('请指定 surveyId 或在深度调研工作台会话中执行')
    if (args.op === 'context') {
      const d = await detailPayload(id)
      return {
        survey: d.survey,
        view: viewContext.get(id) || {},
        bodyLength: d.body.length,
        stats: d.stats,
        papers: d.papers.slice(0, 40).map((p) => ({
          title: p.title,
          url: p.url,
          arxivId: p.arxivId,
          section: p.section,
          role: p.role,
          inCatalog: p.inCatalog,
          hasPdf: p.hasPdf,
          hasNote: p.hasNote,
        })),
      }
    }
    if (args.op === 'readSurvey') {
      const { meta, body } = await store.read(id)
      const start = Math.max(0, Number(args.offset) || 0)
      return {
        id: meta.id,
        title: meta.title,
        offset: start,
        total: body.length,
        text: body.slice(start, start + 14000),
      }
    }
    if (args.op === 'updateMeta') {
      const res = await store.change(id, (s) => {
        if (typeof args.title === 'string' && args.title.trim()) s.meta.title = bounded(args.title, 200)
        if (typeof args.topic === 'string' && args.topic.trim()) s.meta.topic = bounded(args.topic, 300)
        if (typeof args.focus === 'string') s.meta.focus = bounded(args.focus, 2000)
        if (args.scope && ['hybrid', 'local'].includes(args.scope)) s.meta.scope = args.scope
        if (typeof args.cutoffDate === 'string') s.meta.cutoffDate = bounded(args.cutoffDate, 32)
        return { id: s.meta.id, title: s.meta.title, topic: s.meta.topic, scope: s.meta.scope, rev: s.meta.rev + 1 }
      })
      notifyHub('survey.updateMeta', id)
      return { ok: true, ...res }
    }
    if (args.op === 'exportNote') {
      const target = args.target === 'notes' ? 'notes' : 'journal'
      const targetJournal = journals[target]
      if (!targetJournal) throw Error(`未挂载${target === 'notes' ? '普通笔记' : '具身日志'}模块`)
      const { meta, body } = await store.read(id)
      if (!body.trim()) throw Error('当前调研报告为空，请先生成或填写报告内容')
      const baseTitle = sanitizeFilename(args.title || meta.title, '领域调研报告')
      let created = null
      for (const candidate of [baseTitle, `${baseTitle} (${todayShanghai()})`, `${baseTitle} (${id.slice(0, 6)})`]) {
        try {
          created = await targetJournal.create('专题笔记', candidate, body)
          break
        } catch (e) {
          if (!/已存在同名笔记/.test(e.message)) throw e
        }
      }
      if (!created) throw Error('专题笔记目录中已存在同名文件，请修改报告标题后重试')
      await store.change(id, (s) => {
        s.meta.exported = {
          ...(s.meta.exported || {}),
          ...(target === 'notes' ? { notesDocId: created.id } : { journalId: created.id }),
        }
      })
      notifyHub('survey.exportNote', created.id, target)
      return { status: '已导出到工作区专题笔记', target, docId: created.id, title: created.title }
    }
    if (args.op === 'addPapers') {
      if (!Array.isArray(args.papers) || !args.papers.length) throw Error('请提供至少一篇论文信息')
      const res = await store.change(id, (s) => {
        s.meta.papers = mergePaperEntries(s.meta.papers, args.papers)
        return { count: s.meta.papers.length }
      })
      notifyHub('survey.addPapers', id)
      return { ok: true, ...res }
    }
    if (args.op === 'publish') {
      const body = bounded(args.body, 500000)
      if (!body) throw Error('请提供完整的调研报告 Markdown 正文')
      const result = await store.change(id, (s) => {
        if (args.run && s.meta.task?.status === 'running' && s.meta.task.id !== args.run) {
          throw Error('任务编号不匹配或已取消')
        }
        if (typeof args.title === 'string' && args.title.trim()) s.meta.title = bounded(args.title, 200)
        if (args.scope && ['hybrid', 'local'].includes(args.scope)) s.meta.scope = args.scope
        if (args.cutoffDate) s.meta.cutoffDate = bounded(args.cutoffDate, 32)
        s.body = body
        s.bodyChanged = true
        if (Array.isArray(args.papers) && args.papers.length) {
          s.meta.papers = mergePaperEntries(
            s.meta.task?.kind === 'supplement' ? s.meta.papers : [],
            args.papers,
          )
        }
        if (s.meta.task && (!args.run || s.meta.task.id === args.run)) {
          s.meta.task.status = 'done'
          s.meta.task.error = ''
        }
        return {
          ok: true,
          rev: s.meta.rev + 1,
          paperCount: Math.max(s.meta.papers.length, extractPapersFromMarkdown(body).length),
        }
      })
      clearPlanned(id, sid || surveySessionFor(id), args.run || '')
      notifyHub('survey.publish', id)
      return result
    }
    throw Error('未知 siling_survey 操作')
  }

  async function getBridgeContext({ entityId = '', sessionId = '', extra = {} } = {}) {
    const id =
      (entityId && String(entityId).trim()) ||
      (isSurveySession(sessionId) ? sessionId.slice('siling-survey-'.length) : '')
    const guide = registry.getTextSyncFallback('survey.chat')
    const compact = Boolean(extra?.promptCompact)
    if (!id) {
      const list = await store.list()
      return {
        promptGuide: [
          guide,
          '当前尚未选中或创建具体调研报告。若用户直接发起调研，请先调用 survey.create 创建调研报告（记录返回的 surveyId），再调用 survey.skill 获取调研规范，最后调用 survey.publish(surveyId, ...) 发布完整报告与论文清单。',
        ].join('\n\n'),
        summaryText: JSON.stringify({ activeSurvey: null, surveys: list.slice(0, compact ? 6 : 10) }),
        bridgeSessionId: sessionId || '',
      }
    }
    try {
      const d = await detailPayload(id)
      const activeTask = plannedById.get(id)
      const effectiveGuide =
        activeTask?.instruction && d.survey?.task?.status === 'running' && d.survey?.task?.id === activeTask.id
          ? `${guide}\n\n【当前正在执行的调研任务指令（run=${activeTask.id}）】\n${activeTask.instruction}`
          : guide
      const bodyCap = compact ? 1200 : 3500
      const paperCap = compact ? 12 : 30
      const viewObj = {
        ...(viewContext.get(id) || {}),
        ...(extra?.view ? { tab: extra.view } : {}),
        ...(extra?.selection ? { selection: extra.selection } : {}),
      }
      const hasView = Object.values(viewObj).some((v) => v !== '' && v !== null && v !== undefined)
      const papersList = d.papers.slice(0, paperCap).map((p) => {
        const row = { title: p.title }
        if (p.arxivId) row.arxivId = p.arxivId
        if (p.url && !compact) row.url = p.url
        if (p.section) row.section = p.section
        if (p.role) row.role = p.role
        return row
      })
      return {
        promptGuide: effectiveGuide,
        summaryText: JSON.stringify({
          survey: d.survey,
          ...(activeTask && d.survey?.task?.status === 'running' && d.survey?.task?.id === activeTask.id
            ? { activeRun: { id: activeTask.id, kind: activeTask.kind, focus: activeTask.focus || '' } }
            : {}),
          ...(hasView ? { view: viewObj } : {}),
          bodyLength: d.body.length,
          bodyPreview: d.body.slice(0, bodyCap),
          ...(d.body.length > bodyCap ? { bodyTruncated: true, fullReadHint: '调用 survey.read 读取完整报告' } : {}),
          ...(d.stats ? { stats: d.stats } : {}),
          ...(papersList.length ? { papers: papersList } : {}),
          ...(d.papers.length > paperCap ? { papersTruncated: d.papers.length - paperCap } : {}),
        }),
        bridgeSessionId: `siling-survey-${id}`,
      }
    } catch {
      return { promptGuide: guide, summaryText: JSON.stringify({ surveyId: id }), bridgeSessionId: sessionId || '' }
    }
  }

  ctx.tools.register({
    name: 'siling_survey',
    description:
      'Read survey context and skill (report/metadata guides); catalog/readPaper search local papers; listSurveys/readSurvey read reports. create creates a new survey record; publish submits complete Markdown and paper list; addPapers appends papers; updateMeta updates survey metadata; exportNote exports the survey into 具身学习日志 or 普通笔记 专题笔记.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['context', 'skill', 'catalog', 'readPaper', 'listSurveys', 'readSurvey', 'create', 'publish', 'addPapers', 'exportNote', 'updateMeta'],
        },
        surveyId: str,
        query: str,
        paper: str,
        offset: num,
        run: str,
        title: str,
        topic: str,
        focus: str,
        body: str,
        target: { type: 'string', enum: ['journal', 'notes'] },
        scope: { type: 'string', enum: ['hybrid', 'local'] },
        cutoffDate: str,
        papers: { type: 'array', items: paperSchema },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, v) => [{ type: 'text', text: v }] },
    async execute(args, { agent }) {
      const sid = agent?.session?.id || ''
      if (!belongs(agent?.session) || (!isSurveySession(sid) && !args.surveyId && !['skill', 'listSurveys', 'catalog', 'readPaper', 'create'].includes(args.op))) {
        throw Error('请在深度调研工作台会话中使用 siling_survey')
      }
      const res = await executeSurveyToolAction(args, { sessionId: sid })
      return JSON.stringify(res)
    },
  })

  ctx.on?.('agent/inbox/claimed', ({ agent, message }) => {
    const sid = agent.session.id
    const task = planned.get(sid)
    if (!task || message.source?.rpcId !== task.id) return
    activeRuns.set(sid, task.id)
    if (task.override) {
      const previous = agent.model.current()
      if (previous) {
        restore.set(sid, { agent, previous, override: task.override })
        agent.model.select(task.override)
      }
    }
  })

  ctx.on?.('session/event', (session, e) => {
    if (!isSurveySession(session.id) || !belongs(session)) return
    const id = session.id.slice('siling-survey-'.length)
    if (e.type === 'user/message') {
      const text = e.data.content?.find((x) => x.type === 'text')?.text || ''
      if (planned.has(session.id) && (e.data.source?.rpcId === planned.get(session.id).id || text.startsWith('深度调研 · '))) {
        activeRuns.set(session.id, planned.get(session.id).id)
      }
    }
    if (e.type === 'turn/end' && restore.has(session.id)) {
      const { agent, previous, override } = restore.get(session.id)
      restore.delete(session.id)
      queueMicrotask(() => {
        const current = agent.model.current()
        if (current?.provider === override.provider && current.model === override.model) {
          agent.model.select(previous)
        }
      })
    }
    if (e.type === 'turn/end' && activeRuns.has(session.id)) {
      const run = activeRuns.get(session.id)
      clearPlanned(id, session.id, run)
      void store
        .change(id, (s) => {
          if (s.meta.task?.id !== run || s.meta.task.status !== 'running') return unchanged
          Object.assign(s.meta.task, {
            status: e.data.reason?.kind === 'aborted' ? 'canceled' : 'failed',
            error:
              e.data.reason?.kind === 'aborted'
                ? ''
                : e.data.reason?.error?.message ||
                  '本轮结束但未调用 siling_survey(publish) 提交调研报告，请在调研对话中查看详情或重试。',
          })
        })
        .then(() => notifyHub('survey.turnEnd', id))
        .catch(() => {})
    }
  })

  return { store, executeAction: executeSurveyToolAction, getBridgeContext }
}
