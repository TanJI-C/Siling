import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { commitDestinationNote } from '../capture/clip.mjs'
import { getDefaultPromptText } from './prompts.mjs'
import { queueCommand } from './queue.mjs'

const script = fileURLToPath(new URL('./news.py', import.meta.url))
const newsSession = (id) => /^siling-news-[a-f0-9-]{36}$/.test(id || '')

export function newsCommand(papers, data) {
  return new Promise((resolve, reject) => {
    const child = execFile('python3', ['-I', script, papers.root, papers.api], { maxBuffer: 8 * 1024 * 1024 }, (error, out) => {
      try {
        if (error) throw error
        const result = JSON.parse(out)
        if (result.error) throw Error(result.error)
        resolve(result.data)
      } catch (e) { reject(e) }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(data))
  })
}

export function registerNews(ctx, papers, belongs, scope, prompts, options = {}) {
  const journals = options.journals || {}
  const notesStorage = options.notesStorage || {}
  const current = new Map()
  const cache = new Map()
  let lastOpened = null

  const notifyHub = (action, entityId = '', targetModule = '') => {
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: 'news', action, entityId })
    if (targetModule === 'notes' || targetModule === 'journal' || targetModule === 'queue') {
      hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: targetModule, action, entityId })
    }
  }

  function load(q) {
    const list = q.op === 'list'
    const key = list ? 'catalog' : JSON.stringify([q.date, q.version ?? 'archive'])
    const entry = cache.get(key)
    if (!q.force && entry && entry.until > Date.now()) return entry.promise
    const next = { until: Infinity }
    next.promise = newsCommand(papers, q).then((value) => {
      next.until = value.warning || value.warnings?.length ? 0 : Date.now() + 30000
      return value
    }, (error) => {
      if (cache.get(key) === next) cache.delete(key)
      throw error
    })
    if (!cache.has(key) && cache.size >= 16) cache.delete(cache.keys().next().value)
    cache.set(key, next)
    return next.promise
  }

  async function executeNewsToolAction(args = {}, { sessionId = '' } = {}) {
    if (args.action === 'list') {
      const { rows } = await load({ op: 'list' })
      return rows.map(({ date, title, status, read, starred, lead }) => ({
        date,
        title,
        status,
        read: Boolean(read),
        starred: Boolean(starred),
        ...(lead ? { lead } : {}),
      }))
    }
    const loc = (sessionId && current.get(sessionId)) || lastOpened
    if (args.action === 'read') {
      const date = args.date || loc?.date
      if (!date) throw Error('请先打开一期日报或指定 date (YYYY-MM-DD)')
      const value = await load({ op: 'read', date, version: date === loc?.date ? loc.version : args.version || 'archive' })
      const full = [value.body, value.structured && JSON.stringify(value.structured)].filter(Boolean).join('\n\n')
      const offset = args.offset ?? 0
      return {
        date,
        version: value.version,
        status: value.status,
        offset,
        total: full.length,
        text: full.slice(offset, offset + 12000),
      }
    }
    if (args.action === 'mark') {
      const date = args.date || loc?.date
      if (!date) throw Error('mark 需要指定日报 date (YYYY-MM-DD)')
      const field = args.field === 'starred' ? 'starred' : args.field === 'read' ? 'read' : ''
      if (!field) throw Error('mark 的 field 必须为 read 或 starred')
      const value = args.value !== false
      const done = await newsCommand(papers, { op: 'mark', date, field, value })
      cache.delete('catalog')
      notifyHub('news.mark', date)
      return { status: '已更新日报状态', ...done }
    }
    if (args.action === 'save_to_note') {
      const body = String(args.body || '').trim()
      if (!body || body.length > 200_000) throw Error('笔记正文为空或超出长度限制')
      const target = ['notes', 'journal', 'research-notes'].includes(args.target) ? args.target : 'notes'
      const group = ['每日日志', '专题笔记', '外部资料'].includes(args.group) ? args.group : '外部资料'
      const date = args.date || loc?.date || ''
      const title = String(args.title || '').trim() || `每日资讯摘录${date ? ' · ' + date : ''}`
      const receipt = await commitDestinationNote({
        root: papers.root,
        journals,
        notesStorage,
        basket: { items: [] },
        target,
        mode: 'create',
        group,
        title,
        body,
        noteType: ['idea', 'discussion', 'knowledge', 'paper', 'synthesis'].includes(args.noteType)
          ? args.noteType
          : 'discussion',
        topics: Array.isArray(args.topics) ? args.topics.slice(0, 12) : [],
        tags: Array.isArray(args.tags) ? args.tags.slice(0, 16) : ['每日资讯'],
        summary: String(args.summary || '').trim().slice(0, 400),
        requestId: 'news-note-' + randomUUID(),
        addFrontmatterIfMissing: true,
      })
      notifyHub('news.save_to_note', receipt.id || date, receipt.target)
      return { status: '已保存到工作区笔记', receipt }
    }
    if (args.action === 'add_to_queue') {
      const title = String(args.title || '').trim()
      const url = String(args.url || '').trim()
      if (!title && !url) throw Error('add_to_queue 至少需要提供论文标题 title 或链接 url')
      const related = Array.isArray(args.related)
        ? args.related
            .filter((r) => r && (r.title || r.url))
            .slice(0, 12)
            .map((r) => ({ title: String(r.title || r.url).trim(), ...(r.url ? { url: String(r.url).trim() } : {}) }))
        : []
      const res = await queueCommand(papers.root, {
        op: 'add',
        title: title || url,
        ...(url ? { url } : {}),
        ...(related.length ? { related } : {}),
      })
      notifyHub('news.add_to_queue', res?.id || title, 'queue')
      return { ...res, status: '已加入待读清单' }
    }
    throw Error('未知资讯操作')
  }

  async function getBridgeContext({ entityId = '', sessionId = '', extra = {} } = {}) {
    const loc = (sessionId && current.get(sessionId)) || lastOpened
    const date = entityId || loc?.date || ''
    const version = extra?.version || (date && date === loc?.date ? loc.version : 'archive')
    const guide = prompts ? prompts.getTextSyncFallback('news.chat') : getDefaultPromptText('news.chat')
    const compact = Boolean(extra?.promptCompact)
    const bodyCap = compact ? 1200 : 4000
    let preview = null
    if (date) {
      try {
        const value = await load({ op: 'read', date, version })
        const bodyStr = value.body || ''
        preview = {
          date,
          version: value.version,
          status: value.status,
          bodyLength: bodyStr.length,
          bodyPreview: bodyStr.slice(0, bodyCap),
          ...(bodyStr.length > bodyCap ? { bodyTruncated: true, fullReadHint: '调用 news.read 分页读取完整日报' } : {}),
        }
      } catch {}
    }
    const prefix = date ? `用户正在阅读每日资讯 ${date}（${version}）。` : '用户正在浏览每日资讯归档。'
    return {
      promptGuide: prefix + guide,
      summaryText: JSON.stringify(preview || { date: null }),
      bridgeSessionId: extra?.chatSessionId || sessionId || '',
    }
  }

  ctx.connection.fetch.register({
    path: '/api/siling.news', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        scope(q.session)
        if (!['list', 'read', 'mark'].includes(q.op)) throw Error('未知资讯操作')
        if (q.op === 'read' && (!newsSession(q.chat) || !Number.isSafeInteger(q.sequence))) throw Error('资讯会话无效')
        const value = q.op === 'mark' ? await newsCommand(papers, q) : await load(q)
        if (q.op === 'mark') cache.delete('catalog')
        if (q.op === 'read' && (!current.has(q.chat) || q.sequence >= current.get(q.chat).sequence)) {
          const entry = { date: value.date, version: value.version, sequence: q.sequence }
          current.set(q.chat, entry)
          lastOpened = entry
        }
        return Response.json(value, { headers: { 'Cache-Control': 'no-store' } })
      } catch (e) {
        return Response.json({ error: e.message }, { status: 400 })
      }
    },
  })
  ctx.systemPrompt.context({
    name: 'siling:news', order: 128, required: true, interpolate: false,
    text: ({ agent }) => {
      const loc = belongs(agent?.session) && current.get(agent.session.id)
      if (!loc) return ''
      const guide = prompts ? prompts.getTextSyncFallback('news.chat') : getDefaultPromptText('news.chat')
      return '用户正在阅读每日资讯 ' + loc.date + '（' + loc.version + '）。' + guide
    },
  })
  ctx.tools.register({
    name: 'siling_daily_news',
    description:
      'List or read daily news reports (with offset pagination), mark a report read/starred (mark), save a curated summary directly to notes/journal/research-notes (save_to_note), or add a discovered paper/article directly to the reading queue (add_to_queue).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'mark', 'save_to_note', 'add_to_queue'] },
        date: { type: 'string' },
        version: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        field: { type: 'string', enum: ['read', 'starred'] },
        value: { type: 'boolean' },
        target: { type: 'string', enum: ['notes', 'journal', 'research-notes'] },
        group: { type: 'string', enum: ['每日日志', '专题笔记', '外部资料'] },
        title: { type: 'string' },
        body: { type: 'string' },
        noteType: { type: 'string', enum: ['idea', 'discussion', 'knowledge', 'paper', 'synthesis'] },
        topics: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        summary: { type: 'string' },
        url: { type: 'string' },
        related: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title'],
            properties: { title: { type: 'string' }, url: { type: 'string' } },
          },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      if (!belongs(agent?.session)) throw Error('请在 Library 会话中使用')
      if ((args.action === 'list' || args.action === 'read') && !newsSession(agent.session.id) && !args.date && !lastOpened) {
        throw Error('请在每日资讯对话中使用或指定日报日期')
      }
      const res = await executeNewsToolAction(args, { sessionId: agent.session.id })
      return JSON.stringify(res)
    },
  })

  return { executeAction: executeNewsToolAction, getBridgeContext }
}
