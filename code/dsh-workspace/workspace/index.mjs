import { join } from 'node:path'

export const name = 'library-research-workspace'
export const inject = [
  'connection',
  'libraryPapers',
  'sessions',
  'workingDirectory',
  'tools',
  'systemPrompt',
  'attachments',
  'sessionQuery',
  'agents',
]
const string = { type: 'string' }

export function apply(ctx) {
  const papers = ctx.libraryPapers
  const viewsDir = join(process.env.DSH_HOME || join(papers.root, 'data/runtime/dsh-library'), 'library-views')

  const belongs = (session) => session && ctx.workingDirectory.get(session) === papers.root
  const scope = (id) => {
    if (typeof id === 'string' && /^browse-[a-f0-9-]{36}$/.test(id)) return id
    if (typeof id === 'string' && belongs(ctx.sessions.get(id))) return id
    if (typeof id === 'string' && /^library-[a-z0-9._-]+$/i.test(id)) return id
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    if (typeof id === 'string' && hub && (hub.liveSessions?.has(id) || id.includes(':'))) {
      return id
    }
    throw new Error('请连接 Library 工作目录中的会话')
  }

  // Intercept `ctx.connection.fetch.register` when lazy feature modules mount so
  // outer routes registered at startup seamlessly delegate to the real handlers.
  const routeHandlers = new Map()
  const fetchProxy = {
    register(spec) {
      routeHandlers.set(spec.path, spec.fetch)
      return () => {
        if (routeHandlers.get(spec.path) === spec.fetch) routeHandlers.delete(spec.path)
      }
    },
  }
  const connectionProxy = new Proxy(ctx.connection, {
    get(target, prop) {
      if (prop === 'fetch') return fetchProxy
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  const proxyCtx = new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'connection') return connectionProxy
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  // Shared lazy Workspace state (`./state.mjs`)
  let workInstance = null
  let workPromise = null
  async function ensureWork() {
    if (workInstance) return workInstance
    if (!workPromise) {
      workPromise = import('./state.mjs').then(({ Workspace }) => {
        workInstance = new Workspace(papers, undefined, viewsDir)
        return workInstance
      })
    }
    return workPromise
  }

  // Lazy feature initializers (each mounts once on first HTTP route hit or agent start)
  const mounted = new Map()
  function once(key, fn) {
    let p = mounted.get(key)
    if (!p) {
      p = Promise.resolve()
        .then(fn)
        .catch((err) => {
          mounted.delete(key)
          throw err
        })
      mounted.set(key, p)
    }
    return p
  }

  const ensurePrompts = () =>
    once('prompts', async () => {
      const { PromptRegistry, registerPrompts } = await import('./prompts.mjs')
      const prompts = new PromptRegistry(papers.root)
      await prompts.loadOverrides().catch(() => {})
      registerPrompts(proxyCtx, prompts, scope)
      return prompts
    })

  const ensureEmbodied = () =>
    once('journal', async () => {
      const [prompts, { registerJournal }] = await Promise.all([ensurePrompts(), import('./journal-host.mjs')])
      return registerJournal(proxyCtx, papers, belongs, scope, { prompts })
    })

  const ensureNotes = () =>
    once('notes', async () => {
      const [prompts, { registerJournal }] = await Promise.all([ensurePrompts(), import('./journal-host.mjs')])
      return registerJournal(proxyCtx, papers, belongs, scope, {
        folder: '普通笔记',
        label: '普通笔记',
        apiPath: '/api/library.notes',
        assetPath: '/api/library.notes-asset',
        sessionPrefix: 'library-notes-',
        contextName: 'library:notes',
        contextOrder: 128,
        toolName: 'library_notes',
        chatPromptId: 'notes.chat',
        metaPromptId: 'journal.metadata',
        prompts,
      })
    })

  const ensureClip = () =>
    once('clip', async () => {
      const [prompts, journal, notes, { registerClip }] = await Promise.all([
        ensurePrompts(),
        ensureEmbodied(),
        ensureNotes(),
        import('./clip.mjs'),
      ])
      return registerClip(proxyCtx, papers, belongs, scope, {
        prompts,
        journals: { journal, notes },
      })
    })

  const ensureClipperControl = () =>
    once('clipperControl', async () => {
      const { registerClipperControl } = await import('./clipper-control.mjs')
      return registerClipperControl(proxyCtx, papers)
    })

  const ensureMeeting = () =>
    once('meeting', async () => {
      const [prompts, journal, notes, { registerMeeting }] = await Promise.all([
        ensurePrompts(),
        ensureEmbodied(),
        ensureNotes(),
        import('./meeting.mjs'),
      ])
      return registerMeeting(proxyCtx, papers, belongs, scope, {
        prompts,
        journals: { journal, notes },
      })
    })

  const ensurePersonal = () =>
    once('personal', async () => {
      const [prompts, { registerPersonal }] = await Promise.all([ensurePrompts(), import('./personal.mjs')])
      return registerPersonal(proxyCtx, papers, belongs, scope, { prompts })
    })

  const ensureNews = () =>
    once('news', async () => {
      const [prompts, { registerNews }] = await Promise.all([ensurePrompts(), import('./news.mjs')])
      return registerNews(proxyCtx, papers, belongs, scope, prompts)
    })

  const ensureResearch = () =>
    once('research', async () => {
      const [prompts, { registerResearch }] = await Promise.all([ensurePrompts(), import('./research.mjs')])
      return registerResearch(proxyCtx, papers, belongs, scope, prompts)
    })

  const ensureSurvey = () =>
    once('survey', async () => {
      const [prompts, work, embodied, notes, { registerSurvey }] = await Promise.all([
        ensurePrompts(),
        ensureResearch(),
        ensureEmbodied(),
        ensureNotes(),
        import('./survey.mjs'),
      ])
      return registerSurvey(proxyCtx, papers, belongs, scope, prompts, {
        work,
        journals: { journal: embodied.journal, notes: notes.journal },
      })
    })

  const ensureQueue = () =>
    once('queue', async () => {
      const [prompts, mod] = await Promise.all([ensurePrompts(), import('./queue.mjs')])
      mod.registerQueue(proxyCtx, papers, belongs, prompts)
      return mod
    })

  const ensureAllFeatures = () =>
    Promise.all([
      ensurePrompts(),
      ensureEmbodied(),
      ensureNotes(),
      ensureClip(),
      ensureMeeting(),
      ensurePersonal(),
      ensureNews(),
      ensureResearch(),
      ensureSurvey(),
      ensureQueue(),
    ])

  // Register cross-runtime WorkspaceAdapters lazily with AgentHub so Codex /
  // Antigravity / DSH sessions inside Library or Personal Manager always receive
  // context & actions without forcing eager boot imports of prompts/personal.
  ctx.inject?.(['agentHub'], (hubCtx) => {
    const disposeLibrary = hubCtx.agentHub.registerWorkspaceAdapter('library', {
      actions: ['catalog', 'paper_preview'],
      async getContext({ module, entityId, entityTitle }) {
        const promptMap = {
          paper: 'paper.session',
          journal: 'notes.chat',
          notes: 'notes.chat',
          clip: 'clip.chat',
          meeting: 'meeting.minutes',
          news: 'news.chat',
          survey: 'survey.chat',
          add: 'queue.add',
          organize: 'queue.organize',
        }
        const promptId = promptMap[module]
        let promptGuide = ''
        if (promptId) {
          const prompts = await ensurePrompts()
          promptGuide = prompts.getTextSyncFallback?.(promptId) || ''
        }
        const summaryLines = [`Library 根目录：${papers.root}`]
        if (module === 'journal') summaryLines.push('当前文档类别：具身学习日志；当前笔记工具：library_journal')
        else if (module === 'notes') summaryLines.push('当前文档类别：普通笔记；当前笔记工具：library_notes')
        if (module) summaryLines.push(`当前模块：${module}`)
        if (entityTitle || entityId) summaryLines.push(`当前对象：${entityTitle || entityId}`)
        return { promptGuide, summaryText: summaryLines.join('\n') }
      },
      async executeAction({ action, args = {} }) {
        if (action === 'catalog') {
          await papers.refresh()
          return papers.catalog(args.query || '')
        }
        if (action === 'paper_preview' && args.paperId) {
          return papers.preview(args.paperId)
        }
        throw new Error(`未知 Library 动作: ${String(action)}`)
      },
    })

    // Lazy shim for Personal Manager adapter; once `personal.mjs` mounts, its
    // own `registerWorkspaceAdapter('personal', ...)` replaces this shim directly.
    const lazyPersonalGetContext = async (params) => {
      if (params?.module === 'personal-general') return null
      await ensurePersonal()
      const real = hubCtx.agentHub.workspaceAdapters?.get('personal')
      if (real?.getContext && real.getContext !== lazyPersonalGetContext) {
        return real.getContext(params)
      }
      return null
    }
    const lazyPersonalExecute = async (params) => {
      await ensurePersonal()
      const real = hubCtx.agentHub.workspaceAdapters?.get('personal')
      if (real?.executeAction && real.executeAction !== lazyPersonalExecute) {
        return real.executeAction(params)
      }
      throw new Error(`未知个人管家动作: ${String(params?.action)}`)
    }
    const disposePersonal = hubCtx.agentHub.registerWorkspaceAdapter('personal', {
      actions: ['snapshot', 'search', 'capture', 'propose'],
      getContext: lazyPersonalGetContext,
      executeAction: lazyPersonalExecute,
    })

    hubCtx.effect?.(() => () => {
      disposeLibrary()
      disposePersonal()
    })
  })

  // Register lightweight HTTP route delegates at startup; each loads its feature on first hit.
  function registerLazyRoute(path, methods, ensureFn, requestBody = 'buffered') {
    ctx.connection.fetch.register({
      path,
      methods,
      requestBody,
      async fetch(request) {
        await ensureFn()
        const handler = routeHandlers.get(path)
        if (!handler) {
          return Response.json({ error: `Route handler unavailable: ${path}` }, { status: 500 })
        }
        return handler(request)
      },
    })
  }

  registerLazyRoute('/api/library.prompts', ['POST'], ensurePrompts)
  registerLazyRoute('/api/library.journal', ['POST'], ensureEmbodied)
  registerLazyRoute('/api/library.journal-asset', ['GET'], ensureEmbodied)
  registerLazyRoute('/api/library.notes', ['POST'], ensureNotes)
  registerLazyRoute('/api/library.notes-asset', ['GET'], ensureNotes)
  registerLazyRoute('/api/library.clip', ['POST'], ensureClip)
  registerLazyRoute('/api/library.clipper', ['POST'], ensureClipperControl)
  registerLazyRoute('/api/library.meeting', ['POST'], ensureMeeting)
  registerLazyRoute('/api/library.meeting-upload', ['POST'], ensureMeeting)
  registerLazyRoute('/api/library.meeting-asset', ['GET'], ensureMeeting)
  registerLazyRoute('/api/library.personal', ['POST'], ensurePersonal)
  registerLazyRoute('/api/library.news', ['POST'], ensureNews)
  registerLazyRoute('/api/library.research', ['POST'], ensureResearch)
  registerLazyRoute('/api/library.paper-asset', ['GET'], ensureResearch)
  registerLazyRoute('/api/library.paper-pdf-upload', ['POST'], ensureResearch, 'streaming')
  registerLazyRoute('/api/library.pdfjs-asset', ['GET'], ensureResearch)
  registerLazyRoute('/api/library.catalog-search', ['POST'], ensureResearch)
  registerLazyRoute('/api/library.survey', ['POST'], ensureSurvey)
  registerLazyRoute('/api/library.queue-file', ['GET'], ensureQueue)

  // Ensure all workspace tools & systemPrompt contexts are registered before any
  // native DSH Agent in this Library workspace builds its tool catalog or prompt.
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', async ({ agent }) => {
      if (belongs(agent?.session)) {
        await ensureAllFeatures()
      }
    })
  }

  ctx.connection.fetch.register({
    path: '/api/library.workspace',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        const key = scope(q.session)
        if (q.op === 'queue' || q.op === 'markRead' || q.op === 'queueNote') {
          let result
          if (q.op === 'queueNote') {
            const work = await ensureWork()
            result = await work.read(papers.root, q.id)
          } else {
            const { queueCommand } = await ensureQueue()
            result = await queueCommand(
              papers.root,
              q.op === 'queue' ? { op: 'list' } : { op: 'mark', id: q.id, done: q.done },
            )
          }
          return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
        }
        const work = await ensureWork()
        await Promise.all([papers.refresh(), work.load(key)])
        let result
        if (q.op === 'attach') {
          if (!key.startsWith('browse-')) throw new Error('仅临时浏览视图可以连接会话')
          const target = scope(q.target)
          if (target.startsWith('browse-')) throw new Error('请选择 Library 会话')
          await work.load(target)
          if (!work.states.has(target)) await work.commit(target, { ...work.state(key) })
          result = { connected: true }
        } else if (q.op === 'view')
          result =
            q.revision === work.state(key).revision && q.generation === papers.generation
              ? { unchanged: true }
              : await work.inspect(key)
        else if (q.op === 'detail') result = await papers.detail(q.id)
        else if (q.op === 'savedNote' && work.state(key).saved)
          result = await work.read(papers.root, work.state(key).saved.noteId)
        else if (q.op === 'matrix') result = papers.compare(work.state(key).selected)
        else if (q.op === 'act') result = await work.apply(key, q, true, request.signal)
        else throw new Error('未知操作')
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
      } catch (e) {
        return Response.json({ error: e.message }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
      }
    },
  })

  ctx.systemPrompt.context({
    name: 'library:workspace',
    order: 126,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const session = agent?.session
      if (
        !workInstance ||
        !belongs(session) ||
        session.id.startsWith('library-general-') ||
        session.id.startsWith('library-mail-') ||
        session.id.startsWith('library-personal-') ||
        !workInstance.states.has(session.id)
      )
        return ''
      return (
        '当前工作台状态（选区仅作上下文）。使用 library_workspace 查询、阅读、比较或提交草稿。\n' +
        JSON.stringify(workInstance.context(session.id))
      )
    },
  })

  ctx.tools.register({
    name: 'library_workspace',
    description:
      'Operate the Library research workspace in the current Library session. context lists note IDs. search, read, compare, evidence and draft update the visible GUI. read returns the selected note body (offset in characters, use subsequent calls for long notes). draft proposes a new research note for human review. edit-draft modifies the pending proposal using draftId from context. revise proposes a revision of this session’s last saved note. Supply its full revised title/body, or omit the fields to open that note for editing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['context', 'search', 'read', 'compare', 'evidence', 'draft', 'revise', 'edit-draft'],
        },
        query: string,
        id: string,
        ids: { type: 'array', items: string, maxItems: 4 },
        draftId: string,
        title: string,
        body: string,
        offset: { type: 'integer', minimum: 0 },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      if (!belongs(exec.agent?.session)) throw new Error('此工具仅供 Library 工作目录中的会话使用')
      const key = exec.agent.session.id
      const work = await ensureWork()
      await Promise.all([papers.refresh(), work.load(key)])
      if (
        !['context', 'search', 'read', 'compare', 'evidence', 'draft', 'revise', 'edit-draft'].includes(
          args.action,
        )
      )
        throw new Error('不支持此操作')
      if (args.action === 'context') return JSON.stringify(work.context(key))
      const state = await work.apply(key, args, false, exec.signal)
      let result
      if (args.action === 'read') {
        const note = await papers.detail(state.opened),
          offset = args.offset ?? 0
        result = {
          id: note.id,
          paper_id: note.paperId,
          source: note.source,
          offset,
          total: note.markdown.length,
          text: note.markdown.slice(offset, offset + 10000),
        }
      } else if (args.action === 'compare') result = papers.compare(state.selected)
      else if (args.action === 'evidence') result = state.evidence
      else result = work.context(key)
      return JSON.stringify(result)
    },
  })
}
