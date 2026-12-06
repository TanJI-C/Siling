import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Journal } from './journal.mjs'
import { JournalMetadataManager } from './journal-metadata.mjs'
import { readNote } from './notes.mjs'
import { validateExcerpts, excerptLimit } from './journal-excerpts.mjs'
import { getDefaultPromptText } from './prompts.mjs'

export function registerJournal(ctx, papers, belongs, scope, options = {}) {
  const prompts = options.prompts || null
  const folder = options.folder || '具身学习日志'
  const label = options.label || folder
  const apiPath = options.apiPath || '/api/library.journal'
  const assetPath = options.assetPath || '/api/library.journal-asset'
  const sessionPrefix = options.sessionPrefix || 'library-journal-'
  const contextName = options.contextName || 'library:journal'
  const contextOrder = options.contextOrder ?? 127
  const toolName = options.toolName || 'library_journal'
  const chatPromptId = options.chatPromptId || 'notes.chat'
  const metaPromptId = options.metaPromptId || 'journal.metadata'
  const escapedPrefix = sessionPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const sessionRe = new RegExp(`^${escapedPrefix}[a-f0-9-]{36}$`)
  const journal = new Journal(papers.root, { folder, label, groups: options.groups }),
    metaManager = new JournalMetadataManager(journal, ctx, {
      root: papers.root,
      prompts,
      promptId: metaPromptId,
      ...(options.meta || {}),
    }),
    sessions = new Map()
  ctx.effect?.(() => () => metaManager.dispose())
  function state(id) {
    if (!sessionRe.test(id)) throw Error('日志会话无效')
    if (!sessions.has(id)) sessions.set(id, { id: '', selection: '', excerpts: [], contextVersion: 0, proposal: null })
    return sessions.get(id)
  }
  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
  ctx.connection.fetch.register({
    path: apiPath,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        scope(q.session)
        if (q.op === 'paperLinks') {
          if (!q.paper) return json([])
          const catalog = await journal.catalog().catch(() => null)
          if (!catalog) return json([])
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
            allRows = journal.list(catalog),
            rows = q.query ? journal.list(catalog, q.query) : allRows
          const id =
            q.id ||
            allRows.find((r) => r.group === '每日日志')?.id ||
            allRows[0]?.id ||
            journal.today()
          const doc = journal.detail(catalog, id)
          const topics = allRows.filter((r) => r.group === '专题笔记')
          return json({
            rows,
            topics,
            doc,
            today: journal.today(),
            root: papers.root,
            proposal: s.proposal,
            metaJob: metaManager.job(doc.id),
            metaBatch: metaManager.batchStatus(),
            metaStats: journal.stats(catalog),
          })
        }
        if (q.op === 'create') {
          const initialBody = typeof q.body === 'string' ? q.body : ''
          const result = await journal.create(q.group, q.title, initialBody)
          if (initialBody.trim().length >= metaManager.minAutoChars) {
            metaManager.scheduleAuto(result.id, q.chat, result.bodyRevision)
          }
          return json({ ...result, metaJob: metaManager.job(result.id) })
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
          if (q.body.trim().length >= metaManager.minAutoChars) {
            metaManager.scheduleAuto(result.id, q.chat, result.bodyRevision)
          }
          return json({ ...result, metaJob: metaManager.job(result.id) })
        }
        if (q.op === 'rename') {
          metaManager.cancelDoc(q.id)
          const result = await journal.rename(q.id, q.revision, q.title)
          if (result.id !== result.oldId) {
            metaManager.renamed(result.oldId, result.id)
            for (const session of sessions.values()) {
              if (session.id === result.oldId) session.id = result.id
              session.excerpts = session.excerpts.map((item) =>
                item.id === result.oldId ? { ...item, id: result.id } : item,
              )
              if (session.proposal?.id === result.oldId)
                session.proposal = { ...session.proposal, id: result.id }
            }
            metaManager.scheduleAuto(result.id, q.chat, result.bodyRevision)
          }
          return json({ ...result, metaJob: metaManager.job(result.id) })
        }
        if (q.op === 'saveMeta') {
          if (!q.metadata || typeof q.metadata !== 'object' || Array.isArray(q.metadata))
            throw Error('元信息格式无效')
          metaManager.cancelDoc(q.id)
          const result = await journal.saveMetadata(q.id, q.metadata, { generator: 'manual' })
          metaManager.jobs.set(q.id, {
            status: 'ready',
            mode: 'manual',
            error: '',
            warning: '',
            fallback: false,
            updatedAt: new Date().toISOString(),
          })
          return json({ ...result, metaJob: metaManager.job(q.id) })
        }
        if (q.op === 'generateMeta') {
          const result = await metaManager.generateOne(q.id, {
            chat: q.chat,
            mode: 'manual',
            force: q.force !== false,
            allowFallback: q.allowFallback !== false,
            signal: request.signal,
          })
          return json({ ...result, metaJob: metaManager.job(q.id) })
        }
        if (q.op === 'cancelMeta') {
          if (!q.id || typeof q.id !== 'string') throw Error('缺少笔记编号')
          const canceled = metaManager.cancelDoc(q.id, { markCanceled: true })
          return json({ id: q.id, canceled, metaJob: metaManager.job(q.id) })
        }
        if (q.op === 'batchMeta') {
          const metaBatch = await metaManager.startBatch({
            chat: q.chat,
            mode: q.mode || 'missing-or-stale',
          })
          return json({ metaBatch })
        }
        if (q.op === 'delete') {
          const result = await journal.remove(q.id, q.revision)
          metaManager.removed(q.id)
          for (const session of sessions.values()) {
            if (session.id === q.id) {
              session.id = ''
              session.selection = ''
            }
            session.excerpts = session.excerpts.filter((item) => item.id !== q.id)
            if (session.proposal?.id === q.id) session.proposal = null
          }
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
    path: assetPath,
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
    name: contextName,
    order: contextOrder,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const s = belongs(agent?.session) && sessions.get(agent.session.id)
      if (!s?.id) return ''
      const guide = prompts ? prompts.getTextSyncFallback(chatPromptId) : getDefaultPromptText(chatPromptId)
      return (
        `当前文档类别：${label}；当前笔记工具：${toolName}。\n` +
        guide +
        '\n' +
        JSON.stringify({ id: s.id, selection: s.selection, excerpts: s.excerpts })
      )
    },
  })
  ctx.tools.register({
    name: toolName,
    description:
      `Search or read ${label} Markdown and retrieval metadata; use offset for pagination. propose submits an append to a document or today for GUI review.`,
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
      if (!s?.id && (!args.id || args.action === 'propose')) throw Error(`请先在${label}中打开文档`)
      const doc = journal.detail(catalog, args.id === 'today' ? journal.today() : args.id || s.id)
      if (args.action === 'read') {
        const start = args.offset || 0
        return JSON.stringify({
          id: doc.id,
          title: doc.title,
          metadata: doc.metadata,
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
  return { journal, metaManager }
}
