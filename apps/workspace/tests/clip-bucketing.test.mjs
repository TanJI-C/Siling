import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  computeBucketPlan,
  extractJsonObject,
  invokeBucketModel,
  listBucketModelSources,
  matchBucketByRules,
  redactAutoBucketConfig,
  sanitizeAutoBucketConfig,
} from '../workspace/capture/clip-bucketing.mjs'
import { registerClip } from '../workspace/capture/clip.mjs'

test('sanitizeAutoBucketConfig preserves/clears secrets and redactAutoBucketConfig never leaks apiKey', () => {
  const saved = sanitizeAutoBucketConfig({
    enabled: true,
    mode: 'rules-first',
    source: 'openai-compat',
    openai: { baseUrl: 'https://api.example.com/v1', model: 'deepseek-chat', apiKey: 'sk-secret-1234567890' },
    maxActiveBuckets: 99,
    minConfidence: 0.01,
    timeoutMs: 1000,
    rules: [
      {
        name: '论文规则',
        domains: ['https://arxiv.org/abs/2501.0001'],
        exts: ['.PDF'],
        keywords: ['VLA', 'vla'],
        newBasketTitle: '论文摘录',
      },
    ],
  })
  assert.equal(saved.maxActiveBuckets, 28)
  assert.equal(saved.minConfidence, 0.2)
  assert.equal(saved.timeoutMs, 4000)
  assert.equal(saved.openai.apiKey, 'sk-secret-1234567890')
  assert.equal(saved.rules.length, 1)
  assert.deepEqual(saved.rules[0].domains, ['arxiv.org'])
  assert.deepEqual(saved.rules[0].exts, ['pdf'])
  assert.deepEqual(saved.rules[0].keywords, ['VLA'])

  // Empty apiKey preserves previous secret; clearApiKey wipes it
  const preserved = sanitizeAutoBucketConfig({ openai: { apiKey: '', model: 'gpt-4o-mini' } }, saved)
  assert.equal(preserved.openai.apiKey, 'sk-secret-1234567890')
  assert.equal(preserved.openai.model, 'gpt-4o-mini')

  const cleared = sanitizeAutoBucketConfig({ openai: { clearApiKey: true } }, saved)
  assert.equal(cleared.openai.apiKey, '')

  const redacted = redactAutoBucketConfig(saved, { hasEnvKey: true, envBaseUrl: 'https://env.local/v1', envModel: 'env-mini' })
  assert.equal('apiKey' in redacted.openai, false)
  assert.equal(redacted.openai.hasApiKey, true)
  assert.equal(redacted.openai.apiKeyHint, 'sk-s••••7890')
  assert.equal(redacted.openai.hasEnvKey, true)
  assert.equal(redacted.openai.configured, true)
})

