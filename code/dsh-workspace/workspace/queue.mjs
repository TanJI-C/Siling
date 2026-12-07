import { parsePreview } from '../paper-index/index.mjs'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { execFile } from 'node:child_process'
import { basename, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { getDefaultPromptText } from './prompts.mjs'

const script = fileURLToPath(new URL('./queue.py', import.meta.url))
export function queueCommand(root, input) {
  return new Promise((success, fail) => {
    const child = execFile('python3', [script, root], { maxBuffer: 8 * 1024 * 1024 }, (error, out) => {
      try {
        const result = JSON.parse(out)
        if (result.error || error) throw new Error(result.error || error.message)
        success(result.data)
      } catch (e) {
        fail(e)
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
  })
}

const taskKind = (id) => /^library-(add|organize)-[a-f0-9-]{36}$/.exec(id)?.[1]
const WRITE_ACTIONS = new Set(['add', 'organize'])

function materials(ctx, session) {
  const files = [],
    texts = []
  for (const msg of session?.deriveMessages?.() || []) {
    if (msg.role !== 'user' || (msg.source && msg.source.kind !== 'user')) continue
    for (const part of msg.content) {
      if (part.type === 'text') texts.push(part.text)
      if (part.type !== 'file' && part.type !== 'image') continue
      const ref = part.attachment
      const path =
        part.type === 'file' ? ctx.attachments.fileHostPath(ref) : ctx.attachments.imageHostPath(ref)
      if (path && !files.some((f) => f.path === path)) files.push({ path, name: ref.name || basename(path) })
    }
  }
  return { files, texts }
}

function inputFile(root, value, { files, texts }) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请指定文件路径')
  const attached = files.filter((f) => f.path === value || f.name === value)
  if (attached.length > 1) throw new Error('存在同名附件，请用 list 中的完整路径')
  if (attached.length === 1) return attached[0]
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const mentioned = new RegExp(
    '(?:^|[\\s\x22\x27`(（:：<“‘「【])' + literal + '(?=$|[\\s\x22\x27`)），。；;、,>”’」】])',
    'u',
  )
  if (!texts.some((text) => mentioned.test(text)))
    throw new Error('请使用本次会话上传的附件或用户明确给出的路径')
  const path = resolve(root, value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : value)
  return { path, name: basename(path) }
}

export function registerQueue(ctx, papers, belongs, prompts) {
  ctx.connection.fetch.register({
    path: '/api/library.queue-file',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const query = new URL(request.url).searchParams
        const path = await queueCommand(papers.root, {
          op: 'material',
          id: query.get('id'),
          group: query.get('group'),
          index: Number(query.get('index')),
        })
        const pdf = path.toLowerCase().endsWith('.pdf')
        const file = await open(path, 'r')
        return new Response(Readable.toWeb(file.createReadStream()), {
          headers: {
            'Content-Type': pdf ? 'application/pdf' : 'application/octet-stream',
            'Content-Disposition':
              (pdf ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(basename(path)),
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
          },
        })
      } catch (e) {
        return Response.json({ error: e.message }, { status: 404 })
      }
    },
  })
  ctx.systemPrompt.context({
    name: 'library:reading-intake',
    order: 127,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const kind = taskKind(agent?.session?.id)
      if (!kind || !belongs(agent.session)) return ''
      const text = prompts ? prompts.getTextSyncFallback('queue.' + kind) : getDefaultPromptText('queue.' + kind)
      return text + '\n读文件用可用读取工具；待读及笔记写入只走 library_reading_queue。'
    },
  })
  const notifyHub = (action, entityId = '') => {
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: 'queue', action, entityId })
  }

  async function resolveIndexedPaperId(title, explicitPaperId) {
    if (explicitPaperId) return undefined
    await papers.refresh()
    const ids = new Set(
      [...papers.byId.values()]
        .filter((r) => r.title.toLowerCase() === title?.toLowerCase())
        .map((r) => r.paperId)
        .filter(Boolean),
    )
    return ids.size === 1 ? [...ids][0] : undefined
  }

  async function executeQueueBridgeAction(args = {}) {
    if (args.action === 'list') {
      return { items: await queueCommand(papers.root, { op: 'list' }) }
    }
    if (args.action === 'mark') {
      if (!args.id || typeof args.done !== 'boolean') throw new Error('mark 需要提供 id 和 done (boolean)')
      const res = await queueCommand(papers.root, { op: 'mark', id: args.id, done: args.done })
      notifyHub('queue.mark', args.id)
      return res
    }
    if (args.action === 'add' || args.action === 'organize') {
      const resolveLocalFile = (value) => {
        if (typeof value !== 'string' || !value.trim()) throw new Error('请指定文件路径')
        const path = resolve(papers.root, value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : value)
        return { path, name: basename(path) }
      }
      const files = (args.files || []).map(resolveLocalFile)
      const related = args.related?.map((row) => ({
        ...row,
        files: (row.files || []).map(resolveLocalFile),
      }))
      const indexedPaperId = args.action === 'organize' ? await resolveIndexedPaperId(args.title, args.paperId) : undefined
      const result = await queueCommand(papers.root, { ...args, op: args.action, files, related, indexedPaperId })
      if (args.action === 'organize') result.formatMissing = parsePreview(args.body).missing
      notifyHub(`queue.${args.action}`, result?.id || args.title || '')
      return result
    }
    throw new Error(`未知待读清单动作: ${String(args.action)}`)
  }

  ctx.tools.register({
    name: 'library_reading_queue',
    description:
      'Operate the Library Markdown reading queue. list returns each primary source, related material and current session attachments. add groups one primary work (URL or user-supplied files) into papers/待读/待读清单.md; mark toggles read status (id, done); in an organize session organize saves a paper note using the Library notes service and marks only a matching primary reading item as read. Call each write once per paper.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'organize', 'mark'] },
        id: { type: 'string' },
        done: { type: 'boolean' },
        title: { type: 'string' },
        url: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        related: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              url: { type: 'string' },
              files: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        body: { type: 'string' },
        paperId: { type: 'string' },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      const session = agent?.session
      if (!belongs(session)) throw new Error('请选择 Library 会话')
      const sources = materials(ctx, session)
      if (args.action === 'list')
        return JSON.stringify({
          items: await queueCommand(papers.root, { op: 'list' }),
          files: sources.files,
        })
      if (args.action === 'mark') {
        if (!args.id || typeof args.done !== 'boolean') throw new Error('mark 需要提供 id 和 done (boolean)')
        const result = await queueCommand(papers.root, { op: 'mark', id: args.id, done: args.done })
        notifyHub('queue.mark', args.id)
        return JSON.stringify(result)
      }
      const hasLocalFiles =
        (Array.isArray(args.files) && args.files.length > 0) ||
        (Array.isArray(args.related) && args.related.some((r) => Array.isArray(r?.files) && r.files.length > 0))
      if (
        !WRITE_ACTIONS.has(args.action) ||
        (args.action === 'organize' && taskKind(session.id) !== 'organize') ||
        (args.action === 'add' && hasLocalFiles && taskKind(session.id) !== 'add')
      )
        throw new Error('请打开对应的待读或笔记整理窗口')
      const files = (args.files || []).map((f) => inputFile(papers.root, f, sources))
      const related = args.related?.map((row) => ({
        ...row,
        files: (row.files || []).map((f) => inputFile(papers.root, f, sources)),
      }))
      const indexedPaperId = args.action === 'organize' ? await resolveIndexedPaperId(args.title, args.paperId) : undefined
      const result = await queueCommand(papers.root, { ...args, op: args.action, files, related, indexedPaperId })
      if (args.action === 'organize') result.formatMissing = parsePreview(args.body).missing
      notifyHub(`queue.${args.action}`, result?.id || args.title || '')
      return JSON.stringify(result)
    },
  })

  return { executeBridgeAction: executeQueueBridgeAction }
}
