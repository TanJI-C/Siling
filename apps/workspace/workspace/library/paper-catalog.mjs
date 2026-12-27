import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { join, resolve, relative, dirname, extname, sep } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cleanExcerpt, parsePreview } from '../../paper-index/index.mjs'
import { queueCommand } from './queue.mjs'
import { notesCli } from '../notes/notes.mjs'
import {
  PDF_ALLOWED_ROOTS,
  autoMatchLocalPdf,
  formatIndexedPageText,
  getPdfBboxIndex,
  scanLocalPdfs,
} from './pdf-binding.mjs'

const run = promisify(execFile)
export const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 24)
const norm = (value) =>
  String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
const allowed = (p, base) => p.startsWith(base + sep)
export function identity(value) {
  if (!value) return ''
  if (/^arxiv:/i.test(value)) return norm(value).replace(/v\d+$/, '')
  try {
    const url = new URL(value),
      host = url.hostname.replace(/^www\./, '')
    if (!['https:', 'http:'].includes(url.protocol)) return ''
    if (['arxiv.org', 'alphaxiv.org'].includes(host)) {
      const id = url.pathname.match(/^\/(?:abs|pdf|html)\/(.+?)(?:v\d+)?(?:\.pdf)?\/?$/i)?.[1]
      if (id) return 'arxiv:' + id.toLowerCase()
    }
    if (['doi.org', 'dx.doi.org'].includes(host))
      return 'doi:' + decodeURIComponent(url.pathname.slice(1)).toLowerCase()
    url.hash = ''
    return url.href.replace(/\/$/, '')
  } catch {
    return value.includes(':') ? value : ''
  }
}
const titleTerms = (text) =>
  new Set(
    norm(text)
      .match(/[a-z][\w-]{2,}|[\p{Script=Han}]{2,}/gu)
      ?.flatMap((t) =>
        /^\p{Script=Han}/u.test(t)
          ? [t, ...Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2))]
          : [t],
      )
      .filter(
        (t) =>
          !['the', 'for', 'with', 'and', 'are', 'from', 'that', 'based', '研究', '论文', '方法'].includes(t),
      ),
  )
async function pdfText(path, first = 1, last) {
  const range = last ? ['-f', String(first), '-l', String(last)] : []
  const { stdout } = await run('pdftotext', ['-layout', ...range, path, '-'], {
    timeout: 30000, maxBuffer: 20 * 1024 * 1024,
  })
  const pages = stdout.split('\f')
  if (!pages.at(-1)?.trim()) pages.pop()
  return pages.map((text, i) => ({
    at: first + i, locator: 'PDF 第 ' + (first + i) + ' 页', text: text.trim(),
  }))
}

async function markdownUnits(path) {
  const lines = (await readFile(path, 'utf8')).split(/\r?\n/)
  return Array.from({ length: Math.ceil(lines.length / 32) }, (_, i) => ({
    at: i + 1, locator: `行 ${i * 32 + 1}–${Math.min(lines.length, (i + 1) * 32)}`,
    text: lines.slice(i * 32, i * 32 + 32).join('\n'),
  }))
}