test('matchBucketByRules respects priority, matchMode (any/all), domains, exts, apps, and keywords', () => {
  const baskets = [
    { id: 'b-paper', title: '论文桶', status: 'active' },
    { id: 'b-swift', title: 'Swift 开发', status: 'active' },
  ]
  const rules = [
    {
      id: 'clip-rule-1',
      name: 'arXiv论文',
      enabled: true,
      matchMode: 'all',
      domains: ['arxiv.org'],
      exts: ['pdf'],
      apps: [],
      keywords: [],
      targetBasketId: 'b-paper',
      newBasketTitle: '',
    },
    {
      id: 'clip-rule-2',
      name: 'Swift代码',
      enabled: true,
      matchMode: 'any',
      apps: ['Xcode'],
      domains: [],
      exts: ['swift'],
      keywords: ['NSWindow'],
      targetBasketId: 'b-swift',
      newBasketTitle: '',
    },
    {
      id: 'clip-rule-3',
      name: '新建工具桶',
      enabled: true,
      matchMode: 'any',
      apps: [],
      domains: ['github.com'],
      exts: [],
      keywords: [],
      targetBasketId: '',
      newBasketTitle: 'GitHub 工具',
    },
  ]

  // matchMode='all' misses when only domain matches without pdf ext, then hits rule 3 if github.com
  const onlyArxiv = {
    id: 'i1',
    source: { label: 'Chrome', url: 'https://arxiv.org/abs/2501.0001' },
    attachment: { ext: '' },
    markdown: 'Abstract',
  }
  assert.equal(matchBucketByRules(onlyArxiv, baskets, rules), null)

  const arxivPdf = { ...onlyArxiv, attachment: { ext: 'pdf' } }
  const hit1 = matchBucketByRules(arxivPdf, baskets, rules)
  assert.equal(hit1.basketId, 'b-paper')
  assert.equal(hit1.method, 'rule')

  const swiftItem = { id: 'i2', source: { label: 'Antigravity', appName: 'Antigravity' }, markdown: 'NSWindow sizing' }
  const hit2 = matchBucketByRules(swiftItem, baskets, rules)
  assert.equal(hit2.basketId, 'b-swift')

  const ghItem = { id: 'i3', source: { label: 'Chrome', url: 'https://github.com/org/repo' }, markdown: 'README' }
  const hit3 = matchBucketByRules(ghItem, baskets, rules)
  assert.equal(hit3.createNew, true)
  assert.equal(hit3.newTitle, 'GitHub 工具')
})

test('extractJsonObject parses raw, fenced, and prose-wrapped JSON and rejects invalid output', () => {
  assert.deepEqual(extractJsonObject('{"results":[]}'), { results: [] })
  assert.deepEqual(extractJsonObject('结果如下：\n```json\n{"ok":true}\n```\n完成'), { ok: true })
  assert.deepEqual(extractJsonObject('说明 {"results":[{"itemId":"1"}]} 完毕'), { results: [{ itemId: '1' }] })
  assert.throws(() => extractJsonObject('no json here'))
})

test('listBucketModelSources enumerates dsh, .env openai-compat, and agent-hub providers', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'siling-clip-models-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    join(dir, '.env'),
    'SILING_LLM_BASE_URL=https://llm.local/v1\nSILING_LLM_MODEL=mini-fast\nSILING_LLM_API_KEY=sk-env-123456\n',
  )
  const fakeCtx = {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      stream: async function* () {},
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    agentHub: {
      listCompanionAgents: async () => [
        { id: 'codex', name: 'Codex', available: true, state: 'ready', readOnly: false, models: [{ id: 'gpt-5', name: 'GPT-5' }] },
        { id: 'chatgpt-web', name: 'ChatGPT Web', available: true, readOnly: false, models: [] },
        { id: 'ro', name: 'RO', available: true, readOnly: true, models: [] },
      ],
    },
  }
  const { sources } = await listBucketModelSources({ ctx: fakeCtx, root: dir, openaiCfg: {} })
  assert.equal(sources.length, 3)
  const dsh = sources.find((s) => s.id === 'dsh')
  assert.equal(dsh.available, true)
  assert.equal(dsh.defaultModel, 'deepseek::deepseek-chat')
  assert.equal(dsh.models[0].id, 'deepseek::deepseek-chat')

  const oai = sources.find((s) => s.id === 'openai-compat')
  assert.equal(oai.configured, true)
  assert.equal(oai.hasEnvKey, true)
  assert.equal(oai.envModel, 'mini-fast')

  const hub = sources.find((s) => s.id === 'agent-hub')
  assert.equal(hub.available, true)
  assert.equal(hub.providers.length, 1)
  assert.equal(hub.providers[0].id, 'codex')
})

