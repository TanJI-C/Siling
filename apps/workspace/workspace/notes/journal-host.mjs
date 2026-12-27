import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { Journal } from './journal.mjs'
import { JournalMetadataManager } from './journal-metadata.mjs'
import { readNote } from './notes.mjs'
import { validateExcerpts, excerptLimit } from './journal-excerpts.mjs'
import { getDefaultPromptText } from '../library/prompts.mjs'

const execFileAsync = promisify(execFile)

export async function openPathInFileManager(
  target,
  { platform = process.platform, execFileImpl = execFileAsync } = {},
) {
  const { targetPath, dirPath, kind } = target || {}
  if (!targetPath || !dirPath) throw Error('缺少目标路径')
  if (platform === 'darwin') {
    const args = kind === 'file' ? ['-R', targetPath] : [targetPath]
    await execFileImpl('/usr/bin/open', args, { timeout: 5000 })
    return { ok: true, path: targetPath, dir: dirPath, kind }
  }
  if (platform === 'linux') {
    await execFileImpl('xdg-open', [dirPath], { timeout: 5000 })
    return { ok: true, path: targetPath, dir: dirPath, kind }
  }
  if (platform === 'win32') {
    const args = kind === 'file' ? ['/select,', targetPath] : [targetPath]
    await execFileImpl('explorer.exe', args, { timeout: 5000 })
    return { ok: true, path: targetPath, dir: dirPath, kind }
  }
  throw Error(`当前系统暂不支持打开本地目录（${platform}）`)
}

