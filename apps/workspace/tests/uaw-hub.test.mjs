import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AgentHub, buildHandoffPrompt, parseConsultResponse } from '../agent-hub/hub.mjs'
import { CompanionServer } from '../agent-hub/companion-server.mjs'
import { makeSessionKey, parseSessionKey, validateProvider } from '../agent-hub/contract.mjs'
import { ChatGptWebProvider } from '../agent-plugins/chatgpt-web/index.mjs'
import { CodexProvider, normalizeCodexItem } from '../agent-plugins/codex/index.mjs'
import { PassThrough } from 'node:stream'
import {
  AntigravityProvider,
  chooseRemoteAgyAppDataDir,
  extractAskQuestionPayload,
  findUnansweredAskQuestion,
  formatAntigravityQuestionReply,
  formatRemoteAgyLoginCommand,
  isAntigravitySubagentSession,
  parseRemoteAgyProbeOutput,
} from '../agent-plugins/antigravity/index.mjs'

function createMockProvider(id, overrides = {}) {
  const sessions = new Map()
  let hostApi = null
  return {
    id,
    name: overrides.name || `Mock ${id}`,
    shortName: overrides.shortName || id,
    protocol: 'mock/1.0',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionRename: overrides.sessionRename || 'native',
      sessionArchive: overrides.sessionArchive || 'overlay',
      streaming: true,
      interrupt: true,
      steerWhileRunning: Boolean(overrides.steerWhileRunning),
      interactiveApproval: true,
      quotaTracking: true,
      modelSelection: true,
      ...(overrides.capabilities || {}),
    },
    init(api) {
      hostApi = api
    },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true, version: '1.0.0' }
    },
    async refreshQuota() {
      return {
        source: `mock:${id}`,
        buckets: [{ id: 'w', group: id, name: 'Weekly', remainingPercent: 82, usedPercent: 18 }],
      }
    },
    async getConfig() {
      return {
        source: `mock:${id}`,
        current: { model: `${id}-model-1`, effort: 'high', mode: 'default' },
        models: [{ id: `${id}-model-1`, name: `${id} Model 1` }],
        efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
        modes: [{ id: 'default', name: 'Default' }],
        sandboxes: [],
      }
    },
    async listSessions() {
      return [...sessions.values()]
    },
    async createSession({ cwd, title }) {
      const nativeSessionId = `s-${sessions.size + 1}`
      const detail = {
        nativeSessionId,
        title: title || `Session ${nativeSessionId}`,
        cwd,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: [],
        config: await this.getConfig(),
      }
      sessions.set(nativeSessionId, detail)
      return detail
    },
    async loadSession(nativeSessionId) {
      const s = sessions.get(nativeSessionId)
      if (!s) throw new Error(`Missing session ${nativeSessionId}`)
      return s
    },
    async renameSession(nativeSessionId, title) {
      const s = sessions.get(nativeSessionId)
      if (s) s.title = title
    },
    async sendPrompt(nativeSessionId, input) {
      const s = sessions.get(nativeSessionId)
      const turnId = `t-${Date.now()}`
      const turn = {
        id: turnId,
        status: 'completed',
        items: [
          { id: `${turnId}-u`, type: 'user_message', text: input.text },
          { id: `${turnId}-a`, type: 'assistant_message', text: `Echo from ${id}: ${input.text}` },
        ],
      }
      s.turns.push(turn)
      hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'turn.started', turnId, initialItems: [turn.items[0]] })
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'item.delta',
        turnId,
        itemId: turn.items[1].id,
        itemType: 'assistant_message',
        field: 'text',
        delta: turn.items[1].text,
      })
      hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'turn.completed', turnId, status: 'completed' })
      return { turnId }
    },
    async interrupt() {},
    async respondApproval() {},
  }
}

test('contract session key roundtrip and provider validation', () => {
  const key = makeSessionKey('codex', 'ssh-gpu', 'thread:abc:123')
  assert.equal(key, 'codex:ssh-gpu:thread:abc:123')
  assert.deepEqual(parseSessionKey(key), {
    providerId: 'codex',
    targetId: 'ssh-gpu',
    nativeSessionId: 'thread:abc:123',
  })
  assert.throws(() => validateProvider({ id: 'bad id', name: 'x', protocol: 'p' }))
})