test('invokeBucketModel supports dsh stream, openai-compat (with 400 retry), and agent-hub consultAgent', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'siling-clip-invoke-')))
  t.after(() => rm(dir, { recursive: true, force: true }))

  // 1. DSH stream
  const dshRes = await invokeBucketModel({
    ctx: {
      llm: {
        resolveModelInfo: () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
        stream: ({ reasoningEffort, provider, model }) => {
          assert.equal(provider, 'deepseek')
          assert.equal(model, 'deepseek-chat')
          assert.equal(reasoningEffort, 'low')
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: '{"results":[' }
            yield { type: 'text-delta', index: 0, text: ']}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    },
    root: dir,
    config: { source: 'dsh', dshModel: 'deepseek::deepseek-chat' },
    userPrompt: 'test',
  })
  assert.equal(dshRes.source, 'dsh')
  assert.equal(dshRes.model, 'deepseek::deepseek-chat')
  assert.deepEqual(extractJsonObject(dshRes.raw), { results: [] })

  // 2. OpenAI-compatible fetch with 400 fallback removing response_format
  let fetchCalls = 0
  const oaiRes = await invokeBucketModel({
    ctx: {},
    root: dir,
    config: {
      source: 'openai-compat',
      openai: { baseUrl: 'https://compat.example/v1', model: 'qwen-plus', apiKey: 'sk-test-key' },
    },
    userPrompt: 'test',
    fetchImpl: async (_url, init) => {
      fetchCalls += 1
      const body = JSON.parse(init.body)
      if (fetchCalls === 1) {
        assert.ok(body.response_format)
        return new Response('response_format unsupported', { status: 400 })
      }
      assert.equal(body.response_format, undefined)
      return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] })
    },
  })
  assert.equal(fetchCalls, 2)
  assert.equal(oaiRes.source, 'openai-compat')
  assert.equal(oaiRes.model, 'qwen-plus')

  // 3. AgentHub consultAgent (forces low effort, classify purpose, & >=30s timeout for cold ephemeral sessions)
  const hubRes = await invokeBucketModel({
    ctx: {
      agentHub: {
        consultAgent: async (req) => {
          assert.equal(req.targetProviderId, 'codex')
          assert.equal(req.model, 'gpt-5-mini')
          assert.equal(req.effort, 'low')
          assert.equal(req.purpose, 'classify')
          assert.equal(req.timeoutMs, 30_000)
          return { record: { response: '{"ok":true}', targetModel: 'gpt-5-mini' } }
        },
      },
    },
    root: dir,
    config: { source: 'agent-hub', hubProviderId: 'codex', hubModel: 'gpt-5-mini', timeoutMs: 15_000 },
    userPrompt: 'test',
  })
  assert.equal(hubRes.source, 'agent-hub')
  assert.equal(hubRes.model, 'codex/gpt-5-mini')
})

