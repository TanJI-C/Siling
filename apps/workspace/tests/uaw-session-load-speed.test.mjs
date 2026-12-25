import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentHub } from '../agent-hub/hub.mjs'
import { makeSessionKey } from '../agent-hub/contract.mjs'
import { CodexProvider, parseCodexRolloutJsonl } from '../agent-plugins/codex/index.mjs'
import { AntigravityProvider, parseAntigravityTranscriptJsonl } from '../agent-plugins/antigravity/index.mjs'
import {
  getCachedGitInfo,
  getCachedSessionDetail,
  patchCachedSessionDetail,
  removeCachedSessionDetail,
  setCachedGitInfo,
  setCachedSessionDetail,
} from '../workspace/agents/uaw-api.mjs'

test('Codex parseCodexRolloutJsonl & _readLocalSessionFast load local thread without spawning app-server', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-codex-fast-load-'))
  const prevCodexHome = process.env.CODEX_HOME
  try {
    process.env.CODEX_HOME = temp
    const rolloutPath = join(temp, 'rollout-demo.jsonl')
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'thr-1', cwd: temp } }),
      JSON.stringify({ type: 'world_state', payload: { huge: 'x'.repeat(20000) } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4', effort: 'high', cwd: temp } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1797094000 },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'UserMessage',
            id: 'u-1',
            content: [{ type: 'text', text: '优化会话加载速度' }],
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'CommandExecution',
            id: 'cmd-1',
            command: ['/bin/zsh', '-lc', 'git status --short'],
            cwd: `file://${temp}`,
            status: 'completed',
            exit_code: 0,
            aggregated_output: 'M hub.mjs\n',
            duration: { secs: 0, nanos: 12000000 },
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'FileChange',
            id: 'fc-1',
            status: 'completed',
            changes: {
              [join(temp, 'hub.mjs')]: {
                type: 'update',
                unified_diff: '@@ -1 +1 @@\n-old\n+new\n',
              },
            },
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'AgentMessage',
            id: 'a-1',
            content: [{ type: 'Text', text: '已完成优化。' }],
            phase: 'final_answer',
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
        },
      }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }),
    ]
    await writeFile(rolloutPath, lines.join('\n') + '\n', 'utf8')

    // 1. Direct parser check
    const parsed = parseCodexRolloutJsonl(lines.join('\n'))
    assert.equal(parsed.turns.length, 1)
    assert.equal(parsed.turns[0].items.length, 4)
    assert.equal(parsed.turns[0].items[0].type, 'user_message')
    assert.equal(parsed.turns[0].items[1].type, 'command_execution')
    assert.equal(parsed.turns[0].items[1].command, 'git status --short')
    assert.equal(parsed.turns[0].items[1].durationMs, 12)
    assert.equal(parsed.turns[0].items[2].type, 'file_change')
    assert.equal(parsed.turns[0].items[2].changes[0].additions, 1)
    assert.equal(parsed.turns[0].items[3].text, '已完成优化。')
    assert.equal(parsed.usage.totalTokens, 150)

    // 2. Full CodexProvider.loadSession local disk fast path (no RPC connection created!)
    await writeFile(
      join(temp, 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'gpt-5.4', display_name: 'GPT-5.4', default_reasoning_level: 'high' }] }),
      'utf8',
    )
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(temp, 'state_5.sqlite'))
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        cwd TEXT,
        title TEXT,
        name TEXT,
        preview TEXT,
        first_user_message TEXT,
        has_user_event INTEGER,
        archived INTEGER,
        source TEXT,
        model TEXT,
        reasoning_effort TEXT,
        git_branch TEXT,
        git_sha TEXT,
        git_origin_url TEXT
      )
    `)
    db.prepare(
      `INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'thr-1',
      rolloutPath,
      1797094000,
      1797094060,
      temp,
      '优化速度',
      '优化速度',
      '优化会话加载速度',
      '优化会话加载速度',
      1,
      0,
      'codex',
      'gpt-5.4',
      'high',
      'main',
      'abc1234',
      '',
    )
    db.close()

    const codex = new CodexProvider({ idleTimeoutMs: 0 })
    let spawnedConnection = false
    codex._ensureConnection = async () => {
      spawnedConnection = true
      throw new Error('Should not spawn codex app-server on local disk fast path')
    }
    const detail = await codex.loadSession('thr-1', { targetId: 'local' })
    assert.equal(spawnedConnection, false)
    assert.equal(detail.title, '优化速度')
    assert.equal(detail.model, 'gpt-5.4')
    assert.equal(detail.turns.length, 1)
    assert.equal(detail.turns[0].items.length, 4)
    assert.equal(detail.gitInfo?.branch, 'main')
    await codex.dispose()
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = prevCodexHome
    await rm(temp, { recursive: true, force: true })
  }
})

