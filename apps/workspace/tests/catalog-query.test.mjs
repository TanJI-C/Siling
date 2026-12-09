import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePreview } from '../paper-index/index.mjs'
import { filterCards, parseQuery, quoteFilter } from '../workspace/library/catalog-query.mjs'

const card = {
  id: '1',
  title: 'A pipeline',
  tags: ['Robot Tasks'],
  status: '已归档',
  noteCount: 1,
  sourceAvailable: true,
  metadata: { year: 2024, authors: ['Ada Lee'], methods: ['Distillation'] },
  highlights: { insight: 'transfer across embodiments' },
  observations: [{ text: '校准偏移' }],
}
test('qualifiers apply hard constraints independently of semantic questions', () => {
  const match = (q, literal = true, c = card) => filterCards([c], '全部论文', parseQuery(q), literal).length
  assert.equal(
    match(
      quoteFilter('tag', 'Robot Tasks') +
        ' year>=2024 -has:discussion method:distill author:lee has:insight 校准',
    ),
    1,
  )
  assert.equal(match('year>2024'), 0)
  assert.equal(match('year<2026', true, { ...card, metadata: {} }), 0)
  assert.equal(match('完全不同的问法 status:已归档', false), 1)
  assert.equal(match('完全不同的问法 status:待读', false), 0)
  assert.equal(match('status:已归档 -has:note'), 0)
  assert.ok(parseQuery('has:missing').error)
  assert.equal(parseQuery('arxiv:2401.12345').words[0], 'arxiv:2401.12345')
})
test('index real values under the writing template and report gaps on a partial import', () => {
  const keys = [
    'Problem',
    'Prior Paradigm & Bottleneck',
    'Core Idea',
    'Method in a Nutshell',
    'Research Delta',
    'Key Findings',
    'Scope & Limitations',
    'Research Takeaway',
  ]
  const text =
    '---\ntype: paper\ntitle: An example\ntopics: [Embodied AI]\ntags: [robot_agents]\nentities: [Isaac Sim]\nresearch_problems: [transfer]\nretrieval_summary: Variable camera\nretrieval_keywords: [robot]\nretrieval_questions: [What transfers?]\n---\n## 1. First Impression\n' +
    keys.map((field) => '**' + field + '**\n' + field + ' value').join('\n\n') +
    '\n## 2. Key Insights\nAn observed gap.\n## 3. Motivation\nMore prose.'
  const note = parsePreview(text.replace('What transfers?', '"What transfers?"'))
  assert.deepEqual(note.missing, [])
  assert.equal(note.type, 'paper')
  assert.deepEqual(note.topics, ['Embodied AI'])
  assert.deepEqual(note.rawTags, ['robot_agents'])
  assert.ok(note.tags.includes('Embodied AI') && note.tags.includes('Isaac Sim'))
  assert.equal(note.highlights.first, 'Core Idea value')
  assert.equal(note.highlights.insight, 'An observed gap.')
  assert.ok(
    parsePreview(
      '---\ntitle: null\n---\n## First Impression\n**Core Idea**\n\n## Key Insights\n',
    ).missing.includes('Core Idea'),
  )
  const old = parsePreview(
    '# Old work\n## Source facts\nExisting excerpt\n## Model inferences\nAuthor commentary',
  )
  assert.equal(old.highlights.first, '')
  assert.equal(old.highlights.inference, 'Author commentary')
  assert.equal(old.summary, 'Existing excerpt')
  assert.ok(old.missing.includes('retrieval_summary'))
})

test('older TL;DR and numbered insight formats surface their actual takeaways', () => {
  const note = parsePreview(
    '# Note\n## 1. TL;DR & Key Insights\n**TL;DR.** One finding.\n\n### Insight 1 — **Compare the settings**\nEvidence.\n## Key Insight 2: Examine the protocol\nDetails.',
  )
  assert.equal(note.highlights.digest, 'One finding.')
  assert.equal(note.highlights.insight, 'Compare the settings\nExamine the protocol')
  assert.equal(note.highlights.first, '')
  assert.ok(note.missing.includes('First Impression'))
})

