import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Journal } from './journal.mjs'
import { readNote } from './notes.mjs'
import { validateExcerpts, excerptLimit } from './journal-excerpts.mjs'

export function registerJournal(ctx, papers, belongs, scope) {
  const journal = new Journal(papers.root),
    sessions = new Map()
  function state(id) {
    if (!/^library-journal-[a-f0-9-]{36}$/.test(id)) throw Error('日志会话无效')
    if (!sessions.has(id)) sessions.set(id, { id: '', selection: '', excerpts: [], contextVersion: 0, proposal: null })
    return sessions.get(id)
  }
  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
  ctx.connection.fetch.register({
    path: '/api/library.journal',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        scope(q.session)
        if (q.op === 'paperLinks') {
          if (!q.paper) return json([])
          const catalog = await journal.catalog()
          const items = [...catalog.entries.values()].filter((entry) =>
            entry.refs.some((ref) => {
              const target = journal.resolveRef(entry.id, ref, catalog)
              return target?.kind === 'web' && target.paper === q.paper
            }),
          )
          return json(items.map(({ id, title }) => ({ id, title })))
        }
        const s = state(q.chat)
        if (q.op === 'view') {
          const catalog = await journal.catalog(),
            rows = journal.list(catalog, q.query)
          const id = q.id || journal.list(catalog).find((r) => r.group === '每日日志')?.id || journal.today()
          const doc = journal.detail(catalog, id)
          const topics = journal.list(catalog).filter((r) => r.group === '专题笔记')
          return json({ rows, topics, doc, today: journal.today(), root: papers.root, proposal: s.proposal })
        }
        if (q.op === 'context') {
          const id = String(q.id || '').slice(0, 1024)
          const selection = String(q.selection || '').slice(0, excerptLimit)
          const excerpts = q.excerpts === undefined ? [] : q.excerpts
          validateExcerpts(excerpts)
          if (q.version !== undefined) {
            if (!Number.isSafeInteger(q.version) || q.version <= 0) throw Error('日志上下文版本无效')
            if (q.version < s.contextVersion) return json({ ok: true, superseded: true })
            s.contextVersion = q.version
          }
          s.id = id
          s.selection = selection
          s.excerpts = excerpts.map(({ id, text }) => ({ id, text }))
          return json({ ok: true })
        }
        if (q.op === 'save') {
          if (q.proposalId && s.proposal && s.proposal.key !== q.proposalId) throw Error('助手草稿已变化')
          const result = await journal.save(q.id, q.revision, q.body)
          if (q.proposalId && s.proposal?.key === q.proposalId) s.proposal = null
          return json(result)
        }
        if (q.op === 'note') {
          if (!/^note-[\w-]+$/.test(q.id)) throw Error('笔记编号无效')
          return json(await readNote(papers.root, q.id))
        }
        if (q.op === 'dismiss') {
          if (q.proposalId === s.proposal?.key) s.proposal = null
          return json({ ok: true })
        }
        throw Error('未知日志操作')
      } catch (e) {
        return json({ error: e.message }, 400)
      }
    },
  })
  ctx.connection.fetch.register({
    path: '/api/library.journal-asset',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = new URL(request.url).searchParams
        scope(q.get('session'))
        const id = q.get('id'),
          { bytes, type } = await journal.asset(id)
        const inline = type.startsWith('image/') || type === 'application/pdf' || type.startsWith('text/')
        return new Response(bytes, {
          headers: {
            'Content-Type': type,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Content-Disposition':
              (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(basename(id)),
          },
        })
      } catch (e) {
        return json({ error: e.message }, 404)
      }
    },
  })
  ctx.systemPrompt.context({
    name: 'library:journal',
    order: 127,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const s = belongs(agent?.session) && sessions.get(agent.session.id)
      if (!s?.id) return ''
      return (
        '用户正在阅读具身学习日志。id 是当前文档，selection 是当前临时选区，excerpts 是用户手动追加的片段，每段附有自己的来源文档。将引用作为讨论材料。用 library_journal 检索或阅读。整理内容时用 propose 提交追加草稿，在界面由用户确认。保留来源，区分实验观察和待验证判断。\n' +
        JSON.stringify({ id: s.id, selection: s.selection, excerpts: s.excerpts })
      )
    },
  })
  ctx.tools.register({
    name: 'library_journal',
    description:
      'Search or read journal Markdown. Use propose to append to a document or today after GUI review. Returns bounded excerpts; use offset to continue reading.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['search', 'read', 'propose'] },
        query: { type: 'string' },
        id: { type: 'string' },
        text: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      if (!belongs(agent?.session)) throw Error('请在 Library 会话中使用')
      const catalog = await journal.catalog()
      if (args.action === 'search') return JSON.stringify(journal.list(catalog, args.query).slice(0, 60))
      const s = sessions.get(agent.session.id)
      if (!s?.id && (!args.id || args.action === 'propose')) throw Error('请先在学习日志中打开文档')
      const doc = journal.detail(catalog, args.id === 'today' ? journal.today() : args.id || s.id)
      if (args.action === 'read') {
        const start = args.offset || 0
        return JSON.stringify({
          id: doc.id,
          total: doc.body.length,
          text: doc.body.slice(start, start + 12000),
          backlinks: doc.backlinks,
        })
      }
      if (args.action !== 'propose' || !args.text?.trim() || args.text.length > 120000)
        throw Error('追加草稿内容无效')
      if (s.proposal) throw Error('已有草稿待审阅，请先处理')
      s.proposal = { key: randomUUID(), id: doc.id, revision: doc.revision, text: args.text.trim() }
      return JSON.stringify({ id: doc.id, status: '待界面审阅' })
    },
  })
}