export class PaperCatalog {
  constructor(index) {
    this.index = index
    this.root = index.root
    this.items = new Map()
    this.extractions = new Map()
    this.previews = new Map()
    this.noteBodies = new Map()
    this.pdfInventory = null
    this.invalidations = 0
  }
  invalidate() {
    this.expires = 0
    this.invalidations++
  }
  async refresh(force = false) {
    if (this.loading) return this.loading
    if (!force && Date.now() < this.expires) return
    this.loading = (async () => {
      let started
      do {
        started = this.invalidations
        await this.scan()
      } while (started !== this.invalidations)
      this.expires = Date.now() + 4500
    })().finally(() => { this.loading = null })
    return this.loading
  }
  async scan() {
    const [queue, notes, , pdfInventory] = await Promise.all([
      queueCommand(this.root, { op: 'list' }),
      this.managedNotes(),
      this.index.refresh(),
      scanLocalPdfs(this.root).catch(() => ({ items: [], byArxiv: new Map(), byNormName: new Map() })),
    ])
    this.pdfInventory = pdfInventory
    const items = new Map(),
      aliases = new Map(),
      titles = new Map()
    function add(key, title, ids = [], fallback = true) {
      const exact = [key, ...ids].map((id) => aliases.get(id)).filter(Boolean)
      const byTitle = titles.get(norm(title))
      let item = exact[0] || (fallback && byTitle?.size === 1 ? [...byTitle][0] : null)
      if (!item) {
        item = {
          id: hash(key),
          title,
          key,
          archive: [],
          queue: [],
          managed: [],
          tags: [],
          meta: {},
          urls: [],
        }
        items.set(item.id, item)
      }
      for (const id of [key, ...ids].filter(Boolean)) aliases.set(id, item)
      if (!titles.has(norm(title))) titles.set(norm(title), new Set())
      titles.get(norm(title)).add(item)
      return item
    }
    for (const r of [...this.index.byId.values()].sort((a, b) => b.date.localeCompare(a.date))) {
      const id = identity(r.paperId) || identity(r.paperUrl)
      const p = add(id || 'group:' + r.group, r.title, [identity(r.paperUrl), 'group:' + r.group], !id)
      p.archive.push(r)
      p.paperId ||= r.paperId
      p.tags = [...new Set([...p.tags, ...r.tags])]
      p.meta = { ...r.metadata, ...p.meta }
      if (r.paperUrl && !p.urls.includes(r.paperUrl)) p.urls.push(r.paperUrl)
    }
    for (const q of queue) {
      const urls = q.primary.map((m) => m.url).filter(Boolean),
        ids = urls.map(identity)
      const id = ids.find((v) => v.startsWith('arxiv:') || v.startsWith('doi:')) || ids[0]
      const p = add(id || 'queue:' + q.id, q.paperTitle || q.title, ids, !id)
      p.queue.push(q)
      p.urls = [...new Set([...p.urls, ...urls])]
      if (id?.startsWith('arxiv:')) p.paperId ||= id
      for (const nid of q.noteIds) aliases.set('note:' + nid, p)
    }
    for (const n of notes) {
      const ids = [
        ...n.paper_ids.map(identity),
        ...n.sources.filter((r) => r.kind === 'url').map((r) => identity(r.url)),
      ].filter(Boolean)
      const p = add(ids[0] || 'note:' + n.note_id, n.title, ['note:' + n.note_id, ...ids], !ids.length)
      p.managed.push(n)
      p.tags = [...new Set([...p.tags, ...n.tags, ...n.topics, ...n.preview.tags])]
      p.meta = { ...n.preview.metadata, ...p.meta }
      for (const src of n.sources)
        if (src.kind === 'url' && /^https?:\/\//i.test(src.url) && !p.urls.includes(src.url))
          p.urls.push(src.url)
      p.paperId ||= n.paper_ids[0]
    }
    this.fingerprint = hash(
      JSON.stringify([
        this.index.generation,
        queue,
        notes.map((n) => [n.note_id, n.revision]),
        pdfInventory.items.map((item) => item.relPath),
      ]),
    )
    this.items = items
  }
  async managedNotes() {
    const result = []
    for (let offset = 0; ; offset += 100) {
      const page = await notesCli(
        this.root,
        ['list', '--type', 'paper', '--limit', '100', '--offset', String(offset)],
        {},
      )
      result.push(...page.items)
      if (result.length >= page.total || !page.items.length) break
    }
    const missing = result.filter((n) => this.previews.get(n.note_id)?.rev !== n.revision)
    for (let start = 0; start < missing.length; start += 16) {
      const ids = missing.slice(start, start + 16).map((n) => n.note_id)
      const { items } = await notesCli(this.root, ['read', ...ids, '--max-chars', '65000'], {})
      for (const note of items) {
        this.previews.set(note.note_id, {
          rev: note.revision,
          preview: parsePreview(note.body),
          sources: note.sources,
        })
        if (!note.truncated) this.rememberNote(note)
      }
    }
    const active = new Set(result.map((n) => n.note_id))
    for (const id of this.previews.keys()) if (!active.has(id)) this.previews.delete(id)
    for (const n of result) {
      const { sources, preview } = this.previews.get(n.note_id)
      Object.assign(n, { sources, preview })
    }
    return result
  }
  get(id) {
    const paper = this.items.get(id)
    if (!paper) throw Error('论文已变更，请刷新论文库')
    return paper
  }
  card(p, state = {}) {
    const r = p.archive[0],
      q = p.queue[0],
      n = p.managed[0]
    const preview = n?.preview || r
    const highlights = { ...preview?.highlights }
    if (state.impression) highlights.first = cleanExcerpt(state.impression).slice(0, 440)
    const observations = (state.insights || []).map(({ type, text }) => ({ type, text: cleanExcerpt(text).slice(0, 400) }))
    const summary = preview?.summary || highlights.first || n?.summary || n?.snippet || ''
    const hasNote = !!(r || n || state.saved || q?.noteIds.length)
    const hasPdf = Boolean(
      state.pdfBinding?.path ||
        p.archive.some((a) => a.pdfPath) ||
        p.queue.some((item) => item.primary.some((m) => /\.pdf$/i.test(m.file || ''))) ||
        p.managed.some((note) => note.sources.some((s) => s.kind === 'file' && /\.pdf$/i.test(s.path))) ||
        autoMatchLocalPdf(p, this.pdfInventory),
    )
    return {
      id: p.id,
      title: p.title,
      paperId: p.paperId,
      url: p.urls?.[0] || '',
      urls: (p.urls || []).slice(0, 4),
      tags: [...new Set([...p.tags, ...(state.preview?.tags || [])])],
      metadata: { ...p.meta, ...n?.preview?.metadata },
      highlights,
      observations,
      formatMissing: preview?.missing || [],
      summary: summary.slice(0, 550),
      structured: !!(state.impression || n?.preview?.structured || r?.structured),
      status: state.draft ? '待审阅' : hasNote || q?.done ? '已归档' : state.started ? '阅读中' : '待读',
      date: q?.date || r?.date?.slice(0, 10) || n?.updated_at?.slice(0, 10) || '',
      queued: !!q,
      done: q?.done,
      hasPdf,
      sourceAvailable: !!(p.urls.length || r?.markdownPath || hasPdf || q?.primary.some((m) => m.file)),
      noteCount: p.archive.length + p.managed.length,
      insightCount: state.insights?.length || 0,
      discussion: !!state.sessionUsed,
      queryHints: [
        r?.question,
        p.queue[0]?.title,
        ...p.archive.flatMap((a) => [a.question, ...Object.values(a.axes)]),
        ...Object.values(n?.preview?.axes || {}),
      ]
        .filter(Boolean)
        .join(' ')
        .slice(0, 2200),
    }
  }
  related(p, cards, query = '') {
    const row = cards.find((v) => v.id === p.id)
    const terms = titleTerms([row.title, ...row.tags, row.summary, row.queryHints, query].join(' '))
    const extra = titleTerms(query)
    const sets = cards
      .filter((c) => c.id !== p.id)
      .map((c) => [c, titleTerms([c.title, ...c.tags, c.summary, c.queryHints].join(' '))])
    const counts = new Map()
    for (const [, ts] of sets) for (const t of ts) counts.set(t, (counts.get(t) || 0) + 1)
    return sets
      .map(([c, ts]) => {
        const hits = [...terms].filter((t) => ts.has(t)).sort((a, b) => counts.get(a) - counts.get(b))
        const weight =
          hits.reduce((v, t) => v + Math.log(1 + sets.length / counts.get(t)) * (extra.has(t) ? 4 : 1), 0) /
          Math.sqrt(ts.size || 1)
        return { id: c.id, title: c.title, summary: c.summary, hits: hits.slice(0, 6), weight }
      })
      .filter((x) => x.weight > 0)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 8)
  }
  async safe(path, exts, bases) {
    if (!path) return null
    const file = await realpath(resolve(this.root, path)).catch(() => null)
    if (
      !file ||
      !exts.includes(extname(file).toLowerCase()) ||
      !bases.some((b) => allowed(file, resolve(this.root, b)))
    )
      return null
    return (await stat(file)).isFile() ? file : null
  }
  async sources(p, state = null) {
    let markdown, pdf, pdfSource = null
    if (state?.pdfBinding?.path) {
      const manual = await this.safe(state.pdfBinding.path, ['.pdf'], PDF_ALLOWED_ROOTS)
      if (manual) {
        pdf = manual
        pdfSource = 'manual'
      }
    }
    for (const r of p.archive) {
      markdown ||= await this.safe(
        r.markdownPath,
        ['.md', '.txt'],
        ['data/processed/documents', dirname(r.source)],
      )
      if (!pdf) {
        const found = await this.safe(
          r.pdfPath,
          ['.pdf'],
          ['papers', 'data/processed/documents', 'data/output/readings'],
        )
        if (found) {
          pdf = found
          pdfSource = 'archive'
        }
      }
      if (markdown && pdf) break
    }
    for (const q of p.queue) {
      for (const [index, m] of q.primary.entries()) {
        if (!pdf && m.file?.toLowerCase().endsWith('.pdf')) {
          const found = await queueCommand(this.root, { op: 'material', id: q.id, group: 'primary', index }).catch(
            () => null,
          )
          if (found) {
            pdf = found
            pdfSource = 'queue'
          }
        }
        if (!markdown && /\.(md|txt)$/i.test(m.file || ''))
          markdown = await queueCommand(this.root, {
            op: 'material',
            id: q.id,
            group: 'primary',
            index,
          }).catch(() => null)
      }
    }
    for (const note of p.managed) {
      for (const src of note.sources)
        if (!pdf && src.kind === 'file') {
          const found = await this.safe(
            src.path,
            ['.pdf'],
            PDF_ALLOWED_ROOTS,
          )
          if (found) {
            pdf = found
            pdfSource = 'note'
          }
        }
    }
    if (p.paperId && (!markdown || !pdf)) {
      const safeId = String(p.paperId)
        .replace(/[^A-Za-z0-9._-]+/g, '_')
        .replace(/^[._]+|[._]+$/g, '')
        .slice(0, 160)
      if (safeId && safeId !== '.' && safeId !== '..') {
        markdown ||= await this.safe(`data/processed/documents/${safeId}/paper.md`, ['.md', '.txt'], ['data/processed/documents'])
        if (!pdf) {
          const found = await this.safe(`data/processed/documents/${safeId}/paper.pdf`, ['.pdf'], ['data/processed/documents'])
          if (found) {
            pdf = found
            pdfSource = 'processed'
          }
        }
      }
    }
    if (!pdf) {
      const matched = autoMatchLocalPdf(p, this.pdfInventory)
      if (matched) {
        const found = await this.safe(matched.path, ['.pdf'], PDF_ALLOWED_ROOTS)
        if (found) {
          pdf = found
          pdfSource = matched.source
        }
      }
    }
    const pdfRelPath = pdf ? relative(this.root, pdf).split(sep).join('/') : null
    return { markdown, pdf, pdfSource, pdfRelPath, url: p.urls[0] || null }
  }
  async original(p, section = 1, query = '', offset = 0, options = {}) {
    const { state = null, preferPdf = false } = options || {}
    const src = await this.sources(p, state)
    const usePdf = Boolean(src.pdf && (preferPdf || !src.markdown))
    const path = usePdf ? src.pdf : src.markdown || src.pdf
    if (!path) return { items: [], total: 0, url: src.url, status: '本地正文尚未登记', kind: 'external' }
    const term = norm(query)
    if (usePdf) {
      const bboxIndex = await getPdfBboxIndex(this.root, path)
      if (bboxIndex?.pages?.length) {
        const units = bboxIndex.pages.map((entry) => ({
          at: entry.page,
          locator: 'PDF 第 ' + entry.page + ' 页',
          text: formatIndexedPageText(entry),
          blockCount: entry.blocks.length,
        }))
        const total = bboxIndex.numPages || units.length
        const selected = query
          ? units.filter((u) => norm(u.text).includes(term)).slice(0, 6)
          : units.slice(Math.max(0, section - 1), Math.max(0, section - 1) + 1)
        return {
          total,
          kind: 'pdf',
          indexed: true,
          source: relative(this.root, path).split(sep).join('/'),
          absPath: path,
          url: src.url,
          paperId: p.paperId,
          items: selected.map((u) => ({
            ...u,
            offset,
            length: u.text.length,
            text: u.text.slice(offset, offset + 14000),
          })),
          status: selected.some((u) => u.text.trim()) ? '' : '当前页没有可提取的文本',
        }
      }
    }
    const info = await stat(path),
      stamp = [info.mtimeMs, info.ctimeMs, info.size, info.ino].join(':')
    let entry = this.extractions.get(path)
    if (entry?.stamp !== stamp) {
      entry = { stamp, pages: new Map() }
      if (!this.extractions.has(path) && this.extractions.size >= 8)
        this.extractions.delete(this.extractions.keys().next().value)
      this.extractions.set(path, entry)
    }
    let items, total
    if (usePdf && !entry.all) {
      entry.count ??= run('pdfinfo', [path], { timeout: 10000, env: { ...process.env, LC_ALL: 'C' } })
        .then(({ stdout }) => Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1]) || null)
        .catch(() => null)
      total = await entry.count
      if (total && !query) {
        if (section > total) items = []
        else {
          const first = section - ((section - 1) % 8)
          if (!entry.pages.has(first)) {
            if (entry.pages.size >= 4) entry.pages.delete(entry.pages.keys().next().value)
            const batch = pdfText(path, first, Math.min(first + 7, total)).catch((error) => {
              if (entry.pages.get(first) === batch) entry.pages.delete(first)
              throw error
            })
            entry.pages.set(first, batch)
          }
          items = (await entry.pages.get(first)).filter((unit) => unit.at === section)
        }
      } else if (total && entry.pages.has(1)) {
        const prefix = await entry.pages.get(1)
        const hits = prefix.filter((unit) => norm(unit.text).includes(term)).slice(0, 6)
        // Results must be the first six matching pages in document order.
        if (hits.length === 6 || prefix.length === total) items = hits
      }
    }
    // Full-text searches and readers without pdfinfo use the original whole-document path.
    if (!items) {
      entry.all ??= (!usePdf ? markdownUnits(path) : pdfText(path)).catch((error) => {
        entry.all = null
        throw error
      })
      const units = await entry.all
      total = units.length
      items = query ? units.filter((v) => norm(v.text).includes(term)).slice(0, 6)
        : units.slice(Math.max(0, section - 1), Math.max(0, section - 1) + 1)
    }
    return {
      total,
      kind: usePdf ? 'pdf' : 'markdown',
      source: relative(this.root, path),
      absPath: path,
      url: src.url,
      paperId: p.paperId,
      items: items.map((u) => ({
        ...u,
        offset,
        length: u.text.length,
        text: u.text.slice(offset, offset + 14000),
      })),
      status: items.some((u) => u.text.trim()) ? '' : '当前页没有可提取的文本',
    }
  }
  rememberNote(note) {
    if (note.body.length > 65000) return
    const key = note.note_id + ':' + note.revision
    if (!this.noteBodies.has(key) && this.noteBodies.size >= 32)
      this.noteBodies.delete(this.noteBodies.keys().next().value)
    this.noteBodies.set(key, { id: note.note_id, revision: note.revision, title: note.title, body: note.body })
  }
  async note(p, version) {
    if (version?.startsWith('db:')) {
      const [, id, rev] = version.split(':')
      if (!p.managed.some((n) => n.note_id === id) && !p.queue.some((q) => q.noteIds.includes(id)))
        throw Error('笔记不属于当前论文')
      const revision = rev || p.managed.find((n) => n.note_id === id)?.revision
      const cached = this.noteBodies.get(id + ':' + revision)
      if (cached) return { ...cached, version }
      const { items: [note] } = await notesCli(this.root, ['read', id, ...(rev ? ['--revision', rev] : [])], {})
      this.rememberNote(note)
      return { id: note.note_id, revision: note.revision, title: note.title, body: note.body, version }
    }
    const row = p.archive.find((r) => r.id === version)
    if (!row) throw Error('版本不属于当前论文')
    const result = await this.index.detail(row.id)
    return { title: result.title, body: result.markdown, version: row.id, source: row.source }
  }
  async history(p) {
    const versions = p.archive.map((r) => ({
      value: r.id,
      label: r.date.slice(0, 10) + ' · ' + (r.question || r.noteTitle || '历史导读'),
      date: r.date,
    }))
    for (const n of p.managed) {
      const preview = this.previews.get(n.note_id)
      let items = preview?.history
      if (!items) {
        items = n.revision === 1 ? [n] : (await notesCli(this.root, ['history', n.note_id], {})).items
        if (preview) preview.history = items
      }
      for (const h of items)
        versions.push({
          value: `db:${n.note_id}:${h.revision}`,
          label: `r${h.revision} · ${h.updated_at.slice(0, 10)} · ${n.title}`,
          date: h.updated_at,
        })
    }
    return versions.sort((a, b) => b.date.localeCompare(a.date))
  }
}
