import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, open, stat } from 'node:fs/promises'
import { dirname, join, resolve, relative, basename, extname, sep } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { registerCatalogSearch } from './catalog-agent.mjs'
import { resolveCodeRoot, resolveDocsDir, resolveSkillsDir } from '../../siling-paths.mjs'

const _require = createRequire(import.meta.url)
let _lockfile = null
const lockfile = { lock: (...args) => (_lockfile ??= (_require('proper-lockfile').default || _require('proper-lockfile'))).lock(...args) }
import { PaperCatalog, identity } from './paper-catalog.mjs'
import { parsePreview } from '../../paper-index/index.mjs'
import { notesCli } from '../notes/notes.mjs'
import { queueCommand } from './queue.mjs'
import { PromptRegistry, SYNTHESIS_NOTE_TEMPLATE, getDefaultPromptText } from './prompts.mjs'
import {
  PDF_ALLOWED_ROOTS,
  deriveDownloadUrl,
  downloadPdfForPaper,
  filterPdfCandidates,
  getPdfBboxIndex,
  resolveParsedPaperFile,
  resolvePdfjsAsset,
  savePdfBytesForPaper,
} from './pdf-binding.mjs'

const BEGIN_INPUT_HINTS = Object.freeze({
  impression:
    '优先读 parsedPath 全文文件（必要时看首页/主实验表），仅输出 Layer 1 八项；无需拉取 discussion/note/preview。用 publish 提交当前 run。',
  insight:
    '基于当前讨论与对应原文段落提炼一条不重复洞察，无需全量重读论文。用 publish 提交当前 run。',
  verify:
    '聚焦目标选区/论断回查对应页码原文及对照实验条件（需精确块号时查 source(query=...)）。用 publish 提交当前 run。',
  deep:
    '优先读 parsedPath 全文文件（关键图表/公式核对 PDF 原页），按问题规模缩放篇幅。用 publish 提交当前 run。',
  delta:
    '按矩阵维度读取相关论文摘要/笔记与关键章节，仅更新目标维度或缺失格。用 publish 提交当前 run。',
  note:
    '优先读 parsedPath 全文文件；仅在存在旧笔记、讨论或洞察时补读对应记录。须含 YAML Frontmatter、`## 1. First Impression` 八项及 `## 2. Key Insights` 等正文标题，一次写齐后用 publish 提交当前 run。',
  comparisonNote:
    '基于比较矩阵、相关论文摘要/笔记与关键证据，按 SYNTHESIS_NOTE_TEMPLATE 一次写齐 YAML Frontmatter 与对比章节后用 publish 提交当前 run。',
})

const NOTE_REQUIRED_CHECKS = Object.freeze([
  '开头须含 YAML Frontmatter（`--- ... ---`）',
  '须含 `## 1. First Impression` 全部八项固定标签',
  '须含 `## 2. Key Insights` 等固定研究正文章节标题',
])

export const actions = {
  impression: ['First Impression', getDefaultPromptText('paper.impression')],
  deep: ['深度解读', getDefaultPromptText('paper.deep')],
  verify: ['核验依据', getDefaultPromptText('paper.verify')],
  insight: ['提取洞察', getDefaultPromptText('paper.insight')],
  note: ['生成研究笔记', getDefaultPromptText('paper.note')],
  delta: ['研究增量分析', getDefaultPromptText('paper.delta')],
  comparisonNote: ['生成比较笔记', getDefaultPromptText('paper.comparisonNote')],
}
const types = ['论文结论', '实验发现', '用户评价', '模型推断', '待验证假设']
const bounded = (v, n = 20000) =>
  String(v ?? '')
    .trim()
    .slice(0, n)
const EXCERPT_LIMIT = 4000
const EXCERPT_MAX_COUNT = 24
const EXCERPT_TOTAL_LIMIT = 16000
function normalizePaperExcerpts(raw) {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw Error('论文引用格式无效')
  if (raw.length > EXCERPT_MAX_COUNT) throw Error(`已达到 ${EXCERPT_MAX_COUNT} 段引用，请先移除部分引用`)
  let total = 0
  const out = []
  for (const item of raw) {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) throw Error('引用缺少文字内容')
    const text = item.text.trim()
    if (text.length > EXCERPT_LIMIT) throw Error(`每段引用最多 ${EXCERPT_LIMIT} 字，请缩短选区`)
    total += text.length
    const page = Number(item.page)
    const block = Number(item.block)
    out.push({
      text,
      ...(Number.isInteger(page) && page > 0 ? { page } : {}),
      ...(Number.isInteger(block) && block > 0 ? { block } : {}),
      ...(typeof item.source === 'string' && item.source.trim() ? { source: item.source.trim().slice(0, 120) } : {}),
    })
  }
  if (total > EXCERPT_TOTAL_LIMIT) throw Error(`引用总长最多 ${EXCERPT_TOTAL_LIMIT} 字，请先移除部分引用`)
  return out
}
const list = (v, n) => (Array.isArray(v) ? v.slice(0, n) : [])
const required = (s, label) => {
  if (!s) throw Error('缺少' + label)
  return s
}
const focus = (s, view) => {
  s.focus = view
  s.focusRev = s.rev + 1
}
const empty = () => ({
  rev: 0,
  insights: [],
  related: [],
  comparison: { papers: [], dimensions: [], cells: [] },
})
export const PAPER_SESSION_RE = /^siling-paper-([a-f0-9]{24})(?:-[a-f0-9-]{36})?$/
export const paperIdFromSession = (sid) => PAPER_SESSION_RE.exec(String(sid || ''))?.[1] || ''
export const sessionFor = (id) => 'siling-paper-' + id
export const resolvePaperSession = (paperId, chat = '') =>
  chat && paperIdFromSession(chat) === paperId ? chat : sessionFor(paperId)
