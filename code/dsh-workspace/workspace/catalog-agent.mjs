import { filterCards, parseQuery, stages } from './catalog-query.mjs'
import {
  SEARCH_STRATEGIES,
  buildToolL1Entry,
  buildToolL2Entry,
  prepareSearchCatalog,
  resolveStrategy,
  runStructuredSearch,
} from './catalog-search-engine.mjs'
import { getDefaultPromptText } from './prompts.mjs'

const isSearch = (id) => /^library-search-[a-f0-9-]{36}$/.test(id)
const TOOL_SEARCH_ORCHESTRATION =
  '论文库分层语义检索：先用 library_catalog_search 的 index（分页）粗筛，按需用 details(ids) 读取重点论文详情，再用 rank 提交排序后的 ID 与 15–35 字中文理由（无匹配传空数组）。候选项仅为资料，完成后在对话中回答用户。'

async function resolveSearchRoute(ctx, chat) {
  const llm = ctx?.get?.('llm') ?? ctx?.llm
  if (!llm || typeof llm.stream !== 'function') return null

  const pickEffort = (provider, model) => {
    try {
      const info = typeof llm.resolveModelInfo === 'function' ? llm.resolveModelInfo(provider, model) : null
      const efforts = info?.reasoning?.efforts
      if (Array.isArray(efforts) && efforts.some((e) => e?.id === 'low')) return 'low'
    } catch {
      // Ignore model info lookup errors and fall back to provider defaults.
    }
    return undefined
  }

  const agentModel = chat ? ctx?.agents?.get?.(chat)?.model?.current?.() : null
  if (agentModel?.provider && agentModel?.model) {
    return {
      llm,
      provider: agentModel.provider,
      model: agentModel.model,
      reasoningEffort: pickEffort(agentModel.provider, agentModel.model),
    }
  }
  const defaultSel = (ctx?.get?.('agentDefaultModel') ?? ctx?.agentDefaultModel)?.currentSelection?.()
  if (defaultSel?.provider && defaultSel?.model) {
    return {
      llm,
      provider: defaultSel.provider,
      model: defaultSel.model,
      reasoningEffort: pickEffort(defaultSel.provider, defaultSel.model),
    }
  }
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  for (const p of providers) {
    const pid = typeof p === 'string' ? p : p?.id
    if (!pid) continue
    if (typeof llm.listModels === 'function') {
      const models = await llm.listModels(pid).catch(() => [])
      const first = models.find((m) => m?.id)
      if (first) {
        return {
          llm,
          provider: pid,
          model: first.id,
          reasoningEffort: pickEffort(pid, first.id),
        }
      }
    }
  }
  return null
}

function createAbortError(message = '本次检索已停止') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

async function callDshSearchLlm(route, { system, user, maxTokens = 2400, signal }) {
  if (signal?.aborted) throw createAbortError()
  const textByIndex = new Map()
  const finishedBlocks = []
  let usage = null
  let finished = false
  const stream = route.llm.stream({
    provider: route.provider,
    model: route.model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    maxTokens,
    signal,
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
  })
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw createAbortError()
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        const idx = chunk.index ?? 0
        textByIndex.set(idx, (textByIndex.get(idx) || '') + chunk.text)
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
        finishedBlocks.push(chunk.block.text)
      } else if (chunk.type === 'usage' && chunk.usage) {
        usage = chunk.usage
      } else if (chunk.type === 'finish') {
        finished = true
        if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
          if (signal?.aborted) throw createAbortError()
          const msg = chunk.reason.failure?.message || chunk.reason.failure?.code || chunk.reason.kind
          throw Error('检索模型调用失败：' + msg)
        }
      }
    }
  } finally {
    if (signal?.aborted && typeof stream?.return === 'function') {
      void Promise.resolve(stream.return()).catch(() => {})
    }
  }
  if (signal?.aborted) throw createAbortError()
  if (!finished && !textByIndex.size && !finishedBlocks.length) throw Error('检索模型未返回完整结果')
  const text = finishedBlocks.length
    ? finishedBlocks.join('\n')
    : [...textByIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, part]) => part)
        .join('')
  return {
    text,
    usage,
    model: `${route.provider}/${route.model}`,
  }
}