test('catalog Agent rankings stay within the conversation and allow an empty result', async () => {
  const { registerCatalogSearch } = await import('../workspace/library/catalog-agent.mjs')
  const a = 'siling-search-' + crypto.randomUUID(),
    b = 'siling-search-' + crypto.randomUUID(),
    c = 'siling-search-' + crypto.randomUUID()
  let route, tool, event
  const canceledAgents = []
  const ctx = {
    sessions: new Map([a, b, c].map((id) => [id, { id, cwd: '/library' }])),
    agents: new Map(
      [a, b, c].map((id) => [
        id,
        {
          cancel(cause) {
            canceledAgents.push({ id, cause })
          },
        },
      ]),
    ),
    connection: {
      fetch: {
        register: (r) => {
          route = r
        },
      },
    },
    systemPrompt: { context() {} },
    tools: {
      register: (t) => {
        tool = t
      },
    },
    on: (_type, fn) => {
      event = fn
    },
  }
  const cards = [{ ...card, observations: [], queryHints: '' }]
  registerCatalogSearch(
    ctx,
    { catalog: { async refresh() {} }, cards: async () => cards },
    (s) => s?.cwd === '/library',
    () => {},
  )
  const api = async (op, session = 'view', chat = a) =>
    route.fetch(
      new Request('http://localhost/', {
        method: 'POST',
        body: JSON.stringify({ op, chat, session, query: 'has:note What generalizes?', stage: '全部论文' }),
      }),
    )
  const execute = (id, args) => tool.execute(args, { agent: { session: ctx.sessions.get(id) } })
  assert.equal((await api('start')).status, 200)
  assert.equal((await api('status', 'other')).status, 400)
  await assert.rejects(execute(b, { action: 'candidates' }))
  assert.equal(JSON.parse(await execute(a, { action: 'candidates' })).items[0].id, card.id)
  await assert.rejects(execute(a, { action: 'rank', matches: [{ id: 'outside', reason: 'unrelated' }] }))
  await execute(a, { action: 'rank', matches: [] })
  assert.deepEqual(await (await api('status')).json(), { status: 'ready', matches: [] })
  await api('start', 'view', b)
  event(ctx.sessions.get(b), { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  assert.equal((await (await api('status', 'view', b)).json()).status, 'failed')
  await api('start', 'view', c)
  assert.deepEqual(await (await api('cancel', 'view', c)).json(), { status: 'canceled' })
  assert.deepEqual(canceledAgents, [{ id: c, cause: { kind: 'user' } }])
  await assert.rejects(execute(c, { action: 'rank', matches: [] }), /已停止/)
  event(ctx.sessions.get(c), { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  assert.deepEqual(await (await api('status', 'view', c)).json(), { status: 'canceled' })
})

test('structured search engine cleans junk summaries, strips question tags, and selects adaptive regimes', async () => {
  const {
    bestOneLineSummary,
    buildL2Detail,
    cleanTags,
    hasRichDetail,
    prepareSearchCatalog,
    resolveStrategy,
    runStructuredSearch,
  } = await import('../workspace/library/catalog-search-engine.mjs')

  const noisyCard = {
    id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    title: 'RoboArchitect: Automating Robotic Agents',
    status: '已归档',
    tags: [
      'Embodied-AI',
      'embodied_ai',
      'Harness',
      'What makes a good harness for out-of-distribution robotic tasks?',
      'A very long tag that exceeds forty two characters and should be dropped',
    ],
    metadata: { year: 2026, topics: ['Embodied AI'], methods: ['Code-as-Policy'] },
    summary: 'TL;DR',
    highlights: {
      first: '',
      digest: '1.1 总判断',
      insight: 'Harness 是可优化的能力载体，自动迭代通过暴露新失败模式驱动改进。',
      takeaway: '',
      inference: '',
    },
    observations: [{ type: '实验发现', text: 'OOD 任务主要靠替代失败策略获益。' }],
    queryHints: '',
  }
  const thinCard = {
    id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
    title: 'RUIBench: What Makes a Good Robot-Use Interface?',
    status: '待读',
    tags: [],
    metadata: {},
    summary: '',
    highlights: {},
    observations: [],
    queryHints: 'RUIBench｜什么样的机器人操作接口更好？',
  }

  const tags = cleanTags(noisyCard)
  assert.deepEqual(tags, ['Embodied AI', 'Harness', 'Code-as-Policy'])
  assert.match(bestOneLineSummary(noisyCard), /^Harness 是可优化的能力载体/)
  assert.equal(bestOneLineSummary(thinCard), 'RUIBench｜什么样的机器人操作接口更好？')
  assert.equal(hasRichDetail(noisyCard), true)
  assert.equal(hasRichDetail(thinCard), false)
  assert.match(buildL2Detail(noisyCard, 'p1'), /\[p1\] RoboArchitect/)

  const small = prepareSearchCatalog([noisyCard, thinCard])
  assert.equal(resolveStrategy(small, 'auto'), 'compact')
  assert.equal(resolveStrategy(small, 'hierarchical'), 'hierarchical')

  const largeCards = Array.from({ length: 95 }, (_, idx) => ({
    ...thinCard,
    id: String(idx).padStart(24, '0'),
    title: `Paper ${idx + 1}`,
  }))
  const large = prepareSearchCatalog(largeCards)
  assert.equal(resolveStrategy(large, 'auto'), 'hierarchical')
  assert.equal(resolveStrategy(large, 'compact'), 'compact')

  // Two-stage hierarchical: preserves thin items, expands L2 only for rich items, maps short IDs back to real IDs.
  const calls = []
  const hierarchicalRes = await runStructuredSearch({
    prepared: small,
    query: '机器人操作接口与 Harness',
    strategy: 'hierarchical',
    callModel: async ({ system, user }) => {
      calls.push({ system, user })
      if (calls.length === 1) {
        return {
          text: '{"shortlist":["p1","p2"]}',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          model: 'mock/m1',
        }
      }
      assert.match(user, /详细笔记候选（1 篇）/)
      assert.match(user, /待读\/简短条目候选（暂无完整笔记.*1 篇）/)
      return {
        text: '{"matches":[{"id":"p1","reason":"将 Harness 作为可优化能力载体"},{"id":"p2","reason":"直接评测机器人操作接口设计"}]}',
        usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
        model: 'mock/m1',
      }
    },
  })
  assert.equal(calls.length, 2)
  assert.equal(hierarchicalRes.stats.strategy, 'hierarchical')
  assert.equal(hierarchicalRes.stats.shortlisted, 2)
  assert.equal(hierarchicalRes.stats.inspected, 1)
  assert.equal(hierarchicalRes.stats.totalTokens, 370)
  assert.deepEqual(
    hierarchicalRes.matches.map((m) => m.id),
    [noisyCard.id, thinCard.id],
  )

  // Zero-match early exit: skips Stage 2 completely!
  let zeroCalls = 0
  const zeroRes = await runStructuredSearch({
    prepared: small,
    query: '量子纠错码',
    strategy: 'hierarchical',
    callModel: async () => {
      zeroCalls++
      return { text: '{"shortlist":[]}', usage: { inputTokens: 90, outputTokens: 5, totalTokens: 95 }, model: 'mock/m1' }
    },
  })
  assert.equal(zeroCalls, 1)
  assert.deepEqual(zeroRes.matches, [])
  assert.equal(zeroRes.stats.shortlisted, 0)
  assert.equal(zeroRes.stats.inspected, 0)
})

test('registerCatalogSearch runs direct ctx.llm search with telemetry, lazy follow-up chat context, cancel, and hierarchical tools', async () => {
  const { registerCatalogSearch } = await import('../workspace/library/catalog-agent.mjs')
  const chatDirect = 'siling-search-' + crypto.randomUUID()
  const chatCancel = 'siling-search-' + crypto.randomUUID()
  let route, tool, promptCtx
  const streamCalls = []
  let cancelAbortObserved = false

  const cards = [
    {
      ...card,
      id: '111111111111111111111111',
      title: 'PEAR: Pure Sim Online RL for Real Robots',
      summary: '纯仿真在线 RL 训练推理模型操作真机，实现零样本 Sim2Real 迁移。',
      queryHints: '',
    },
    {
      ...card,
      id: '222222222222222222222222',
      title: 'Database Runbook Retrieval',
      tags: ['Database'],
      summary: '预算感知的数据库运维手册检索。',
      highlights: {},
      observations: [],
      queryHints: '',
    },
  ]

  const sessions = new Map()
  const ctx = {
    sessions,
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'fast-1' }) },
    llm: {
      resolveModelInfo: () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }] } }),
      async *stream(opts) {
        streamCalls.push(opts)
        if (opts.messages[0].content[0].text.includes('挂起取消')) {
          await new Promise((resolve) => {
            opts.signal.addEventListener(
              'abort',
              () => {
                cancelAbortObserved = true
                resolve()
              },
              { once: true },
            )
          })
          return
        }
        const text =
          opts.system.includes('粗筛') || opts.system.includes('"shortlist"')
            ? '{"shortlist":["p1"]}'
            : '{"matches":[{"id":"p1","reason":"纯仿真在线 RL 训练并零样本迁移到真机。"}]}'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'usage', usage: { inputTokens: 150, cacheReadTokens: 20, outputTokens: 30, totalTokens: 200 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    connection: { fetch: { register: (r) => { route = r } } },
    systemPrompt: { context: (c) => { promptCtx = c } },
    tools: { register: (t) => { tool = t } },
  }

  registerCatalogSearch(
    ctx,
    { catalog: { async refresh() {} }, cards: async () => cards },
    (s) => s?.cwd === '/library',
    () => {},
    {
      async loadOverrides() {
        return { 'catalog.search': { text: '偏好真机迁移实验充分的工作' } }
      },
      getTextSyncFallback: () => '偏好真机迁移实验充分的工作',
    },
  )

  const api = (body) =>
    route.fetch(new Request('http://localhost/', { method: 'POST', body: JSON.stringify(body) }))

  // Direct hierarchical search runs without pre-creating a DSH session!
  const startRes = await (
    await api({ op: 'start', session: 'view', chat: chatDirect, query: '仿真训练迁移真机', stage: '全部论文', strategy: 'hierarchical' })
  ).json()
  assert.equal(startRes.mode, 'direct')
  assert.equal(startRes.status, 'pending')

  // Poll until ready
  let statusRes = startRes
  for (let i = 0; i < 40 && statusRes.status === 'pending'; i++) {
    await new Promise((r) => setTimeout(r, 10))
    statusRes = await (await api({ op: 'status', session: 'view', chat: chatDirect })).json()
  }
  assert.equal(statusRes.status, 'ready')
  assert.equal(statusRes.mode, 'direct')
  assert.deepEqual(statusRes.matches, [{ id: cards[0].id, reason: '纯仿真在线 RL 训练并零样本迁移到真机。' }])
  assert.equal(statusRes.stats.strategy, 'hierarchical')
  assert.equal(statusRes.stats.calls, 2)
  assert.equal(statusRes.stats.totalTokens, 400)
  assert.equal(streamCalls[0].reasoningEffort, 'low')
  assert.match(streamCalls[0].system, /偏好真机迁移实验充分的工作/)

  // Lazy follow-up chat session receives ranked context and supports index/details/rank with short IDs.
  sessions.set(chatDirect, { id: chatDirect, cwd: '/library' })
  const followUpPrompt = promptCtx.text({ agent: { session: sessions.get(chatDirect) } })
  assert.match(followUpPrompt, /已排序命中 1 篇/)
  assert.match(followUpPrompt, /p1 PEAR/)

  const exec = (args) => tool.execute(args, { agent: { session: sessions.get(chatDirect) } })
  const idxOut = JSON.parse(await exec({ action: 'index' }))
  assert.equal(idxOut.items.length, 2)
  assert.equal(idxOut.items[0].shortId, 'p1')
  const detOut = JSON.parse(await exec({ action: 'details', ids: ['p1'] }))
  assert.equal(detOut.items.length, 1)
  assert.equal(detOut.items[0].id, cards[0].id)
  const rankOut = JSON.parse(await exec({ action: 'rank', matches: [{ id: 'p2', reason: '手动补充数据库论文' }] }))
  assert.equal(rankOut.count, 1)
  const afterRank = await (await api({ op: 'status', session: 'view', chat: chatDirect })).json()
  assert.equal(afterRank.matches[0].id, cards[1].id)

  // Cancel immediately aborts the in-flight direct LLM stream.
  await api({ op: 'start', session: 'view', chat: chatCancel, query: '挂起取消', stage: '全部论文', strategy: 'compact' })
  await new Promise((r) => setTimeout(r, 15))
  const cancelRes = await (await api({ op: 'cancel', session: 'view', chat: chatCancel })).json()
  assert.deepEqual(cancelRes, { status: 'canceled' })
  assert.equal(cancelAbortObserved, true)
})
