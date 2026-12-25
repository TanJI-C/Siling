import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const SCRATCHPAD_LANGUAGES = Object.freeze([
  { id: 'markdown', label: 'Markdown', short: 'MD' },
  { id: 'plaintext', label: 'Plain Text', short: 'TXT' },
  { id: 'python', label: 'Python', short: 'PY' },
  { id: 'javascript', label: 'JavaScript', short: 'JS' },
  { id: 'typescript', label: 'TypeScript', short: 'TS' },
  { id: 'json', label: 'JSON', short: 'JSON' },
  { id: 'yaml', label: 'YAML', short: 'YAML' },
  { id: 'shell', label: 'Shell', short: 'SH' },
  { id: 'sql', label: 'SQL', short: 'SQL' },
  { id: 'cpp', label: 'C / C++', short: 'C++' },
  { id: 'rust', label: 'Rust', short: 'RS' },
  { id: 'go', label: 'Go', short: 'GO' },
  { id: 'html', label: 'HTML', short: 'HTML' },
  { id: 'css', label: 'CSS', short: 'CSS' },
  { id: 'latex', label: 'LaTeX', short: 'TeX' },
])

const VALID_LANGUAGE_IDS = new Set(SCRATCHPAD_LANGUAGES.map((l) => l.id))
const VALID_MODES = new Set(['source', 'preview', 'rich'])
const MAX_CLOSED_ITEMS = 30
const MAX_CONTENT_CHARS = 2_000_000
const MAX_CLOSED_CONTENT_CHARS = 500_000
const SAFE_PAGE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/

export function normalizeLanguage(lang) {
  const value = String(lang || '').trim().toLowerCase()
  return VALID_LANGUAGE_IDS.has(value) ? value : 'markdown'
}

export function normalizeMode(mode, language = 'markdown') {
  if (normalizeLanguage(language) !== 'markdown') return 'source'
  const value = String(mode || '').trim().toLowerCase()
  return VALID_MODES.has(value) ? value : 'source'
}

export function previewOf(content) {
  const text = String(content || '')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.slice(0, 140)
}

export function formatDefaultNoteTitle(date = new Date()) {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const get = (t) => parts.find((p) => p.type === t)?.value || ''
  return `随手记 ${get('year')}-${get('month')}-${get('day')} ${get('hour')}${get('minute')}`
}

