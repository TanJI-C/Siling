import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StorageHost } from './personal/storage-host.mjs'
import { registerPwaAssets } from './shell/pwa-host.mjs'
import { registerWorkspaceUpdate } from './shell/workspace-update-host.mjs'

const chunksDir = fileURLToPath(new URL('./dist/chunks', import.meta.url))
const SAFE_CHUNK_NAME_RE = /^chunk-[a-z0-9-]+\.[0-9a-f]{12}\.js$/

export const name = 'siling-workspace'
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
  const viewsDir = join(process.env.DSH_HOME || join(papers.root, 'data/runtime/dsh-siling'), 'library-views')
  registerPwaAssets(ctx)
  ctx.connection.fetch.register({
    path: '/api/siling.chunk',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const name = new URL(request.url, 'http://127.0.0.1').searchParams.get('name') || ''
      if (!SAFE_CHUNK_NAME_RE.test(name)) {
        return new Response('Invalid chunk name', { status: 400 })
      }
      try {
        const body = await readFile(join(chunksDir, name), 'utf8')
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=31536000, immutable',
          },
        })
      } catch (err) {
        if (err?.code === 'ENOENT') return new Response('Chunk not found', { status: 404 })
        return new Response('Chunk load error', { status: 500 })
      }
    },
  })
  const storage = new StorageHost(papers.root)
  storage.start(ctx)
  ctx.inject?.(['clientModules'], (webCtx) => registerWorkspaceUpdate(webCtx))

  const belongs = (session) => session && ctx.workingDirectory.get(session) === papers.root
  const scope = (id) => {
    if (typeof id === 'string' && /^browse-[a-f0-9-]{36}$/.test(id)) return id
    if (typeof id === 'string' && belongs(ctx.sessions.get(id))) return id
    if (typeof id === 'string' && /^siling-[a-z0-9._-]+$/i.test(id)) return id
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
      workPromise = import('./shell/state.mjs').then(({ Workspace }) => {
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
      const { PromptRegistry, registerPrompts } = await import('./library/prompts.mjs')
      const prompts = new PromptRegistry(papers.root)
      await prompts.loadOverrides().catch(() => {})
      registerPrompts(proxyCtx, prompts, scope)
      return prompts
    })

  const ensureEmbodied = () =>
    once('journal', async () => {
      const [prompts, { registerJournal }] = await Promise.all([ensurePrompts(), import('./notes/journal-host.mjs')])
      return registerJournal(proxyCtx, papers, belongs, scope, { prompts })
    })

  const ensureNotes = () =>
    once('notes', async () => {
      const [prompts, { registerJournal }] = await Promise.all([ensurePrompts(), import('./notes/journal-host.mjs')])
      return registerJournal(proxyCtx, papers, belongs, scope, {
        folder: '普通笔记',
        label: '普通笔记',
        apiPath: '/api/siling.notes',
        assetPath: '/api/siling.notes-asset',
        sessionPrefix: 'siling-notes-',
        contextName: 'siling:notes',
        contextOrder: 128,
        toolName: 'siling_notes',
        chatPromptId: 'notes.chat',
        metaPromptId: 'journal.metadata',
        prompts,
      })
    })

  const ensureScratchpad = () =>
    once('scratchpad', async () => {
      const [journal, notes, { registerScratchpad }] = await Promise.all([
        ensureEmbodied(),
        ensureNotes(),
        import('./notes/scratchpad.mjs'),
      ])
      const mod = registerScratchpad(proxyCtx, papers, belongs, scope, {
        journals: { journal, notes },
      })
      await mod.store.ensureLoaded().catch(() => {})
      return mod
    })

  const ensureClip = () =>
    once('clip', async () => {
      const [prompts, journal, notes, { registerClip }] = await Promise.all([
        ensurePrompts(),
        ensureEmbodied(),
        ensureNotes(),
        import('./capture/clip.mjs'),
      ])
      const mod = registerClip(proxyCtx, papers, belongs, scope, {
        prompts,
        journals: { journal, notes },
      })
      await mod.store.ensureLoaded().catch(() => {})
      return mod
    })

  const ensureClipperControl = () =>
    once('clipperControl', async () => {
      const { registerClipperControl } = await import('./shell/clipper-control.mjs')
      return registerClipperControl(proxyCtx, papers)
    })

  const ensureMeeting = () =>
    once('meeting', async () => {
      const [prompts, journal, notes, { registerMeeting }] = await Promise.all([
        ensurePrompts(),
        ensureEmbodied(),
        ensureNotes(),
        import('./capture/meeting.mjs'),
      ])
      const mod = registerMeeting(proxyCtx, papers, belongs, scope, {
        prompts,
        journals: { journal, notes },
      })
      await mod.store.ensureLoaded().catch(() => {})
      return mod
    })

  const ensurePersonal = () =>
    once('personal', async () => {
      const [prompts, { registerPersonal }] = await Promise.all([ensurePrompts(), import('./personal/personal.mjs')])
      return registerPersonal(proxyCtx, papers, belongs, scope, { prompts, storage })
    })

  const ensureNews = () =>
    once('news', async () => {
      const [prompts, journal, notes, { registerNews }] = await Promise.all([
        ensurePrompts(),
        ensureEmbodied(),
        ensureNotes(),
        import('./library/news.mjs'),
      ])
      return registerNews(proxyCtx, papers, belongs, scope, prompts, {
        journals: { journal, notes },
      })
    })

  const ensureResearch = () =>
    once('research', async () => {
      const [prompts, { registerResearch }] = await Promise.all([ensurePrompts(), import('./library/research.mjs')])
      return registerResearch(proxyCtx, papers, belongs, scope, prompts)
    })

  const ensureSurvey = () =>
    once('survey', async () => {
      const [prompts, work, embodied, notes, { registerSurvey }] = await Promise.all([
        ensurePrompts(),
        ensureResearch(),
        ensureEmbodied(),
        ensureNotes(),
        import('./library/survey.mjs'),
      ])
      return registerSurvey(proxyCtx, papers, belongs, scope, prompts, {
        work,
        journals: { journal: embodied.journal, notes: notes.journal },
      })
    })

  const ensureQueue = () =>
    once('queue', async () => {
      const [prompts, mod] = await Promise.all([ensurePrompts(), import('./library/queue.mjs')])
      const api = mod.registerQueue(proxyCtx, papers, belongs, prompts)
      return { ...mod, ...(api || {}) }
    })

  const ensureWebUpstream = () =>
    once('webUpstream', async () => {
      const { createWebUpstreamService } = await import('./capture/web-upstream.mjs')
      const hub = ctx.get?.('agentHub') || ctx.agentHub || null
      return createWebUpstreamService({
        papers,
        hub,
        ensureResearch,
        ensureClip,
        ensureNotes,
        ensureEmbodied,
        ensureSurvey,
        ensureQueue,
      })
    })

  const ensureLibraryBridge = () =>
    once('libraryBridge', async () => {
      const { createLibraryWorkspaceAdapter } = await import('./library/library-bridge.mjs')
      const adapter = createLibraryWorkspaceAdapter({
        papers,
        ensurePrompts,
        ensureEmbodied,
        ensureNotes,
        ensureClip,
        ensureMeeting,
        ensureNews,
        ensureResearch,
        ensureSurvey,
        ensureQueue,
      })
      ctx.tools.register({
        name: 'siling_catalog',
        description:
          'Search the modern Library paper catalog (search_papers), inspect any paper card/note (paper_preview), or search/read/create structured notes in the SQLite research-notes database across any Library conversation.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: [
                'search_papers',
                'paper_preview',
                'search_research_notes',
                'read_research_note',
                'create_research_note',
              ],
            },
            query: string,
            id: string,
            paperId: string,
            limit: { type: 'integer', minimum: 1, maximum: 50 },
            offset: { type: 'integer', minimum: 0 },
            title: string,
            body: string,
            noteType: { type: 'string', enum: ['idea', 'discussion', 'knowledge', 'paper', 'synthesis'] },
            topics: { type: 'array', items: string },
            tags: { type: 'array', items: string },
            summary: string,
          },
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(args, { agent }) {
          if (!belongs(agent?.session)) throw new Error('此工具仅供 Library 工作目录中的会话使用')
          const map = {
            search_papers: 'catalog',
            paper_preview: 'paper_preview',
            search_research_notes: 'research_notes.search',
            read_research_note: 'research_notes.read',
            create_research_note: 'research_notes.create',
          }
          const mapped = map[args.action]
          if (!mapped) throw new Error('不支持此操作')
          const res = await adapter.executeAction({ action: mapped, args, sessionId: agent.session.id })
          return JSON.stringify(res)
        },
      })
      return adapter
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
      ensureLibraryBridge(),
    ])

  // Register cross-runtime WorkspaceAdapters lazily with AgentHub so Codex /
  // Antigravity / DSH sessions inside Library or Personal Manager always receive
  // rich live workspace context & native actions without eager boot imports.
  ctx.inject?.(['agentHub'], (hubCtx) => {
    const lazyLibraryGetContext = async (params) => {
      const adapter = await ensureLibraryBridge()
      return adapter.getContext(params)
    }
    const lazyLibraryExecute = async (params) => {
      const adapter = await ensureLibraryBridge()
      return adapter.executeAction(params)
    }
    const disposeLibrary = hubCtx.agentHub.registerWorkspaceAdapter('library', {
      actions: [
        'catalog',
        'paper_preview',
        'clip.context',
        'clip.search_notes',
        'clip.read_note',
        'clip.propose',
        'clip.save_note',
        'clip.manage_basket',
        'clip.auto_bucket',
        'clip.move_items',
        'clip.merge_baskets',
        'notes.search',
        'notes.read',
        'notes.propose',
        'notes.create',
        'journal.search',
        'journal.read',
        'journal.propose',
        'journal.create',
        'meeting.list',
        'meeting.context',
        'meeting.read_transcript',
        'meeting.search_notes',
        'meeting.read_note',
        'meeting.update_meta',
        'meeting.propose',
        'meeting.save_minutes',
        'paper.context',
        'paper.source',
        'paper.note',
        'paper.preview',
        'paper.skill',
        'paper.related',
        'paper.matrix',
        'paper.insight',
        'paper.propose_note',
        'paper.edit_draft',
        'paper.begin',
        'paper.publish',
        'paper.mark_read',
        'paper.save_to_notes',
        'survey.list',
        'survey.context',
        'survey.skill',
        'survey.read',
        'survey.catalog',
        'survey.read_paper',
        'survey.publish',
        'survey.add_papers',
        'survey.update_meta',
        'survey.export_note',
        'news.list',
        'news.read',
        'news.mark',
        'news.save_to_note',
        'news.add_to_queue',
        'queue.list',
        'queue.add',
        'queue.organize',
        'queue.mark',
        'research_notes.search',
        'research_notes.read',
        'research_notes.create',
        'research_notes.append',
      ],
      getContext: lazyLibraryGetContext,
      executeAction: lazyLibraryExecute,
    })

    // Replace actionSpecs lazily once library-bridge loads (or immediately via non-blocking import)
    void import('./library/library-bridge.mjs')
      .then(({ LIBRARY_ACTION_SPECS }) => {
        const reg = hubCtx.agentHub.workspaceAdapters?.get('library')
        if (reg && reg.getContext === lazyLibraryGetContext) {
          reg.actionSpecs = LIBRARY_ACTION_SPECS
          reg.actions = LIBRARY_ACTION_SPECS.map((s) => s.name)
        }
      })
      .catch(() => {})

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
      actions: ['snapshot', 'search', 'storage', 'calendar', 'schedule', 'capture', 'log_checkin', 'propose'],
      getContext: lazyPersonalGetContext,
      executeAction: lazyPersonalExecute,
    })

    const disposeWebUpstream = hubCtx.agentHub.registerWebUpstreamHandler?.({
      lookup: async (payload) => (await ensureWebUpstream()).lookup(payload),
      clip: async (payload) => (await ensureWebUpstream()).clip(payload),
      quickChat: async (payload) => (await ensureWebUpstream()).quickChat(payload),
      ingestPaper: async (payload) => (await ensureWebUpstream()).ingestPaper(payload),
      openWorkspace: async (payload) => (await ensureWebUpstream()).openWorkspace(payload),
    })

    hubCtx.effect?.(() => () => {
      disposeLibrary()
      disposePersonal()
      disposeWebUpstream?.()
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

  registerLazyRoute('/api/siling.prompts', ['POST'], ensurePrompts)
  registerLazyRoute('/api/siling.journal', ['POST'], ensureEmbodied)
  registerLazyRoute('/api/siling.journal-asset', ['GET'], ensureEmbodied)
  registerLazyRoute('/api/siling.notes', ['POST'], ensureNotes)
  registerLazyRoute('/api/siling.notes-asset', ['GET'], ensureNotes)
  registerLazyRoute('/api/siling.scratchpad', ['POST'], ensureScratchpad)
  registerLazyRoute('/api/siling.clip', ['POST'], ensureClip)
  registerLazyRoute('/api/siling.clipper', ['POST'], ensureClipperControl)
  registerLazyRoute('/api/siling.meeting', ['POST'], ensureMeeting)
  registerLazyRoute('/api/siling.meeting-upload', ['POST'], ensureMeeting)
  registerLazyRoute('/api/siling.meeting-asset', ['GET'], ensureMeeting)
  registerLazyRoute('/api/siling.personal', ['POST'], ensurePersonal)
  registerLazyRoute('/api/siling.news', ['POST'], ensureNews)
  registerLazyRoute('/api/siling.research', ['POST'], ensureResearch)
  registerLazyRoute('/api/siling.paper-asset', ['GET', 'HEAD'], ensureResearch)
  registerLazyRoute('/api/siling.paper-pdf-upload', ['POST'], ensureResearch, 'streaming')
  registerLazyRoute('/api/siling.pdfjs-asset', ['GET'], ensureResearch)
  registerLazyRoute('/api/siling.catalog-search', ['POST'], ensureResearch)
  registerLazyRoute('/api/siling.survey', ['POST'], ensureSurvey)

  ctx.connection.fetch.register({
    path: '/api/siling.quick-chat-stage',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const svc = await ensureWebUpstream()
        const id = new URL(request.url).searchParams.get('id') || ''
        const payload = svc.consumeStagedQuickChatContext(id)
        if (!payload) {
          return Response.json({ error: '上下文已过期或不存在' }, { status: 404, headers: { 'Cache-Control': 'no-store' } })
        }
        return Response.json({ ok: true, context: payload }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        return Response.json({ error: err?.message || String(err) }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
      }
    },
  })
  registerLazyRoute('/api/siling.queue-file', ['GET'], ensureQueue)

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
    path: '/api/siling.workspace',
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
    name: 'siling:workspace',
    order: 126,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const session = agent?.session
      if (
        !workInstance ||
        !belongs(session) ||
        session.id.startsWith('siling-general-') ||
        session.id.startsWith('siling-mail-') ||
        session.id.startsWith('siling-personal-') ||
        !workInstance.states.has(session.id)
      )
        return ''
      return (
        '当前工作台状态（选区仅作上下文）。使用 siling_workspace 查询、阅读、比较或提交草稿。\n' +
        JSON.stringify(workInstance.context(session.id))
      )
    },
  })

  ctx.tools.register({
    name: 'siling_workspace',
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
