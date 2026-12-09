import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readNote, saveNote } from '../notes/notes.mjs'

const initial = () => ({
  revision: 0,
  page: 'papers',
  query: '',
  selected: [],
  opened: '',
  evidence: null,
  draft: null,
  saved: null,
})
function text(value, max, label, empty = false) {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()))
    throw new Error(label + '内容无效')
  return value.trim()
}

export class Workspace {
  constructor(index, persist = saveNote, directory = null, read = readNote) {
    this.index = index
    this.persist = persist
    this.read = read
    this.directory = directory
    this.states = new Map()
    this.queues = new Map()
  }
  file(key) {
    return join(this.directory, createHash('sha256').update(key).digest('hex') + '.json')
  }
  async load(key) {
    if (!this.directory || this.states.has(key)) return
    let cached
    try {
      cached = JSON.parse(await readFile(this.file(key), 'utf8'))
    } catch (e) {
      if (e.code === 'ENOENT') return
      throw e
    }
    if (!this.states.has(key)) this.states.set(key, { ...initial(), ...cached })
  }
  async commit(key, state) {
    if (this.directory) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const file = this.file(key),
        tmp = file + '.' + randomUUID() + '.tmp'
      await writeFile(tmp, JSON.stringify({ ...state, evidence: null }), { mode: 0o600 })
      await rename(tmp, file)
    }
    this.states.set(key, state)
  }
  state(key) {
    return this.states.get(key) ?? initial()
  }
  async inspect(key) {
    await Promise.all([this.index.refresh(), this.load(key)])
    const state = this.state(key)
    return { root: this.index.root, state, ...this.index.search(state.query) }
  }
  apply(key, input, allowSave = false, signal) {
    const work = (this.queues.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.change(key, input, allowSave, signal))
    this.queues.set(key, work)
    const cleanup = () => {
      if (this.queues.get(key) === work) this.queues.delete(key)
    }
    work.then(cleanup, cleanup)
    return work
  }
  async change(key, input, allowSave, signal) {
    await Promise.all([this.index.refresh(), this.load(key)])
    signal?.throwIfAborted()
    const s = this.state(key),
      next = { ...s }
    if (input.expected !== undefined && input.expected !== s.revision)
      throw new Error('工作区已变化，请检查最新内容后重试')
    const action = input.action
    if (action === 'search') {
      next.query = text(input.query, 300, '检索词', true)
      next.page = 'papers'
    } else if (action === 'read') {
      this.index.lookup(input.id)
      next.opened = input.id
      next.page = 'reader'
      next.evidence = null
    } else if (action === 'select' || action === 'compare') {
      const ids = input.ids ?? s.selected
      if (
        !Array.isArray(ids) ||
        ids.length > 4 ||
        ids.some((id) => typeof id !== 'string') ||
        new Set(ids).size !== ids.length
      )
        throw new Error('一次可选最多四份不同笔记')
      const rows = ids.map((id) => this.index.lookup(id))
      if (action === 'compare' && new Set(rows.map((r) => r.group)).size < 2)
        throw new Error('请先选择至少两篇不同论文')
      next.selected = [...ids]
      if (action === 'compare') next.page = 'compare'
    } else if (action === 'evidence') {
      const query = text(input.query, 200, '原文检索词')
      const id = input.id ?? s.opened
      next.evidence = { id, query, ...(await this.index.evidence(id, query, signal)) }
      next.opened = id
      next.page = 'reader'
    } else if (action === 'draft') {
      if (s.draft) throw new Error('已有待审草稿，请先在「笔记审阅」中完成它，或更新现有草稿')
      const ids = input.ids ?? s.selected
      if (!Array.isArray(ids) || !ids.length || ids.length > 4) throw new Error('草稿需关联一至四份阅读笔记')
      const rows = ids.map((id) => this.index.lookup(id))
      const title = text(input.title, 180, '标题'),
        body = text(input.body, 40000, '正文')
      next.draft = {
        id: randomUUID(),
        title,
        body,
        ids: [...ids],
        paperIds: [...new Set(rows.map((r) => r.paperId).filter(Boolean))],
        sources: rows.map((r) => r.source),
      }
      next.page = 'draft'
    } else if (action === 'revise') {
      if (!s.saved) throw new Error('当前会话尚无已保存的比较笔记')
      if (s.draft && (!allowSave || !s.draft.base || input.draftId !== s.draft.id))
        throw new Error('请先完成当前草稿')
      const base = await this.read(this.index.root, s.saved.noteId)
      next.draft = {
        id: randomUUID(),
        base,
        title: text(input.title ?? base.title, 180, '标题'),
        body: text(input.body ?? base.body, 40000, '正文'),
        ids: s.saved.ids ?? [],
        sources: s.saved.sources ?? [],
        paperIds: [],
      }
      next.page = 'draft'
    } else if (action === 'edit-draft') {
      if (!s.draft || s.draft.id !== input.draftId) throw new Error('草稿已变化')
      next.draft = {
        ...s.draft,
        id: randomUUID(),
        title: text(input.title, 180, '标题'),
        body: text(input.body, 40000, '正文'),
      }
    } else if (action === 'save') {
      if (!allowSave || !s.draft || input.draftId !== s.draft.id)
        throw new Error('请在界面检查当前草稿并确认保存')
      next.saved = {
        ...(await this.persist(this.index.root, s.draft)),
        title: s.draft.title,
        ids: s.draft.ids,
        sources: s.draft.sources,
      }
      next.draft = null
      next.page = 'draft'
    } else if (action === 'discard-draft') {
      if (!allowSave || !s.draft || s.draft.id !== input.draftId) throw new Error('只能在界面放弃当前草稿')
      next.draft = null
      next.page = s.saved ? 'draft' : 'papers'
    } else if (action === 'queue') next.page = 'queue'
    else if (action === 'browse') next.page = 'papers'
    else if (action === 'review' && (s.draft || s.saved)) next.page = 'draft'
    else throw new Error('未知的工作区操作')
    next.revision++
    await this.commit(key, next)
    return next
  }
  context(key) {
    const s = this.state(key),
      row = (id) => {
        const r = this.index.byId.get(id)
        return r ? { id, paper_id: r.paperId, title: r.title, source: r.source } : null
      }
    return {
      page: s.page,
      query: s.query,
      selected: s.selected.map(row),
      opened: s.opened ? row(s.opened) : null,
      results: this.index
        .search(s.query)
        .items.slice(0, 8)
        .map((r) => ({ id: r.id, title: r.title })),
      evidence: s.evidence?.items.map((x) => ({
        chunk_id: x.chunk_id,
        paper_id: x.paper_id,
        page_start: x.page_start,
        page_end: x.page_end,
        source: x.source,
        line: x.line,
      })),
      draft: s.draft ? { id: s.draft.id, title: s.draft.title } : null,
      savedNote: s.saved ? { id: s.saved.noteId, revision: s.saved.revision, title: s.saved.title } : null,
    }
  }
}