test('computeBucketPlan enforces confidence threshold, allowCreateBucket, active cap, and keeps rule hits on LLM error', async () => {
  const baskets = [
    { id: 'b-main', title: '默认篮', status: 'active', items: [] },
    { id: 'b-vla', title: 'VLA论文', status: 'active', items: [] },
  ]
  const items = [
    { id: 'i-rule', source: { label: 'Chrome', url: 'https://arxiv.org/abs/1' }, markdown: 'paper' },
    { id: 'i-low', source: { label: 'ChatGPT' }, markdown: '模糊内容' },
    { id: 'i-new-1', source: { label: 'ChatGPT' }, markdown: 'SwiftUI Window 1' },
    { id: 'i-new-2', source: { label: 'Codex' }, markdown: 'SwiftUI Window 2' },
  ]
  const cfg = {
    mode: 'rules-first',
    allowCreateBucket: true,
    maxActiveBuckets: 3,
    minConfidence: 0.7,
    rules: [{ name: '论文', domains: ['arxiv.org'], targetBasketId: 'b-vla' }],
  }

  const res = await computeBucketPlan({
    ctx: {},
    root: '/tmp',
    config: cfg,
    items,
    baskets,
    fromBasketId: 'b-main',
    llmCallerOverride: async () => ({
      source: 'dsh',
      model: 'test/mini',
      raw: JSON.stringify({
        results: [
          { itemId: 'i-low', decision: 'existing', basketId: 'b-vla', confidence: 0.45, reason: '不确定' },
          { itemId: 'i-new-1', decision: 'new', newTitle: 'SwiftUI', confidence: 0.91, reason: '界面讨论' },
          { itemId: 'i-new-2', decision: 'new', newTitle: 'swiftui', confidence: 0.88, reason: '同主题' },
        ],
      }),
    }),
  })
  assert.equal(res.plan.find((p) => p.itemId === 'i-rule').basketId, 'b-vla')
  assert.equal(res.plan.find((p) => p.itemId === 'i-low').decision, 'keep')
  assert.equal(res.plan.find((p) => p.itemId === 'i-new-1').createNew, true)
  // Canonicalizes case-insensitive duplicate new title within same budget slot
  assert.equal(res.plan.find((p) => p.itemId === 'i-new-2').createNew, true)
  assert.equal(res.plan.find((p) => p.itemId === 'i-new-2').newTitle, 'SwiftUI')

  // 3. Verify compact JSON prompt includes currentBasketId & unnamed flag for fallback-titled baskets
  const capturedPrompts = []
  await computeBucketPlan({
    ctx: {},
    root: '/tmp',
    config: { mode: 'llm', allowCreateBucket: true, maxActiveBuckets: 5, minConfidence: 0.6 },
    items: [{ id: 'x1', source: { label: 'x.com' }, markdown: 'VLA vs WAM paper' }],
    baskets: [{ id: 'b-unnamed', title: '', status: 'active', items: [{ source: { label: '飞书' }, markdown: 'foo' }] }],
    fromBasketId: 'b-unnamed',
    llmCallerOverride: async ({ userPrompt }) => {
      capturedPrompts.push(userPrompt)
      return { source: 'dsh', model: 'mock', raw: '{"results":[{"itemId":"x1","decision":"new","newTitle":"VLA与WAM","confidence":0.9,"reason":"论文主题"}]}' }
    },
  })
  assert.match(capturedPrompts[0], /"currentBasketId":"b-unnamed"/)
  assert.match(capturedPrompts[0], /"unnamed":true/)

  // LLM error preserves rule hits cleanly
  const errRes = await computeBucketPlan({
    ctx: {},
    root: '/tmp',
    config: cfg,
    items,
    baskets,
    fromBasketId: 'b-main',
    llmCallerOverride: async () => {
      throw new Error('rate limited')
    },
  })
  assert.match(errRes.llmError, /rate limited/)
  assert.equal(errRes.plan.find((p) => p.itemId === 'i-rule').basketId, 'b-vla')
  assert.equal(errRes.plan.find((p) => p.itemId === 'i-low').decision, 'keep')
})

