import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentHub } from '../agent-hub/hub.mjs'
import { makeSessionKey } from '../agent-hub/contract.mjs'
import { AntigravityProvider } from '../agent-plugins/antigravity/index.mjs'
import { CodexProvider } from '../agent-plugins/codex/index.mjs'
import { DshProvider } from '../agent-plugins/dsh/index.mjs'
import {
  appendOptimisticTurn,
  applyLiveEventToSession,
  createOptimisticTurn,
  getCachedSessionDetail,
  mergeOptimisticTurnsIntoSession,
  removeCachedSessionDetail,
  removeOptimisticTurn,
  setCachedSessionDetail,
} from '../workspace/agents/uaw-api.mjs'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

test('Optimistic turn lifecycle reconciles cleanly across Antigravity (initialItems), Codex (delayed user_message), reload, and rollback', () => {
  // 1. Antigravity / ChatGPT Web style: turn.started includes initialItems with user_message
  const opt1 = createOptimisticTurn({
    text: '优化发送体验',
    attachments: [{ id: 'a1', name: 'shot.png', isImage: true, assetUrl: 'api/uaw.asset?id=a1' }],
    references: [{ path: 'src/composer.jsx' }],
    quotes: [{ id: 'q1', text: '旧逻辑等待 RPC 完成才清空输入框' }],
    stage: 'sending',
  })
  assert.equal(opt1.__optimistic, true)
  assert.equal(opt1.items[0].text, '@src/composer.jsx\n\n优化发送体验')

  let sess = appendOptimisticTurn({ sessionKey: 'agy:local:s1', status: 'idle', turns: [] }, opt1)
  assert.equal(sess.status, 'running')
  assert.equal(sess.turns.length, 1)

  // Cache must strip unconfirmed optimistic turns
  setCachedSessionDetail('agy:local:s1', sess)
  assert.equal(getCachedSessionDetail('agy:local:s1')?.data?.turns?.length, 0)
  removeCachedSessionDetail('agy:local:s1')

  // Background session.reloaded arriving mid-send must NOT wipe the optimistic turn
  sess = mergeOptimisticTurnsIntoSession({ sessionKey: 'agy:local:s1', status: 'idle', turns: [] }, sess)
  assert.equal(sess.status, 'running')
  assert.equal(sess.turns.length, 1)
  assert.equal(sess.turns[0].id, opt1.id)

  // Server emits turn.started with initialItems (without quotes hydrated yet)
  sess = applyLiveEventToSession(sess, {
    type: 'turn.started',
    turnId: 'agy-real-1',
    initialItems: [{ id: 'agy-real-1-user', type: 'user_message', text: '@src/composer.jsx\n\n优化发送体验', attachments: [] }],
  })
  assert.equal(sess.turns.length, 1, 'Must adopt optimistic turn without creating a duplicate turn')
  assert.equal(sess.turns[0].id, 'agy-real-1')
  assert.equal(sess.turns[0].__optimistic, undefined)
  assert.equal(sess.turns[0].items.length, 1, 'Must replace optimistic user_message in place')
  assert.equal(sess.turns[0].items[0].id, 'agy-real-1-user')
  assert.equal(sess.turns[0].items[0].attachments.length, 1, 'Must preserve optimistic attachments fallback')
  assert.equal(sess.turns[0].items[0].quotes.length, 1, 'Must preserve optimistic quotes fallback')

  // 2. Codex / DSH style: turn.started has NO initialItems, followed by item.upsert(user_message)
  const opt2 = createOptimisticTurn({ text: '第二轮问题', stage: 'sending' })
  sess = appendOptimisticTurn({ ...sess, status: 'idle' }, opt2)
  assert.equal(sess.turns.length, 2)

  sess = applyLiveEventToSession(sess, { type: 'turn.started', turnId: 'codex-real-2' })
  assert.equal(sess.turns.length, 2)
  assert.equal(sess.turns[1].id, 'codex-real-2')
  assert.equal(sess.turns[1].items.length, 1)
  assert.equal(sess.turns[1].items[0].__optimisticItem, true)

  sess = applyLiveEventToSession(sess, {
    type: 'item.upsert',
    turnId: 'codex-real-2',
    item: { id: 'codex-u-2', type: 'user_message', text: '第二轮问题' },
  })
  assert.equal(sess.turns[1].items.length, 1, 'Delayed user_message upsert must replace optimistic item without duplicating')
  assert.equal(sess.turns[1].items[0].id, 'codex-u-2')
  assert.equal(sess.turns[1].items[0].__optimisticItem, undefined)

  // 3. Error rollback removes optimistic turn and restores idle status
  const opt3 = createOptimisticTurn({ text: '会失败的消息', stage: 'sending' })
  let failedSess = appendOptimisticTurn({ sessionKey: 'agy:local:s2', status: 'idle', turns: [] }, opt3)
  assert.equal(failedSess.status, 'running')
  failedSess = removeOptimisticTurn(failedSess, opt3.id)
  assert.equal(failedSess.turns.length, 0)
  assert.equal(failedSess.status, 'idle')
})

