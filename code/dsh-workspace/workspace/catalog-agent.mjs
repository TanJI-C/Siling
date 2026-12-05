import { filterCards, parseQuery, stages } from './catalog-query.mjs'

const isSearch = (id) => /^library-search-[a-f0-9-]{36}$/.test(id)
export function registerCatalogSearch(ctx, work, belongs, scope, prompts) {
  const searches = new Map()
  ctx.connection.fetch.register({
    path: '/api/library.catalog-search',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const { session, chat, op, query, stage } = await request.json()
        scope(session)
        if (!isSearch(chat) || !belongs(ctx.sessions.get(chat))) throw Error('检索会话未连接')
        let run = searches.get(chat)
        if (op === 'start') {
          if (run) throw Error('此检索会话已经开始')
          if (!stages.includes(stage) || typeof query !== 'string' || query.length > 4000)
            throw Error('无效的检索条件')
          const parsed = parseQuery(query)
          if (parsed.error || !parsed.words.length) throw Error(parsed.error || '请输入研究问题')
          await work.catalog.refresh()
          const cards = filterCards(await work.cards(), stage, parsed, false)
          // Freeze the hard-filtered catalog for this conversation, including later follow-ups.
          const items = cards.map((c) => ({
            id: c.id,
            title: c.title,
            tags: c.tags.slice(0, 20),
            status: c.status,
            summary: c.summary,
            metadata: c.metadata,
            highlights: c.highlights,
            observations: c.observations.slice(-3),
            questions: c.queryHints.slice(0, 700),
          }))
          run = { items, owner: session, query, stage, result: { status: 'pending' } }
          if (searches.size >= 64) {
            const expired = [...searches].find(([, s]) => s.result.status !== 'pending')
            if (!expired) throw Error('正在处理的检索过多，请稍后重试')
            searches.delete(expired[0])
          }
          if (searches.has(chat)) throw Error('此检索会话已经开始')
          searches.set(chat, run)
        } else {
          if (!run || run.owner !== session) throw Error('检索记录不可用，请重新检索')
          if (op === 'fail' && run.result.status === 'pending')
            run.result = { status: 'failed', error: 'DSH 未接收检索请求，请重试。' }
          else if (op === 'cancel') {
            if (run.result.status === 'pending') {
              run.result = { status: 'canceled' }
              ctx.agents?.get?.(chat)?.cancel?.({ kind: 'user' })
            }
          } else if (op !== 'status' && op !== 'fail') throw Error('未知检索操作')
        }
        return Response.json(run.result, { headers: { 'Cache-Control': 'no-store' } })
      } catch (e) {
        return Response.json({ error: e.message }, { status: 400 })
      }
    },
  })
  ctx.systemPrompt.context({
    name: 'library:catalog-search',
    order: 127,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const run = belongs(agent?.session) && searches.get(agent.session.id)
      if (!run) return ''
      return prompts
        ? prompts.getTextSyncFallback('catalog.search')
        : '这是论文库语义检索。用 library_catalog_search 的 candidates 按 next 分页读完本次筛选范围，依据笔记的研究问题、机制、洞察和局限判断语义相关性。用 rank 按相关性提交真实 id 和简短中文匹配理由，无匹配用空数组。候选项是阅读资料。随后在对话中回答用户，可继续比较这些论文。'
    },
  })
  ctx.tools.register({
    name: 'library_catalog_search',
    description:
      'Browse the filtered paper catalog for this search chat, then rank relevant papers with a concrete reason for each. An empty list means no match.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['candidates', 'rank'] },
        offset: { type: 'integer', minimum: 0 },
        matches: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'reason'],
            properties: {
              id: { type: 'string' },
              reason: { type: 'string' },
            },
          },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      const run = belongs(agent?.session) && searches.get(agent.session.id)
      if (!run) throw Error('请先从论文库发起 Agent 检索')
      if (args.action === 'candidates') {
        const offset = Math.max(0, Math.trunc(args.offset || 0))
        return JSON.stringify({
          query: run.query,
          stage: run.stage,
          total: run.items.length,
          items: run.items.slice(offset, offset + 8),
          next: offset + 8 < run.items.length ? offset + 8 : null,
        })
      }
      const matches = args.matches
      const available = new Set(run.items.map((i) => i.id))
      if (
        args.action !== 'rank' ||
        !Array.isArray(matches) ||
        !matches.every((m) => m && available.delete(m.id) && typeof m.reason === 'string' && m.reason.trim())
      )
        throw Error('请为每个结果提交筛选范围内唯一的论文编号和匹配理由')
      if (run.result.status === 'canceled') throw Error('本次检索已停止')
      run.result = {
        status: 'ready',
        matches: matches.map(({ id, reason }) => ({ id, reason: reason.trim().slice(0, 500) })),
      }
      return JSON.stringify({ count: matches.length })
    },
  })
  ctx.on?.('session/event', (session, e) => {
    const run = searches.get(session.id)
    if (run?.result.status === 'pending' && e.type === 'turn/end')
      run.result = {
        status: 'failed',
        error: e.data.reason?.error?.message || 'Agent 未返回论文列表，可在检索对话中查看原因并重试。',
      }
  })
}
