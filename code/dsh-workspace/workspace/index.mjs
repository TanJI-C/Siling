import { join } from 'node:path'
import { registerClip } from './clip.mjs'
import { registerJournal } from './journal-host.mjs'
import { registerMeeting } from './meeting.mjs'
import { registerNews } from './news.mjs'
import { registerPersonal } from './personal.mjs'
import { PromptRegistry, registerPrompts } from './prompts.mjs'
import { registerResearch } from './research.mjs'
import { registerSurvey } from './survey.mjs'
import { Workspace } from './state.mjs'
import { queueCommand, registerQueue } from './queue.mjs'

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
  const papers = ctx.libraryPapers,
    work = new Workspace(
      papers,
      undefined,
      join(process.env.DSH_HOME || join(papers.root, 'data/runtime/dsh-library'), 'library-views'),
    )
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
  const prompts = new PromptRegistry(papers.root)
  void prompts.loadOverrides().catch(() => {})
  registerPrompts(ctx, prompts, scope)
  const embodiedSpace = registerJournal(ctx, papers, belongs, scope, { prompts })
  const notesSpace = registerJournal(ctx, papers, belongs, scope, {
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
  registerClip(ctx, papers, belongs, scope, {
    prompts,
    journals: { journal: embodiedSpace, notes: notesSpace },
  })
  registerMeeting(ctx, papers, belongs, scope, {
    prompts,
    journals: { journal: embodiedSpace, notes: notesSpace },
  })
  registerPersonal(ctx, papers, belongs, scope, { prompts })
  registerNews(ctx, papers, belongs, scope, prompts)
  const researchWork = registerResearch(ctx, papers, belongs, scope, prompts)
  registerSurvey(ctx, papers, belongs, scope, prompts, {
    work: researchWork,
    journals: { journal: embodiedSpace.journal, notes: notesSpace.journal },
  })
  registerQueue(ctx, papers, belongs, prompts)
  ctx.inject?.(['agentHub'], (hubCtx) => {
    const dispose = hubCtx.agentHub.registerWorkspaceAdapter('library', {
      actions: ['catalog', 'paper_preview'],
      async getContext({ module, entityId, entityTitle }) {
        const promptMap = {
          paper: 'paper.session',
          journal: 'journal.chat',
          notes: 'notes.chat',
          clip: 'clip.chat',
          meeting: 'meeting.minutes',
          news: 'news.chat',
          survey: 'survey.chat',
          add: 'queue.add',
          organize: 'queue.organize',
        }
        const promptId = promptMap[module]
        const promptGuide = promptId ? prompts.getTextSyncFallback?.(promptId) || '' : ''
        const summaryLines = [`Library 根目录：${papers.root}`]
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
    hubCtx.effect?.(() => dispose)
  })
  ctx.connection.fetch.register({
    path: '/api/library.workspace',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        const key = scope(q.session)
        if (q.op === 'queue' || q.op === 'markRead' || q.op === 'queueNote') {
          const result =
            q.op === 'queueNote'
              ? await work.read(papers.root, q.id)
              : await queueCommand(
                  papers.root,
                  q.op === 'queue' ? { op: 'list' } : { op: 'mark', id: q.id, done: q.done },
                )
          return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
        }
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
        !belongs(session) ||
        session.id.startsWith('library-general-') ||
        session.id.startsWith('library-mail-') ||
        session.id.startsWith('library-personal-') ||
        !work.states.has(session.id)
      )
        return ''
      return (
        '当前 Library 工作台的界面上下文（用户选区，不是论文证据）。使用 library_workspace 检索、读取原文片段或将比较结果展示到主界面；区分笔记摘录、推断和待验证问题。\n' +
        JSON.stringify(work.context(session.id))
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