export function suggestPromoteTitle(page, content = '') {
  const custom = String(page?.customTitle || '').trim()
  if (custom) return custom.slice(0, 80)
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const cleaned = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/^>\s+/, '')
      .replace(/[`*_~]/g, '')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) return cleaned.slice(0, 60)
  }
  return formatDefaultNoteTitle()
}

function displayTitle(page) {
  const custom = String(page?.customTitle || '').trim()
  if (custom) return custom
  return `Untitled-${page?.seq || 1}`
}

async function writeAtomic(filePath, text) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, text, 'utf8')
  await rename(tmpPath, filePath)
}

export class ScratchpadStore {
  constructor(root, options = {}) {
    this.root = root
    this.baseDir = options.baseDir || join(root, 'data', 'runtime', 'scratchpad')
    this.pagesDir = join(this.baseDir, 'pages')
    this.statePath = join(this.baseDir, 'state.json')
    this._loaded = false
    this._loadPromise = null
    this._queue = Promise.resolve()
    this._state = {
      version: 1,
      seqVersion: 1,
      nextSeq: 1,
      activeId: '',
      pages: [],
      closed: [],
    }
    this._bodies = new Map()
  }

  _enqueue(fn) {
    const run = this._queue.then(fn, fn)
    this._queue = run.catch(() => {})
    return run
  }

  _pagePath(id) {
    if (!SAFE_PAGE_ID_RE.test(String(id || ''))) {
      throw new Error('临时页 ID 无效')
    }
    return join(this.pagesDir, `${id}.txt`)
  }

  async ensureLoaded() {
    if (this._loaded) return this._state
    if (!this._loadPromise) {
      this._loadPromise = this._loadFromDisk().catch((err) => {
        this._loadPromise = null
        throw err
      })
    }
    return this._loadPromise
  }

  async _loadFromDisk() {
    await mkdir(this.pagesDir, { recursive: true })
    let parsed = null
    try {
      const raw = await readFile(this.statePath, 'utf8')
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.pages)) {
      const pages = []
      const seen = new Set()
      let maxSeq = Number(parsed.nextSeq) || 1
      for (const item of parsed.pages) {
        if (!item || !SAFE_PAGE_ID_RE.test(String(item.id || '')) || seen.has(item.id)) continue
        seen.add(item.id)
        const seq = Math.max(1, Number(item.seq) || 1)
        if (seq >= maxSeq) maxSeq = seq + 1
        const language = normalizeLanguage(item.language)
        const mode = normalizeMode(item.mode, language)
        let content = ''
        try {
          content = await readFile(this._pagePath(item.id), 'utf8')
        } catch {
          content = typeof item.content === 'string' ? item.content : ''
        }
        this._bodies.set(item.id, content)
        const normalized = {
          id: item.id,
          seq,
          customTitle: String(item.customTitle || '').trim().slice(0, 120),
          title: '',
          language,
          mode,
          pinned: Boolean(item.pinned),
          createdAt: item.createdAt || new Date().toISOString(),
          updatedAt: item.updatedAt || item.createdAt || new Date().toISOString(),
          revision: Math.max(1, Number(item.revision) || 1),
          charCount: content.length,
          hasContent: content.trim().length > 0,
          preview: previewOf(content),
        }
        normalized.title = displayTitle(normalized)
        pages.push(normalized)
      }
      const closed = Array.isArray(parsed.closed)
        ? parsed.closed
            .filter((c) => c && SAFE_PAGE_ID_RE.test(String(c.id || '')))
            .slice(0, MAX_CLOSED_ITEMS)
            .map((c) => {
              const language = normalizeLanguage(c.language)
              const content = String(c.content || '').slice(0, MAX_CLOSED_CONTENT_CHARS)
              const seq = Math.max(1, Number(c.seq) || 1)
              const normalized = {
                id: c.id,
                seq,
                customTitle: String(c.customTitle || '').trim().slice(0, 120),
                title: '',
                language,
                mode: normalizeMode(c.mode, language),
                content,
                createdAt: c.createdAt || new Date().toISOString(),
                updatedAt: c.updatedAt || c.createdAt || new Date().toISOString(),
                closedAt: c.closedAt || new Date().toISOString(),
                charCount: content.length,
                preview: previewOf(content),
              }
              normalized.title = displayTitle(normalized)
              return normalized
            })
        : []
      this._state = {
        version: 1,
        seqVersion: Math.max(1, Number(parsed.seqVersion) || 1),
        nextSeq: Math.max(1, maxSeq),
        activeId: pages.some((p) => p.id === parsed.activeId) ? parsed.activeId : pages[0]?.id || '',
        pages,
        closed,
      }
    }
    if (this._state.pages.length === 0) {
      await this._createUnlocked({ activate: true })
    } else {
      await this._persistStateUnlocked()
    }
    this._loaded = true
    return this._state
  }

  async _persistStateUnlocked() {
    await mkdir(this.pagesDir, { recursive: true })
    await writeAtomic(this.statePath, JSON.stringify(this._state, null, 2))
  }

  _pageWithContent(page) {
    if (!page) return null
    const content = this._bodies.get(page.id) ?? ''
    return {
      ...page,
      title: displayTitle(page),
      content,
      charCount: content.length,
      hasContent: content.trim().length > 0,
      preview: previewOf(content),
    }
  }

  _buildSnapshot({ id = '', includeBodies = false } = {}) {
    const targetId =
      (id && this._state.pages.some((p) => p.id === id) ? id : '') ||
      (this._state.activeId && this._state.pages.some((p) => p.id === this._state.activeId)
        ? this._state.activeId
        : this._state.pages[0]?.id || '')
    const activeMeta = this._state.pages.find((p) => p.id === targetId) || null
    const snapshot = {
      version: this._state.version,
      seqVersion: this._state.seqVersion,
      activeId: targetId,
      pages: this._state.pages.map((p) => ({ ...p, title: displayTitle(p) })),
      closed: this._state.closed.map(({ content: _c, ...rest }) => ({
        ...rest,
        title: displayTitle(rest),
      })),
      activePage: this._pageWithContent(activeMeta),
      nonEmptyCount: this._state.pages.filter((p) => p.hasContent).length,
      languages: SCRATCHPAD_LANGUAGES,
      root: this.root,
    }
    if (includeBodies) {
      const bodies = {}
      for (const p of this._state.pages) {
        bodies[p.id] = this._bodies.get(p.id) ?? ''
      }
      snapshot.bodies = bodies
    }
    return snapshot
  }

  async _createUnlocked({ title = '', language = 'markdown', mode = 'source', content = '', activate = true } = {}) {
    const id = `sp-${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const seq = this._state.nextSeq++
    const now = new Date().toISOString()
    const normLang = normalizeLanguage(language)
    const normMode = normalizeMode(mode, normLang)
    const normContent = String(content || '').slice(0, MAX_CONTENT_CHARS)
    const customTitle = String(title || '').trim().slice(0, 120)
    const page = {
      id,
      seq,
      customTitle,
      title: '',
      language: normLang,
      mode: normMode,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      charCount: normContent.length,
      hasContent: normContent.trim().length > 0,
      preview: previewOf(normContent),
    }
    page.title = displayTitle(page)
    this._bodies.set(id, normContent)
    this._state.pages.push(page)
    if (activate || !this._state.activeId) {
      this._state.activeId = id
    }
    this._state.seqVersion += 1
    await mkdir(this.pagesDir, { recursive: true })
    await writeAtomic(this._pagePath(id), normContent)
    await this._persistStateUnlocked()
    return page
  }

  async view(options = {}) {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      if (this._state.pages.length === 0) {
        await this._createUnlocked({ activate: true })
      }
      return this._buildSnapshot(options)
    })
  }

  async get(id) {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      const page = this._state.pages.find((p) => p.id === id)
      if (!page) throw new Error('未找到该随手记页面')
      return this._pageWithContent(page)
    })
  }

  async create(options = {}) {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      const page = await this._createUnlocked(options)
      return {
        page: this._pageWithContent(page),
        state: this._buildSnapshot({ id: page.id }),
      }
    })
  }

  async save({ id, content, customTitle, language, mode, pinned } = {}) {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      const page = this._state.pages.find((p) => p.id === id)
      if (!page) throw new Error('未找到该随手记页面')
      let contentChanged = false
      if (typeof content === 'string') {
        const nextContent = content.slice(0, MAX_CONTENT_CHARS)
        const prevContent = this._bodies.get(id) ?? ''
        if (nextContent !== prevContent) {
          this._bodies.set(id, nextContent)
          page.charCount = nextContent.length
          page.hasContent = nextContent.trim().length > 0
          page.preview = previewOf(nextContent)
          contentChanged = true
          await writeAtomic(this._pagePath(id), nextContent)
        }
      }
      if (typeof customTitle === 'string') {
        page.customTitle = customTitle.trim().slice(0, 120)
        page.title = displayTitle(page)
      }
      if (language !== undefined) {
        page.language = normalizeLanguage(language)
        page.mode = normalizeMode(mode ?? page.mode, page.language)
      } else if (mode !== undefined) {
        page.mode = normalizeMode(mode, page.language)
      }
      if (typeof pinned === 'boolean') {
        page.pinned = pinned
      }
      page.updatedAt = new Date().toISOString()
      page.revision = (Number(page.revision) || 1) + 1
      this._state.seqVersion += 1
      await this._persistStateUnlocked()
      return {
        page: this._pageWithContent(page),
        contentChanged,
        state: this._buildSnapshot({ id: page.id }),
      }
    })
  }

  async activate(id) {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      const page = this._state.pages.find((p) => p.id === id)
      if (!page) throw new Error('未找到该随手记页面')
      if (this._state.activeId !== id) {
        this._state.activeId = id
        this._state.seqVersion += 1
        await this._persistStateUnlocked()
      }
      return {
        page: this._pageWithContent(page),
        state: this._buildSnapshot({ id }),
      }
    })
  }

  async rename(id, title) {
    return this.save({ id, customTitle: String(title ?? '') })
  }

  async close(id) {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      const idx = this._state.pages.findIndex((p) => p.id === id)
      if (idx === -1) throw new Error('未找到该随手记页面')
      const [removed] = this._state.pages.splice(idx, 1)
      const content = this._bodies.get(id) ?? ''
      this._bodies.delete(id)
      await rm(this._pagePath(id), { force: true }).catch(() => {})

      let closedItem = null
      if (content.trim().length > 0) {
        closedItem = {
          id: removed.id,
          seq: removed.seq,
          customTitle: removed.customTitle,
          title: displayTitle(removed),
          language: removed.language,
          mode: removed.mode,
          content: content.slice(0, MAX_CLOSED_CONTENT_CHARS),
          createdAt: removed.createdAt,
          updatedAt: removed.updatedAt,
          closedAt: new Date().toISOString(),
          charCount: content.length,
          preview: previewOf(content),
        }
        this._state.closed.unshift(closedItem)
        if (this._state.closed.length > MAX_CLOSED_ITEMS) {
          this._state.closed.length = MAX_CLOSED_ITEMS
        }
      }

      if (this._state.pages.length === 0) {
        const fresh = await this._createUnlocked({ activate: true })
        return {
          closedItem: closedItem ? { ...closedItem, content: undefined } : null,
          activePage: this._pageWithContent(fresh),
          state: this._buildSnapshot({ id: fresh.id }),
        }
      }

      if (this._state.activeId === id) {
        const nextIdx = Math.min(idx, this._state.pages.length - 1)
        this._state.activeId = this._state.pages[nextIdx].id
      }
      this._state.seqVersion += 1
      await this._persistStateUnlocked()
      const activeMeta = this._state.pages.find((p) => p.id === this._state.activeId) || this._state.pages[0]
      return {
        closedItem: closedItem ? { ...closedItem, content: undefined } : null,
        activePage: this._pageWithContent(activeMeta),
        state: this._buildSnapshot({ id: activeMeta?.id }),
      }
    })
  }

  async restore(closedId = '') {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      if (this._state.closed.length === 0) {
        throw new Error('没有可恢复的已关闭随手记')
      }
      const idx = closedId ? this._state.closed.findIndex((c) => c.id === closedId) : 0
      if (idx === -1) throw new Error('未找到对应的已关闭随手记')
      const [item] = this._state.closed.splice(idx, 1)
      let pageId = item.id
      if (this._state.pages.some((p) => p.id === pageId)) {
        pageId = `sp-${randomUUID().replace(/-/g, '').slice(0, 16)}`
      }
      const content = String(item.content || '').slice(0, MAX_CONTENT_CHARS)
      const now = new Date().toISOString()
      const page = {
        id: pageId,
        seq: Math.max(1, Number(item.seq) || this._state.nextSeq++),
        customTitle: String(item.customTitle || '').trim().slice(0, 120),
        title: '',
        language: normalizeLanguage(item.language),
        mode: normalizeMode(item.mode, item.language),
        pinned: false,
        createdAt: item.createdAt || now,
        updatedAt: now,
        revision: 1,
        charCount: content.length,
        hasContent: content.trim().length > 0,
        preview: previewOf(content),
      }
      page.title = displayTitle(page)
      this._bodies.set(pageId, content)
      this._state.pages.push(page)
      this._state.activeId = pageId
      this._state.seqVersion += 1
      await mkdir(this.pagesDir, { recursive: true })
      await writeAtomic(this._pagePath(pageId), content)
      await this._persistStateUnlocked()
      return {
        page: this._pageWithContent(page),
        state: this._buildSnapshot({ id: pageId }),
      }
    })
  }

  async purgeClosed(closedId = '') {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      if (closedId) {
        const before = this._state.closed.length
        this._state.closed = this._state.closed.filter((c) => c.id !== closedId)
        if (this._state.closed.length === before) throw new Error('未找到对应的已关闭记录')
      } else {
        this._state.closed = []
      }
      this._state.seqVersion += 1
      await this._persistStateUnlocked()
      return {
        ok: true,
        state: this._buildSnapshot(),
      }
    })
  }

  async reorder(ids) {
    await this.ensureLoaded()
    return this._enqueue(async () => {
      if (!Array.isArray(ids) || !ids.length) return { state: this._buildSnapshot() }
      const byId = new Map(this._state.pages.map((p) => [p.id, p]))
      const ordered = []
      for (const id of ids) {
        const p = byId.get(id)
        if (p) {
          ordered.push(p)
          byId.delete(id)
        }
      }
      for (const rest of byId.values()) ordered.push(rest)
      this._state.pages = ordered
      this._state.seqVersion += 1
      await this._persistStateUnlocked()
      return { state: this._buildSnapshot() }
    })
  }
}