test('registerClip end-to-end auto-bucketing, undo, basket tools, redaction, and agent tool actions', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'siling-clip-ab-')))
  t.after(() => rm(dir, { recursive: true, force: true }))

  let clipHandler
  let clipTool
  const hubEvents = []
  const fakeCtx = {
    agentHub: { notifyWorkspaceUpdated: (evt) => hubEvents.push(evt) },
    connection: {
      fetch: {
        register: (r) => {
          if (r.path === '/api/siling.clip') clipHandler = r.fetch
        },
      },
    },
    systemPrompt: { context() {} },
    tools: {
      register: (tool) => {
        if (tool.name === 'siling_clip') clipTool = tool
      },
    },
  }

  let llmCallCount = 0
  const { store } = registerClip(fakeCtx, { root: dir }, () => true, (s) => s, {
    storageDir: join(dir, 'clips'),
    llmCallerOverride: async ({ userPrompt }) => {
      llmCallCount += 1
      const jsonStart = userPrompt.indexOf('{')
      const parsed = jsonStart >= 0 ? JSON.parse(userPrompt.slice(jsonStart)) : {}
      const parsedItems = Array.isArray(parsed.items) ? parsed.items : []
      return {
        source: 'dsh',
        model: 'mock/fast',
        raw: JSON.stringify({
          results: parsedItems.map((it) => {
            if (/VLA|RT-2/i.test(it.excerpt)) {
              return { itemId: it.id, decision: 'new', newTitle: 'VLA专题', confidence: 0.92, reason: '具身模型主题' }
            }
            return { itemId: it.id, decision: 'new', newTitle: '前端工程', confidence: 0.86, reason: '前端架构主题' }
          }),
        }),
      }
    },
  })

  const callApi = async (body, expectedStatus = 200) => {
    const res = await clipHandler(
      new Request('http://127.0.0.1/api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    assert.equal(res.status, expectedStatus)
    return res.json()
  }

  // 1. Seed a target basket + configure auto-bucket (including redacted API key)
  const initial = await callApi({ session: 'browse-test', op: 'view' })
  const mainBasketId = initial.basket.id
  await callApi({
    session: 'browse-test',
    op: 'updateBasket',
    basketId: mainBasketId,
    title: '收件箱',
    description: '临时待分桶内容',
    keywords: ['temp'],
  })

  const cfgRes = await callApi({
    session: 'browse-test',
    op: 'config',
    autoBucket: {
      enabled: true,
      autoOnIngest: true,
      mode: 'rules-first',
      source: 'openai-compat',
      openai: { baseUrl: 'https://example.com/v1', model: 'fast', apiKey: 'sk-topsecret-9999' },
      allowCreateBucket: true,
      rules: [{ name: '论文规则', domains: ['arxiv.org'], newBasketTitle: '论文桶' }],
    },
  })
  assert.equal('apiKey' in cfgRes.config.autoBucket.openai, false)
  assert.equal(cfgRes.config.autoBucket.openai.hasApiKey, true)
  const rawDiskCfg = await readFile(join(dir, 'clips/config.json'), 'utf8')
  assert.match(rawDiskCfg, /sk-topsecret-9999/)

  // 2. Test connection
  const testRes = await callApi({ session: 'browse-test', op: 'testAutoBucketSource' })
  assert.equal(testRes.ok, true)

  // 3. Rule match routes synchronously during `op: 'add'` (fast for macOS Swift client!)
  const ruleAdd = await callApi({
    session: 'native-clipper',
    op: 'add',
    text: '论文摘要内容',
    url: 'https://arxiv.org/abs/2501.0001',
    appName: 'Google Chrome',
  })
  assert.equal(ruleAdd.basketTitle, '论文桶')
  assert.equal(ruleAdd.autoBucketEnabled, true)
  assert.equal(ruleAdd.autoBucketed.toBasketTitle, '论文桶')
  assert.equal(ruleAdd.autoBucketed.method, 'rule')
  assert.equal(ruleAdd.item.bucketMeta.method, 'rule')
  const paperBasketId = ruleAdd.basketId
  const ruleStatus = await callApi({ session: 'native-clipper', op: 'autoBucketStatus', itemId: ruleAdd.item.id })
  assert.equal(ruleStatus.status.state, 'moved')
  assert.equal(ruleStatus.status.method, 'rule')

  // 4. Explicit basketId respects manual choice (does NOT auto-bucket away!)
  const manualAdd = await callApi({
    session: 'native-clipper',
    op: 'add',
    basketId: mainBasketId,
    text: '强制留在收件箱的 arXiv 笔记',
    url: 'https://arxiv.org/abs/2501.0002',
  })
  assert.equal(manualAdd.basketId, mainBasketId)

  // 5. LLM fallback runs asynchronously without blocking `op: 'add'`, tracking pending -> moved
  const bgAdd = await callApi({
    session: 'native-clipper',
    op: 'add',
    text: 'VLA 与 RT-2 动作分词架构对比',
    appName: 'ChatGPT',
  })
  assert.equal(bgAdd.autoBucketEnabled, true)
  assert.equal(bgAdd.autoBucketPending, true)
  assert.equal(bgAdd.basketId, mainBasketId)
  await store.flushPendingAutoBucket()
  assert.ok(llmCallCount >= 1)
  assert.ok(hubEvents.some((e) => e.action === 'clip.autoBucket'))
  const bgStatus = await callApi({ session: 'native-clipper', op: 'autoBucketStatus', itemId: bgAdd.item.id })
  assert.equal(bgStatus.status.state, 'moved')
  assert.equal(bgStatus.status.toBasketTitle, 'VLA专题')
  assert.ok(bgStatus.status.undoId)

  const afterBg = await callApi({ session: 'browse-test', op: 'view' })
  const vlaSummary = afterBg.baskets.find((b) => b.title === 'VLA专题')
  assert.ok(vlaSummary, 'Expected background auto-bucket to create VLA专题 basket')
  assert.equal(vlaSummary.count, 1)

  // 6. Manual previewAutoBucket does NOT mutate; applyBucketPlan creates deduped bucket & undoMove restores cleanly
  await callApi({
    session: 'native-clipper',
    op: 'add',
    basketId: mainBasketId,
    text: 'React Portal 与前端工程架构',
    appName: 'Codex',
  })
  const preview = await callApi({
    session: 'browse-test',
    op: 'previewAutoBucket',
    basketId: mainBasketId,
  })
  assert.ok(preview.plan.length >= 1)
  const beforeApply = await callApi({ session: 'browse-test', op: 'view', basketId: mainBasketId })
  assert.equal(beforeApply.basket.items.length, 2)

  const fePlan = preview.plan.filter((p) => p.newTitle === '前端工程')
  const applied = await callApi({ session: 'browse-test', op: 'applyBucketPlan', plan: fePlan })
  assert.equal(applied.movedCount, 1)
  assert.equal(applied.createdCount, 1)
  assert.ok(applied.undoId)

  const undone = await callApi({ session: 'browse-test', op: 'undoMove', undoId: applied.undoId })
  assert.equal(undone.restoredCount, 1)
  assert.equal(undone.removedEmptyCount, 1)
  assert.equal(undone.baskets.some((b) => b.title === '前端工程'), false)

  // 7. Merge, delete (refuses sole / migrates items), pruneEmptyBaskets, and batch removeItems
  const merged = await callApi({
    session: 'browse-test',
    op: 'mergeBaskets',
    sourceBasketId: vlaSummary.id,
    targetBasketId: paperBasketId,
    deleteSource: false,
  })
  assert.equal(merged.mergedCount, 1)
  const pruned = await callApi({ session: 'browse-test', op: 'pruneEmptyBaskets' })
  assert.equal(pruned.removedCount, 1)

  const delNonEmpty = await callApi({
    session: 'browse-test',
    op: 'deleteBasket',
    basketId: paperBasketId,
    moveItemsToBasketId: mainBasketId,
  })
  assert.equal(delNonEmpty.movedCount, 2)
  await callApi({ session: 'browse-test', op: 'deleteBasket', basketId: mainBasketId }, 400)

  // 8. Agent `siling_clip` tool supports auto_bucket (dryRun) + move_items + manage_basket metadata
  const toolManage = JSON.parse(
    await clipTool.execute(
      { action: 'manage_basket', basketId: mainBasketId, description: '核心主题', keywords: ['VLA', 'React'], status: 'active' },
      { agent: { session: { id: 'siling-clip-00000000-0000-0000-0000-000000000000' } } },
    ),
  )
  assert.equal(toolManage.description, '核心主题')
  assert.deepEqual(toolManage.keywords, ['VLA', 'React'])

  const toolDryRun = JSON.parse(
    await clipTool.execute(
      { action: 'auto_bucket', basketId: mainBasketId, dryRun: true },
      { agent: { session: { id: 'siling-clip-00000000-0000-0000-0000-000000000000' } } },
    ),
  )
  assert.match(toolDryRun.status, /预览/)

  const toolMove = JSON.parse(
    await clipTool.execute(
      { action: 'move_items', fromBasketId: mainBasketId, itemId: manualAdd.item.id, createNew: true, newTitle: '工具新建桶' },
      { agent: { session: { id: 'siling-clip-00000000-0000-0000-0000-000000000000' } } },
    ),
  )
  assert.equal(toolMove.movedTo.title, '工具新建桶')
  assert.equal(toolMove.movedCount, 1)
})