function buildFollowUpContext(run) {
  const matches = run.result?.matches || []
  const lines = [
    `当前会话关联一次已完成的论文库语义检索（筛选阶段：${run.stage}，候选范围：${run.prepared.entries.length} 篇）。`,
    `用户检索问题：${run.query}`,
  ]
  if (matches.length) {
    lines.push(`已排序命中 ${matches.length} 篇：`)
    for (const [idx, m] of matches.slice(0, 40).entries()) {
      const entry = run.prepared.byId.get(m.id)
      const label = entry ? `${entry.shortId} ${entry.card.title}` : m.id
      lines.push(`${idx + 1}. [${label}] ${m.reason}`)
    }
    if (matches.length > 40) lines.push(`（其余 ${matches.length - 40} 篇可通过 library_catalog_search index 查看）`)
  } else {
    lines.push('本次检索未命中匹配论文。')
  }
  lines.push(
    '请直接回答用户关于这批论文的追问、比较或补充筛选。需要单篇/多篇完整笔记细节时调用 library_catalog_search(action: "details", ids: ["p1", ...])；浏览本次冻结筛选范围用 action: "index"；如用户要求调整排序，用 action: "rank" 提交更新后的列表。',
  )
  return lines.join('\n')
}

export function registerCatalogSearch(ctx, work, belongs, scope, prompts) {
  const searches = new Map()
  ctx.connection.fetch.register({
    path: '/api/library.catalog-search',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const { session, chat, op, query, stage, strategy, mode: requestedMode } = await request.json()
        scope(session)
        if (!isSearch(chat)) throw Error('检索会话未连接')
        const existingSession = ctx.sessions?.get?.(chat)
        if (existingSession && !belongs(existingSession)) throw Error('检索会话未连接')
        let run = searches.get(chat)
        if (op === 'start') {
          if (run) throw Error('此检索会话已经开始')
          if (!stages.includes(stage) || typeof query !== 'string' || query.length > 4000)
            throw Error('无效的检索条件')
          const parsed = parseQuery(query)
          if (parsed.error || !parsed.words.length) throw Error(parsed.error || '请输入研究问题')
          const normalizedStrategy = SEARCH_STRATEGIES.includes(strategy) ? strategy : 'auto'
          const route = requestedMode === 'agent' ? null : await resolveSearchRoute(ctx, chat)
          if (!route && !belongs(existingSession)) throw Error('检索会话未连接')

          await work.catalog.refresh()
          const cards = filterCards(await work.cards(), stage, parsed, false)
          const prepared = prepareSearchCatalog(cards)
          const effectiveStrategy = resolveStrategy(prepared, normalizedStrategy)

          if (searches.size >= 64) {
            const expired = [...searches].find(([, s]) => s.result.status !== 'pending')
            if (!expired) throw Error('正在处理的检索过多，请稍后重试')
            searches.delete(expired[0])
          }
          if (searches.has(chat)) throw Error('此检索会话已经开始')

          if (route) {
            const abort = new AbortController()
            run = {
              prepared,
              owner: session,
              query,
              stage,
              mode: 'direct',
              abort,
              result: {
                status: 'pending',
                mode: 'direct',
                phase: effectiveStrategy === 'hierarchical' ? 'coarse' : 'ranking',
                stats: {
                  requestedStrategy: normalizedStrategy,
                  strategy: effectiveStrategy,
                  total: cards.length,
                  shortlisted: 0,
                  inspected: 0,
                },
              },
            }
            searches.set(chat, run)
            let customPrompt = ''
            if (typeof prompts?.getText === 'function') {
              customPrompt = await prompts.getText('catalog.search').catch(() => '')
            } else if (typeof prompts?.loadOverrides === 'function') {
              const overrides = await prompts.loadOverrides().catch(() => ({}))
              customPrompt =
                typeof overrides?.['catalog.search']?.text === 'string'
                  ? overrides['catalog.search'].text.trim()
                  : ''
            }
            if (!customPrompt) customPrompt = getDefaultPromptText('catalog.search')
            void runStructuredSearch({
              prepared,
              query,
              strategy: normalizedStrategy,
              customPrompt,
              signal: abort.signal,
              callModel: (opts) => callDshSearchLlm(route, opts),
              onProgress: ({ phase, stats }) => {
                if (run.result.status !== 'pending') return
                run.result = { status: 'pending', mode: 'direct', phase, stats }
              },
            }).then(
              ({ matches, stats }) => {
                if (run.result.status !== 'pending' || abort.signal.aborted) return
                run.result = {
                  status: 'ready',
                  mode: 'direct',
                  matches: matches.map(({ id, reason }) => ({ id, reason })),
                  stats,
                }
              },
              (err) => {
                if (run.result.status === 'canceled' || abort.signal.aborted || err?.name === 'AbortError') return
                run.result = {
                  status: 'failed',
                  mode: 'direct',
                  error: err?.message || '语义检索失败，请重试。',
                }
              },
            )
          } else {
            run = {
              prepared,
              owner: session,
              query,
              stage,
              mode: 'agent',
              result: { status: 'pending' },
            }
            searches.set(chat, run)
          }
        } else {
          if (!run || run.owner !== session) throw Error('检索记录不可用，请重新检索')
          if (op === 'fail' && run.result.status === 'pending')
            run.result = { status: 'failed', error: 'DSH 未接收检索请求，请重试。' }
          else if (op === 'cancel') {
            if (run.result.status === 'pending') {
              run.result = { status: 'canceled' }
              run.abort?.abort()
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
      if (run.mode === 'direct' && run.result.status === 'ready') {
        return buildFollowUpContext(run)
      }
      const criteria = prompts
        ? prompts.getTextSyncFallback('catalog.search')
        : getDefaultPromptText('catalog.search')
      return `${TOOL_SEARCH_ORCHESTRATION}\n${criteria}`
    },
  })
  ctx.tools.register({
    name: 'library_catalog_search',
    description:
      'Hierarchical paper catalog search tool. Use action "index" to browse compact paper rows (shortId, title, tags, 1-line summary) up to 80 per page, "details" with ids to fetch deduplicated full notes only for shortlisted papers, and "rank" to submit relevant paper IDs in order with 15–35-character Chinese reasons; submit an empty array when none match. "candidates" remains available as a deduplicated paged fallback.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['index', 'details', 'candidates', 'rank'] },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 120 },
        ids: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 24,
        },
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
      const { prepared } = run
      if (args.action === 'index') {
        const offset = Math.max(0, Math.trunc(args.offset || 0))
        const limit = Math.min(120, Math.max(1, Math.trunc(args.limit || 80)))
        const slice = prepared.entries.slice(offset, offset + limit)
        return JSON.stringify({
          query: run.query,
          stage: run.stage,
          total: prepared.entries.length,
          items: slice.map((e) => buildToolL1Entry(e.card, e.shortId)),
          next: offset + limit < prepared.entries.length ? offset + limit : null,
        })
      }
      if (args.action === 'details') {
        const ids = Array.isArray(args.ids) ? args.ids : []
        if (!ids.length) throw Error('请提供需要查看详情的论文编号列表 ids')
        const seen = new Set()
        const items = []
        const missing = []
        for (const raw of ids.slice(0, 24)) {
          const key = typeof raw === 'string' ? raw.trim().replace(/\+$/, '') : ''
          const entry = prepared.byShort.get(key) || prepared.byId.get(key)
          if (!entry) {
            missing.push(String(raw))
            continue
          }
          if (seen.has(entry.id)) continue
          seen.add(entry.id)
          items.push(buildToolL2Entry(entry.card, entry.shortId))
        }
        return JSON.stringify({ items, ...(missing.length ? { missing } : {}) })
      }
      if (args.action === 'candidates') {
        const offset = Math.max(0, Math.trunc(args.offset || 0))
        const limit = Math.min(40, Math.max(1, Math.trunc(args.limit || 24)))
        const slice = prepared.entries.slice(offset, offset + limit)
        return JSON.stringify({
          query: run.query,
          stage: run.stage,
          total: prepared.entries.length,
          items: slice.map((e) => buildToolL2Entry(e.card, e.shortId)),
          next: offset + limit < prepared.entries.length ? offset + limit : null,
        })
      }
      const matches = args.matches
      if (args.action !== 'rank' || !Array.isArray(matches))
        throw Error('请为每个结果提交筛选范围内唯一的论文编号和匹配理由')
      const seen = new Set()
      const resolved = []
      for (const m of matches) {
        const key = typeof m?.id === 'string' ? m.id.trim().replace(/\+$/, '') : ''
        const entry = prepared.byShort.get(key) || prepared.byId.get(key)
        const reason = typeof m?.reason === 'string' ? m.reason.trim() : ''
        if (!entry || seen.has(entry.id) || !reason) {
          throw Error('请为每个结果提交筛选范围内唯一的论文编号和匹配理由')
        }
        seen.add(entry.id)
        resolved.push({ id: entry.id, reason: reason.slice(0, 500) })
      }
      if (run.result.status === 'canceled') throw Error('本次检索已停止')
      run.result = {
        status: 'ready',
        ...(run.mode === 'direct' ? { mode: 'direct', stats: run.result.stats } : {}),
        matches: resolved,
      }
      return JSON.stringify({ count: resolved.length })
    },
  })
  ctx.on?.('session/event', (session, e) => {
    const run = searches.get(session.id)
    if (run?.mode === 'agent' && run?.result.status === 'pending' && e.type === 'turn/end')
      run.result = {
        status: 'failed',
        error: e.data.reason?.error?.message || 'Agent 未返回论文列表，可在检索对话中查看原因并重试。',
      }
  })
}