export function registerScratchpad(ctx, papers, _belongs, scope, options = {}) {
  const store = new ScratchpadStore(papers.root, options)
  const journals = options.journals || {}
  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

  const notifyHub = (action, entityId = '', extra = {}) => {
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    hub?.notifyWorkspaceUpdated?.({
      workspace: 'library',
      module: 'scratchpad',
      action,
      entityId,
      ...extra,
    })
  }

  ctx.connection.fetch.register({
    path: '/api/siling.scratchpad',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        scope(q.session)
        const clientId = typeof q.clientId === 'string' ? q.clientId.slice(0, 64) : ''

        if (q.op === 'view') {
          const state = await store.view({
            id: typeof q.id === 'string' ? q.id : '',
            includeBodies: Boolean(q.includeBodies),
          })
          return json(state)
        }
        if (q.op === 'get') {
          const page = await store.get(q.id)
          return json({ page })
        }
        if (q.op === 'create') {
          const res = await store.create({
            title: q.title,
            language: q.language,
            mode: q.mode,
            content: q.content,
            activate: q.activate !== false,
          })
          notifyHub('create', res.page.id, { clientId })
          return json(res)
        }
        if (q.op === 'save') {
          const res = await store.save({
            id: q.id,
            content: q.content,
            customTitle: q.customTitle,
            language: q.language,
            mode: q.mode,
            pinned: q.pinned,
          })
          notifyHub('save', res.page.id, { clientId })
          return json(res)
        }
        if (q.op === 'activate') {
          const res = await store.activate(q.id)
          notifyHub('activate', res.page.id, { clientId })
          return json(res)
        }
        if (q.op === 'rename') {
          const res = await store.rename(q.id, q.title)
          notifyHub('rename', res.page.id, { clientId })
          return json(res)
        }
        if (q.op === 'close') {
          const res = await store.close(q.id)
          notifyHub('close', String(q.id || ''), { clientId })
          return json(res)
        }
        if (q.op === 'restore') {
          const res = await store.restore(typeof q.id === 'string' ? q.id : '')
          notifyHub('restore', res.page.id, { clientId })
          return json(res)
        }
        if (q.op === 'purgeClosed') {
          const res = await store.purgeClosed(typeof q.id === 'string' ? q.id : '')
          notifyHub('purgeClosed', String(q.id || ''), { clientId })
          return json(res)
        }
        if (q.op === 'reorder') {
          const res = await store.reorder(q.ids)
          notifyHub('reorder', '', { clientId })
          return json(res)
        }
        if (q.op === 'promote') {
          const page = await store.get(q.id)
          const rawContent = typeof q.content === 'string' ? q.content : page.content
          if (!String(rawContent || '').trim()) {
            throw new Error('当前随手记为空，无需转存')
          }
          const target = q.target === 'journal' ? 'journal' : 'notes'
          const targetModule = target === 'journal' ? journals.journal : journals.notes
          const journalApi = targetModule?.journal || targetModule
          if (!journalApi || typeof journalApi.create !== 'function') {
            throw new Error(target === 'journal' ? '具身学习日志服务暂不可用' : '普通笔记服务暂不可用')
          }
          const group =
            typeof q.group === 'string' && journalApi.groups?.includes(q.group)
              ? q.group
              : journalApi.groups?.includes('专题笔记')
                ? '专题笔记'
                : journalApi.groups?.[0] || '专题笔记'
          const title = String(q.title || '').trim() || suggestPromoteTitle(page, rawContent)
          const body =
            page.language && page.language !== 'markdown' && page.language !== 'plaintext'
              ? `\`\`\`${page.language}\n${rawContent}\n\`\`\`\n`
              : rawContent
          const created = await journalApi.create(group, title, body)
          const hub = ctx.get?.('agentHub') || ctx.agentHub
          hub?.notifyWorkspaceUpdated?.({
            workspace: 'library',
            module: target,
            action: 'create',
            entityId: created.id,
          })
          let nextState
          if (q.closeAfter) {
            // Save latest content first so recently-closed preserves exact version if user ever restores
            if (typeof q.content === 'string' && q.content !== page.content) {
              await store.save({ id: q.id, content: q.content })
            }
            const closed = await store.close(q.id)
            nextState = closed.state
            notifyHub('close', String(q.id || ''), { clientId })
          } else {
            nextState = await store.view({ id: q.id })
          }
          return json({
            ok: true,
            target,
            group,
            doc: {
              id: created.id,
              title: created.title || title,
            },
            state: nextState,
          })
        }
        throw new Error('未知随手记操作')
      } catch (e) {
        return json({ error: e?.message || String(e) }, 400)
      }
    },
  })

  return { store }
}