export function registerJournal(ctx, papers, belongs, scope, options = {}) {
  const prompts = options.prompts || null
  const folder = options.folder || '具身学习日志'
  const label = options.label || folder
  const apiPath = options.apiPath || '/api/siling.journal'
  const assetPath = options.assetPath || '/api/siling.journal-asset'
  const sessionPrefix = options.sessionPrefix || 'siling-journal-'
  const contextName = options.contextName || 'siling:journal'
  const contextOrder = options.contextOrder ?? 127
  const toolName = options.toolName || 'siling_journal'
  const chatPromptId = options.chatPromptId || 'notes.chat'
  const metaPromptId = options.metaPromptId || 'journal.metadata'
  const revealPath =
    typeof options.revealPath === 'function'
      ? options.revealPath
      : (target) =>
          openPathInFileManager(target, {
            platform: options.platform,
            execFileImpl: options.execFileImpl,
          })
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
  const moduleKey = folder === '普通笔记' ? 'notes' : 'journal'
  const lastViewSession = { chat: '', id: '' }
  const notifyHub = (action, entityId = '') => {
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: moduleKey, action, entityId })
  }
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
          lastViewSession.chat = q.chat
          lastViewSession.id = doc.id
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
          lastViewSession.chat = q.chat
          lastViewSession.id = id
          return json({ ok: true })
        }
        if (q.op === 'save') {
          if (q.proposalId && s.proposal && s.proposal.key !== q.proposalId) throw Error('助手草稿已变化')
          const result = await journal.save(q.id, q.revision, q.body)
          if (q.proposalId && s.proposal?.key === q.proposalId) s.proposal = null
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
        if (q.op === 'reveal') {
          if (q.id !== undefined && q.id !== null && typeof q.id !== 'string') throw Error('笔记路径无效')
          const targetId = q.id || ''
          const target = await journal.revealTarget(targetId)
          const opened = await revealPath(target)
          return json({
            ok: true,
            id: targetId,
            path: opened?.path || target.targetPath,
            dir: opened?.dir || target.dirPath,
            kind: opened?.kind || target.kind,
          })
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
  async function executeJournalToolAction(args = {}, { sessionId = '', allowFallbackSession = false } = {}) {
    const catalog = await journal.catalog()
    if (args.action === 'search') {
      let rows = journal.list(catalog, args.query)
      if (args.group) rows = rows.filter((r) => r.group === args.group)
      return rows.slice(0, 60)
    }
    if (args.action === 'create') {
      const group = args.group || '专题笔记'
      const title = String(args.title || '').trim()
      const body = String(args.body ?? args.text ?? '').trim()
      if (!title) throw Error('create 需要提供笔记标题 title')
      if (!body || body.length > 200000) throw Error('笔记正文为空或超出长度限制')
      const created = await journal.create(group, title, body)
      notifyHub(`${moduleKey}.create`, created.id)
      return {
        status: '已创建并放入工作区',
        id: created.id,
        group: created.group,
        title: created.title,
        revision: created.revision,
      }
    }
    const targetChatId =
      args.chatSessionId && sessionRe.test(args.chatSessionId)
        ? args.chatSessionId
        : sessionId && sessions.has(sessionId)
          ? sessionId
          : allowFallbackSession && lastViewSession.chat && sessions.has(lastViewSession.chat)
            ? lastViewSession.chat
            : ''
    const s = targetChatId ? sessions.get(targetChatId) : null
    if (args.action === 'read') {
      const targetId = args.id === 'today' ? journal.today() : args.id || s?.id || (allowFallbackSession ? lastViewSession.id : '')
      if (!targetId) throw Error(`请先在${label}中打开文档或指定 id`)
      const doc = journal.detail(catalog, targetId)
      const start = args.offset || 0
      return {
        id: doc.id,
        title: doc.title,
        group: doc.group,
        metadata: doc.metadata,
        revision: doc.revision,
        bodyRevision: doc.bodyRevision,
        total: doc.body.length,
        offset: start,
        text: doc.body.slice(start, start + 12000),
        backlinks: doc.backlinks,
      }
    }
    if (args.action !== 'propose') throw Error('追加草稿内容无效')
    const proposalText = String(args.text ?? args.body ?? '').trim()
    if (!proposalText || proposalText.length > 120000) throw Error('追加草稿内容无效')
    const docId = args.id === 'today' ? journal.today() : args.id || s?.id || (allowFallbackSession ? lastViewSession.id : '')
    if (!s || (!s.id && !args.id)) throw Error(`请先在${label}中打开文档`)
    const doc = journal.detail(catalog, docId)
    if (s.proposal && !args.replaceProposal) throw Error('已有草稿待审阅，请先处理')
    const rawMode = String(args.mode || 'append').trim().toLowerCase()
    const mode = rawMode === 'edit' || rawMode === 'replace' || rawMode === 'update' ? 'edit' : 'append'
    s.proposal = {
      key: randomUUID(),
      id: doc.id,
      revision: doc.revision,
      mode,
      text: proposalText,
    }
    notifyHub(`${moduleKey}.propose`, doc.id)
    return { id: doc.id, mode, proposalId: s.proposal.key, status: '待界面审阅' }
  }

  async function getBridgeContext({ entityId = '', sessionId = '', extra = {} } = {}) {
    const guide = prompts ? prompts.getTextSyncFallback(chatPromptId) : getDefaultPromptText(chatPromptId)
    const compact = Boolean(extra?.promptCompact)
    const chatId =
      (extra?.chatSessionId && sessionRe.test(extra.chatSessionId) ? extra.chatSessionId : '') ||
      (sessionId && sessions.has(sessionId) ? sessionId : '') ||
      lastViewSession.chat
    const s = chatId ? sessions.get(chatId) : null
    const catalog = await journal.catalog()
    const docId = entityId || s?.id || lastViewSession.id || ''
    const doc = docId ? journal.detail(catalog, docId) : null
    const bodyCap = compact ? 1200 : 4000
    const recentDocs =
      compact && doc
        ? []
        : journal
            .list(catalog)
            .slice(0, compact ? 8 : 15)
            .map((r) => ({ id: r.id, group: r.group, title: r.title }))
    const selection = extra?.selection ?? s?.selection ?? ''
    const excerpts = extra?.hasTopLevelExcerpts
      ? []
      : Array.isArray(extra?.excerpts)
        ? extra.excerpts
        : s?.excerpts || []
    const payload = {
      space: label,
      module: moduleKey,
      ...(chatId && !compact ? { chatSessionId: chatId } : {}),
      ...(doc
        ? {
            activeDoc: {
              id: doc.id,
              group: doc.group,
              title: doc.title,
              ...(doc.exists === false ? { exists: false } : {}),
              ...(!compact && doc.metadata ? { metadata: doc.metadata } : {}),
              ...(Array.isArray(doc.headings) && doc.headings.length
                ? { headings: doc.headings.slice(0, compact ? 12 : 20) }
                : {}),
              bodyLength: doc.body.length,
              bodyPreview: doc.body.slice(0, bodyCap),
              ...(doc.body.length > bodyCap
                ? { bodyTruncated: true, fullReadHint: `调用 ${moduleKey}.read 读取全文` }
                : {}),
            },
          }
        : { activeDoc: null }),
      ...(selection ? { selection } : {}),
      ...(excerpts.length ? { excerpts } : {}),
      ...(s?.proposal
        ? { pendingProposal: { id: s.proposal.id, mode: s.proposal.mode || 'append', key: s.proposal.key } }
        : {}),
      ...(recentDocs.length ? { recentDocs } : {}),
    }
    return {
      promptGuide: `当前文档类别：${label}；当前工作区模块：${moduleKey}。\n${guide}`,
      summaryText: JSON.stringify(payload),
      bridgeSessionId: chatId || sessionId || '',
    }
  }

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
      `Search, read, create, or propose edits for ${label} Markdown documents. Use search/read (with offset for pagination) to inspect existing notes; use create to create a brand-new Markdown note directly in 每日日志/专题笔记/外部资料 (never overwrites existing files); use propose (mode: "append" or "edit") to submit an append or full-document revision draft for GUI Diff review.`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['search', 'read', 'propose', 'create'] },
        query: { type: 'string' },
        group: { type: 'string', enum: ['每日日志', '专题笔记', '外部资料'] },
        id: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        text: { type: 'string' },
        mode: { type: 'string', enum: ['append', 'edit', 'replace'] },
        replaceProposal: { type: 'boolean' },
        offset: { type: 'integer', minimum: 0 },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      if (!belongs(agent?.session)) throw Error('请在 Library 会话中使用')
      const res = await executeJournalToolAction(args, { sessionId: agent.session.id, allowFallbackSession: false })
      return JSON.stringify(res)
    },
  })
  return { journal, metaManager, executeAction: executeJournalToolAction, getBridgeContext }
}