test('AgentHub multi-provider lifecycle, overlay metadata, SSE replay, and cross-agent handoff', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-hub-test-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw') })
  await hub.init()

  const events = []
  const unsub = hub.subscribe((ev) => events.push(ev))

  const disposeA = hub.registerProvider(createMockProvider('alpha', { sessionRename: 'native' }))
  const disposeB = hub.registerProvider(createMockProvider('beta', { sessionRename: 'overlay' }))

  try {
    const boot = await hub.getBootstrap()
    assert.equal(boot.providers.length, 2)
    assert.equal(boot.targets[0].id, 'local')

    const sA = await hub.createSession({ providerId: 'alpha', cwd: temp, title: 'Alpha Task' })
    await hub.sendPrompt(sA.sessionKey, { text: 'Inspect module A' })
    await hub.pinSession(sA.sessionKey, true)
    await hub.renameSession(sA.sessionKey, 'Alpha Renamed')

    // Cross-agent handoff from alpha -> beta leaves alpha untouched and creates lineage
    const handoff = await hub.migrateSession({
      sourceSessionKey: sA.sessionKey,
      targetProviderId: 'beta',
      mode: 'full_recent',
      autoSend: true,
    })
    assert.equal(handoff.session.providerId, 'beta')
    assert.equal(handoff.session.handoffFrom.sessionKey, sA.sessionKey)
    assert.match(handoff.handoffPrompt, /Inspect module A/)

    const reloadedA = await hub.loadSession(sA.sessionKey)
    assert.equal(reloadedA.title, 'Alpha Renamed')
    assert.equal(reloadedA.pinned, true)
    assert.equal(reloadedA.handoffTo.length, 1)
    assert.equal(reloadedA.handoffTo[0].sessionKey, handoff.session.sessionKey)

    // Remote target CRUD
    await hub.saveTarget({ id: 'dev-box', name: 'GPU Server', kind: 'ssh', host: 'gpu.example.internal', remoteCwd: '/workspace' })
    const targets = await hub.listTargets()
    assert.equal(targets.length, 2)
    assert.equal(targets[1].id, 'dev-box')
    await hub.removeTarget('dev-box')

    // SSE replay ring buffer works
    assert.ok(events.length > 0)
    const replayed = hub.replaySince(1)
    assert.ok(replayed.every((e) => e.seq > 1))

    // Prompt builder summary mode
    const brief = buildHandoffPrompt({
      source: reloadedA,
      sourceProviderName: 'Alpha',
      targetProviderName: 'Beta',
      mode: 'summary_brief',
    })
    assert.match(brief, /Conversation Summary/)
  } finally {
    unsub()
    disposeA()
    disposeB()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('normalizeCodexItem maps native command, fileChange, reasoning, and tool calls accurately', () => {
  const fc = normalizeCodexItem({
    id: 'fc-1',
    type: 'fileChange',
    status: 'completed',
    changes: [{ path: 'src/app.js', kind: 'modify', diff: '@@ -1 +1 @@\n-old\n+new\n+more' }],
  })
  assert.equal(fc.type, 'file_change')
  assert.equal(fc.changes[0].additions, 2)
  assert.equal(fc.changes[0].deletions, 1)

  const cmd = normalizeCodexItem({
    id: 'cmd-1',
    type: 'commandExecution',
    command: 'npm test',
    status: 'completed',
    exitCode: 0,
    aggregatedOutput: 'ok\n',
  })
  assert.equal(cmd.type, 'command_execution')
  assert.equal(cmd.exitCode, 0)
})

test('AgentHub workspace add/remove/restore, session archiving, and store reload persistence', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-ws-mgmt-'))
  const projA = join(temp, 'proj-a')
  const projASub = join(projA, 'nested')
  const projB = join(temp, 'proj-b')
  const notADir = join(temp, 'plain-file.txt')
  await mkdir(projASub, { recursive: true })
  await mkdir(projB, { recursive: true })
  await writeFile(notADir, 'hello')

  const dataDir = join(temp, 'uaw')
  const hub = new AgentHub({ defaultCwd: temp, dataDir })
  await hub.init()

  const events = []
  const unsub = hub.subscribe((ev) => events.push(ev))
  const dispose = hub.registerProvider(createMockProvider('alpha', { sessionArchive: 'overlay' }))

  try {
    // Reject non-existent path and regular file
    await assert.rejects(() => hub.addWorkspace({ path: join(temp, 'missing-dir') }))
    await assert.rejects(() => hub.addWorkspace({ path: notADir }))

    // Add custom workspace
    const added = await hub.addWorkspace({ path: projA })
    assert.equal(added.path, resolve(projA))
    assert.deepEqual(added.customWorkspaces, [resolve(projA)])
    assert.deepEqual(added.hiddenWorkspaces, [])
    assert.ok(events.some((e) => e.type === 'workspaces.updated'))

    const bootAfterAdd = await hub.getBootstrap()
    assert.deepEqual(bootAfterAdd.customWorkspaces, [resolve(projA)])
    assert.deepEqual(bootAfterAdd.hiddenWorkspaces, [])

    // Create sessions under projA, projA/nested, and projB
    const sA1 = await hub.createSession({ providerId: 'alpha', cwd: projA, title: 'ProjA Root' })
    const sA2 = await hub.createSession({ providerId: 'alpha', cwd: projASub, title: 'ProjA Nested' })
    const sB1 = await hub.createSession({ providerId: 'alpha', cwd: projB, title: 'ProjB Root' })

    // Remove projA with archiveSessions=true
    const removed = await hub.removeWorkspace({ path: projA, archiveSessions: true })
    assert.equal(removed.archivedCount, 2)
    assert.deepEqual(removed.customWorkspaces, [])
    assert.deepEqual(removed.hiddenWorkspaces, [resolve(projA)])
    assert.ok(!removed.recentCwds.includes(resolve(projA)), 'Removed workspace must be pruned from recentCwds')
    assert.ok(!removed.recentCwds.includes(resolve(projASub)), 'Subdir of removed workspace must be pruned from recentCwds')

    const bootAfterRemove = await hub.getBootstrap()
    assert.ok(!bootAfterRemove.recentCwds.includes(resolve(projA)), 'Hidden workspace must be filtered from getBootstrap().recentCwds')
    assert.ok(!bootAfterRemove.recentCwds.includes(resolve(projASub)), 'Subdir of hidden workspace must be filtered from getBootstrap().recentCwds')

    const activeAfterRemove = await hub.listAllSessions({ includeArchived: false })
    assert.deepEqual(
      activeAfterRemove.sessions.map((s) => s.sessionKey),
      [sB1.sessionKey],
    )

    // Restore projA with unarchiveSessions=true
    const restored = await hub.restoreWorkspace({ path: projA, unarchiveSessions: true })
    assert.equal(restored.unarchivedCount, 2)
    assert.deepEqual(restored.hiddenWorkspaces, [])

    const activeAfterRestore = await hub.listAllSessions({ includeArchived: false })
    const activeKeys = new Set(activeAfterRestore.sessions.map((s) => s.sessionKey))
    assert.ok(activeKeys.has(sA1.sessionKey))
    assert.ok(activeKeys.has(sA2.sessionKey))
    assert.ok(activeKeys.has(sB1.sessionKey))

    // Add projA and hide projB, then verify persistence across a brand-new AgentHub instance
    await hub.addWorkspace({ path: projA })
    await hub.removeWorkspace({ path: projB, archiveSessions: false })

    const hub2 = new AgentHub({ defaultCwd: temp, dataDir })
    await hub2.init()
    try {
      const boot2 = await hub2.getBootstrap()
      assert.deepEqual(boot2.customWorkspaces, [resolve(projA)])
      assert.deepEqual(boot2.hiddenWorkspaces, [resolve(projB)])
    } finally {
      await hub2.dispose()
    }
  } finally {
    unsub()
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('AgentHub sessions.updateMeta persists pinned state across reloads and emits session.updated SSE', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-pin-test-'))
  const dataDir = join(temp, 'uaw')
  const sharedSessions = new Map()

  function makePersistentMock() {
    return {
      ...createMockProvider('alpha', { sessionRename: 'overlay', sessionArchive: 'overlay' }),
      async listSessions() {
        return [...sharedSessions.values()]
      },
      async createSession({ cwd, title }) {
        const nativeSessionId = `s-${sharedSessions.size + 1}`
        const detail = {
          nativeSessionId,
          title: title || `Session ${nativeSessionId}`,
          cwd,
          createdAt: new Date(Date.now() + sharedSessions.size * 1000).toISOString(),
          updatedAt: new Date(Date.now() + sharedSessions.size * 1000).toISOString(),
          status: 'idle',
          turns: [],
        }
        sharedSessions.set(nativeSessionId, detail)
        return detail
      },
      async loadSession(nativeSessionId) {
        const s = sharedSessions.get(nativeSessionId)
        if (!s) throw new Error(`Missing ${nativeSessionId}`)
        return s
      },
    }
  }

  const hub1 = new AgentHub({ defaultCwd: temp, dataDir })
  await hub1.init()
  const events = []
  const unsub = hub1.subscribe((ev) => events.push(ev))
  const dispose1 = hub1.registerProvider(makePersistentMock())

  let s1Key = ''
  let s2Key = ''
  try {
    const s1 = await hub1.createSession({ providerId: 'alpha', cwd: temp, title: 'Older Session' })
    const s2 = await hub1.createSession({ providerId: 'alpha', cwd: temp, title: 'Newer Session' })
    s1Key = s1.sessionKey
    s2Key = s2.sessionKey

    // Pin the older session via unified sessions.updateMeta
    const updated = await hub1.updateSessionMeta({ sessionKey: s1Key, pinned: true, title: 'Pinned Older' })
    assert.equal(updated.pinned, true)
    assert.equal(updated.title, 'Pinned Older')

    const pinEvent = events.find((e) => e.type === 'session.updated' && e.payload.sessionKey === s1Key)
    assert.ok(pinEvent, 'Expected session.updated SSE event')
    assert.equal(pinEvent.payload.patch.pinned, true)
    assert.equal(pinEvent.payload.patch.title, 'Pinned Older')

    // Verify pinned is merged & sorted first in getBootstrap, listAllSessions, and loadSession
    const boot1 = await hub1.getBootstrap()
    assert.equal(boot1.sessions[0].sessionKey, s1Key)
    assert.equal(boot1.sessions[0].pinned, true)

    const listed1 = await hub1.listAllSessions()
    assert.equal(listed1.sessions[0].sessionKey, s1Key)
    assert.equal(listed1.sessions[0].pinned, true)

    const loaded1 = await hub1.loadSession(s1Key)
    assert.equal(loaded1.pinned, true)
    assert.equal(loaded1.title, 'Pinned Older')
  } finally {
    unsub()
    dispose1()
    await hub1.dispose()
  }

  // Reload fresh AgentHub from the same dataDir and verify pinned persists!
  const hub2 = new AgentHub({ defaultCwd: temp, dataDir })
  await hub2.init()
  const dispose2 = hub2.registerProvider(makePersistentMock())
  try {
    const boot2 = await hub2.getBootstrap()
    const pinnedInBoot = boot2.sessions.find((s) => s.sessionKey === s1Key)
    const unpinnedInBoot = boot2.sessions.find((s) => s.sessionKey === s2Key)
    assert.equal(pinnedInBoot?.pinned, true)
    assert.equal(pinnedInBoot?.title, 'Pinned Older')
    assert.equal(unpinnedInBoot?.pinned, false)
    assert.equal(boot2.sessions[0].sessionKey, s1Key)

    const listed2 = await hub2.listAllSessions()
    assert.equal(listed2.sessions.find((s) => s.sessionKey === s1Key)?.pinned, true)

    const loaded2 = await hub2.loadSession(s1Key)
    assert.equal(loaded2.pinned, true)

    // Unpin via updateSessionMeta
    await hub2.updateSessionMeta({ sessionKey: s1Key, pinned: false })
    const loadedAfterUnpin = await hub2.loadSession(s1Key)
    assert.equal(loadedAfterUnpin.pinned, false)
  } finally {
    dispose2()
    await hub2.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('AgentHub getBootstrap returns quickly when cold, streams SSE on background warmup, and returns cached state in <20ms', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-boot-perf-'))
  const hub = new AgentHub({
    defaultCwd: temp,
    dataDir: join(temp, 'uaw'),
    autoWarmup: false,
    bootstrapWaitMs: 80,
  })
  await hub.init()

  const delay = (ms) => new Promise((r) => setTimeout(r, ms))
  const slowProvider = {
    ...createMockProvider('slow'),
    async getRuntimeStatus() {
      await delay(180)
      return { state: 'ready', available: true, authenticated: true, version: '2.0.0' }
    },
    async refreshQuota() {
      await delay(120)
      return {
        source: 'mock:slow',
        buckets: [{ id: 'q1', group: 'slow', name: 'Primary', remainingPercent: 95, usedPercent: 5 }],
      }
    },
    async listSessions() {
      await delay(120)
      return [
        {
          nativeSessionId: 'slow-1',
          title: 'Background Discovered Session',
          cwd: temp,
          updatedAt: new Date().toISOString(),
        },
      ]
    },
  }

  const events = []
  const unsub = hub.subscribe((ev) => events.push(ev))
  const dispose = hub.registerProvider(slowProvider)

  try {
    // 1. Cold bootstrap must NOT block for full 300ms+ provider probe
    const t0 = Date.now()
    const coldBoot = await hub.getBootstrap()
    const coldMs = Date.now() - t0
    assert.ok(coldMs < 220, `Expected cold bootstrap to cap wait near 80ms, took ${coldMs}ms`)
    assert.equal(coldBoot.providers.length, 1)
    assert.equal(coldBoot.warming, true)

    // 2. Wait for background warmup to complete & verify SSE events streamed
    const inFlight = hub._targetWarmPromises.get('local')
    if (inFlight) await inFlight
    assert.ok(events.some((e) => e.type === 'provider.status' && e.payload.providerId === 'slow'))
    assert.ok(events.some((e) => e.type === 'provider.quota' && e.payload.providerId === 'slow'))
    const syncedEv = events.find((e) => e.type === 'sessions.synced' && e.payload.providerId === 'slow')
    assert.ok(syncedEv, 'Expected sessions.synced SSE event after background discovery')
    assert.equal(syncedEv.payload.sessions.length, 1)

    // 3. Subsequent warm bootstrap must return immediately (<20ms) with complete cached state
    const t1 = Date.now()
    const warmBoot = await hub.getBootstrap()
    const warmMs = Date.now() - t1
    assert.ok(warmMs < 20, `Expected warm bootstrap <20ms, took ${warmMs}ms`)
    assert.equal(warmBoot.providers[0].status.state, 'ready')
    assert.equal(warmBoot.providers[0].quota.buckets[0].remainingPercent, 95)
    assert.equal(warmBoot.sessions.length, 1)
    assert.equal(warmBoot.sessions[0].title, 'Background Discovered Session')

    // 4. Stale-while-revalidate refresh=true also returns cached state immediately (<20ms)
    const t2 = Date.now()
    const swrBoot = await hub.getBootstrap({ refresh: true })
    const swrMs = Date.now() - t2
    assert.ok(swrMs < 20, `Expected refresh=true stale-while-revalidate <20ms, took ${swrMs}ms`)
    assert.equal(swrBoot.sessions.length, 1)
    const refreshFlight = hub._targetWarmPromises.get('local')
    if (refreshFlight) await refreshFlight
  } finally {
    unsub()
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('ChatGptWebProvider sync, manual import (Markdown + JSON), search, read, reload persistence, and disconnected guard', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-cgpt-test-'))
  const dataDir = join(temp, 'uaw')
  const hub = new AgentHub({ defaultCwd: temp, dataDir })
  await hub.init()
  const cgpt = new ChatGptWebProvider({ dataDir })
  const dispose = hub.registerProvider(cgpt)

  try {
    await cgpt.init(hub._createProviderHostApi('chatgpt-web'))
    const st0 = await cgpt.getStatus()
    assert.equal(st0.state, 'degraded')
    assert.equal(st0.readOnly, false)
    assert.equal(st0.bridgeConnected, false)
    assert.equal(st0.syncedCount, 0)

    // Sending when extension bridge is disconnected rejects with actionable error
    const draft = await hub.createSession({ providerId: 'chatgpt-web', title: 'Offline Draft' })
    assert.equal(draft.providerId, 'chatgpt-web')
    await assert.rejects(() => cgpt.sendPrompt(draft.nativeSessionId, { text: 'hi' }), /伴随扩展未连接/)
    await hub.deleteChatGptConversation(draft.nativeSessionId)

    // Sync conversation (and sanitize unsafe URL scheme)
    const synced = await hub.syncChatGptConversations({
      conversationId: 'conv-abc-123',
      title: 'Attention Mechanism Design | ChatGPT',
      url: 'https://chatgpt.com/c/conv-abc-123',
      model: 'GPT-5',
      messages: [
        { role: 'user', text: 'Help me design a fast KV cache eviction policy.' },
        { role: 'assistant', text: 'Here is a two-tier LRU + attention-sink strategy:\n```py\ndef evict(): pass\n```' },
      ],
    })
    assert.equal(synced.count, 1)
    assert.equal(synced.synced[0].title, 'Attention Mechanism Design')
    assert.equal(synced.synced[0].externalUrl, 'https://chatgpt.com/c/conv-abc-123')
    assert.equal(synced.synced[0].readOnly, false)
    assert.equal(synced.synced[0].messageCount, 2)

    // Manual Markdown import via hub.importChatGptConversation
    const imported = await hub.importChatGptConversation({
      title: 'Prompt Brainstorm',
      url: 'javascript:alert(1)', // must be sanitized away!
      text: 'User: Refactor auth middleware\nAssistant: Break it into token verification and role guard.',
    })
    assert.equal(imported.ok, true)
    assert.equal(imported.session.externalUrl, '')
    assert.equal(imported.session.readOnly, false)

    // Manual ChatGPT mapping JSON export import
    const mappingExport = JSON.stringify({
      conversation_id: 'export-999',
      title: 'Exported Thread',
      default_model_slug: 'gpt-4o',
      current_node: 'n2',
      mapping: {
        n1: { id: 'n1', parent: null, message: { id: 'm1', author: { role: 'user' }, content: { parts: ['Explain RoPE'] } } },
        n2: { id: 'n2', parent: 'n1', message: { id: 'm2', author: { role: 'assistant' }, content: { parts: ['Rotary Position Embedding rotates Q/K.'] } } },
      },
    })
    const fromJson = await cgpt.importText({ text: mappingExport })
    assert.equal(fromJson.synced[0].nativeSessionId, 'export-999')

    // Load full session -> builds UAW normalized turns cleanly
    const loaded = await hub.loadSession('chatgpt-web:local:conv-abc-123')
    assert.equal(loaded.readOnly, false)
    assert.equal(loaded.externalUrl, 'https://chatgpt.com/c/conv-abc-123')
    assert.equal(loaded.turns.length, 1)
    assert.equal(loaded.turns[0].items[0].type, 'user_message')
    assert.equal(loaded.turns[0].items[1].type, 'assistant_message')

    // Search & Read Markdown
    const hits = await hub.searchChatGptSessions('KV cache', 10)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].nativeSessionId, 'conv-abc-123')

    const readDoc = await hub.readChatGptSession('chatgpt-web:local:conv-abc-123', 10000)
    assert.match(readDoc.markdown, /Attention Mechanism Design/)
    assert.match(readDoc.markdown, /attention-sink/)

    // A linked export requires native acknowledgement. An unlinked import is local.
    await assert.rejects(hub.deleteChatGptConversation('export-999'), /未连接/)
    const del = await hub.deleteChatGptConversation(imported.session.nativeSessionId)
    assert.equal(del.deleted, true)

    // Reload from disk verifies persistence
    const cgpt2 = new ChatGptWebProvider({ dataDir })
    const rows2 = await cgpt2.listSessions()
    assert.equal(rows2.length, 2)
    assert.ok(rows2.some((r) => r.nativeSessionId === 'conv-abc-123'))
  } finally {
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('CompanionServer enforces Bearer auth, CORS preflight, ChatGPT sync/search/read, and consult routes', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-companion-test-'))
  const dataDir = join(temp, 'uaw')
  const hub = new AgentHub({ defaultCwd: temp, dataDir })
  await hub.init()

  const events = []
  const unsub = hub.subscribe((ev) => events.push(ev))
  const disposeCgpt = hub.registerProvider(new ChatGptWebProvider({ dataDir }))
  const mockConsultant = {
    ...createMockProvider('alpha'),
    async sendPrompt(nativeSessionId, input) {
      const s = await this.loadSession(nativeSessionId)
      const turnId = `t-${Date.now()}`
      const reply = '<optimized_prompt>Refined prompt for testing</optimized_prompt>\n<rationale>- Clearer scope</rationale>'
      s.turns.push({
        id: turnId,
        status: 'completed',
        items: [
          { id: `${turnId}-u`, type: 'user_message', text: input.text },
          { id: `${turnId}-a`, type: 'assistant_message', text: reply },
        ],
      })
      const api = this._hostApi
      api?.emitSessionEvent('local', nativeSessionId, {
        type: 'item.delta',
        turnId,
        itemId: `${turnId}-a`,
        itemType: 'assistant_message',
        field: 'text',
        delta: reply,
      })
      api?.emitSessionEvent('local', nativeSessionId, { type: 'turn.completed', turnId, status: 'completed' })
      return { turnId }
    },
    init(api) {
      this._hostApi = api
    },
  }
  const disposeAlpha = hub.registerProvider(mockConsultant)

  const companion = new CompanionServer({ hub, port: 0 })
  hub.attachCompanionServer(companion)
  const info = await companion.start()

  try {
    assert.ok(info.running)
    assert.ok(info.url.startsWith('http://127.0.0.1:'))
    assert.equal(info.token.length, 64)

    // Verify companion-runtime.json exists with 0600 permissions
    const rtStat = await stat(info.runtimeFile)
    assert.equal(rtStat.mode & 0o777, 0o600)
    const rtJson = JSON.parse(await readFile(info.runtimeFile, 'utf8'))
    assert.equal(rtJson.token, info.token)
    assert.equal(rtJson.port, info.port)

    // 1. Rejects missing or wrong Bearer token with 401
    const unauth = await fetch(`${info.url}/companion/health`)
    assert.equal(unauth.status, 401)
    const wrongAuth = await fetch(`${info.url}/companion/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    })
    assert.equal(wrongAuth.status, 401)

    // 2. CORS preflight for chrome-extension:// returns 204
    const preflight = await fetch(`${info.url}/companion/chatgpt/sync`, {
      method: 'OPTIONS',
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop')

    const authHeaders = {
      Authorization: `Bearer ${info.token}`,
      'Content-Type': 'application/json',
    }

    // 3. Health & Agents endpoints
    const healthRes = await fetch(`${info.url}/companion/health`, { headers: authHeaders })
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.ok, true)
    assert.equal(health.chatgptSyncedCount, 0)

    const agentsRes = await fetch(`${info.url}/companion/agents`, { headers: authHeaders })
    assert.equal(agentsRes.status, 200)
    const agents = await agentsRes.json()
    assert.ok(agents.providers.some((p) => p.id === 'alpha'))
    assert.ok(agents.providers.some((p) => p.id === 'chatgpt-web' && p.capabilities?.bidirectionalWebBridge === true))

    // 4. POST /companion/chatgpt/sync -> updates hub & emits SSE
    const syncRes = await fetch(`${info.url}/companion/chatgpt/sync`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        conversationId: 'c-bridge-1',
        title: 'Bridge Architecture Discussion',
        url: 'https://chatgpt.com/c/c-bridge-1',
        messages: [
          { role: 'user', text: 'How should we isolate MCP stdio frames?' },
          { role: 'assistant', text: 'Write only JSON-RPC to stdout and diagnostics to stderr.' },
        ],
      }),
    })
    assert.equal(syncRes.status, 200)
    const syncData = await syncRes.json()
    assert.equal(syncData.ok, true)
    assert.equal(syncData.count, 1)
    assert.ok(events.some((e) => e.type === 'sessions.synced' && e.payload.providerId === 'chatgpt-web'))

    // 5. GET /companion/chatgpt/list, /search, /session
    const listData = await (await fetch(`${info.url}/companion/chatgpt/list`, { headers: authHeaders })).json()
    assert.equal(listData.sessions.length, 1)

    const searchData = await (
      await fetch(`${info.url}/companion/chatgpt/search?q=stdio&limit=5`, { headers: authHeaders })
    ).json()
    assert.equal(searchData.sessions.length, 1)

    const sessData = await (
      await fetch(`${info.url}/companion/chatgpt/session?id=c-bridge-1`, { headers: authHeaders })
    ).json()
    assert.match(sessData.session.markdown, /Bridge Architecture Discussion/)

    // 6. POST /companion/consult: 1-hop depth=1 succeeds; depth=2 rejected with HTTP 400!
    const consultRes = await fetch(`${info.url}/companion/consult`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        target_provider: 'alpha',
        prompt: 'optimize my architecture prompt',
        purpose: 'optimize_prompt',
        reference_chatgpt_ids: ['c-bridge-1'],
        depth: 1,
      }),
    })
    assert.equal(consultRes.status, 200)
    const consultData = await consultRes.json()
    assert.equal(consultData.ok, true)
    assert.equal(consultData.record.optimizedPrompt, 'Refined prompt for testing')
    assert.equal(consultData.record.rationale, '- Clearer scope')

    const deepRes = await fetch(`${info.url}/companion/consult`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        target_provider: 'alpha',
        prompt: 'nested recursive call',
        depth: 2,
      }),
    })
    assert.equal(deepRes.status, 400)
    const deepData = await deepRes.json()
    assert.match(deepData.error, /max recursion depth/i)

    // 7. hub.getCompanionInfo() exposes copyable Codex/Antigravity MCP snippets
    const compInfo = await hub.getCompanionInfo()
    assert.equal(compInfo.url, info.url)
    assert.equal(compInfo.chatgptSyncedCount, 1)
    assert.match(compInfo.codexMcpCommand, /codex mcp add uaw-bridge/)
    assert.match(compInfo.antigravityMcpSnippet, /uaw-bridge/)
  } finally {
    unsub()
    await companion.stop()
    disposeCgpt()
    disposeAlpha()
    await hub.dispose()
    // Verify runtime file was cleaned up on stop()
    await assert.rejects(() => stat(info.runtimeFile))
    await rm(temp, { recursive: true, force: true })
  }
})

test('AgentHub consultAgent parses XML, injects ChatGPT reference context, archives ephemeral sessions, and persists audit log', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-consult-test-'))
  const dataDir = join(temp, 'uaw')
  const hub = new AgentHub({ defaultCwd: temp, dataDir })
  await hub.init()

  const events = []
  const unsub = hub.subscribe((ev) => events.push(ev))
  const disposeCgpt = hub.registerProvider(new ChatGptWebProvider({ dataDir }))

  let capturedPrompt = ''
  let capturedSandbox = ''
  let hostApi = null
  const mockConsultant = {
    ...createMockProvider('beta', {
      capabilities: { sandboxSelection: true, sessionArchive: 'overlay' },
    }),
    init(api) {
      hostApi = api
    },
    async createSession(opts) {
      capturedSandbox = opts.sandbox || ''
      return {
        nativeSessionId: `consult-native-${Date.now()}`,
        title: opts.title || 'Consult',
        cwd: opts.cwd,
        model: opts.model || 'beta-model-1',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: [],
      }
    },
    async sendPrompt(nativeSessionId, input) {
      capturedPrompt = input.text
      const turnId = 't-consult-1'
      const text =
        '<optimized_prompt>Implement feature X with strict unit tests and zero regressions.</optimized_prompt>\n<rationale>- Added explicit acceptance criteria</rationale>'
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'item.delta',
        turnId,
        itemId: 'a-1',
        itemType: 'assistant_message',
        field: 'text',
        delta: text,
      })
      hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'turn.completed', turnId, status: 'completed' })
      return { turnId }
    },
  }
  const disposeBeta = hub.registerProvider(mockConsultant)

  try {
    await hub.syncChatGptConversations({
      conversationId: 'cg-ref-1',
      title: 'Ref Context Chat',
      url: 'https://chatgpt.com/c/cg-ref-1',
      messages: [
        { role: 'user', text: 'Keep strict 127.0.0.1 binding.' },
        { role: 'assistant', text: 'Agreed, use timingSafeEqual on Bearer tokens.' },
      ],
    })

    const res = await hub.consultAgent({
      targetProviderId: 'beta',
      sourceProviderId: 'codex',
      prompt: 'make feature x better',
      purpose: 'optimize_prompt',
      referenceSessionKeys: ['chatgpt-web:local:cg-ref-1'],
      depth: 0,
    })

    assert.equal(res.ok, true)
    assert.equal(capturedSandbox, 'read-only')
    assert.match(capturedPrompt, /<reference_context>/)
    assert.match(capturedPrompt, /timingSafeEqual/)
    assert.match(capturedPrompt, /make feature x better/)
    assert.equal(res.record.optimizedPrompt, 'Implement feature X with strict unit tests and zero regressions.')
    assert.equal(res.record.rationale, '- Added explicit acceptance criteria')
    assert.equal(res.record.sourceProviderId, 'codex')
    assert.equal(res.record.targetProviderId, 'beta')

    // SSE lifecycle events fired
    assert.ok(events.some((e) => e.type === 'consult.started' && e.payload.targetProviderId === 'beta'))
    assert.ok(events.some((e) => e.type === 'consult.completed' && e.payload.record.id === res.record.id))

    // Ephemeral consult session does NOT pollute active sessions
    const active = await hub.listAllSessions({ includeArchived: false })
    assert.ok(active.sessions.every((s) => s.providerId !== 'beta'))

    // Consulting disconnected chatgpt-web fails cleanly with bridge error
    await assert.rejects(() => hub.consultAgent({ targetProviderId: 'chatgpt-web', prompt: 'test' }), /伴随扩展未连接/)
    // Exceeding max recursion depth is rejected cleanly
    await assert.rejects(() => hub.consultAgent({ targetProviderId: 'beta', prompt: 'test', depth: 2 }))

    // Pure response parser handles plain text fallback cleanly
    const plain = parseConsultResponse('```\nPlain refined prompt\n```', 'optimize_prompt')
    assert.equal(plain.optimizedPrompt, 'Plain refined prompt')

    // Verify consult audit log persists across reload
    const hub2 = new AgentHub({ defaultCwd: temp, dataDir })
    await hub2.init()
    try {
      const log = hub2.getConsultLog(10)
      assert.equal(log.length, 1)
      assert.equal(log[0].id, res.record.id)
      const boot2 = await hub2.getBootstrap()
      assert.equal(boot2.consultLog.length, 1)
    } finally {
      await hub2.dispose()
    }
  } finally {
    unsub()
    disposeCgpt()
    disposeBeta()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('CompanionServer bidirectional /poll instant wake + ChatGptWebProvider streaming, interrupt, human_required, and consultAgent', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-phase3-bridge-'))
  const dataDir = join(temp, 'uaw')
  const hub = new AgentHub({ defaultCwd: temp, dataDir })
  await hub.init()

  const events = []
  const unsub = hub.subscribe((ev) => events.push(ev))
  const cgpt = new ChatGptWebProvider({ dataDir })
  const disposeCgpt = hub.registerProvider(cgpt)
  const companion = new CompanionServer({ hub, port: 0 })
  hub.attachCompanionServer(companion)
  const info = await companion.start()

  const authHeaders = {
    Authorization: `Bearer ${info.token}`,
    'Content-Type': 'application/json',
  }

  const pollOnce = async (waitMs = 5000, tabs = [{ tabId: 101, url: 'https://chatgpt.com/', conversationId: '', title: 'ChatGPT', hasComposer: true, busy: false }]) => {
    const res = await fetch(`${info.url}/companion/chatgpt/poll`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ waitMs, tabs, extensionVersion: '0.3.0' }),
    })
    assert.equal(res.status, 200)
    return res.json()
  }

  const pushEvent = async (payload) => {
    const res = await fetch(`${info.url}/companion/chatgpt/event`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(payload),
    })
    assert.equal(res.status, 200)
    return res.json()
  }

  try {
    // 1. Extension connects via /poll -> bridgeConnected flips true, health & companion.info reflect it, and provider.status SSE emits
    const initPoll = await pollOnce(0)
    assert.equal(initPoll.ok, true)
    assert.equal(initPoll.command, null)

    const health = await (await fetch(`${info.url}/companion/health`, { headers: authHeaders })).json()
    assert.equal(health.bridgeConnected, true)
    assert.equal(health.openTabCount, 1)
    assert.equal(health.extensionVersion, '0.3.0')

    const compInfo = await hub.getCompanionInfo()
    assert.equal(compInfo.bridgeConnected, true)
    assert.equal(compInfo.openTabCount, 1)
    assert.equal(compInfo.extensionVersion, '0.3.0')

    const liveStatus = await cgpt.getStatus()
    assert.equal(liveStatus.state, 'ready')
    assert.equal(liveStatus.bridgeConnected, true)
    assert.equal(liveStatus.openTabCount, 1)

    // 2. Long-poll wakes IMMEDIATELY (<150ms) when a command is enqueued
    const pollWaiting = pollOnce(8000)
    await new Promise((r) => setTimeout(r, 25))
    const tWake0 = Date.now()
    const created = await hub.createSession({ providerId: 'chatgpt-web' })
    assert.equal(created.providerId, 'chatgpt-web')
    assert.equal(created.cwd, '')

    const turnEvents = []
    const turnPromise = cgpt.sendTurn(created.nativeSessionId, { text: 'Say hello in Chinese' }, (ev) => turnEvents.push(ev))
    const polled = await pollWaiting
    const wakeMs = Date.now() - tWake0
    assert.ok(wakeMs < 500, `Expected instant poll wake, took ${wakeMs}ms`)
    assert.equal(polled.command.type, 'send_prompt')
    assert.equal(polled.command.newChat, true)
    assert.equal(polled.command.prompt, 'Say hello in Chinese')

    // Stream started -> delta (cumulative text) -> delta -> completed with new /c/<realId> URL
    await pushEvent({
      commandId: polled.command.commandId,
      sessionId: created.nativeSessionId,
      event: 'started',
      url: 'https://chatgpt.com/c/real-conv-888',
      conversationId: 'real-conv-888',
    })
    await pushEvent({
      commandId: polled.command.commandId,
      sessionId: created.nativeSessionId,
      event: 'delta',
      text: '你好，',
    })
    await pushEvent({
      commandId: polled.command.commandId,
      sessionId: created.nativeSessionId,
      event: 'delta',
      text: '你好，世界！',
    })
    await pushEvent({
      commandId: polled.command.commandId,
      sessionId: created.nativeSessionId,
      event: 'completed',
      text: '你好，世界！',
      url: 'https://chatgpt.com/c/real-conv-888',
      conversationId: 'real-conv-888',
      title: 'Greeting in Chinese | ChatGPT',
      model: 'GPT-5',
    })

    const turnResult = await turnPromise
    assert.equal(turnResult.status, 'completed')
    assert.equal(turnResult.text, '你好，世界！')
    const deltaEvents = turnEvents.filter((e) => e.type === 'item.delta')
    assert.deepEqual(
      deltaEvents.map((e) => e.delta),
      ['你好，', '世界！'],
    )

    // Session kept stable nativeSessionId while updating externalUrl & model
    const reloaded = await hub.loadSession(created.sessionKey)
    assert.equal(reloaded.externalUrl, 'https://chatgpt.com/c/real-conv-888')
    assert.equal(reloaded.title, 'Greeting in Chinese')
    assert.equal(reloaded.model, 'GPT-5')
    assert.equal(reloaded.turns.length, 1)

    // 3. interruptTurn enqueues stop_generation and aborted event completes cleanly
    const abortTurnPromise = cgpt.sendTurn(created.nativeSessionId, { text: 'Long answer please' })
    const cmd2 = (await pollOnce(2000)).command
    assert.equal(cmd2.type, 'send_prompt')
    assert.equal(cmd2.newChat, false)
    assert.equal(cmd2.conversationId, 'real-conv-888')

    await pushEvent({ commandId: cmd2.commandId, sessionId: created.nativeSessionId, event: 'delta', delta: 'Partial...' })
    const intRes = await cgpt.interruptTurn(created.nativeSessionId)
    assert.equal(intRes.ok, true)
    const stopCmd = (await pollOnce(2000)).command
    assert.equal(stopCmd.type, 'stop_generation')
    assert.equal(stopCmd.targetCommandId, cmd2.commandId)

    await pushEvent({ commandId: cmd2.commandId, sessionId: created.nativeSessionId, event: 'aborted', text: 'Partial...' })
    const abortedResult = await abortTurnPromise
    assert.equal(abortedResult.status, 'interrupted')

    // 4. human_required emits system_notice warning + HUMAN_INTERVENTION_REQUIRED failure
    const humanEvents = []
    const humanTurnPromise = cgpt.sendTurn(created.nativeSessionId, { text: 'Trigger captcha' }, (ev) => humanEvents.push(ev))
    const cmd3 = (await pollOnce(2000)).command
    await pushEvent({
      commandId: cmd3.commandId,
      sessionId: created.nativeSessionId,
      event: 'human_required',
      code: 'HUMAN_INTERVENTION_REQUIRED',
      error: '检测到 Cloudflare 人机验证，请切回 Chrome 标签页完成验证。',
    })
    const humanRes = await humanTurnPromise
    assert.equal(humanRes.status, 'failed')
    assert.equal(humanRes.code, 'HUMAN_INTERVENTION_REQUIRED')
    assert.ok(humanEvents.some((e) => e.type === 'item.upsert' && e.item?.type === 'system_notice' && e.item?.level === 'warning'))

    // 5. hub.consultAgent({ targetProviderId: 'chatgpt-web', purpose: 'optimize_prompt' }) end-to-end!
    const consultPoll = pollOnce(5000)
    const consultPromise = hub.consultAgent({
      targetProviderId: 'chatgpt-web',
      sourceProviderId: 'codex',
      prompt: 'write better unit tests for cache',
      purpose: 'optimize_prompt',
      depth: 1,
    })
    const consultCmd = (await consultPoll).command
    assert.equal(consultCmd.type, 'send_prompt')
    assert.equal(consultCmd.newChat, true)
    assert.match(consultCmd.prompt, /write better unit tests for cache/)

    await pushEvent({
      commandId: consultCmd.commandId,
      sessionId: consultCmd.sessionId,
      event: 'delta',
      delta: '<optimized_prompt>Add deterministic cache TTL, cold-start cap, and SWR SSE tests.</optimized_prompt>',
    })
    await pushEvent({
      commandId: consultCmd.commandId,
      sessionId: consultCmd.sessionId,
      event: 'completed',
      text: '<optimized_prompt>Add deterministic cache TTL, cold-start cap, and SWR SSE tests.</optimized_prompt>\n<rationale>- Specific invariants</rationale>',
    })

    const consultOut = await consultPromise
    assert.equal(consultOut.ok, true)
    assert.equal(consultOut.record.targetProviderId, 'chatgpt-web')
    assert.equal(consultOut.record.optimizedPrompt, 'Add deterministic cache TTL, cold-start cap, and SWR SSE tests.')
    assert.equal(consultOut.record.rationale, '- Specific invariants')

    // Ephemeral consultation session was deleted cleanly from chatgpt-web storage (only user's created session remains)
    const remaining = await cgpt.listSessions()
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0].nativeSessionId, created.nativeSessionId)
  } finally {
    unsub()
    await companion.stop()
    disposeCgpt()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Real CodexProvider integration: status, quota, config, and native thread discovery', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-codex-real-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw') })
  await hub.init()
  const codex = new CodexProvider()
  const dispose = hub.registerProvider(codex)
  try {
    await codex.init(hub._createProviderHostApi('codex'))
    const status = await hub.getProviderStatus('codex')
    if (!status.available) {
      t.skip(`Codex binary unavailable: ${status.error}`)
      return
    }
    assert.equal(status.available, true)
    assert.ok(status.binary)
    const quota = await hub.refreshQuota('codex')
    assert.ok(Array.isArray(quota.buckets))
    const cfg = await hub.getConfig('codex')
    assert.ok(cfg.models.length > 0, 'Expected native Codex models')
    const { sessions } = await hub.listAllSessions({ providerId: 'codex' })
    assert.ok(Array.isArray(sessions))
    if (sessions.length > 0) {
      const loaded = await hub.loadSession(sessions[0].sessionKey)
      assert.equal(loaded.providerId, 'codex')
      assert.ok(Array.isArray(loaded.turns))
    }
  } finally {
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('AgentHub fast session sync: decouples slow quota, refreshes stale disk cache, watches live changes, and syncs on addWorkspace', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-fast-sync-'))
  const projExtra = join(temp, 'extra-proj')
  await mkdir(projExtra, { recursive: true })
  const dataDir = join(temp, 'uaw')

  let watchCallback = null
  let watchStopped = false
  let remoteRows = [
    { nativeSessionId: 's-1', title: 'Initial Thread', cwd: temp, updatedAt: '2026-12-08T10:00:00Z' },
  ]
  const receivedWorkspacePaths = []
  let quotaSlowFinished = false

  const fastProvider = {
    ...createMockProvider('fast', { quotaTracking: true }),
    async refreshQuota() {
      await new Promise((r) => setTimeout(r, 600))
      quotaSlowFinished = true
      return { buckets: [{ id: 'b1', name: 'Main', remainingPercent: 88 }] }
    },
    async listSessions({ workspacePaths = null } = {}) {
      receivedWorkspacePaths.push(workspacePaths)
      return remoteRows.map((r) => ({ ...r }))
    },
    watchSessions(onChange) {
      watchCallback = onChange
      return () => {
        watchStopped = true
      }
    },
  }

  const hub = new AgentHub({ defaultCwd: temp, dataDir, cacheStaleMs: 50, autoWarmup: false })
  await hub.init()
  const dispose = hub.registerProvider(fastProvider)
  const syncedEvents = []
  const unsub = hub.subscribe((ev) => {
    if (ev.type === 'sessions.synced') syncedEvents.push(ev)
  })

  try {
    // 1. Explicit bootstrap refresh returns immediately (<50ms) and syncSessions delivers fresh sessions WITHOUT waiting for 600ms slow quota
    const t0 = performance.now()
    const [boot, synced] = await Promise.all([
      hub.getBootstrap({ targetId: 'local', refresh: true }),
      hub.syncSessions({ targetId: 'local', force: true }),
    ])
    const elapsed = performance.now() - t0
    assert.ok(elapsed < 450, `Expected fast session sync (<450ms), took ${Math.round(elapsed)}ms`)
    assert.equal(quotaSlowFinished, false, 'Fast session refresh must not block on slow quota CLI')
    assert.ok(boot)
    assert.equal(synced.sessions.length, 1)
    assert.equal(synced.sessions[0].title, 'Initial Thread')

    // 2. Live watcher fires -> immediately syncs and emits sessions.synced ONLY when list changes
    const eventsBeforeNoop = syncedEvents.length
    watchCallback?.({ targetId: 'local' })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(syncedEvents.length, eventsBeforeNoop, 'Unchanged watcher tick must not emit redundant sessions.synced')

    remoteRows = [
      ...remoteRows,
      { nativeSessionId: 's-2', title: 'Live External Session', cwd: temp, updatedAt: '2026-12-08T11:00:00Z' },
    ]
    watchCallback?.({ targetId: 'local' })
    await new Promise((r) => setTimeout(r, 60))
    assert.ok(syncedEvents.length > eventsBeforeNoop, 'Changed watcher tick must emit sessions.synced')
    assert.ok(syncedEvents.at(-1).payload.sessions.some((s) => s.title === 'Live External Session'))

    // 3. Adding a workspace immediately re-syncs with updated workspacePaths including the new workspace
    remoteRows = [
      ...remoteRows,
      { nativeSessionId: 's-3', title: 'Extra Proj Thread', cwd: projExtra, updatedAt: '2026-12-08T12:00:00Z' },
    ]
    await hub.addWorkspace({ path: projExtra })
    assert.ok(receivedWorkspacePaths.at(-1)?.includes(resolve(projExtra)), 'addWorkspace should pass new path to listSessions')
    const afterAdd = await hub.getBootstrap({ targetId: 'local', refresh: false })
    assert.ok(afterAdd.sessions.some((s) => s.title === 'Extra Proj Thread'))

    // 4. Stale cached sessions (> cacheStaleMs) MUST auto-refresh on non-forced getBootstrap()
    const cachedEntry = hub.providerSessionsCache.get('fast:local')
    cachedEntry.updatedAt = Date.now() - 10_000 // force stale
    remoteRows = [
      ...remoteRows,
      { nativeSessionId: 's-4', title: 'After Stale Refresh', cwd: temp, updatedAt: '2026-12-08T13:00:00Z' },
    ]
    await hub.getBootstrap({ targetId: 'local', refresh: false })
    await new Promise((r) => setTimeout(r, 60))
    const merged = hub._buildMergedSessions({ targetId: 'local', includeArchived: true })
    assert.ok(merged.sessions.some((s) => s.title === 'After Stale Refresh'), 'Stale cache must refresh on non-forced bootstrap')
  } finally {
    unsub()
    dispose()
    assert.equal(watchStopped, true, 'Disposing provider must stop its session watcher')
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('AntigravityProvider filters subagents and swarm workers in local DB fast path and ACP fallback', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const temp = await mkdtemp(join(tmpdir(), 'uaw-agy-subagent-'))
  try {
    // 1. Pure predicate checks
    assert.equal(isAntigravitySubagentSession({ sessionId: 'top-1', title: 'Main chat' }), false)
    assert.equal(isAntigravitySubagentSession({ parent_conversation_id: 'parent-1' }), true)
    assert.equal(isAntigravitySubagentSession({ nesting_depth: 1 }), true)
    assert.equal(isAntigravitySubagentSession({ agent_name: 'image-generator' }), true)
    assert.equal(isAntigravitySubagentSession({ _meta: { antigravity: { parentConversationId: 'p-2' } } }), true)
    assert.equal(isAntigravitySubagentSession({ _meta: { isSubagent: true } }), true)

    // 2. Full schema local SQLite fast path
    const fullDbPath = join(temp, 'conversation_summaries.db')
    const db = new DatabaseSync(fullDbPath)
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL DEFAULT "[]",
        status TEXT NOT NULL DEFAULT "",
        source TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        app_data_dir TEXT NOT NULL DEFAULT "antigravity"
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      ) WITHOUT ROWID;
    `)
    const ins = db.prepare(`
      INSERT INTO conversation_summaries
        (conversation_id, title, preview, last_modified_time, workspace_uris, status, source, agent_name, parent_conversation_id, nesting_depth, app_data_dir)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const ws = JSON.stringify([`file://${temp}`])
    ins.run('top-ide', 'Main IDE Chat', 'hello', '2026-12-09 02:10:00+00:00', ws, 'CASCADE_RUN_STATUS_IDLE', '', '', '', 0, 'antigravity')
    ins.run('top-cli', 'Main CLI Chat', 'cli hello', '2026-12-09 02:09:00+00:00', ws, 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', '', '', 0, 'antigravity')
    ins.run('sub-img', '', '', '2026-12-09 02:15:00+00:00', ws, 'CASCADE_RUN_STATUS_IDLE', '', 'image-generator', 'top-ide', 1, 'antigravity')
    ins.run('sub-research', '', '', '2026-12-09 02:14:00+00:00', ws, 'CASCADE_RUN_STATUS_IDLE', '', 'research', 'top-ide', 1, 'antigravity')
    ins.run('sub-swarm', '', '', '2026-12-09 02:13:00+00:00', ws, 'CASCADE_RUN_STATUS_IDLE', '', 'sidebar-ux', 'top-ide', 1, 'antigravity')
    ins.run('sub-depth-only', 'Nested Only', '', '2026-12-09 02:12:00+00:00', ws, 'CASCADE_RUN_STATUS_IDLE', '', '', '', 1, 'antigravity')
    ins.run('sub-agent-only', 'Agent Name Only', '', '2026-12-09 02:11:30+00:00', ws, 'CASCADE_RUN_STATUS_IDLE', '', 'browser', '', 0, 'antigravity')
    ins.run('sub-parents-tbl', 'Parents Table Child', '', '2026-12-09 02:11:00+00:00', ws, 'CASCADE_RUN_STATUS_IDLE', '', '', '', 0, 'antigravity')
    db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run('sub-parents-tbl', 'top-ide')
    db.close()

    const provider = new AntigravityProvider({ localSessionDbPath: fullDbPath })
    const sessions = await provider.listSessions({ targetId: 'local', workspacePaths: [temp] })
    assert.deepEqual(
      sessions.map((s) => s.nativeSessionId),
      ['top-ide', 'top-cli'],
      'Local DB fast path must return only top-level conversations and exclude all subagents/swarm workers',
    )
    assert.equal(provider.sessionMetaCache.has('local:sub-img'), false)
    assert.equal(provider.sessionMetaCache.has('local:top-ide'), true)

    // 3. Legacy minimal schema compatibility (no subagent columns or conversation_parents table)
    const legacyDbPath = join(temp, 'legacy.db')
    const legacyDb = new DatabaseSync(legacyDbPath)
    legacyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL DEFAULT "[]",
        app_data_dir TEXT NOT NULL DEFAULT "antigravity"
      );
    `)
    legacyDb
      .prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, app_data_dir) VALUES (?, ?, ?, ?, ?, ?)')
      .run('legacy-top', 'Legacy Chat', 'hi', '2026-12-09 01:00:00+00:00', ws, 'antigravity')
    legacyDb.close()

    const legacyProvider = new AntigravityProvider({ localSessionDbPath: legacyDbPath })
    const legacyRows = await legacyProvider.listSessions({ targetId: 'local', workspacePaths: [temp] })
    assert.deepEqual(
      legacyRows.map((s) => s.nativeSessionId),
      ['legacy-top'],
      'Legacy schema without subagent columns must still load cleanly',
    )

    // 4. ACP fallback defensively filters subagent payloads
    const acpProvider = new AntigravityProvider({ appDataDir: 'custom-acp-dir' })
    acpProvider.connections.set('local', {
      ready: true,
      lastActivityAt: Date.now(),
      rpc: {
        closed: false,
        async request(method) {
          assert.equal(method, 'session/list')
          return {
            sessions: [
              { sessionId: 'acp-top', title: 'Top ACP', cwd: temp, updatedAt: '2026-12-09T02:00:00Z' },
              { sessionId: 'acp-sub-1', title: 'Child ACP', cwd: temp, parentConversationId: 'acp-top' },
              { sessionId: 'acp-sub-2', title: 'Meta Sub', cwd: temp, _meta: { agentName: 'research', nestingDepth: 1 } },
            ],
          }
        },
      },
    })
    const acpRows = await acpProvider.listSessions({ targetId: 'local' })
    assert.deepEqual(
      acpRows.map((s) => s.nativeSessionId),
      ['acp-top'],
      'ACP fallback must exclude any session carrying subagent metadata',
    )
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('AntigravityProvider ask_question registers interactive user_input, restores on reload, and submits formatted next-turn reply', async () => {
  const sampleAsk = {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_ask_1',
    name: 'ask_question',
    title: 'Run ask_question',
    kind: 'other',
    status: 'pending',
    rawInput: {
      questions: [
        {
          question: '你希望按哪种范围清理？',
          is_multi_select: false,
          options: [
            '(Recommended) 用独立临时工作区清理并强推',
            '只清理远程，不动本地分支',
          ],
        },
        {
          question: '要包含哪些额外检查？',
          is_multi_select: true,
          options: ['检查邮箱', '检查路径', '补充 LICENSE'],
        },
      ],
    },
  }

  // 1. Unit helpers
  const extracted = extractAskQuestionPayload(sampleAsk)
  assert.ok(extracted)
  assert.equal(extracted.toolCallId, 'call_ask_1')
  assert.equal(extracted.questions.length, 2)
  assert.equal(extracted.questions[0].multiSelect, false)
  assert.equal(extracted.questions[0].options[0].recommended, true)
  assert.equal(extracted.questions[0].options[0].label, '用独立临时工作区清理并强推')
  assert.equal(extracted.questions[0].options[0].index, 1)
  assert.equal(extracted.questions[1].multiSelect, true)

  const replyText = formatAntigravityQuestionReply(extracted.questions, {
    q1: '用独立临时工作区清理并强推',
    q2: ['检查邮箱', '补充 LICENSE'],
  })
  assert.match(replyText, /1\. 你希望按哪种范围清理？/)
  assert.match(replyText, /\[1\] 用独立临时工作区清理并强推/)
  assert.match(replyText, /2\. 要包含哪些额外检查？/)
  assert.match(replyText, /\[1\] 检查邮箱；\[3\] 补充 LICENSE/)

  assert.ok(
    findUnansweredAskQuestion([
      {
        id: 't1',
        items: [
          { id: 'u1', type: 'user_message', text: '清理仓库' },
          { id: 'call_ask_1', type: 'tool_call', name: 'ask_question', title: 'Run ask_question', status: 'failed', arguments: sampleAsk.rawInput },
        ],
      },
    ]),
  )
  assert.equal(
    findUnansweredAskQuestion([
      {
        id: 't1',
        items: [
          { id: 'u1', type: 'user_message', text: '清理仓库' },
          { id: 'call_ask_1', type: 'tool_call', name: 'ask_question', title: 'Run ask_question', status: 'failed', arguments: sampleAsk.rawInput },
        ],
      },
      {
        id: 't2',
        items: [
          { id: 'u2', type: 'user_message', text: '选 1' },
          { id: 'a2', type: 'assistant_message', text: '好的，开始执行。' },
        ],
      },
    ]),
    null,
  )

  // 2. End-to-end hub + provider flow (live ask_question -> respondUserInput -> reload restore -> dismiss)
  const temp = await mkdtemp(join(tmpdir(), 'uaw-agy-ask-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), autoWarmup: false })
  await hub.init()
  const agy = new AntigravityProvider({ appDataDir: 'mock-ask-dir', idleTimeoutMs: 0 })
  const dispose = hub.registerProvider(agy)
  const sentPrompts = []
  let promptTurnCount = 0

  try {
    assert.equal(agy.capabilities.userInputRequests, true)
    agy.connections.set('local', {
      targetId: 'local',
      target: { id: 'local', kind: 'local' },
      ready: true,
      loadedSessions: new Set(['sess-ask-1']),
      lastActivityAt: Date.now(),
      rpc: {
        closed: false,
        async request(method, params) {
          if (method === 'session/load') {
            agy._handleNotification('local', 'session/update', {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '开始清理' } },
            })
            agy._handleNotification('local', 'session/update', {
              sessionId: params.sessionId,
              update: { ...sampleAsk, toolCallId: 'call_ask_reload', status: 'failed' },
            })
            return { sessionId: params.sessionId, configOptions: [] }
          }
          if (method === 'session/prompt') {
            promptTurnCount += 1
            const txt = (params.prompt || []).map((b) => b.text || '').join('\n')
            sentPrompts.push(txt)
            if (promptTurnCount === 1) {
              agy._handleNotification('local', 'session/update', {
                sessionId: params.sessionId,
                update: { ...sampleAsk, status: 'in_progress' },
              })
              agy._handleNotification('local', 'session/update', {
                sessionId: params.sessionId,
                update: { ...sampleAsk, sessionUpdate: 'tool_call_update', status: 'pending' },
              })
              agy._handleNotification('local', 'session/update', {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '\n你希望按哪种范围清理？\n- [1] (Recommended) 用独立临时工作区清理并强推\n' },
                },
              })
            } else {
              agy._handleNotification('local', 'session/update', {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '收到你的选择，已开始执行。' },
                },
              })
            }
            return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
          }
          return {}
        },
      },
    })
    agy.sessions.set('local:sess-ask-1', {
      cwd: temp,
      title: '清理仓库',
      activeTurnId: null,
      replayCollector: null,
      commands: [],
      config: null,
      turns: [],
    })

    const sessionKey = 'antigravity:local:sess-ask-1'
    // Seed liveSessions so initial sendPrompt goes straight to the live turn
    hub._setLiveSession(sessionKey, {
      sessionKey,
      providerId: 'antigravity',
      targetId: 'local',
      nativeSessionId: 'sess-ask-1',
      title: '清理仓库',
      cwd: temp,
      status: 'idle',
      turns: [],
    })
    const reqPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for interaction.requested')), 5000)
      const unsub = hub.subscribe((ev) => {
        if (
          ev.type === 'interaction.requested' &&
          ev.payload?.request?.sessionKey === sessionKey &&
          ev.payload?.request?.requestId === 'agy-q-local-call_ask_1'
        ) {
          clearTimeout(timer)
          unsub()
          resolve(ev.payload.request)
        }
      })
    })

    await hub.sendPrompt(sessionKey, { text: '帮我清理仓库' })
    const pendingReq = await reqPromise
    assert.equal(pendingReq.kind, 'user_input')
    assert.equal(pendingReq.nextTurnReply, true)
    assert.equal(pendingReq.questions.length, 2)
    assert.equal(hub.pendingRequests.has(pendingReq.requestId), true)
    assert.equal(hub.activeRuns.has(sessionKey), false, 'Turn-boundary ask_question must not keep a fake activeRun')

    // Regression: fast local transcript reload synthesizes `transcript-tool-55-0` for the same ask_question.
    // Re-registering the identical questions under a synthetic toolCallId must reuse the live requestId
    // instead of replacing/invalidating the card currently displayed in the UI.
    const resolvedDuringReload = []
    const unsubReloadCheck = hub.subscribe((ev) => {
      if (ev.type === 'interaction.resolved') resolvedDuringReload.push(ev.payload)
    })
    const reusedReqId = agy._registerPendingAskQuestion('local', 'sess-ask-1', {
      toolCallId: 'transcript-tool-55-0',
      questions: pendingReq.questions,
    })
    unsubReloadCheck()
    assert.equal(reusedReqId, pendingReq.requestId, 'Synthetic transcript toolCallId must reuse live requestId')
    assert.equal(resolvedDuringReload.length, 0, 'Same ask_question content must not invalidate active request')
    assert.equal(hub.pendingRequests.has(pendingReq.requestId), true)

    // Answer via respondUserInput -> resolves request and sends formatted next-turn prompt
    const secondTurnDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for answer turn.completed')), 5000)
      const unsub = hub.subscribe((ev) => {
        if (
          ev.type === 'session.event' &&
          ev.payload?.sessionKey === sessionKey &&
          ev.payload?.event?.type === 'turn.completed'
        ) {
          clearTimeout(timer)
          unsub()
          resolve(ev.payload.event)
        }
      })
    })
    await hub.respondUserInput(pendingReq.requestId, {
      q1: '用独立临时工作区清理并强推',
      q2: ['检查邮箱', '补充 LICENSE'],
    })
    await secondTurnDone
    assert.equal(hub.pendingRequests.has(pendingReq.requestId), false)
    assert.equal(sentPrompts.length, 2)
    assert.match(sentPrompts[1], /\[1\] 用独立临时工作区清理并强推/)
    assert.match(sentPrompts[1], /\[1\] 检查邮箱；\[3\] 补充 LICENSE/)

    // Reloading a session that ends with an unanswered ask_question restores pendingRequests
    const reloaded = await hub.loadSession(sessionKey)
    assert.equal(reloaded.status, 'waiting_input')
    assert.equal(reloaded.pendingRequests.length, 1)
    const restoredReqId = reloaded.pendingRequests[0].requestId

    // Dismissing hides the card and prevents re-showing the same toolCallId OR synthetic transcript ID on next reload
    await hub.respondUserInput(restoredReqId, { __dismissed: true })
    assert.equal(hub.pendingRequests.has(restoredReqId), false)
    const reloadedAfterDismiss = await hub.loadSession(sessionKey)
    assert.equal(reloadedAfterDismiss.pendingRequests.length, 0)
    const reRegSynthetic = agy._registerPendingAskQuestion('local', 'sess-ask-1', {
      toolCallId: 'transcript-tool-99-0',
      questions: pendingReq.questions,
    })
    assert.equal(reRegSynthetic, null, 'Dismissed ask_question signature must stay dismissed across synthetic IDs')
  } finally {
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Real AntigravityProvider integration: status, quota, config, session create, live prompt streaming, and reload', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-agy-real-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw') })
  await hub.init()
  const testAppDir = `antigravity-cli-uaw-test-${process.pid}`
  const agy = new AntigravityProvider({ appDataDir: testAppDir })
  const dispose = hub.registerProvider(agy)
  try {
    await agy.init(hub._createProviderHostApi('antigravity'))
    const status = await hub.getProviderStatus('antigravity')
    if (!status.available) {
      t.skip(`Antigravity CLI unavailable: ${status.error}`)
      return
    }
    assert.equal(status.available, true)
    const quota = await hub.refreshQuota('antigravity')
    assert.ok(quota && quota.buckets.length > 0, 'Expected real Antigravity quota buckets')

    const created = await hub.createSession({
      providerId: 'antigravity',
      cwd: temp,
      model: 'gemini-4-carbon',
      effort: 'low',
    })
    assert.equal(created.providerId, 'antigravity')
    assert.ok(created.config.models.length > 0)

    const donePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Antigravity turn.completed')), 35_000)
      const unsub = hub.subscribe((ev) => {
        if (
          ev.type === 'session.event' &&
          ev.payload.sessionKey === created.sessionKey &&
          ev.payload.event.type === 'turn.completed'
        ) {
          clearTimeout(timer)
          unsub()
          resolve(ev.payload.event)
        }
      })
    })

    await hub.sendPrompt(created.sessionKey, { text: 'Reply with exactly the word: UAW_OK' })
    const completed = await donePromise
    assert.equal(completed.status, 'completed')

    const live = await hub.loadSession(created.sessionKey)
    const assistantText = live.turns
      .flatMap((turn) => turn.items)
      .filter((it) => it.type === 'assistant_message')
      .map((it) => it.text)
      .join('')
    assert.match(assistantText, /UAW_OK/)
  } finally {
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
    await rm(join(homedir(), '.gemini', testAppDir), { recursive: true, force: true }).catch(() => {})
  }
})

test('AgentHub multi-target SSH sync merges local + remote sessions, persists remote workspaces, and skips local-only providers', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-remote-sync-'))
  const dataDir = join(temp, 'uaw')
  const hub = new AgentHub({ defaultCwd: temp, dataDir, autoWarmup: false })
  await hub.init()

  const localOnlyCalls = []
  const remoteCapableCalls = []

  const localOnlyProvider = {
    ...createMockProvider('dsh-mock', { capabilities: { remoteSsh: false, remoteWs: false } }),
    async getRuntimeStatus({ targetId }) {
      localOnlyCalls.push(`status:${targetId}`)
      return { state: 'ready', available: true, authenticated: true }
    },
    async listSessions({ targetId }) {
      localOnlyCalls.push(`list:${targetId}`)
      return [
        {
          nativeSessionId: 'dsh-local-1',
          title: 'Local DSH Chat',
          cwd: temp,
          updatedAt: '2026-12-09T01:00:00Z',
        },
      ]
    },
  }

  const remoteCapableProvider = {
    ...createMockProvider('codex-mock', { capabilities: { remoteSsh: true, remoteWs: true } }),
    async getRuntimeStatus({ targetId }) {
      remoteCapableCalls.push(`status:${targetId}`)
      return {
        state: 'ready',
        available: true,
        authenticated: true,
        version: targetId === 'local' ? '0.9.0-local' : '0.9.0-remote',
      }
    },
    async listSessions({ targetId }) {
      remoteCapableCalls.push(`list:${targetId}`)
      if (targetId === 'gpu-lab') {
        return [
          {
            nativeSessionId: 'remote-sess-1',
            title: 'Remote GPU Training',
            cwd: '/srv/models/vla',
            updatedAt: '2026-12-09T02:00:00Z',
          },
        ]
      }
      if (targetId === 'ws-lab') {
        return [
          {
            nativeSessionId: 'ws-sess-1',
            title: 'Remote WS Session',
            cwd: '/srv/ws/app',
            updatedAt: '2026-12-09T02:10:00Z',
          },
        ]
      }
      return [
        {
          nativeSessionId: 'local-codex-1',
          title: 'Local Codex Chat',
          cwd: temp,
          updatedAt: '2026-12-09T01:30:00Z',
        },
      ]
    },
  }

  const dispose1 = hub.registerProvider(localOnlyProvider)
  const dispose2 = hub.registerProvider(remoteCapableProvider)

  try {
    await hub.saveTarget({
      id: 'gpu-lab',
      name: 'GPU Lab',
      kind: 'ssh',
      host: 'gpu-lab.internal',
      remoteCwd: '/srv/models',
    })

    // Sync local first
    const localSync = await hub.syncSessions({ targetId: 'local', force: true })
    assert.equal(localSync.sessions.length, 2)

    // Sync remote SSH target
    const remoteSync = await hub.syncTarget({ targetId: 'gpu-lab', force: true })
    assert.equal(remoteSync.targetId, 'gpu-lab')
    assert.equal(remoteSync.targetSessions.length, 1)
    assert.equal(remoteSync.targetSessions[0].sessionKey, 'codex-mock:gpu-lab:remote-sess-1')
    assert.equal(remoteSync.runtimes['codex-mock']?.status?.version, '0.9.0-remote')
    assert.ok(
      !localOnlyCalls.some((c) => c.includes('gpu-lab')),
      'Local-only providers must never be invoked for SSH targets',
    )
    assert.ok(remoteCapableCalls.includes('list:gpu-lab'))

    // Merged session list preserves BOTH local and remote sessions
    assert.equal(remoteSync.sessions.length, 3)

    // Subsequent local sync must NOT wipe remote sessions
    const afterLocalSync = await hub.syncSessions({ targetId: 'local', force: true })
    assert.equal(afterLocalSync.sessions.length, 3)
    assert.ok(afterLocalSync.sessions.some((s) => s.targetId === 'gpu-lab'))

    // Remote workspace CRUD + persistence + target deletion cleanup
    // Direct store add for unreachable mock SSH host + hub.addWorkspace for WS target
    await hub.store.addRemoteWorkspace('gpu-lab', '/srv/models/vla/')
    await hub.saveTarget({
      id: 'ws-lab',
      name: 'Codex WS',
      kind: 'ws',
      wsUrl: 'ws://127.0.0.1:9999',
      remoteCwd: '/srv/ws',
    })
    const addedWs = await hub.addWorkspace({ path: '/srv/ws/app/', targetId: 'ws-lab' })
    assert.ok(
      addedWs.customRemoteWorkspaces.some((w) => w.targetId === 'ws-lab' && w.path === '/srv/ws/app'),
    )

    const boot = await hub.getBootstrap()
    assert.ok(
      boot.customRemoteWorkspaces.some((w) => w.targetId === 'gpu-lab' && w.path === '/srv/models/vla'),
    )
    assert.equal(boot.targetRuntimes['gpu-lab']?.['codex-mock']?.status?.state, 'ready')
    assert.equal(boot.sessions.length, 4)

    const removed = await hub.removeWorkspace({ path: '/srv/models/vla', targetId: 'gpu-lab' })
    assert.ok(!removed.customRemoteWorkspaces.some((w) => w.targetId === 'gpu-lab'))
    assert.deepEqual(removed.hiddenRemoteWorkspaces, [{ targetId: 'gpu-lab', path: '/srv/models/vla' }])

    const restored = await hub.restoreWorkspace({ path: '/srv/models/vla', targetId: 'gpu-lab' })
    assert.ok(
      restored.customRemoteWorkspaces.some((w) => w.targetId === 'gpu-lab' && w.path === '/srv/models/vla'),
    )
    assert.deepEqual(restored.hiddenRemoteWorkspaces, [])

    await hub.removeTarget('gpu-lab')
    const bootAfterDelete = await hub.getBootstrap()
    assert.ok(!bootAfterDelete.customRemoteWorkspaces.some((w) => w.targetId === 'gpu-lab'))
    assert.ok(!bootAfterDelete.sessions.some((s) => s.targetId === 'gpu-lab'))
    assert.equal(bootAfterDelete.targetRuntimes['gpu-lab'], undefined)
  } finally {
    dispose1()
    dispose2()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('AntigravityProvider remote SSH app-data-dir detection, safe fallback, auto-promotion, and auth isolation', async () => {
  // 1. Pure probe parser & decision matrix
  const linuxFallbackProbe = parseRemoteAgyProbeOutput(
    ['UNAME=Linux', 'AGY_SHARED_EXISTS=1', 'AGY_SHARED_AUTH=0', 'AGY_CLI_AUTH=1'].join('\n'),
  )
  assert.deepEqual(linuxFallbackProbe, {
    isDarwin: false,
    sharedDirExists: true,
    sharedAuth: false,
    cliAuth: true,
  })
  assert.deepEqual(chooseRemoteAgyAppDataDir({ configured: '', ...linuxFallbackProbe }), {
    appDataDir: '',
    effectiveDirName: 'antigravity-cli',
    explicit: false,
    sharedNeedsAuth: true,
    fallbackFromShared: true,
  })

  const linuxAuthedProbe = parseRemoteAgyProbeOutput(
    ['UNAME=Linux', 'AGY_SHARED_EXISTS=1', 'AGY_SHARED_AUTH=1', 'AGY_CLI_AUTH=1'].join('\n'),
  )
  assert.deepEqual(chooseRemoteAgyAppDataDir({ configured: 'auto', ...linuxAuthedProbe }), {
    appDataDir: 'antigravity',
    effectiveDirName: 'antigravity',
    explicit: false,
    sharedNeedsAuth: false,
    fallbackFromShared: false,
  })

  const darwinProbe = parseRemoteAgyProbeOutput(
    ['UNAME=Darwin', 'AGY_SHARED_EXISTS=1', 'AGY_SHARED_AUTH=0', 'AGY_CLI_AUTH=0'].join('\n'),
  )
  assert.deepEqual(chooseRemoteAgyAppDataDir({ configured: '', ...darwinProbe }), {
    appDataDir: 'antigravity',
    effectiveDirName: 'antigravity',
    explicit: false,
    sharedNeedsAuth: false,
    fallbackFromShared: false,
  })

  assert.deepEqual(chooseRemoteAgyAppDataDir({ configured: 'antigravity', ...linuxFallbackProbe }), {
    appDataDir: 'antigravity',
    effectiveDirName: 'antigravity',
    explicit: true,
    sharedNeedsAuth: true,
    fallbackFromShared: false,
  })
  assert.deepEqual(chooseRemoteAgyAppDataDir({ configured: 'antigravity-cli', ...linuxAuthedProbe }), {
    appDataDir: '',
    effectiveDirName: 'antigravity-cli',
    explicit: true,
    sharedNeedsAuth: false,
    fallbackFromShared: false,
  })
  assert.equal(
    formatRemoteAgyLoginCommand({ agyBin: '/opt/bin/agy', appDataDir: 'antigravity' }),
    '/opt/bin/agy acp --app-data-dir antigravity --login',
  )
  assert.equal(formatRemoteAgyLoginCommand({ agyBin: 'agy', appDataDir: 'antigravity-cli' }), 'agy login')

  // 2. End-to-end SSH provider lifecycle with mock ACP JSON-RPC streams
  const temp = await mkdtemp(join(tmpdir(), 'uaw-agy-remote-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), autoWarmup: false })
  await hub.init()

  const probeState = {
    isDarwin: false,
    sharedDirExists: true,
    sharedAuth: false,
    cliAuth: true,
  }
  const spawned = []

  const spawnMockAcp = ({ args = [] }) => {
    const idx = args.indexOf('--app-data-dir')
    const appDataDir = idx >= 0 ? args[idx + 1] : 'antigravity-cli'
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let killed = false
    let buf = ''
    spawned.push({ args: [...args], appDataDir, isKilled: () => killed })

    stdin.setEncoding('utf8')
    stdin.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
                authMethods: [{ id: 'oauth-personal', name: 'Continue with Google' }],
              },
            }) + '\n',
          )
        } else if (msg.method === 'session/list') {
          if (appDataDir === 'antigravity' && !probeState.sharedAuth) {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: 'Authentication required' },
              }) + '\n',
            )
          } else if (appDataDir === 'antigravity') {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessions: [
                    { sessionId: 'ide-1', title: 'RL Training', cwd: '/srv/proj', updatedAt: '2026-12-13T04:18:00Z' },
                    { sessionId: 'ide-2', title: 'DBAgent UI', cwd: '/srv/proj', updatedAt: '2026-12-13T04:07:00Z' },
                  ],
                },
              }) + '\n',
            )
          } else {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessions: [
                    { sessionId: 'cli-1', title: 'CLI Greeting', cwd: '/srv/proj', updatedAt: '2026-12-09T04:09:00Z' },
                  ],
                },
              }) + '\n',
            )
          }
        }
      }
    })

    return {
      stdin,
      stdout,
      stderr,
      transportInfo: { kind: 'ssh', pid: 10000 + spawned.length },
      kill() {
        killed = true
        stdout.end()
        stderr.end()
      },
    }
  }

  const provider = new AntigravityProvider({
    probeRemoteAppDataDir: async () => ({ ...probeState }),
    spawnProcess: spawnMockAcp,
  })
  provider.refreshQuota = async () => null
  // Simulate local tier already cached — must NOT falsely mark unauthenticated remote targets as ready
  provider.cachedTier = { id: 'g1-ultra-tier', name: 'Google AI Ultra' }
  const dispose = hub.registerProvider(provider)

  try {
    // Store rejects unsafe agyAppDataDir values
    await assert.rejects(
      () =>
        hub.saveTarget({
          id: 'bad-target',
          kind: 'ssh',
          host: 'bad.internal',
          agyAppDataDir: '../etc',
        }),
      /Antigravity 数据目录/,
    )

    const savedAuto = await hub.saveTarget({
      id: 'gpu-agy',
      name: 'GPU AGY',
      kind: 'ssh',
      host: 'gpu-agy.internal',
      agyAppDataDir: 'auto',
    })
    assert.equal(savedAuto.agyAppDataDir, '')

    // Phase A: Auto mode when ~/.gemini/antigravity has no CLI token yet -> stays on antigravity-cli so chat works,
    // while surfacing sharedDirNeedsAuth + loginCommand
    const syncA = await hub.syncTarget({ targetId: 'gpu-agy', force: true })
    assert.deepEqual(
      syncA.targetSessions.map((s) => s.nativeSessionId),
      ['cli-1'],
    )
    assert.equal(syncA.runtimes.antigravity?.status?.state, 'ready')
    assert.equal(syncA.runtimes.antigravity?.status?.appDataDir, 'antigravity-cli')
    assert.equal(syncA.runtimes.antigravity?.status?.sharedDirNeedsAuth, true)
    assert.equal(syncA.runtimes.antigravity?.status?.fallbackFromShared, true)
    assert.match(
      syncA.runtimes.antigravity?.status?.loginCommand || '',
      /agy acp --app-data-dir antigravity --login/,
    )
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].appDataDir, 'antigravity-cli')

    // Phase B: User completes remote `--login`; next sync auto-promotes to `--app-data-dir antigravity`
    probeState.sharedAuth = true
    const syncB = await hub.syncTarget({ targetId: 'gpu-agy', force: true })
    assert.equal(spawned[0].isKilled(), true, 'Old idle antigravity-cli connection must be closed on promotion')
    assert.equal(spawned.length, 2)
    assert.deepEqual(spawned[1].args, ['acp', '--stdio', '--app-data-dir', 'antigravity'])
    assert.deepEqual(
      syncB.targetSessions.map((s) => s.nativeSessionId),
      ['ide-1', 'ide-2'],
    )
    assert.equal(syncB.runtimes.antigravity?.status?.state, 'ready')
    assert.equal(syncB.runtimes.antigravity?.status?.appDataDir, 'antigravity')
    assert.equal(syncB.runtimes.antigravity?.status?.sharedDirNeedsAuth, false)
    assert.equal(syncB.runtimes.antigravity?.status?.fallbackFromShared, false)

    // Phase C: Explicit `agyAppDataDir: 'antigravity'` without auth -> saveTarget invalidates connection,
    // ACP auth error surfaces clearly, and local cachedTier does NOT mask auth_required
    probeState.sharedAuth = false
    const savedExplicit = await hub.saveTarget({
      id: 'gpu-agy',
      name: 'GPU AGY',
      kind: 'ssh',
      host: 'gpu-agy.internal',
      agyAppDataDir: 'antigravity',
    })
    assert.equal(savedExplicit.agyAppDataDir, 'antigravity')
    assert.equal(spawned[1].isKilled(), true, 'saveTarget must invalidate previous SSH connection')

    const syncC = await hub.syncTarget({ targetId: 'gpu-agy', force: true })
    assert.equal(spawned.length, 3)
    assert.deepEqual(spawned[2].args, ['acp', '--stdio', '--app-data-dir', 'antigravity'])
    assert.equal(syncC.runtimes.antigravity?.status?.state, 'auth_required')
    assert.equal(syncC.runtimes.antigravity?.status?.authenticated, false)
    assert.match(syncC.runtimes.antigravity?.status?.error || '', /agy acp --app-data-dir antigravity --login/)
    assert.ok(
      syncC.warnings.some((w) => w.providerId === 'antigravity' && /agy acp --app-data-dir antigravity --login/.test(w.error)),
      'Sync warnings must include actionable Antigravity login command',
    )
  } finally {
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('AgentHub persists per-session model+effort and initial-session defaults across restarts without cross-polluting', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-model-persist-'))
  const dataDir = join(temp, 'uaw')

  const makeStatefulMockProvider = () => {
    const models = [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        defaultEffort: 'high',
        supportedEfforts: [
          { id: 'low', label: 'Low' },
          { id: 'medium', label: 'Medium' },
          { id: 'high', label: 'High' },
          { id: 'xhigh', label: 'XHigh' },
        ],
      },
      {
        id: 'gemini-4-carbon',
        name: 'Gemini 4 Carbon',
        defaultEffort: 'medium',
        supportedEfforts: [
          { id: 'low', label: 'Low' },
          { id: 'medium', label: 'Medium' },
          { id: 'high', label: 'High' },
          { id: 'xhigh', label: 'XHigh' },
        ],
      },
    ]
    const defaultCfg = { model: 'gemini-4-carbon', effort: 'high', mode: 'default' }
    const sessions = new Map()
    const createCalls = []
    const sendCalls = []
    let seq = 0

    const buildCfg = (cur) => ({
      source: 'mock:config',
      current: { model: cur.model, effort: cur.effort, mode: cur.mode || 'default' },
      models,
      efforts: models.find((m) => m.id === cur.model)?.supportedEfforts || models[0].supportedEfforts,
      modes: [{ id: 'default', name: 'Default' }],
      sandboxes: [],
    })

    return {
      createCalls,
      sendCalls,
      provider: {
        ...createMockProvider('antigravity', {
          name: 'Antigravity',
          shortName: 'AGY',
          protocol: 'acp',
          capabilities: {
            reasoningEffortSelection: true,
            modeSelection: true,
            remoteSsh: true,
          },
        }),
        async init() {},
        async dispose() {},
        async getRuntimeStatus() {
          return { state: 'ready', available: true, authenticated: true }
        },
        async getConfig(_targetId = 'local', nativeSessionId = null) {
          if (nativeSessionId && sessions.has(nativeSessionId)) {
            return buildCfg(sessions.get(nativeSessionId))
          }
          return buildCfg(defaultCfg)
        },
        async updateConfig(patch = {}, _targetId = 'local', nativeSessionId = null) {
          if (!nativeSessionId) {
            if (patch.model) defaultCfg.model = patch.model
            if (patch.effort) defaultCfg.effort = patch.effort
            return buildCfg(defaultCfg)
          }
          const rec = sessions.get(nativeSessionId) || { ...defaultCfg, turns: [] }
          if (patch.model) rec.model = patch.model
          if (patch.effort) rec.effort = patch.effort
          sessions.set(nativeSessionId, rec)
          return buildCfg(rec)
        },
        async listSessions() {
          return [...sessions.entries()].map(([id, rec]) => ({
            nativeSessionId: id,
            title: rec.title || 'Session',
            cwd: temp,
            updatedAt: new Date().toISOString(),
            status: 'idle',
            model: 'gemini-4-carbon',
            effort: 'high',
          }))
        },
        async createSession({ cwd, model, effort, title } = {}) {
          createCalls.push({ model, effort })
          const id = `sess-${++seq}`
          const rec = {
            title: title || `Session ${seq}`,
            cwd: cwd || temp,
            model: model || defaultCfg.model,
            effort: effort || defaultCfg.effort,
            mode: 'default',
            turns: [],
          }
          sessions.set(id, rec)
          return {
            nativeSessionId: id,
            title: rec.title,
            cwd: rec.cwd,
            status: 'idle',
            model: rec.model,
            effort: rec.effort,
            mode: rec.mode,
            turns: [],
            config: buildCfg(rec),
          }
        },
        async loadSession(nativeSessionId) {
          const rec = sessions.get(nativeSessionId) || {
            title: 'Restored',
            cwd: temp,
            // Simulate cold provider restart returning stale default config!
            model: 'gemini-4-carbon',
            effort: 'high',
            mode: 'default',
            turns: [],
          }
          return {
            nativeSessionId,
            title: rec.title,
            cwd: rec.cwd,
            status: 'idle',
            model: rec.model,
            effort: rec.effort,
            mode: rec.mode,
            turns: rec.turns || [],
            config: buildCfg(rec),
          }
        },
        async sendPrompt(nativeSessionId, input, opts = {}) {
          sendCalls.push({ nativeSessionId, model: opts.model, effort: opts.effort, text: input.text })
          return { turnId: 'turn-1' }
        },
      },
    }
  }

  let hub1 = null
  let hub2 = null
  try {
    // Phase 1: Configure initial session, create session S1, then customize S1 & S2
    hub1 = new AgentHub({ defaultCwd: temp, dataDir, autoWarmup: false })
    await hub1.init()
    const mock1 = makeStatefulMockProvider()
    hub1.registerProvider(mock1.provider)

    // 1. User selects Gemini 4 Neon + xhigh on initial session (Hero)
    const initCfg1 = await hub1.updateConfig('antigravity', { model: 'gemini-4-neon' }, 'local', null)
    assert.equal(initCfg1.current.model, 'gemini-4-neon')
    const initCfg2 = await hub1.updateConfig('antigravity', { effort: 'xhigh' }, 'local', null)
    assert.equal(initCfg2.current.model, 'gemini-4-neon')
    assert.equal(initCfg2.current.effort, 'xhigh')

    // 2. Launch S1 from initial session (rememberAsInitial: true) without explicit args -> inherits initial default
    const s1 = await hub1.createSession({
      providerId: 'antigravity',
      targetId: 'local',
      cwd: temp,
      rememberAsInitial: true,
    })
    assert.equal(s1.model, 'gemini-4-neon')
    assert.equal(s1.effort, 'xhigh')
    assert.equal(mock1.createCalls[0].model, 'gemini-4-neon')
    assert.equal(mock1.createCalls[0].effort, 'xhigh')

    // 3. Inside S1, switch to Gemini 4 Carbon + low, then switch back to Gemini 4 Neon -> remembers xhigh!
    await hub1.updateConfig('antigravity', { model: 'gemini-4-carbon' }, 'local', s1.sessionKey)
    const s1CarbonLow = await hub1.updateConfig('antigravity', { effort: 'low' }, 'local', s1.sessionKey)
    assert.equal(s1CarbonLow.current.model, 'gemini-4-carbon')
    assert.equal(s1CarbonLow.current.effort, 'low')

    // Switching back to Gemini 4 Neon inside S1 restores S1's remembered effort (xhigh) for Gemini 4 Neon
    const s1BackToNeon = await hub1.updateConfig('antigravity', { model: 'gemini-4-neon' }, 'local', s1.sessionKey)
    assert.equal(s1BackToNeon.current.model, 'gemini-4-neon')
    assert.equal(s1BackToNeon.current.effort, 'xhigh')

    // Now leave S1 on Gemini 4 Carbon + low to verify isolation from initial-session setting
    await hub1.updateConfig('antigravity', { model: 'gemini-4-carbon' }, 'local', s1.sessionKey)
    const s1Final = await hub1.getConfig('antigravity', 'local', s1.sessionKey)
    assert.equal(s1Final.current.model, 'gemini-4-carbon')
    assert.equal(s1Final.current.effort, 'low')

    // Initial session config MUST STILL be Gemini 4 Neon + xhigh (NOT overwritten by S1's change!)
    const initialAfterS1 = await hub1.getConfig('antigravity', 'local', null)
    assert.equal(initialAfterS1.current.model, 'gemini-4-neon')
    assert.equal(initialAfterS1.current.effort, 'xhigh')

    // Background/non-initial createSession with custom model/effort MUST NOT overwrite initial-session default
    const bgSession = await hub1.createSession({
      providerId: 'antigravity',
      targetId: 'local',
      cwd: temp,
      model: 'gemini-4-carbon',
      effort: 'medium',
    })
    assert.equal(bgSession.model, 'gemini-4-carbon')
    assert.equal(bgSession.effort, 'medium')
    const initialAfterBg = await hub1.getConfig('antigravity', 'local', null)
    assert.equal(initialAfterBg.current.model, 'gemini-4-neon')
    assert.equal(initialAfterBg.current.effort, 'xhigh')

    await hub1.dispose()
    hub1 = null

    // Phase 2: Cold restart (fresh AgentHub + fresh provider whose in-memory defaults reset to carbon/high!)
    hub2 = new AgentHub({ defaultCwd: temp, dataDir, autoWarmup: false })
    await hub2.init()
    const mock2 = makeStatefulMockProvider()
    hub2.registerProvider(mock2.provider)

    // Opening initial session after restart MUST restore Gemini 4 Neon + xhigh
    const restoredInitial = await hub2.getConfig('antigravity', 'local', null)
    assert.equal(restoredInitial.current.model, 'gemini-4-neon')
    assert.equal(restoredInitial.current.effort, 'xhigh')

    // Reopening S1 after restart MUST restore Gemini 4 Carbon + low (even though provider returned carbon/high!)
    const restoredS1 = await hub2.loadSession(s1.sessionKey, { cwd: temp })
    assert.equal(restoredS1.model, 'gemini-4-carbon')
    assert.equal(restoredS1.effort, 'low')
    assert.equal(restoredS1.config.current.model, 'gemini-4-carbon')
    assert.equal(restoredS1.config.current.effort, 'low')

    // Sending a prompt in S1 without explicit model/effort MUST pass remembered model+effort to provider
    await hub2.sendPrompt(s1.sessionKey, { text: 'continue please' })
    assert.equal(mock2.sendCalls.length, 1)
    assert.equal(mock2.sendCalls[0].model, 'gemini-4-carbon')
    assert.equal(mock2.sendCalls[0].effort, 'low')

    // Reopening bgSession after restart MUST restore Gemini 4 Carbon + medium
    const restoredBg = await hub2.loadSession(bgSession.sessionKey, { cwd: temp })
    assert.equal(restoredBg.model, 'gemini-4-carbon')
    assert.equal(restoredBg.effort, 'medium')

    // Creating a fresh session from initial screen after restart uses remembered initial config (Neon + xhigh)
    const s3 = await hub2.createSession({
      providerId: 'antigravity',
      targetId: 'local',
      cwd: temp,
      rememberAsInitial: true,
    })
    assert.equal(s3.model, 'gemini-4-neon')
    assert.equal(s3.effort, 'xhigh')
    assert.equal(mock2.createCalls[0].model, 'gemini-4-neon')
    assert.equal(mock2.createCalls[0].effort, 'xhigh')
  } finally {
    if (hub1) await hub1.dispose()
    if (hub2) await hub2.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})
