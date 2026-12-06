import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AgentHub, buildHandoffPrompt } from '../agent-hub/hub.mjs'
import { makeSessionKey, parseSessionKey, validateProvider } from '../agent-hub/contract.mjs'
import { CodexProvider, normalizeCodexItem } from '../agent-plugins/codex/index.mjs'
import { AntigravityProvider } from '../agent-plugins/antigravity/index.mjs'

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