const owner = randomUUID()
const unchanged = Symbol('unchanged')
export class Research {
  constructor(index, ctx, prompts) {
    this.catalog = new PaperCatalog(index)
    this.ctx = ctx
    this.root = index.root
    this.prompts = prompts || new PromptRegistry(index.root)
    this.dir = join(index.root, 'data/user/research-workspace')
    this.context = new Map()
    this.sourcePaths = new Map()
  }
  rememberSourcePaths(id, info) {
    if (!id) return
    if (this.sourcePaths.has(id)) this.sourcePaths.delete(id)
    if (this.sourcePaths.size >= 64) {
      this.sourcePaths.delete(this.sourcePaths.keys().next().value)
    }
    this.sourcePaths.set(id, info)
  }
  path(id) {
    if (!/^[a-f0-9]{24}$/.test(id)) throw Error('无效论文编号')
    return join(this.dir, id + '.json')
  }
  async state(id) {
    try {
      return JSON.parse(await readFile(this.path(id), 'utf8'))
    } catch (e) {
      if (e.code === 'ENOENT') return empty()
      throw e
    }
  }
  async change(id, fn) {
    const path = this.path(id)
    await mkdir(this.dir, { recursive: true })
    const release = await lockfile.lock(path, {
      realpath: false,
      retries: { retries: 25, minTimeout: 20, maxTimeout: 300 },
    })
    try {
      const s = await this.state(id)
      const result = await fn(s)
      if (result === unchanged) return { rev: s.rev }
      s.rev++
      const tmp = path + '.' + randomUUID() + '.tmp'
      await writeFile(tmp, JSON.stringify(s), { mode: 0o600 })
      await rename(tmp, path)
      return result ?? { rev: s.rev }
    } finally {
      await release()
    }
  }
  async cards() {
    return Promise.all(
      [...this.catalog.items.values()].map(async (p) => this.catalog.card(p, await this.state(p.id))),
    )
  }
  async detail(p, previous) {
    const s = await this.state(p.id)
    const stamp = s.rev + '/' + this.catalog.fingerprint
    if (previous === stamp) return { unchanged: true }
    const c = this.catalog.card(p, s),
      src = await this.catalog.sources(p, s)
    const parsedInfo = await resolveParsedPaperFile(this.root, src, { title: p.title, allowCompute: false })
    this.rememberSourcePaths(p.id, parsedInfo)
    if (s.task?.status === 'running' && s.task.owner !== owner)
      s.task = { ...s.task, status: 'failed', error: '服务已重启，可以重试这个动作' }
    const latest = p.managed[0],
      archive = p.archive[0]
    this.context.set(p.id, { ...this.context.get(p.id), title: p.title })
    const [chatRead, chatExplain, chatVerify] = await Promise.all([
      this.prompts.getText('paper.deep').catch(() => getDefaultPromptText('paper.deep')),
      this.prompts.getText('paper.chatExplain').catch(() => getDefaultPromptText('paper.chatExplain')),
      this.prompts.getText('paper.verify').catch(() => getDefaultPromptText('paper.verify')),
    ])
    return {
      stamp,
      card: c,
      state: s,
      session: sessionFor(p.id),
      src: {
        pdf: !!src.pdf,
        pdfPath: src.pdfRelPath,
        pdfAbsPath: parsedInfo.pdfAbsPath,
        pdfSource: src.pdfSource,
        markdown: !!src.markdown,
        parsedPath: parsedInfo.parsedPath,
        parsedKind: parsedInfo.parsedKind,
        ...(parsedInfo.numPages ? { numPages: parsedInfo.numPages } : {}),
        url: src.url,
        downloadUrl: deriveDownloadUrl(p),
      },
      chatPrompts: {
        read: chatRead,
        explain: chatExplain,
        verify: chatVerify,
      },
      latest: s.saved ? 'db:' + s.saved.noteId : latest ? 'db:' + latest.note_id : archive?.id,
      latestRevision: s.saved
        ? p.managed.find((n) => n.note_id === s.saved.noteId)?.revision ?? s.saved.revision
        : latest?.revision,
      impression: s.impression || latest?.preview?.impression || archive?.impression || c.summary,
      actions: Object.fromEntries(Object.entries(actions).map(([k, v]) => [k, v[0]])),
      types,
      materials: p.queue.flatMap((q) =>
        [
          ...q.primary.map((m, i) => ({ m, i, g: 'primary' })),
          ...q.related.map((m, i) => ({ m, i, g: 'related' })),
        ].map(({ m, i, g }) => ({
          label: m.label,
          related: g === 'related',
          url:
            m.url ||
            (m.file
              ? 'api/siling.queue-file?' + new URLSearchParams({ id: q.id, index: i, group: g })
              : null),
        })),
      ),
    }
  }
  async discussion(id, offset = 0, chat = '') {
    let events
    try {
      ;({ events } = await this.ctx.sessionQuery.readSession(resolvePaperSession(id, chat)))
    } catch (e) {
      if (e.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return { items: [], total: 0 }
      throw e
    }
    const rows = []
    for (const e of events) {
      if (!['assistant/message', 'user/message'].includes(e.type)) continue
      const msg = e.type === 'user/message' ? e.data : e.data.message
      if (msg.source && msg.source.kind !== 'user' && e.type === 'user/message') continue
      const text = msg.content
        .filter((x) => x.type === 'text')
        .map((x) => x.text)
        .join('\n')
      if (text && !text.startsWith('[Library Research Action]') && !text.startsWith('论文研究动作 · '))
        rows.push({ seq: e.seq, role: msg.role, text })
    }
    const start = Math.max(0, Number(offset) || 0)
    return {
      items: rows.slice(start, start + 8),
      total: rows.length,
      next: start + 8 < rows.length ? start + 8 : null,
    }
  }
  async skill(kind) {
    if (!Object.hasOwn(actions, kind)) throw Error('未知研究动作')
    const codeRoot = resolveCodeRoot(import.meta.url)
    const docsDir = resolveDocsDir(this.root, codeRoot)
    const readDoc = (file) => readFile(join(docsDir, file), 'utf8').catch(() => '')
    const bases = [
      resolveSkillsDir(this.root, codeRoot),
      ...(this.prompts?.codexSkillsDir ? [this.prompts.codexSkillsDir] : []),
    ]
    const loadSkillDir = async (name) => {
      for (const base of bases) {
        try {
          const dir = join(base, name)
          const body = await readFile(join(dir, 'SKILL.md'), 'utf8')
          return { name, dir, body }
        } catch (e) {
          if (e.code !== 'ENOENT' && e.code !== 'EACCES' && e.code !== 'EPERM') throw e
        }
      }
      return null
    }
    const targetSkill = ['deep', 'note', 'comparisonNote', 'impression', 'insight', 'delta'].includes(kind)
      ? 'paper-reading'
      : 'research-library'
    const found = (await loadSkillDir(targetSkill)) || (await loadSkillDir('research-library'))
    if (!found) throw Error(`未安装 ${targetSkill} Skill`)
    if (kind === 'note' || kind === 'comparisonNote') {
      const [spec, readingGuide, noteGuide, noteTemplate] = await Promise.all([
        readDoc('NOTE_METADATA_SPEC.md'),
        readDoc('PAPER_READING_GUIDE.md'),
        readDoc('PAPER_NOTE_GUIDE.md'),
        kind === 'note' ? readDoc('PAPER_NOTE_TEMPLATE.md') : Promise.resolve(''),
      ])
      const template = kind === 'comparisonNote' ? SYNTHESIS_NOTE_TEMPLATE : noteTemplate
      return {
        name: found.name,
        body: found.body,
        prompt: noteGuide,
        readingPrompt: readingGuide,
        template,
        spec,
        ...(kind === 'note' ? { requiredChecks: [...NOTE_REQUIRED_CHECKS] } : {}),
      }
    }
    if (kind === 'impression') {
      const [noteGuide, noteTemplate] = await Promise.all([
        readDoc('PAPER_NOTE_GUIDE.md'),
        readDoc('PAPER_NOTE_TEMPLATE.md'),
      ])
      const layer1GuideMatch = noteGuide.match(/##\s*Layer\s*1\b[\s\S]*?(?=\n##\s*Layer\s*2\b)/i)
      const layer1Match = noteTemplate.match(/##\s*1\.\s*First Impression[\s\S]*?(?=\n##\s*2\.)/)
      return {
        name: found.name,
        body: '',
        prompt: layer1GuideMatch
          ? layer1GuideMatch[0].trim()
          : '## Layer 1 — First Impression\n仅输出模板 `## 1. First Impression` 八项，每项 1–3 句，整体一分钟左右；写清 Research Delta、Key Findings、Scope & Limitations 与 Research Takeaway，不生成完整笔记。',
        readingPrompt: '',
        template: layer1Match ? layer1Match[0].trim() : noteTemplate,
        spec: '',
      }
    }
    if (kind === 'insight' || kind === 'delta') {
      const noteGuide = await readDoc('PAPER_NOTE_GUIDE.md')
      return {
        name: found.name,
        body: found.body,
        prompt: noteGuide,
        readingPrompt: '',
        template: '',
        spec: '',
      }
    }
    const readingGuide = await readDoc('PAPER_READING_GUIDE.md')
    return {
      name: found.name,
      body: found.body,
      readingPrompt: readingGuide,
      prompt: readingGuide,
      template: '',
      spec: '',
    }
  }
  insight(s, input) {
    if (!types.includes(input.type)) throw Error('请选择洞察类型')
    const existing = input.id ? s.insights.find((i) => i.id === input.id) : null
    if (input.id && !existing) throw Error('洞察已变更')
    const item = {
      id: existing?.id || randomUUID(),
      type: input.type,
      text: required(bounded(input.text), '洞察正文'),
      evidence: bounded(input.evidence, 5000),
      source: bounded(input.source, 500),
      related: list(input.related, 12).map((id) => this.catalog.get(id).id),
      include: input.include !== false,
    }
    if (existing) Object.assign(existing, item)
    else s.insights.push(item)
    return item
  }
  matrix(p, s, input) {
    const papers = [...new Set([p.id, ...list(input.papers, 7).map((id) => this.catalog.get(id).id)])],
      dimensions = [
        ...new Set(
          list(input.dimensions, 16)
            .map((d) => bounded(d, 80))
            .filter(Boolean),
        ),
      ]
    if (papers.length < 2 || !dimensions.length) throw Error('比较需要至少两篇论文和一个维度')
    s.comparison = {
      papers,
      dimensions,
      cells: s.comparison.cells.filter((c) => papers.includes(c.paper) && dimensions.includes(c.dimension)),
    }
    return s.comparison
  }
  async apply(q, agent = false) {
    // The first screen can use the catalog row just displayed in the list.
    // The stamped detail poll waits for reindexing, as do source reads and edits.
    const entering =
      !agent &&
      (q.op === 'sessionExists' || q.op === 'context' || q.op === 'pdfIndex' || (q.op === 'detail' && !q.stamp))
    const recent = this.catalog.items.has(q.paper) && this.catalog.expires > Date.now() - 6500
    const scan = this.catalog.refresh(q.op === 'refresh')
    if (entering && recent) scan.catch(() => { this.catalog.expires = 0 })
    else await scan
    if (['list', 'refresh'].includes(q.op)) return { root: this.root, cards: await this.cards() }
    if (q.op === 'quickAdd') {
      const rawUrl = bounded(q.url, 1024).trim()
      if (!/^https?:\/\//i.test(rawUrl)) throw Error('请提供有效的 http/https 论文链接')
      const rawTitle = bounded(q.title, 200).replace(/\r?\n/g, ' ').trim()
      const normId = identity(rawUrl)
      const fallbackTitle = rawTitle || (normId && /^arxiv:/i.test(normId) ? normId : '未命名论文')
      const added = await queueCommand(this.root, { op: 'add', title: fallbackTitle, url: rawUrl })
      this.catalog.invalidate()
      await this.catalog.refresh(true)
      const matched =
        [...this.catalog.items.values()].find((item) => {
          if (normId && item.paperId && identity(item.paperId) === normId) return true
          return (item.urls || []).some((u) => identity(u) === normId)
        }) ||
        [...this.catalog.items.values()].find((item) => item.title === added.title)
      if (!matched) throw Error('论文已加入待读，但暂未同步到馆藏索引，请稍后刷新')
      let downloadError = ''
      let downloaded = false
      if (q.downloadPdf) {
        try {
          const saved = await downloadPdfForPaper(this.root, matched, bounded(q.downloadUrl || rawUrl, 1024))
          await this.change(matched.id, (s) => {
            s.pdfBinding = { path: saved.relPath, sourceUrl: saved.url, updatedAt: new Date().toISOString() }
          })
          this.sourcePaths.delete(matched.id)
          this.catalog.invalidate()
          await this.catalog.refresh(true)
          downloaded = true
        } catch (err) {
          downloadError = err?.message || 'PDF 下载失败'
        }
      }
      const latest = this.catalog.items.get(matched.id) || matched
      const card = this.catalog.card(latest, await this.state(latest.id))
      return {
        ok: true,
        id: latest.id,
        card,
        addedStatus: added.status || '已加入清单',
        downloaded,
        ...(downloadError ? { downloadError } : {}),
      }
    }
    const p = this.catalog.get(q.paper),
      id = p.id
    if (q.op === 'sessionExists') {
      const sid = resolvePaperSession(id, q.chat),
        live = this.ctx.sessions.get(sid)
      if (live) return { exists: true }
      const records = await this.ctx.sessionQuery.listSessions()
      return { exists: records.some((r) => r.header.id === sid) }
    }
    if (q.op === 'detail') return this.detail(p, q.stamp)
    if (q.op === 'context') {
      if (!agent) {
        const prev = this.context.get(id) || {}
        if (q.contextVersion !== undefined) {
          if (!Number.isSafeInteger(q.contextVersion) || q.contextVersion <= 0) throw Error('论文上下文版本无效')
          if (q.contextVersion < (prev.contextVersion || 0)) return { ok: true, superseded: true }
        }
        const excerpts = normalizePaperExcerpts(q.excerpts)
        const pageNum = Number(q.page)
        const selPage = Number(q.selectionPage)
        const selBlock = Number(q.selectionBlock)
        this.context.set(id, {
          title: p.title,
          view: bounded(q.view, 80),
          ...(Number.isInteger(pageNum) && pageNum > 0 ? { page: pageNum } : prev.page ? { page: prev.page } : {}),
          selection: bounded(q.selection, EXCERPT_LIMIT),
          ...(Number.isInteger(selPage) && selPage > 0 ? { selectionPage: selPage } : {}),
          ...(Number.isInteger(selBlock) && selBlock > 0 ? { selectionBlock: selBlock } : {}),
          excerpts: excerpts !== undefined ? excerpts : prev.excerpts || [],
          dimension: bounded(q.dimension, 80),
          version: bounded(q.version, 80),
          contextVersion: q.contextVersion ?? prev.contextVersion ?? 0,
        })
      }
      if (!agent) return { ok: true }
      const detail = await this.detail(p),
        s = detail.state
      const rawSrc = await this.catalog.sources(p, s)
      const parsedInfo = await resolveParsedPaperFile(this.root, rawSrc, { title: p.title, allowCompute: true })
      this.rememberSourcePaths(id, parsedInfo)
      const enrichedSrc = {
        ...detail.src,
        pdfAbsPath: parsedInfo.pdfAbsPath,
        parsedPath: parsedInfo.parsedPath,
        parsedKind: parsedInfo.parsedKind,
        ...(parsedInfo.numPages ? { numPages: parsedInfo.numPages } : {}),
      }
      const slim = {
        ...s,
        draft: s.draft ? { id: s.draft.id, kind: s.draft.kind, version: s.draft.version } : null,
        preview: undefined,
        analysis: s.analysis ? { kind: s.analysis.kind, section: s.analysis.section } : null,
        insights: s.task?.kind === 'note' ? s.insights.filter((i) => i.include) : s.insights,
      }
      return {
        current: this.context.get(id),
        card: detail.card,
        src: enrichedSrc,
        latest: detail.latest,
        state: slim,
      }
    }
    if (q.op === 'pdfIndex') {
      const s = await this.state(id)
      const src = await this.catalog.sources(p, s)
      if (!src.pdf) return { engine: 'none', numPages: 0, pages: [] }
      const index = await getPdfBboxIndex(this.root, src.pdf)
      return index || { engine: 'none', numPages: 0, pages: [] }
    }
    if (q.op === 'pdfCandidates') {
      const s = await this.state(id)
      const src = await this.catalog.sources(p, s)
      return {
        bound: src.pdfRelPath,
        boundSource: src.pdfSource,
        downloadUrl: deriveDownloadUrl(p),
        items: filterPdfCandidates(this.catalog.pdfInventory, q.query || '', src.pdf),
      }
    }
    if (q.op === 'pdfBind') {
      if (q.clear) {
        await this.change(id, (s) => {
          delete s.pdfBinding
        })
        this.sourcePaths.delete(id)
        this.catalog.invalidate()
        return { ok: true, bound: null }
      }
      const rawPath = bounded(q.path, 1024)
      if (!rawPath) throw Error('请选择要绑定的本地 PDF 路径')
      const resolved = await this.catalog.safe(rawPath, ['.pdf'], PDF_ALLOWED_ROOTS)
      if (!resolved) throw Error('所选 PDF 不存在或不在允许的文献目录内')
      const relPath = relative(this.root, resolved).split(sep).join('/')
      await this.change(id, (s) => {
        s.pdfBinding = { path: relPath, updatedAt: new Date().toISOString() }
      })
      this.sourcePaths.delete(id)
      this.catalog.invalidate()
      return { ok: true, bound: relPath }
    }
    if (q.op === 'pdfDownload') {
      const saved = await downloadPdfForPaper(this.root, p, bounded(q.url, 1024))
      await this.change(id, (s) => {
        s.pdfBinding = { path: saved.relPath, sourceUrl: saved.url, updatedAt: new Date().toISOString() }
      })
      this.sourcePaths.delete(id)
      this.catalog.invalidate()
      return { ok: true, bound: saved.relPath, url: saved.url, ...(saved.deduped ? { deduped: true } : {}) }
    }
    if (q.op === 'skill') return this.skill(q.kind)
    if (q.op === 'discussion') return this.discussion(id, q.offset, q.chat)
    if (q.op === 'history') return this.catalog.history(p)
    if (q.op === 'savedComparison') {
      const { savedComparison } = await this.state(id)
      if (!savedComparison) throw Error('没有已保存的比较笔记')
      const { items: [note] } = await notesCli(this.root, ['read', savedComparison.noteId], {})
      return { body: note.body, title: note.title, revision: note.revision }
    }
    if (['source', 'note', 'preview'].includes(q.op)) {
      const s = await this.state(id)
      if (q.target && ![...s.comparison.papers, ...s.related.map((r) => r.id), id].includes(q.target))
        throw Error('请选择当前或相关论文')
      const target = q.target ? this.catalog.get(q.target) : p
      if (q.op === 'preview') return (await this.detail(target)).card
      if (q.op === 'source') {
        const query = bounded(q.query, 300)
        const hasSection = q.section !== undefined && q.section !== null && q.section !== ''
        const rawOffset = Math.max(0, Math.floor(Number(q.offset) || 0))
        if (!query && !hasSection && rawOffset > 0 && rawOffset < 200) {
          throw Error(
            'offset 是单页内的字符偏移（通常为 0、14000…），不是页码；翻页请传 section（1-indexed 页码），按关键词定位请传 query。',
          )
        }
        const section = Math.max(1, Math.floor(Number(q.section) || 1))
        const targetState = target.id === id ? s : await this.state(target.id)
        const preferPdf = q.format === 'pdf' || (agent && q.format !== 'markdown')
        const result = await this.catalog.original(
          target,
          section,
          query,
          rawOffset,
          { state: targetState, preferPdf },
        )
        if (query && target.archive[0]?.paperId)
          result.evidence = await this.catalog.index.evidence(target.archive[0].id, query)
        return result
      }
      const version = q.version || (await this.detail(target)).latest
      if (!version) return { body: '', version: null }
      const note = await this.catalog.note(target, version)
      if (!agent) return note
      const offset = Math.max(0, Number(q.offset) || 0)
      return { ...note, body: note.body.slice(offset, offset + 12000), length: note.body.length, offset }
    }
    if (q.op === 'mark') {
      if (!p.queue.length || typeof q.done !== 'boolean') throw Error('没有匹配的待读条目')
      for (const row of p.queue) await queueCommand(this.root, { op: 'mark', id: row.id, done: q.done })
      this.catalog.invalidate()
      return { ok: true }
    }
    if (q.op === 'save') return this.save(p, q)
    return this.change(id, async (s) => {
      if (q.rev != null && q.rev !== s.rev) throw Error('工作区已更新，请重新载入后操作')
      if (q.op === 'related') {
        s.related = this.catalog.related(p, await this.cards(), bounded(q.query, 500))
        focus(s, '相关工作')
        return s.related
      }
      if (q.op === 'start') {
        s.started = true
        focus(s, '原文')
        return
      }
      if (q.op === 'merge') {
        const ids = new Set(list(q.ids, 12)),
          items = s.insights.filter((i) => ids.has(i.id))
        if (items.length !== ids.size || items.length < 2 || new Set(items.map((i) => i.type)).size !== 1)
          throw Error('请选择至少两条同类型洞察')
        const combined = this.insight(s, {
          type: items[0].type,
          text: items.map((i) => i.text).join('\n\n'),
          source: items
            .map((i) => i.source)
            .filter(Boolean)
            .join(' / '),
          evidence: items
            .map((i) => i.evidence)
            .filter(Boolean)
            .join('\n'),
          related: [...new Set(items.flatMap((i) => i.related))],
          include: items.some((i) => i.include),
        })
        combined.mergedFrom = items.map(({ mergedFrom, ...i }) => i)
        s.insights = s.insights.filter((i) => !ids.has(i.id))
        focus(s, '洞察')
        return combined
      }
      if (q.op === 'insight') {
        const item = this.insight(s, q.insight)
        focus(s, '洞察')
        return item
      }
      if (q.op === 'matrix') {
        const matrix = this.matrix(p, s, q)
        focus(s, '比较')
        return matrix
      }
      if (q.op === 'begin') {
        if (s.task?.status === 'running' && s.task.owner === owner) throw Error('当前论文已有运行中的动作')
        if (!Object.hasOwn(actions, q.kind)) throw Error('未知研究动作')
        if (['note', 'comparisonNote'].includes(q.kind) && s.draft) throw Error('请先处理已有的待审稿')
        if (q.kind === 'delta' || q.kind === 'note')
          s.related = this.catalog.related(p, await this.cards(), bounded(q.query, 500))
        if (q.kind === 'delta' && !s.comparison.papers.length)
          this.matrix(p, s, {
            papers: s.related.slice(0, 2).map((r) => r.id),
            dimensions: ['研究问题', '技术机制', '实验协议与依据', '实质增量与局限'],
          })
        if (q.kind === 'comparisonNote' && !s.comparison.cells.length) throw Error('请先完成比较分析')
        const run = randomUUID()
        s.task = {
          id: run,
          owner,
          kind: q.kind,
          status: 'running',
          dimension: bounded(q.dimension, 80),
          time: Date.now(),
        }
        s.started = true
        s.sessionUsed = true
        const actionPrompt = await this.prompts.getText('paper.' + q.kind)
        const hint = BEGIN_INPUT_HINTS[q.kind] || '用 publish 提交当前 run。'
        const instruction = actionPrompt + '\n' + hint
        return {
          run,
          prompt:
            '论文研究动作 · ' + actions[q.kind][0] + (q.dimension ? ' · ' + bounded(q.dimension, 80) : ''),
          instruction,
        }
      }
      if (q.op === 'fail' || q.op === 'cancel') {
        if (s.task?.id !== q.run || s.task.status !== 'running') return unchanged
        Object.assign(s.task, {
          status: q.op === 'cancel' ? 'canceled' : 'failed',
          error: bounded(q.error, 500),
        })
        return { rev: s.rev + 1, canceled: q.op === 'cancel' }
      }
      if (q.op === 'dismissTask') {
        if (!s.task || s.task.status === 'running') return unchanged
        if (q.run && s.task.id !== q.run) return unchanged
        delete s.task
        return { rev: s.rev + 1, dismissed: true }
      }
      if (q.op === 'edit') {
        if (s.draft) throw Error('已有待审稿')
        const version = (await this.detail(p)).latest
        if (!version) throw Error('没有可编辑的笔记')
        const note = await this.catalog.note(p, version)
        s.draft = await this.draft(p, s, note.body, 'note', version)
        focus(s, '笔记')
        return
      }
      if (q.op === 'discard') {
        if (s.draft?.id !== q.draftId) throw Error('待审稿已变更')
        delete s.draft
        return
      }
      if (q.op === 'propose_note') {
        const body = required(bounded(q.body ?? q.result?.body, 260000), '完整笔记')
        const kind = q.kind === 'comparisonNote' ? 'comparisonNote' : 'note'
        if (s.draft && !q.replaceDraft) throw Error('已有待审稿，请先审阅或传入 replaceDraft: true 替换')
        if (
          kind === 'note' &&
          (!/^---\r?\n/.test(body) ||
            !parsePreview(body).structured ||
            !/^##\s+(?:\d+[.)、]\s*)?(?:Full Research Note|Key Insights|Research Problem & Motivation|Method — How & Why)/im.test(
              body,
            ))
        ) {
          throw Error('请按 Skill 写入 YAML Metadata、First Impression 和完整研究正文章节')
        }
        s.draft = await this.draft(p, s, body, kind)
        focus(s, '笔记')
        return { ok: true, status: '待界面审阅', draftId: s.draft.id, kind, view: s.focus }
      }
      if (q.op === 'edit_draft') {
        if (!s.draft) throw Error('当前没有待审稿，请先使用 propose_note 或 begin/publish 创建待审稿')
        const body = required(bounded(q.body ?? q.result?.body, 260000), '修订正文')
        if (
          s.draft.kind === 'note' &&
          (!/^---\r?\n/.test(body) ||
            !parsePreview(body).structured ||
            !/^##\s+(?:\d+[.)、]\s*)?(?:Full Research Note|Key Insights|Research Problem & Motivation|Method — How & Why)/im.test(
              body,
            ))
        ) {
          throw Error('请保留完整 YAML Metadata、First Impression 与研究正文章节')
        }
        s.draft = { ...s.draft, id: randomUUID(), body }
        focus(s, '笔记')
        return { ok: true, status: '待界面审阅', draftId: s.draft.id, kind: s.draft.kind, view: s.focus }
      }
      if (q.op === 'publish') {
        if (s.task?.id !== q.run || s.task.status !== 'running') throw Error('动作已结束或编号不匹配')
        const kind = s.task.kind,
          r = q.result || {},
          body = bounded(r.body, 260000)
        if (kind === 'delta') {
          const cells = list(r.cells, 128).map((c) => {
            if (!s.comparison.papers.includes(c.paper) || !s.comparison.dimensions.includes(c.dimension))
              throw Error('比较论文或维度已变更')
            if (s.task.dimension && c.dimension !== s.task.dimension) throw Error('请仅更新选中的维度')
            return {
              paper: c.paper,
              dimension: c.dimension,
              text: required(bounded(c.text, 8000), '比较内容'),
              evidence: required(bounded(c.evidence, 3000), '依据或证据缺口'),
              section: Math.max(0, Math.floor(Number(c.section) || 0)),
              version: bounded(c.version, 100),
            }
          })
          if (!cells.length) throw Error('未提交比较单元格')
          const key = (c) => JSON.stringify([c.paper, c.dimension])
          const next = new Map(s.comparison.cells.map((c) => [key(c), c]))
          for (const c of cells) next.set(key(c), c)
          s.comparison.cells = [...next.values()]
          focus(s, '比较')
        } else if (kind === 'insight') {
          this.insight(s, r.insight)
          focus(s, '洞察')
        } else if (kind === 'note' || kind === 'comparisonNote') {
          required(body, '完整笔记')
          if (s.draft) throw Error('已有待审稿')
          if (
            kind === 'note' &&
            (!/^---\r?\n/.test(body) ||
              !parsePreview(body).structured ||
              !/^##\s+(?:\d+[.)、]\s*)?(?:Full Research Note|Key Insights|Research Problem & Motivation|Method — How & Why)/im.test(
                body,
              ))
          )
            throw Error('请按 Skill 写入 YAML Metadata、First Impression 和完整研究正文章节')
          s.draft = await this.draft(p, s, body, kind)
          focus(s, '笔记')
        } else if (kind === 'impression') {
          s.impression = required(body, '速览正文')
          focus(s, '速览')
        } else {
          s.analysis = { kind, body: required(body, '分析正文'), section: Number(r.section) || 0 }
          focus(s, '原文')
        }
        s.task.status = 'done'
        return { ok: true, view: s.focus }
      }
      throw Error('未知操作')
    })
  }
  async draft(p, s, body, kind, version) {
    const latest = kind === 'note' ? version || (await this.detail(p)).latest : null
    const base = latest ? await this.catalog.note(p, latest) : null
    return {
      id: randomUUID(),
      kind,
      body,
      version: base?.id ? 'db:' + base.id + ':' + base.revision : latest,
      base: base?.id ? { id: base.id, revision: base.revision } : null,
    }
  }
  async save(p, q) {
    const receipt = await this.change(p.id, async (s) => {
      if (s.lastSave?.draftId === q.draftId) return s.lastSave
      const d = s.draft
      if (!d || d.id !== q.draftId) throw Error('待审稿已变更')
      const body = required(bounded(q.body, 260000), '审阅正文')
      const comparison = d.kind === 'comparisonNote'
      const targets = comparison ? s.comparison.papers.map((id) => this.catalog.get(id)) : [p]
      const preview = parsePreview(body)
      const fields = {
        body,
        title: comparison
          ? '跨论文比较 · ' +
            targets
              .map((t) => t.title)
              .join(' / ')
              .slice(0, 200)
          : p.title,
      }
      if (preview.summary) fields.summary = preview.summary
      if (preview.rawTags?.length) fields.tags = preview.rawTags
      if (preview.topics?.length) fields.topics = preview.topics
      const cmd = d.base ? ['update', d.base.id, '--revision', String(d.base.revision)] : ['create']
      if (!d.base)
        Object.assign(fields, {
          type: comparison ? 'synthesis' : 'paper',
          state: 'organized',
          authorship: 'user_reviewed',
          origin: { channel: 'dsh-siling', capture: 'reviewed_draft' },
          paper_ids: targets.map((t) => t.paperId).filter(Boolean),
          sources: targets.flatMap((t) => [
            ...t.urls.map((url) => ({ kind: 'url', url })),
            ...t.archive.slice(0, 1).map((r) => ({ kind: 'file', path: resolve(this.root, r.source) })),
          ]),
        })
      const args = [...cmd, '--file', '-', '--request-id', d.id, '--reason', 'DSH 论文工作台人工审阅']
      let result
      try {
        result = await notesCli(this.root, args, {}, fields)
      } catch (e) {
        if (e.code !== 'unknown_paper') throw e
        fields.paper_ids = []
        result = await notesCli(this.root, args, {}, fields)
      }
      const n = result.note
      const saved = {
        draftId: d.id,
        noteId: n.note_id,
        revision: n.revision,
        comparison,
        formatMissing: comparison ? [] : parsePreview(body).missing,
        viewError: result.view_error,
      }
      if (!comparison) s.saved = saved
      else s.savedComparison = saved
      delete s.draft
      s.lastSave = saved
      focus(s, '历史')
      return saved
    })
    this.catalog.invalidate()
    if (!receipt.comparison) {
      try {
        for (const q of p.queue)
          await queueCommand(this.root, { op: 'mark', id: q.id, done: true, noteId: receipt.noteId })
      } catch (e) {
        return { ...receipt, queueError: e.message }
      }
    }
    this.catalog.invalidate()
    return receipt
  }
}
const str = { type: 'string' },
  num = { type: 'integer', minimum: 0 },
  strings = { type: 'array', items: str }
const insightSchema = {
  type: 'object',
  required: ['type', 'text'],
  properties: {
    id: str,
    type: { enum: types, type: 'string' },
    text: str,
    evidence: str,
    source: str,
    related: strings,
    include: { type: 'boolean' },
  },
}
const cell = {
  type: 'object',
  required: ['paper', 'dimension', 'text', 'evidence'],
  properties: { paper: str, dimension: str, text: str, evidence: str, section: num, version: str },
}
export function registerResearch(ctx, papers, belongs, scope, prompts, options = {}) {
  const work = options.work || new Research(papers, ctx, prompts)
  registerCatalogSearch(ctx, work, belongs, scope, work.prompts)
  const activeRuns = new Map(),
    planned = new Map(),
    restore = new Map()
  const shared = [
    'context',
    'preview',
    'source',
    'note',
    'history',
    'discussion',
    'skill',
    'related',
    'matrix',
    'insight',
    'begin',
  ]
  const json = (v, status = 200) => Response.json(v, { status, headers: { 'Cache-Control': 'no-store' } })
  ctx.connection.fetch.register({
    path: '/api/siling.research',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(req) {
      try {
        const q = await req.json()
        scope(q.session)
        if (
          ![
            ...shared,
            'refresh',
            'list',
            'detail',
            'cancel',
            'fail',
            'edit',
            'save',
            'discard',
            'mark',
            'savedComparison',
            'sessionExists',
            'start',
            'merge',
            'pdfIndex',
            'pdfCandidates',
            'pdfBind',
            'pdfDownload',
            'quickAdd',
            'dismissTask',
          ].includes(q.op)
        )
          throw Error('未开放的工作台操作')
        let override
        const targetSid = q.paper ? resolvePaperSession(q.paper, q.chat) : ''
        if (q.op === 'begin' && q.model) {
          if (!q.model.provider || !q.model.model) throw Error('请选择有效的任务模型')
          const agent = ctx.agents.get(targetSid)
          if (!agent?.model.current()) throw Error('请先在研究助手中选择默认模型')
          override = { provider: bounded(q.model.provider, 180), model: bounded(q.model.model, 180) }
        }
        const result = await work.apply(q)
        if (q.op === 'begin')
          planned.set(targetSid, {
            id: result.run,
            kind: q.kind,
            instruction: result.instruction,
            override,
          })
        if ((q.op === 'cancel' || q.op === 'fail') && q.run) {
          const sid = targetSid
          if (planned.get(sid)?.id === q.run) planned.delete(sid)
          if (activeRuns.get(sid) === q.run) activeRuns.delete(sid)
          if (q.op === 'cancel' && result?.canceled) ctx.agents?.get?.(sid)?.cancel?.({ kind: 'user' })
        }
        return json(result)
      } catch (e) {
        return json({ error: e.message }, 400)
      }
    },
  })
  const parseByteRange = (header, total) => {
    if (!header || total <= 0) return null
    const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
    if (!m || (!m[1] && !m[2])) return 'invalid'
    let start, end
    if (!m[1]) {
      const suffix = Number(m[2])
      if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid'
      start = Math.max(0, total - suffix)
      end = total - 1
    } else {
      start = Number(m[1])
      end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= total || start > end) {
      return 'invalid'
    }
    return { start, end }
  }
  ctx.connection.fetch.register({
    path: '/api/siling.paper-asset',
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    async fetch(req) {
      try {
        const q = new URL(req.url).searchParams
        scope(q.get('session'))
        const paperId = q.get('paper')
        const scan = work.catalog.refresh()
        if (paperId && work.catalog.items.has(paperId)) {
          scan.catch(() => {
            work.catalog.expires = 0
          })
        } else {
          await scan
        }
        let p = work.catalog.get(paperId),
          s = await work.state(p.id),
          src = await work.catalog.sources(p, s)
        if (!q.has('image') && !src.pdf) {
          await scan
          p = work.catalog.get(paperId)
          src = await work.catalog.sources(p, s)
        }
        let path = src.pdf,
          mime = 'application/pdf'
        if (q.has('image')) {
          const input = q.get('image')
          if (!input || input.startsWith('/') || /[\\:\0]/.test(input) || input.split('/').includes('..'))
            throw Error('无效图片路径')
          const row = p.archive.find((r) => r.id === q.get('version'))
          const base = row
            ? dirname(resolve(work.root, row.source))
            : src.markdown
              ? dirname(src.markdown)
              : null
          if (!base) throw Error('图片没有对应的本地正文')
          path = await work.catalog.safe(
            resolve(base, input),
            ['.png', '.jpeg', '.jpg', '.gif', '.webp'],
            [base],
          )
          mime = 'image/' + ({ '.jpg': 'jpeg' }[extname(path || '')] || extname(path || '').slice(1))
        }
        if (!path) throw Error('本地材料不可用')
        const info = await stat(path)
        const total = info.size
        const etag = `W/"${total.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`
        const baseHeaders = {
          'Content-Type': mime,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-cache',
          'Accept-Ranges': 'bytes',
          ETag: etag,
          'Last-Modified': info.mtime.toUTCString(),
          'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(basename(path)),
        }
        const rangeHeader = req.headers.get('range')
        if (!rangeHeader) {
          const inm = req.headers.get('if-none-match')
          if (inm && inm.split(',').some((tag) => tag.trim() === etag)) {
            return new Response(null, { status: 304, headers: baseHeaders })
          }
          if (req.method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { ...baseHeaders, 'Content-Length': String(total) },
            })
          }
        }
        const parsedRange = parseByteRange(rangeHeader, total)
        if (parsedRange === 'invalid') {
          return new Response(null, {
            status: 416,
            headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
          })
        }
        if (parsedRange && req.method === 'HEAD') {
          return new Response(null, {
            status: 206,
            headers: {
              ...baseHeaders,
              'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
              'Content-Length': String(parsedRange.end - parsedRange.start + 1),
            },
          })
        }
        const file = await open(path, 'r')
        const stream = parsedRange
          ? file.createReadStream({ start: parsedRange.start, end: parsedRange.end })
          : file.createReadStream()
        req.signal?.addEventListener(
          'abort',
          () => {
            stream.destroy()
          },
          { once: true },
        )
        const headers = parsedRange
          ? {
              ...baseHeaders,
              'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
              'Content-Length': String(parsedRange.end - parsedRange.start + 1),
            }
          : { ...baseHeaders, 'Content-Length': String(total) }
        return new Response(Readable.toWeb(stream), {
          status: parsedRange ? 206 : 200,
          headers,
        })
      } catch (e) {
        return json({ error: e.message }, 404)
      }
    },
  })
  ctx.connection.fetch.register({
    path: '/api/siling.paper-pdf-upload',
    methods: ['POST'],
    requestBody: 'streaming',
    async fetch(req) {
      try {
        const q = new URL(req.url).searchParams
        scope(q.get('session'))
        await work.catalog.refresh()
        const p = work.catalog.get(q.get('paper'))
        const name = q.get('name') || p.title + '.pdf'
        const buf = Buffer.from(await req.arrayBuffer())
        const saved = await savePdfBytesForPaper(work.root, p, name, buf)
        await work.change(p.id, (s) => {
          s.pdfBinding = { path: saved.relPath, uploaded: true, updatedAt: new Date().toISOString() }
        })
        work.sourcePaths.delete(p.id)
        work.catalog.invalidate()
        return json({ ok: true, bound: saved.relPath })
      } catch (e) {
        return json({ error: e.message }, 400)
      }
    },
  })
  ctx.connection.fetch.register({
    path: '/api/siling.pdfjs-asset',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(req) {
      try {
        const q = new URL(req.url).searchParams
        scope(q.get('session'))
        const { filePath, mime } = await resolvePdfjsAsset(q.get('kind'), q.get('file'))
        const bytes = await readFile(filePath)
        return new Response(bytes, {
          headers: {
            'Content-Type': mime,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=86400',
          },
        })
      } catch (e) {
        return json({ error: e.message }, 404)
      }
    },
  })
  ctx.systemPrompt.context({
    name: 'siling:paper',
    order: 128,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const sid = agent?.session?.id || '',
        id = paperIdFromSession(sid)
      if (!id || !belongs(agent.session)) return ''
      const source = work.sourcePaths.get(id)
      return (
        '当前独立论文工作台 ' +
        id +
        ' ' +
        JSON.stringify({
          page: work.context.get(id),
          ...(source?.parsedPath || source?.pdfAbsPath ? { source } : {}),
          action: planned.get(sid),
        }) +
        '。' +
        work.prompts.getTextSyncFallback('paper.session')
      )
    },
  })
  ctx.tools.register({
    name: 'siling_research',
    description:
      'Read paper context (includes parsedPath/pdfAbsPath when available), source by 1-indexed section/page or literal query ([pX-bY] block IDs; offset is char offset within the page, not page number), note by version/offset, related preview, discussion by offset, and skill by kind. related/matrix/insight/mark_read update the GUI; propose_note / edit_draft submit or revise a paper note draft for human review in one step; begin + publish runs structured research actions. Note drafts always require human review.',
    parameters: {
      type: 'object',
      required: ['op'],
      additionalProperties: false,
      properties: {
        op: { type: 'string', enum: [...shared, 'publish', 'propose_note', 'edit_draft', 'mark_read'] },
        paper: str,
        kind: { type: 'string', enum: Object.keys(actions) },
        format: { type: 'string', enum: ['pdf', 'markdown'] },
        target: str,
        query: str,
        version: str,
        offset: { type: 'integer', minimum: 0, description: 'Single-page character offset (NOT page number; use section for 1-indexed page).' },
        section: { type: 'integer', minimum: 1, description: '1-indexed PDF page or Markdown section number.' },
        papers: strings,
        dimensions: strings,
        dimension: str,
        insight: insightSchema,
        run: str,
        body: str,
        done: { type: 'boolean' },
        replaceDraft: { type: 'boolean' },
        result: {
          type: 'object',
          properties: {
            body: str,
            cells: { type: 'array', items: cell },
            insight: insightSchema,
            section: num,
          },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, v) => [{ type: 'text', text: v }] },
    async execute(q, { agent }) {
      const sid = agent?.session?.id || ''
      const id = paperIdFromSession(sid) || (typeof q.paper === 'string' ? q.paper.trim() : '')
      if (
        !belongs(agent?.session) ||
        !id ||
        ![...shared, 'publish', 'propose_note', 'edit_draft', 'mark_read'].includes(q.op)
      )
        throw Error('请在论文工作区执行或指定有效的 paper 编号')
      const mappedOp = q.op === 'mark_read' ? 'mark' : q.op
      const result = await work.apply({ ...q, op: mappedOp, paper: id, chat: sid }, true)
      if (mappedOp === 'begin') {
        activeRuns.set(sid, result.run)
        planned.set(sid, { id: result.run, kind: q.kind, instruction: result.instruction })
      }
      if (mappedOp === 'publish') planned.delete(sid)
      if (['related', 'matrix', 'insight', 'publish', 'propose_note', 'edit_draft', 'mark'].includes(mappedOp)) {
        const hub = ctx.get?.('agentHub') || ctx.agentHub
        hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: 'paper', action: `paper.${q.op}`, entityId: id })
      }
      return JSON.stringify(result)
    },
  })
  ctx.on?.('agent/inbox/claimed', ({ agent, message }) => {
    const id = agent.session.id,
      task = planned.get(id)
    if (!task || message.source?.rpcId !== task.id) return
    activeRuns.set(id, task.id)
    if (task.override) {
      const previous = agent.model.current()
      if (previous) {
        restore.set(id, { agent, previous, override: task.override })
        agent.model.select(task.override)
      }
    }
  })
  ctx.on?.('session/event', (session, e) => {
    const paperId = paperIdFromSession(session?.id)
    if (!paperId || !belongs(session)) return
    if (e.type === 'user/message') {
      const text = e.data.content?.find((x) => x.type === 'text')?.text || ''
      const match = /^\[Library Research Action\] \w+ ([a-f0-9-]{36})/.exec(text)
      if (
        planned.has(session.id) &&
        (e.data.source?.rpcId === planned.get(session.id).id || text.startsWith('论文研究动作 · '))
      )
        activeRuns.set(session.id, planned.get(session.id).id)
      else if (match) activeRuns.set(session.id, match[1])
      else if (!e.data.source || e.data.source.kind === 'user') {
        void work
          .change(paperId, (s) => {
            s.sessionUsed = true
            s.started = true
          })
          .catch(() => {})
      }
    }
    if (e.type === 'turn/end' && restore.has(session.id)) {
      const { agent, previous, override } = restore.get(session.id)
      restore.delete(session.id)
      // Session observers cannot synchronously append a second event to the same log.
      queueMicrotask(() => {
        const current = agent.model.current()
        if (current?.provider === override.provider && current.model === override.model)
          agent.model.select(previous)
      })
    }
    if (e.type === 'turn/end' && activeRuns.has(session.id)) {
      const run = activeRuns.get(session.id)
      activeRuns.delete(session.id)
      planned.delete(session.id)
      void work
        .apply({
          paper: paperId,
          chat: session.id,
          op: e.data.reason?.kind === 'aborted' ? 'cancel' : 'fail',
          run,
          error:
            e.data.reason?.kind === 'aborted'
              ? ''
              : e.data.reason?.error?.message ||
                '本轮结束但未提交结构化结果。请查看会话中的模型或工具信息后重试。',
        })
        .catch(() => {})
    }
  })
  return work
}