test('AgentHub.prewarmSession returns immediately, deduplicates, skips unavailable runtimes, and sendPrompt uses fast cache + early busy lock', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-send-speed-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), enableBridgeServer: false })
  await hub.init()

  let prewarmCalls = 0
  let providerLoadCalls = 0
  let resolvePrewarm = null
  let resolveSendGate = null
  const sentPrompts = []

  const provider = {
    id: 'codex',
    name: 'Codex',
    protocol: 'mock/1.0',
    capabilities: { sessionList: true, sessionResume: true, streaming: true, interrupt: true },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true }
    },
    async getConfig() {
      return { current: { model: 'm1', effort: 'high', mode: 'default' }, models: [{ id: 'm1', name: 'M1' }] }
    },
    async listSessions() {
      return [{ nativeSessionId: 's1', title: 'S1', cwd: temp, updatedAt: '2026-12-25T06:00:00Z' }]
    },
    async createSession() {
      return { nativeSessionId: 's1', title: 'S1', cwd: temp, turns: [] }
    },
    async loadSession(id) {
      providerLoadCalls++
      return {
        nativeSessionId: id,
        title: 'S1',
        cwd: temp,
        updatedAt: '2026-12-25T06:00:00Z',
        turns: [{ id: 't0', status: 'completed', items: [{ id: 'u0', type: 'user_message', text: 'old' }] }],
      }
    },
    async prewarm() {
      prewarmCalls++
      await new Promise((r) => {
        resolvePrewarm = r
      })
    },
    async sendPrompt(id, input) {
      sentPrompts.push({ id, text: input.text })
      if (resolveSendGate) {
        await resolveSendGate
      }
      return { turnId: `turn-${sentPrompts.length}` }
    },
  }

  hub.registerProvider(provider)
  try {
    const key = makeSessionKey('codex', 'local', 's1')
    await hub.syncProviderSessions('codex', 'local', { force: true, emitSessionsSynced: false })
    // Populate disk cache then evict RAM liveSessions
    await hub.loadSession(key, { fast: true })
    await sleep(60)
    hub.liveSessions.delete(key)
    const loadsBefore = providerLoadCalls

    // 1. prewarmSession returns synchronously without awaiting slow provider.prewarm & deduplicates
    const t0 = Date.now()
    const pw1 = hub.prewarmSession({ sessionKey: key, cwd: temp })
    const pw2 = hub.prewarmSession({ sessionKey: key, cwd: temp })
    assert.ok(Date.now() - t0 < 50, 'prewarmSession must not block caller')
    assert.equal(pw1.started, true)
    assert.equal(pw2.started, false)
    await sleep(30)
    assert.equal(prewarmCalls, 1)
    assert.equal(hub.liveSessions.has(key), true, 'prewarm should hydrate evicted session from SSD disk cache')
    assert.equal(providerLoadCalls, loadsBefore, 'disk cache hydration must not hit provider.loadSession')
    resolvePrewarm?.()
    await sleep(20)

    // 2. Skip prewarm when cached runtime status is unavailable
    hub.statusCache.set('codex:local', { state: 'unavailable' })
    const pwSkip = hub.prewarmSession({ sessionKey: key })
    assert.equal(pwSkip.skipped, true)
    assert.equal(prewarmCalls, 1)
    hub.statusCache.set('codex:local', { state: 'ready' })

    // 3. Evict RAM again -> sendPrompt hydrates via fast disk cache (0 provider.loadSession)
    //    AND marks session busy immediately so concurrent enqueue queues instead of racing
    hub.liveSessions.delete(key)
    let releaseSend
    resolveSendGate = new Promise((r) => {
      releaseSend = r
    })
    const sendPromise = hub.sendPrompt(key, { text: 'first fast message' })
    assert.equal(hub.isSessionBusy(key), true, 'sendPrompt must mark session busy immediately before async steps')

    const enqRes = await hub.enqueuePrompt(key, { text: 'second queued while first sending' })
    assert.equal(enqRes.queued, true, 'Concurrent enqueue during sendPrompt preparation must queue safely')
    assert.equal(sentPrompts.length <= 1, true)

    releaseSend()
    await sendPromise
    assert.equal(providerLoadCalls, loadsBefore, 'sendPrompt must use fast disk cache instead of provider.loadSession')
    assert.equal(sentPrompts.length, 1)
    assert.equal(sentPrompts[0].text, 'first fast message')
  } finally {
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('CodexProvider & AntigravityProvider deduplicate concurrent _ensureConnection / resume and eliminate redundant config RPCs', async () => {
  // 1. CodexProvider: _ensureThreadResumed deduplicates concurrent prewarm + sendPrompt
  const codex = new CodexProvider({ idleTimeoutMs: 0 })
  let codexResumeCalls = 0
  let releaseCodexResume
  const fakeCodexConn = {
    ready: true,
    loadedThreads: new Set(),
    rpc: {
      closed: false,
      async request(method, params) {
        if (method === 'thread/resume') {
          codexResumeCalls++
          await new Promise((r) => {
            releaseCodexResume = r
          })
          return { thread: { id: params.threadId } }
        }
        if (method === 'turn/start') return { turn: { id: 'codex-t-1' } }
        return {}
      },
    },
  }
  codex._ensureConnection = async () => fakeCodexConn
  const pPrewarm = codex.prewarm({ targetId: 'local', nativeSessionId: 'thr-dup' })
  const pSend = codex.sendPrompt('thr-dup', { text: 'hello' }, { targetId: 'local' })
  await sleep(20)
  assert.equal(codexResumeCalls, 1, 'Concurrent prewarm + sendPrompt must issue only ONE thread/resume RPC')
  releaseCodexResume()
  const sendOut = await pSend
  await pPrewarm
  assert.equal(sendOut.turnId, 'codex-t-1')
  await codex.dispose()

  // 2. AntigravityProvider: createSession skips updateConfig when defaults match, updateConfig parallelizes model+mode,
  //    sendPrompt skips config RPC when live config matches, and _ensureAcpSessionAttached deduplicates!
  const agy = new AntigravityProvider({ idleTimeoutMs: 0 })
  const rpcLog = []
  let activeParallel = 0
  let maxParallel = 0
  let resumeCalls = 0
  let releaseAgyResume
  const baseConfigOptions = [
    {
      id: 'model',
      currentValue: 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-pro', name: 'Gemini 4 Pro' },
      ],
    },
    {
      id: 'thought_level',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'mode',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ]
  const fakeAgyConn = {
    targetId: 'local',
    target: { id: 'local', kind: 'local' },
    ready: true,
    authVerified: true,
    loadedSessions: new Set(),
    rpc: {
      closed: false,
      async request(method, params) {
        rpcLog.push({ method, params })
        if (method === 'session/new') {
          return { sessionId: 'agy-new-1', configOptions: baseConfigOptions }
        }
        if (method === 'session/resume') {
          resumeCalls++
          await new Promise((r) => {
            releaseAgyResume = r
          })
          return { sessionId: params.sessionId, configOptions: baseConfigOptions }
        }
        if (method === 'session/set_config_option') {
          activeParallel++
          if (activeParallel > maxParallel) maxParallel = activeParallel
          await sleep(30)
          activeParallel--
          return {
            configOptions: baseConfigOptions.map((opt) =>
              opt.id === params.configId ? { ...opt, currentValue: params.value } : opt,
            ),
          }
        }
        if (method === 'session/prompt') {
          return { stopReason: 'end_turn' }
        }
        return {}
      },
    },
  }
  agy._ensureConnection = async () => fakeAgyConn

  // 2a. createSession with matching model/effort/mode + permissionProfile:'default' -> ZERO set_config_option RPCs!
  await agy.createSession({
    targetId: 'local',
    cwd: '/tmp',
    model: 'gemini-4-neon',
    effort: 'high',
    mode: 'default',
    permissionProfile: 'default',
  })
  assert.equal(
    rpcLog.filter((r) => r.method === 'session/set_config_option').length,
    0,
    'createSession must skip session/set_config_option when defaults already match',
  )

  // 2b. sendPrompt with matching model/effort/mode/permissionProfile -> ZERO set_config_option RPCs!
  await agy.sendPrompt(
    'agy-new-1',
    { text: 'hi' },
    { targetId: 'local', model: 'gemini-4-neon', effort: 'high', mode: 'default', permissionProfile: 'default' },
  )
  assert.equal(
    rpcLog.filter((r) => r.method === 'session/set_config_option').length,
    0,
    'sendPrompt must skip session/set_config_option when live config already matches',
  )

  // 2c. updateConfig changing BOTH model and mode runs them in parallel!
  await agy.updateConfig({ model: 'gemini-4-pro', mode: 'plan' }, 'local', 'agy-new-1')
  assert.equal(maxParallel, 2, 'updateConfig should apply model and mode in parallel')

  // 2d. Concurrent prewarm + _ensureAcpSessionAttached on another session issues only ONE session/resume
  const a1 = agy.prewarm({ targetId: 'local', nativeSessionId: 'agy-existing-2', cwd: '/tmp' })
  const a2 = agy._ensureAcpSessionAttached('agy-existing-2', { targetId: 'local', cwd: '/tmp' })
  await sleep(20)
  assert.equal(resumeCalls, 1, 'Concurrent prewarm + attach must issue only ONE session/resume RPC')
  releaseAgyResume()
  await Promise.all([a1, a2])
  await agy.dispose()

  // 3. DshProvider: updateConfig short-circuits without redundant getConfig when unchanged, and prewarm resolves agent
  let getConfigCalls = 0
  let selectModelCalls = 0
  let resolvedAgentIds = []
  const dsh = new DshProvider({
    sessions: { get: () => null },
    agents: { get: () => null },
    sessionController: {
      modelCatalog: async () => ({
        default: { provider: 'g', model: 'm' },
        groups: [{ id: 'g', name: 'G', models: [{ id: 'm', name: 'M' }] }],
      }),
      selectModel: async () => {
        selectModelCalls++
      },
      resolveAgent: async (id) => {
        resolvedAgentIds.push(id)
        return { agent: {} }
      },
    },
    permissionPresets: { catalog: () => ({ options: [], defaultPreset: 'workspace-write' }) },
  })
  const origGetConfig = dsh.getConfig.bind(dsh)
  dsh.getConfig = async (...args) => {
    getConfigCalls++
    return origGetConfig(...args)
  }
  await dsh.updateConfig({ model: 'g::m' }, 'local', 'dsh-s-1')
  assert.equal(selectModelCalls, 0, 'DshProvider.updateConfig should not call selectModel when model is unchanged')
  assert.equal(getConfigCalls, 1, 'DshProvider.updateConfig should not call getConfig twice when unchanged')
  await dsh.prewarm({ nativeSessionId: 'dsh-s-1' })
  assert.deepEqual(resolvedAgentIds, ['dsh-s-1'])
})

test('AntigravityProvider._ensureConnection deduplicates concurrent cold starts during initialize', async () => {
  let spawnCount = 0
  const agy = new AntigravityProvider({
    binaryOverride: '/mock/agy',
    appDataDir: 'antigravity-cli',
    idleTimeoutMs: 0,
    spawnProcess() {
      spawnCount++
      const stdout = new PassThrough()
      const stdin = new PassThrough()
      const stderr = new PassThrough()
      stdin.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
          const msg = JSON.parse(line)
          if (msg.method === 'initialize') {
            setTimeout(() => {
              stdout.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { agentInfo: { name: 'Mock AGY', version: '1.0' } },
                }) + '\n',
              )
            }, 40)
          }
        }
      })
      return {
        stdout,
        stdin,
        stderr,
        transportInfo: { pid: 99999 },
        kill() {
          stdout.end()
          stdin.end()
          stderr.end()
        },
      }
    },
  })
  agy.resolvedLocalBinary = '/mock/agy'
  try {
    const [c1, c2, c3] = await Promise.all([
      agy._ensureConnection('local'),
      agy._ensureConnection('local'),
      agy._ensureConnection('local'),
    ])
    assert.equal(spawnCount, 1, '3 concurrent _ensureConnection calls must spawn ONLY 1 process')
    assert.equal(c1, c2)
    assert.equal(c2, c3)
    assert.equal(c1.ready, true)
  } finally {
    await agy.dispose()
  }
})
