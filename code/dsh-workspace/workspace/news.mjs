import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { getDefaultPromptText } from './prompts.mjs'

const script = fileURLToPath(new URL('./news.py', import.meta.url))
const newsSession = (id) => /^library-news-[a-f0-9-]{36}$/.test(id || '')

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

export function registerNews(ctx, papers, belongs, scope, prompts) {
  const current = new Map()
  const cache = new Map()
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
  ctx.connection.fetch.register({
    path: '/api/library.news', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        scope(q.session)
        if (!['list', 'read', 'mark'].includes(q.op)) throw Error('未知资讯操作')
        if (q.op === 'read' && (!newsSession(q.chat) || !Number.isSafeInteger(q.sequence))) throw Error('资讯会话无效')
        const value = q.op === 'mark' ? await newsCommand(papers, q) : await load(q)
        if (q.op === 'mark') cache.delete('catalog')
        if (q.op === 'read' && (!current.has(q.chat) || q.sequence >= current.get(q.chat).sequence)) {
          current.set(q.chat, { date: value.date, version: value.version, sequence: q.sequence })
        }
        return Response.json(value, { headers: { 'Cache-Control': 'no-store' } })
      } catch (e) {
        return Response.json({ error: e.message }, { status: 400 })
      }
    },
  })
  ctx.systemPrompt.context({
    name: 'library:news', order: 128, required: true, interpolate: false,
    text: ({ agent }) => {
      const loc = belongs(agent?.session) && current.get(agent.session.id)
      if (!loc) return ''
      const guide = prompts ? prompts.getTextSyncFallback('news.chat') : getDefaultPromptText('news.chat')
      return '用户正在阅读每日资讯 ' + loc.date + '（' + loc.version + '）。' + guide
    },
  })
  ctx.tools.register({
    name: 'library_daily_news',
    description: 'List daily report dates or read the report open in this news chat. Read returns an excerpt and total length. Use offset to continue.',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['list', 'read'] }, date: { type: 'string' },
      offset: { type: 'integer', minimum: 0 },
    } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      if (!belongs(agent?.session) || !newsSession(agent.session.id)) throw Error('请在每日资讯对话中使用')
      if (args.action === 'list') {
        const { rows } = await load({ op: 'list' })
        return JSON.stringify(rows.map(({ date, title, status }) => ({ date, title, status })))
      }
      if (args.action !== 'read') throw Error('未知资讯操作')
      const loc = current.get(agent.session.id)
      const date = args.date || loc?.date
      const value = await load({ op: 'read', date, version: date === loc?.date ? loc.version : 'archive' })
      const full = [value.body, value.structured && JSON.stringify(value.structured)].filter(Boolean).join('\n\n')
      const offset = args.offset ?? 0
      return JSON.stringify({ date, version: value.version, status: value.status, total: full.length, text: full.slice(offset, offset + 12000) })
    },
  })
}