test('Antigravity parseAntigravityTranscriptJsonl & _readLocalSessionFast load local session without spawning ACP', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-agy-fast-load-'))
  try {
    const convId = 'conv-fast-123'
    const logsDir = join(temp, 'brain', convId, '.system_generated', 'logs')
    await mkdir(logsDir, { recursive: true })
    const transcriptLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T06:30:40Z',
        content: '<USER_REQUEST>\n点击会话加载太慢\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
        thinking: 'Checking bottlenecks',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: '"git status --short"', toolSummary: '"Git status"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        content: 'M apps/workspace/agent-hub/hub.mjs',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        response: '已经定位到冷启动和全量回放瓶颈。',
      }),
    ]
    await writeFile(join(logsDir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n', 'utf8')

    // 1. Parser check
    const parsed = parseAntigravityTranscriptJsonl(transcriptLines.join('\n'))
    assert.equal(parsed.turns.length, 1)
    assert.equal(parsed.turns[0].items[0].type, 'user_message')
    assert.equal(parsed.turns[0].items[0].text, '点击会话加载太慢')
    assert.equal(parsed.turns[0].items[1].type, 'reasoning')
    assert.equal(parsed.turns[0].items[2].type, 'command_execution')
    assert.equal(parsed.turns[0].items[2].command, 'git status --short')
    assert.equal(parsed.turns[0].items[2].exitCode, 0)
    assert.equal(parsed.turns[0].items[3].type, 'assistant_message')
    assert.equal(parsed.turns[0].items[3].text, '已经定位到冷启动和全量回放瓶颈。')

    // 2. Full AntigravityProvider.loadSession fast path (zero ACP process spawn)
    const agy = new AntigravityProvider({
      localBrainDir: join(temp, 'brain'),
      idleTimeoutMs: 0,
    })
    agy.cachedFallbackModels = [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', description: '' }]
    agy.sessionMetaCache.set(`local:${convId}`, {
      title: '优化加载速度',
      cwd: temp,
      updatedAt: '2026-12-13T06:31:00Z',
    })
    let acpStarted = false
    agy._ensureConnection = async () => {
      acpStarted = true
      throw new Error('Should not spawn agy acp on local transcript fast path')
    }
    const detail = await agy.loadSession(convId, { targetId: 'local' })
    assert.equal(acpStarted, false)
    assert.equal(detail.title, '优化加载速度')
    assert.equal(detail.cwd, temp)
    assert.equal(detail.turns.length, 1)
    assert.equal(detail.turns[0].items.length, 4)

    // 3. _ensureAcpSessionAttached prefers session/resume over session/load when sending a prompt
    const rpcCalls = []
    agy._ensureConnection = async () => ({
      targetId: 'local',
      target: { id: 'local', kind: 'local' },
      ready: true,
      loadedSessions: new Set(),
      rpc: {
        closed: false,
        async request(method) {
          rpcCalls.push(method)
          if (method === 'session/resume') return { sessionId: convId, configOptions: [] }
          return {}
        },
      },
    })
    await agy._ensureAcpSessionAttached(convId, { targetId: 'local', cwd: temp })
    assert.deepEqual(rpcCalls, ['session/resume'])
    await agy.dispose()
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('AgentHub.loadSession deduplicates concurrent loads and serves fast cache hits without re-hitting provider', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-hub-fast-load-'))
  try {
    let loadCalls = 0
    const provider = {
      id: 'codex',
      name: 'Codex',
      protocol: 'mock',
      capabilities: { sessionList: true, sessionResume: true },
      async getRuntimeStatus() {
        return { state: 'ready', available: true, authenticated: true }
      },
      async getConfig() {
        return { current: { model: 'm1' }, models: [{ id: 'm1', name: 'M1' }] }
      },
      async listSessions() {
        return [{ nativeSessionId: 's1', title: 'S1', cwd: temp, updatedAt: '2026-12-13T06:00:00Z' }]
      },
      async createSession() {
        return { nativeSessionId: 's-new', title: 'New', cwd: temp, turns: [] }
      },
      async loadSession(id) {
        loadCalls++
        await new Promise((r) => setTimeout(r, 30))
        return {
          nativeSessionId: id,
          title: 'S1',
          cwd: temp,
          updatedAt: '2026-12-13T06:00:00Z',
          turns: [{ id: 't1', status: 'completed', items: [{ id: 'u1', type: 'user_message', text: 'hi' }] }],
        }
      },
      async sendPrompt() {
        return { turnId: 't2' }
      },
    }

    const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), autoWarmup: false })
    await hub.init()
    hub.registerProvider(provider)
    await hub.syncProviderSessions('codex', 'local', { force: true, emitSessionsSynced: false })

    const key = makeSessionKey('codex', 'local', 's1')
    // 1. Concurrent loads are deduplicated into a single provider.loadSession call
    const [r1, r2] = await Promise.all([hub.loadSession(key, { fast: true }), hub.loadSession(key, { fast: true })])
    assert.equal(loadCalls, 1)
    assert.equal(r1.turns.length, 1)
    assert.equal(r2.turns.length, 1)
    assert.equal(r1._loadedAt, undefined, 'Internal cache metadata must not leak in decorated payload')

    // 2. Subsequent fast load hits liveSessions cache immediately without calling provider again
    const r3 = await hub.loadSession(key, { fast: true })
    assert.equal(loadCalls, 1)
    assert.equal(r3.turns.length, 1)

    // 3. Explicit non-fast load still refreshes from provider (preserving test & explicit reload semantics)
    await hub.loadSession(key)
    assert.equal(loadCalls, 2)

    await hub.dispose()
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('Frontend uaw-api session detail LRU cache & git info cache work cleanly', () => {
  const key = 'codex:local:cache-test-1'
  removeCachedSessionDetail(key)
  assert.equal(getCachedSessionDetail(key), null)

  // Optimistic shells must never enter the detail cache
  setCachedSessionDetail(key, { sessionKey: key, title: 'Optimistic', turns: [], __optimistic: true })
  assert.equal(getCachedSessionDetail(key), null)

  setCachedSessionDetail(key, { sessionKey: key, title: 'Real', turns: [{ id: 't1', items: [] }] })
  assert.equal(getCachedSessionDetail(key)?.data?.title, 'Real')

  patchCachedSessionDetail(key, (prev) => ({ ...prev, title: 'Renamed' }))
  assert.equal(getCachedSessionDetail(key)?.data?.title, 'Renamed')

  removeCachedSessionDetail(key)
  assert.equal(getCachedSessionDetail(key), null)

  setCachedGitInfo('local', '/tmp/demo-repo', { branch: 'main', worktrees: [] })
  assert.equal(getCachedGitInfo('local', '/tmp/demo-repo')?.branch, 'main')
})

test('AgentHub offloads bulky inline base64 images to immutable assets and persists disk session cache with SWR across restart', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-disk-cache-inline-'))
  try {
    const dataDir = join(temp, 'uaw')
    // 20KB fake PNG base64 payload (> 8KB threshold)
    const rawPng = Buffer.alloc(16000, 0x42)
    const bigDataUrl = `data:image/png;base64,${rawPng.toString('base64')}`

    let loadCalls = 0
    let currentUpdatedAt = '2026-12-13T07:00:00Z'
    let currentReply = '第一轮回复'

    const makeProvider = () => ({
      id: 'codex',
      name: 'Codex',
      protocol: 'mock',
      capabilities: { sessionList: true, sessionResume: true, remoteSsh: true },
      async getRuntimeStatus() {
        return { state: 'ready', available: true, authenticated: true }
      },
      async getConfig() {
        return { current: { model: 'm1' }, models: [{ id: 'm1', name: 'M1' }] }
      },
      async listSessions() {
        return [{ nativeSessionId: 's-big', title: 'Big', cwd: temp, updatedAt: currentUpdatedAt }]
      },
      async createSession() {
        return { nativeSessionId: 's-new', title: 'New', cwd: temp, turns: [] }
      },
      async loadSession(id) {
        loadCalls++
        return {
          nativeSessionId: id,
          title: 'Big',
          cwd: temp,
          updatedAt: currentUpdatedAt,
          turns: [
            {
              id: 't1',
              status: 'completed',
              items: [
                {
                  id: 'u1',
                  type: 'user_message',
                  text: '看这张图',
                  attachments: [{ kind: 'image', isImage: true, name: 'shot.png', dataUrl: bigDataUrl }],
                },
                { id: 'a1', type: 'assistant_message', text: currentReply },
              ],
            },
          ],
        }
      },
      async sendPrompt() {
        return { turnId: 't2' }
      },
    })

    const hub1 = new AgentHub({ defaultCwd: temp, dataDir, autoWarmup: false })
    await hub1.init()
    hub1.registerProvider(makeProvider())
    await hub1.syncProviderSessions('codex', 'local', { force: true, emitSessionsSynced: false })

    const key = makeSessionKey('codex', 'local', 's-big')
    const first = await hub1.loadSession(key, { fast: true })
    assert.equal(loadCalls, 1)
    const att = first.turns[0].items[0].attachments[0]
    assert.equal(att.dataUrl, undefined, 'Large inline base64 dataUrl must be stripped from session JSON')
    assert.match(att.assetUrl, /^api\/uaw\.asset\?inline=[a-f0-9]{64}\.png$/)
    const inlineParam = new URL(`http://x/${att.assetUrl}`).searchParams.get('inline')
    const served = await hub1.readInlineImageAsset(inlineParam)
    assert.equal(served.mimeType, 'image/png')
    assert.equal(served.buffer.equals(rawPng), true)

    // Allow async disk cache & inline asset flush to finish
    await new Promise((r) => setTimeout(r, 150))
    // Verify RAM hygiene: liveSessions stores compacted turns (no raw base64) and _inlineAssetsMem is emptied after disk write
    const liveEntry = hub1.liveSessions.get(key)
    assert.equal(liveEntry?.turns?.[0]?.items?.[0]?.attachments?.[0]?.dataUrl, undefined)
    assert.equal(hub1._inlineAssetsMem.size, 0, 'Raw inline image buffers must be freed from RAM once written to SSD')
    await hub1.dispose()

    // Restart into a brand-new AgentHub with empty RAM `liveSessions`:
    // fast load should hit disk session cache immediately with 0 provider calls!
    const hub2 = new AgentHub({ defaultCwd: temp, dataDir, autoWarmup: false })
    await hub2.init()
    hub2.registerProvider(makeProvider())
    await hub2.syncProviderSessions('codex', 'local', { force: true, emitSessionsSynced: false })

    const fromDisk = await hub2.loadSession(key, { fast: true })
    assert.equal(loadCalls, 1, 'Disk cache hit after restart must not call provider when updatedAt is unchanged')
    assert.equal(fromDisk.turns[0].items[1].text, '第一轮回复')

    // Now advance updatedAt externally -> fast load still returns disk snapshot immediately,
    // and triggers background revalidation emitting `session.reloaded` with the fresh reply!
    currentUpdatedAt = '2026-12-13T07:05:00Z'
    currentReply = '第二轮更新回复'
    await hub2.syncProviderSessions('codex', 'local', { force: true, emitSessionsSynced: false })
    hub2.liveSessions.delete(key)

    const reloadedPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for session.reloaded')), 3000)
      const unsub = hub2.subscribe((ev) => {
        if (ev.type === 'session.reloaded' && ev.payload?.sessionKey === key) {
          clearTimeout(timer)
          unsub()
          resolve(ev.payload.session)
        }
      })
    })
    const staleImmediate = await hub2.loadSession(key, { fast: true })
    assert.equal(staleImmediate.turns[0].items[1].text, '第一轮回复')
    const freshAfterSwr = await reloadedPromise
    assert.equal(freshAfterSwr.turns[0].items[1].text, '第二轮更新回复')
    assert.equal(loadCalls, 2)

    await hub2.dispose()
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('CodexProvider & AntigravityProvider keep remote SSH connections warm longer than local idle hibernation', async () => {
  const codex = new CodexProvider()
  const agy = new AntigravityProvider()
  assert.equal(codex.idleTimeoutMs, 120_000)
  assert.ok(codex.remoteIdleTimeoutMs >= 15 * 60_000)
  assert.equal(agy.idleTimeoutMs, 120_000)
  assert.ok(agy.remoteIdleTimeoutMs >= 15 * 60_000)
  await codex.dispose()
  await agy.dispose()
})

test('Memory bounds: Hub keeps <=3 idle liveSessions in RAM, caches only Top-10 per project on disk, and browser cache enforces byte cap', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-top10-mem-'))
  try {
    const dataDir = join(temp, 'uaw')
    const baseMs = Date.parse('2026-12-13T07:00:00Z')
    const rows = Array.from({ length: 12 }, (_, i) => ({
      nativeSessionId: `s-${i}`,
      title: `Session ${i}`,
      cwd: temp,
      updatedAt: new Date(baseMs - i * 60_000).toISOString(),
    }))
    const provider = {
      id: 'codex',
      name: 'Codex',
      protocol: 'mock',
      capabilities: { sessionList: true, sessionResume: true },
      async getRuntimeStatus() {
        return { state: 'ready', available: true, authenticated: true }
      },
      async getConfig() {
        return { current: { model: 'm1' }, models: [{ id: 'm1', name: 'M1' }] }
      },
      async listSessions() {
        return rows
      },
      async createSession() {
        return { nativeSessionId: 's-new', title: 'New', cwd: temp, turns: [] }
      },
      async loadSession(id) {
        return {
          nativeSessionId: id,
          title: id,
          cwd: temp,
          updatedAt: rows.find((r) => r.nativeSessionId === id)?.updatedAt || null,
          turns: [{ id: `t-${id}`, status: 'completed', items: [{ id: 'u1', type: 'user_message', text: `msg ${id}` }] }],
        }
      },
      async sendPrompt() {
        return { turnId: 't2' }
      },
    }

    const hub = new AgentHub({ defaultCwd: temp, dataDir, autoWarmup: false })
    await hub.init()
    hub.registerProvider(provider)
    await hub.syncProviderSessions('codex', 'local', { force: true, emitSessionsSynced: false })

    for (let i = 0; i < 12; i++) {
      await hub.loadSession(makeSessionKey('codex', 'local', `s-${i}`), { fast: true })
    }
    assert.ok(hub.liveSessions.size <= 3, `Expected <=3 idle liveSessions in RAM, got ${hub.liveSessions.size}`)

    await new Promise((r) => setTimeout(r, 150))
    const { existsSync } = await import('node:fs')
    assert.equal(existsSync(hub._sessionDiskCachePath(makeSessionKey('codex', 'local', 's-0'))), true)
    assert.equal(existsSync(hub._sessionDiskCachePath(makeSessionKey('codex', 'local', 's-9'))), true)
    assert.equal(
      existsSync(hub._sessionDiskCachePath(makeSessionKey('codex', 'local', 's-11'))),
      false,
      'Sessions beyond Top-10 per project should not be cached to disk unless pinned',
    )
    await hub.dispose()

    // Browser session detail cache enforces byte budget (4MB) & max 5 sessions
    const hugeText = 'a'.repeat(1_400_000) // ~2.8MB UTF-16
    setCachedSessionDetail('codex:local:mem-a', {
      sessionKey: 'codex:local:mem-a',
      turns: [{ id: 't1', items: [{ id: 'a1', type: 'assistant_message', text: hugeText }] }],
    })
    setCachedSessionDetail('codex:local:mem-b', {
      sessionKey: 'codex:local:mem-b',
      turns: [{ id: 't1', items: [{ id: 'a1', type: 'assistant_message', text: hugeText }] }],
    })
    assert.equal(getCachedSessionDetail('codex:local:mem-a'), null, 'Older huge session should be evicted by byte cap')
    assert.ok(getCachedSessionDetail('codex:local:mem-b'), 'Latest session must remain cached')
    removeCachedSessionDetail('codex:local:mem-b')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
