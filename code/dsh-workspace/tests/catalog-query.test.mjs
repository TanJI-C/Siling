import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePreview } from '../paper-index/index.mjs'
import { filterCards, parseQuery, quoteFilter } from '../workspace/catalog-query.mjs'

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
  const { registerCatalogSearch } = await import('../workspace/catalog-agent.mjs')
  const a = 'library-search-' + crypto.randomUUID(),
    b = 'library-search-' + crypto.randomUUID(),
    c = 'library-search-' + crypto.randomUUID()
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
