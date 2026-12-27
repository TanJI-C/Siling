import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AgentHub, sanitizeTurnsForOverlay } from '../agent-hub/hub.mjs'
import { UawStore } from '../agent-hub/store.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const WORKSPACE_DIR = resolve(__dirname, '..')
const INDEX_URL = pathToFileURL(join(WORKSPACE_DIR, 'agent-hub/index.mjs')).href
const RUNTIME_LOADER_PATH = join(WORKSPACE_DIR, 'runtime-loader.mjs')

function makeTurn(id, text, output = '') {
  return {
    id,
    status: 'completed',
    items: [
      { id: `${id}-u`, type: 'user_message', text: `prompt-${id}` },
      { id: `${id}-a`, type: 'assistant_message', text },
      ...(output
        ? [{ id: `${id}-c`, type: 'command_execution', command: 'echo ok', status: 'completed', exitCode: 0, output }]
        : []),
    ],
  }
}

test('UawStore: migrates active inheritedTurns off store.json, prunes supersededBy copies, and cleans dead-PID tmp files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uaw-store-mig-'))
  try {
    const bigText = 'X'.repeat(50_000)
    const activeKey = 'antigravity:local:active-1'
    const deadKey = 'antigravity:local:dead-1'
    const legacy = {
      version: 2,
      sessions: {
        [activeKey]: {
          alias: 'Active branch',
          inheritedTurnsKind: 'branch',
          inheritedTurns: [{ id: 't1', status: 'completed', items: [{ id: 'a1', type: 'assistant_message', text: bigText }] }],
        },
        [deadKey]: {
          alias: 'Old superseded',
          archived: true,
          supersededBy: activeKey,
          inheritedTurns: [{ id: 't0', status: 'completed', items: [{ id: 'a0', type: 'assistant_message', text: bigText }] }],
        },
      },
      preferences: { defaultProviderId: 'codex' },
    }
    writeFileSync(join(dir, 'store.json'), JSON.stringify(legacy), 'utf8')
    writeFileSync(join(dir, 'store.json.999999.1700000000000.tmp'), '{"stale":true}', 'utf8')
    writeFileSync(join(dir, 'store.json.0.1700000000000.tmp'), '{"zero":true}', 'utf8')
    writeFileSync(join(dir, 'store.json.999999999999999.1700000000000.tmp'), '{"overflow":true}', 'utf8')
    writeFileSync(join(dir, `store.json.${process.pid}.1700000000000.tmp`), '{"own":true}', 'utf8')
    writeFileSync(join(dir, 'store.json.bak'), 'keep-bak', 'utf8')
    writeFileSync(join(dir, 'store.json.corrupt.123'), 'keep-corrupt', 'utf8')
    writeFileSync(join(dir, 'store.json.999999.1700000000000.tmp.keep'), 'keep-ext', 'utf8')

    const store = new UawStore(dir)
    // Concurrent cold-start loads must share one single-flight migration.
    const results = await Promise.all(Array.from({ length: 20 }, () => store.load()))
    for (const r of results) assert.equal(r, store.data)

    const diskStoreRaw = readFileSync(join(dir, 'store.json'), 'utf8')
    const diskStore = JSON.parse(diskStoreRaw)
    assert.ok(diskStoreRaw.length < 4096, `Expected compact store.json (<4KB), got ${diskStoreRaw.length} bytes`)
    assert.equal('inheritedTurns' in diskStore.sessions[activeKey], false)
    assert.equal(diskStore.sessions[activeKey].hasInheritedTurns, true)
    assert.equal('inheritedTurns' in diskStore.sessions[deadKey], false)
    assert.equal('hasInheritedTurns' in diskStore.sessions[deadKey], false)

    const loadedAsync = await store.getInheritedTurns(activeKey)
    assert.equal(loadedAsync.length, 1)
    assert.equal(loadedAsync[0].items[0].text, bigText)
    const loadedSync = store.getInheritedTurnsSync(activeKey)
    assert.equal(loadedSync.length, 1)
    assert.equal(loadedSync[0].items[0].text, bigText)
    assert.deepEqual(await store.getInheritedTurns(deadKey), [])

    const entries = readdirSync(dir)
    assert.equal(entries.includes('store.json.999999.1700000000000.tmp'), false)
    assert.equal(entries.includes('store.json.0.1700000000000.tmp'), false)
    assert.equal(entries.includes('store.json.999999999999999.1700000000000.tmp'), false)
    assert.equal(entries.includes(`store.json.${process.pid}.1700000000000.tmp`), true)
    assert.equal(entries.includes('store.json.bak'), true)
    assert.equal(entries.includes('store.json.corrupt.123'), true)
    assert.equal(entries.includes('store.json.999999.1700000000000.tmp.keep'), true)

    await store.patchSessionMeta(activeKey, { supersededBy: 'antigravity:local:newer-1' })
    assert.deepEqual(await store.getInheritedTurns(activeKey), [])
    const offloadFiles = existsSync(join(dir, 'inherited-turns')) ? readdirSync(join(dir, 'inherited-turns')) : []
    assert.equal(offloadFiles.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('UawStore stress: 100 concurrent mutations with multi-MB inheritedTurns stay tiny, consistent, and leak zero tmps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uaw-store-stress-'))
  try {
    const store = new UawStore(dir)
    await store.load()
    const payload = 'Z'.repeat(300_000)

    const tasks = []
    // 10 active sessions × 300KB = 3MB of inheritedTurns
    for (let i = 0; i < 10; i++) {
      tasks.push(
        store.patchSessionMeta(`antigravity:local:stress-${i}`, {
          alias: `Session ${i}`,
          pinned: i % 2 === 0,
          inheritedTurns: [makeTurn(`t-${i}`, payload)],
        }),
      )
    }
    // 90 concurrent metadata/preference/cwd/item/consult mutations
    for (let i = 0; i < 30; i++) {
      tasks.push(store.patchSessionMeta(`codex:local:meta-${i % 5}`, { alias: `meta-${i}`, tags: [`tag-${i % 4}`] }))
      tasks.push(store.addRecentCwd(`/tmp/ws-${i % 8}`))
      tasks.push(store.updatePreferences({ detailMode: i % 2 === 0 ? 'compact' : 'standard' }))
    }
    tasks.push(store.updatePreferences({ detailMode: 'final-mode' }))
    await Promise.all(tasks)
    // Wait for deterministic final preference patch
    await store.updatePreferences({ detailMode: 'final-mode', defaultProviderId: 'antigravity' })

    const diskRaw = readFileSync(join(dir, 'store.json'), 'utf8')
    assert.ok(diskRaw.length < 32_768, `Expected store.json < 32KB, got ${diskRaw.length} bytes`)
    const disk = JSON.parse(diskRaw)
    assert.equal(disk.preferences.detailMode, 'final-mode')
    assert.equal(disk.preferences.defaultProviderId, 'antigravity')
    assert.equal(readdirSync(dir).some((n) => n.endsWith('.tmp')), false)
    assert.equal(readdirSync(join(dir, 'inherited-turns')).some((n) => n.endsWith('.tmp')), false)

    // Verify compact-vs-pretty boundary: 15 sessions > 10 => single-line compact JSON
    assert.equal(diskRaw.includes('\n  "sessions"'), false)

    // Reload via fresh store instance and verify all 10 × 300KB payloads losslessly
    const store2 = new UawStore(dir)
    await store2.load()
    for (let i = 0; i < 10; i++) {
      const turns = await store2.getInheritedTurns(`antigravity:local:stress-${i}`)
      assert.equal(turns.length, 1)
      assert.equal(turns[0].items[1].text.length, 300_000)
      assert.equal(turns[0].items[1].text, payload)
    }
    // LRU cache must stay bounded at 4 even after reading 10 sessions
    assert.ok(store2._inheritedTurnsCache.size <= 4, `Expected LRU <= 4, got ${store2._inheritedTurnsCache.size}`)
    // Sync reads also work after LRU eviction
    const syncTurns = store2.getInheritedTurnsSync('antigravity:local:stress-0')
    assert.equal(syncTurns[0].items[1].text.length, 300_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('UawStore corner cases: JSON format boundary, path traversal keys, corrupt files, and non-array metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uaw-store-corners-'))
  try {
    // 1. Format boundary: 10 sessions => pretty, 11 sessions => compact
    const store = new UawStore(dir)
    await store.load()
    for (let i = 0; i < 10; i++) {
      await store.patchSessionMeta(`s-${i}`, { alias: `s-${i}` })
    }
    assert.equal(readFileSync(join(dir, 'store.json'), 'utf8').includes('\n  "sessions"'), true)
    await store.patchSessionMeta('s-10', { alias: 's-10' })
    assert.equal(readFileSync(join(dir, 'store.json'), 'utf8').includes('\n  "sessions"'), false)

    // 2. Traversal / unicode / null / empty session keys
    const evilKey = '../escape/../../etc/passwd:主机 🚀'
    await store.patchSessionMeta(evilKey, { inheritedTurns: [makeTurn('evil', 'safe')] })
    const offloadNames = readdirSync(join(dir, 'inherited-turns'))
    assert.ok(offloadNames.every((n) => /^[a-f0-9]{40}\.json$/.test(n)))
    assert.equal((await store.getInheritedTurns(evilKey))[0].items[1].text, 'safe')
    assert.deepEqual(await store.getInheritedTurns(''), [])
    assert.deepEqual(store.getInheritedTurnsSync(null), [])

    // 3. null / undefined patch and empty inheritedTurns clear
    await store.patchSessionMeta(evilKey, null)
    await store.patchSessionMeta(evilKey, { inheritedTurns: [] })
    assert.deepEqual(await store.getInheritedTurns(evilKey), [])
    assert.equal(store.getSessionMeta(evilKey).hasInheritedTurns, undefined)

    // 4. Corrupt inherited-turns file (truncated JSON, null bytes, non-array)
    await store.patchSessionMeta('bad-inh', { inheritedTurns: [makeTurn('ok', 'hi')] })
    const badFile = store._inheritedTurnsFile('bad-inh')
    for (const content of ['{truncated', '\x00\x00\x00', '{"not":"an-array"}', '42']) {
      writeFileSync(badFile, content, 'utf8')
      store._inheritedTurnsCache.clear()
      assert.deepEqual(await store.getInheritedTurns('bad-inh'), [])
      assert.deepEqual(store.getInheritedTurnsSync('bad-inh'), [])
    }

    // 5. Missing offloaded file while hasInheritedTurns is true
    rmSync(badFile)
    store._inheritedTurnsCache.clear()
    assert.deepEqual(await store.getInheritedTurns('bad-inh'), [])
    assert.deepEqual(store.getInheritedTurnsSync('bad-inh'), [])

    // 6. Corrupt store.json variants: empty, null bytes, valid non-object JSON, wrong container types
    for (const [idx, raw] of ['', '\x00\x00\x00', '{bad', 'null', '[]', '123', '{"sessions":[],"preferences":42}'].entries()) {
      const sub = join(dir, `sub-${idx}`)
      mkdirSync(sub, { recursive: true })
      writeFileSync(join(sub, 'store.json'), raw, 'utf8')
      const s = new UawStore(sub)
      const data = await s.load()
      assert.equal(typeof data.sessions, 'object')
      assert.equal(Array.isArray(data.sessions), false)
      assert.equal(typeof data.preferences, 'object')
      if (idx <= 2) {
        assert.ok(readdirSync(sub).some((n) => n.startsWith('store.json.corrupt.')))
      }
    }

    // 7. Non-array inline inheritedTurns gets cleaned during migration
    const subBadProp = join(dir, 'sub-bad-prop')
    mkdirSync(subBadProp, { recursive: true })
    writeFileSync(
      join(subBadProp, 'store.json'),
      JSON.stringify({
        sessions: {
          k1: { alias: 'x', inheritedTurns: 'corrupt-string' },
          k2: { alias: 'y', inheritedTurns: { nope: true } },
          k3: { alias: 'z', inheritedTurns: null },
        },
      }),
      'utf8',
    )
    const sb = new UawStore(subBadProp)
    await sb.load()
    const sbDisk = JSON.parse(readFileSync(join(subBadProp, 'store.json'), 'utf8'))
    assert.equal('inheritedTurns' in sbDisk.sessions.k1, false)
    assert.equal('inheritedTurns' in sbDisk.sessions.k2, false)
    assert.equal('inheritedTurns' in sbDisk.sessions.k3, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('UawStore fault injection: rename failure, circular JSON, external deletion, read-only dir, and failed offload fail-safe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uaw-store-fault-'))
  try {
    const store = new UawStore(dir)
    await store.load()
    await store.updatePreferences({ detailMode: 'initial' })

    // 1. Replace store.json with a directory => rename fails on POSIX; 5 concurrent saves reject cleanly, leave 0 tmps, then recover
    rmSync(join(dir, 'store.json'))
    mkdirSync(join(dir, 'store.json'))
    const failing = Array.from({ length: 5 }, (_, i) => store.updatePreferences({ detailMode: `fail-${i}` }))
    const settled = await Promise.allSettled(failing)
    assert.ok(settled.every((r) => r.status === 'rejected'))
    assert.equal(store._saveLoop, null)
    assert.equal(readdirSync(dir).some((n) => n.endsWith('.tmp')), false)
    rmSync(join(dir, 'store.json'), { recursive: true })
    await store.updatePreferences({ detailMode: 'recovered' })
    assert.equal(JSON.parse(readFileSync(join(dir, 'store.json'), 'utf8')).preferences.detailMode, 'recovered')

    // 2. Circular reference causes JSON.stringify throw => rejects cleanly, does not poison next save
    const circ = {}
    circ.self = circ
    store.data.preferences.badCirc = circ
    await assert.rejects(() => store.save())
    assert.equal(store._saveLoop, null)
    assert.equal(readdirSync(dir).some((n) => n.endsWith('.tmp')), false)
    delete store.data.preferences.badCirc
    await store.save()
    assert.equal(JSON.parse(readFileSync(join(dir, 'store.json'), 'utf8')).preferences.detailMode, 'recovered')

    // 3. External deletion of entire directory => save recreates dir and writes cleanly
    rmSync(dir, { recursive: true, force: true })
    await store.updatePreferences({ detailMode: 'recreated' })
    assert.equal(JSON.parse(readFileSync(join(dir, 'store.json'), 'utf8')).preferences.detailMode, 'recreated')

    // 4. Read-only directory (skip if running as root)
    if (process.getuid?.() !== 0) {
      chmodSync(dir, 0o555)
      try {
        await assert.rejects(() => store.updatePreferences({ detailMode: 'ro-fail' }))
        assert.equal(store._saveLoop, null)
      } finally {
        chmodSync(dir, 0o755)
      }
      await store.updatePreferences({ detailMode: 'rw-ok' })
      assert.equal(JSON.parse(readFileSync(join(dir, 'store.json'), 'utf8')).preferences.detailMode, 'rw-ok')
    }

    // 5. Failed offload during migration preserves inline inheritedTurns (zero data loss)
    const subFailOffload = join(dir, 'sub-offload-fail')
    const key = 'antigravity:local:keep-me'
    const subStore = new UawStore(subFailOffload)
    mkdirSync(subStore._inheritedTurnsFile(key), { recursive: true })
    writeFileSync(
      join(subFailOffload, 'store.json'),
      JSON.stringify({
        sessions: {
          [key]: { alias: 'Keep', inheritedTurns: [makeTurn('t1', 'precious-history')] },
        },
      }),
      'utf8',
    )
    await subStore.load()
    assert.equal((await subStore.getInheritedTurns(key))[0].items[1].text, 'precious-history')
    assert.equal(Array.isArray(subStore.getSessionMeta(key).inheritedTurns), true)
  } finally {
    try { chmodSync(dir, 0o755) } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AgentHub stress: 10 chained editAndResendTurn rewrites keep store.json tiny, clean superseded offloads, and preserve full output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uaw-hub-chain-'))
  try {
    const dataDir = join(dir, 'uaw')
    let seq = 0
    const sessions = new Map()
    const hugeOut = 'OUT_LINE\n'.repeat(18_000) // ~162KB

    const makeMockProvider = () => ({
      id: 'antigravity',
      name: 'Antigravity',
      protocol: 'acp',
      capabilities: {
        nativeFork: false,
        sessionRename: 'overlay',
        sessionArchive: 'overlay',
        userInputRequests: false,
      },
      async getRuntimeStatus() {
        return { state: 'ready', available: true, installed: true, authenticated: true, ready: true }
      },
      async getConfig() {
        return { current: {}, models: [] }
      },
      async listSessions() {
        return [...sessions.values()]
      },
      async createSession({ cwd, title }) {
        seq += 1
        const id = `chain-${seq}`
        const s = { nativeSessionId: id, id, cwd: cwd || dir, title: title || id, turns: [] }
        sessions.set(id, s)
        return s
      },
      async loadSession(id) {
        const s = sessions.get(id)
        if (!s) throw new Error(`Missing ${id}`)
        return s
      },
      async sendPrompt() {
        return { runId: `r-${Date.now()}` }
      },
      subscribe() {
        return () => {}
      },
    })

    const hub = new AgentHub({ defaultCwd: dir, dataDir, autoWarmup: false, enableBridgeServer: false })
    await hub.init()
    hub.registerProvider(makeMockProvider())

    const created = await hub.createSession({ providerId: 'antigravity', targetId: 'local', cwd: dir, title: 'Chain root' })
    const rootNative = sessions.get(created.nativeSessionId)
    rootNative.turns = [
      makeTurn('turn-1', 'first answer', hugeOut),
      makeTurn('turn-2', 'second answer', 'small-out'),
    ]
    hub._setLiveSession(created.sessionKey, {
      ...created,
      turns: rootNative.turns,
      status: 'idle',
    })

    let currentKey = created.sessionKey
    // Turn 1 is inherited after the first edit-resend; seed a new native turn each step to keep chaining deep
    for (let step = 1; step <= 10; step++) {
      const res = await hub.editAndResendTurn(currentKey, {
        turnId: 'turn-2',
        turnIndex: 1,
        text: `edited-${step}`,
      })
      currentKey = res.session.sessionKey
      // Add a fresh native turn-2 for the next iteration so it keeps carrying huge turn-1 forward
      const nativeRec = sessions.get(res.session.nativeSessionId)
      nativeRec.turns = [makeTurn('turn-2', `answer-${step}`, step === 10 ? hugeOut : 'mid')]
      hub._setLiveSession(currentKey, {
        ...res.session,
        turns: nativeRec.turns,
        status: 'idle',
      })
    }

    const storeBytes = statSync(join(dataDir, 'store.json')).size
    assert.ok(storeBytes < 25_000, `Expected store.json < 25KB after 10 chained edits, got ${storeBytes} bytes`)
    const offloadFiles = readdirSync(join(dataDir, 'inherited-turns'))
    assert.equal(offloadFiles.length, 1, `Expected only 1 active offloaded inheritedTurns file, got ${offloadNamesCount(offloadFiles)}`)
    assert.equal(readdirSync(dataDir).some((n) => n.endsWith('.tmp')), false)

    await hub.dispose()

    // Cold restart with a brand-new AgentHub instance
    const hub2 = new AgentHub({ defaultCwd: dir, dataDir, autoWarmup: false, enableBridgeServer: false })
    await hub2.init()
    hub2.registerProvider(makeMockProvider())
    const reloaded = await hub2.loadSession(currentKey)
    assert.equal(reloaded.inheritedTurns.length, 1)
    assert.equal(reloaded.inheritedTurns[0].items[2].output, hugeOut)
    await hub2.dispose()

    // sanitizeTurnsForOverlay edge cases
    assert.deepEqual(sanitizeTurnsForOverlay(null), [])
    const many = Array.from({ length: 35 }, (_, i) => ({
      id: `m-${i}`,
      items: [null, 'bad', { id: `u-${i}`, type: 'user_message', text: `u-${i}` }, { id: `x-${i}`, type: 'unknown' }],
    }))
    const trimmed = sanitizeTurnsForOverlay(many)
    assert.equal(trimmed.length, 30)
    assert.equal(trimmed[0].id, 'm-5')
    assert.equal(trimmed[0].items.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function offloadNamesCount(files) {
  return files.length
}

test('agent-hub/index.mjs: crash.log handles adversarial unhandledRejection, rotates at 1MB, leaks no listeners, and preserves fatal uncaughtException exit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uaw-crash-test-'))
  try {
    // 1. Adversarial unhandledRejections + rotation + listener cleanup across 5 mount/unmount cycles
    const script = `
      import assert from 'node:assert/strict'
      import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { apply } from ${JSON.stringify(INDEX_URL)}

      const dataDir = ${JSON.stringify(dir)}
      const baseRej = process.listenerCount('unhandledRejection')
      const baseMon = process.listenerCount('uncaughtExceptionMonitor')
      const disposers = []
      let hub = null

      function makeCtx() {
        return {
          provide(k, v) { if (k === 'agentHub') hub = v },
          effect(fn) { disposers.push(fn()) },
          connection: { fetch: { register() {} } },
        }
      }

      for (let i = 0; i < 4; i++) {
        await apply(makeCtx(), { defaultCwd: dataDir, dataDir, enableRemoteRelay: false, enableDesktopBridge: false })
        disposers.pop()()
      }
      assert.equal(process.listenerCount('unhandledRejection'), baseRej)
      assert.equal(process.listenerCount('uncaughtExceptionMonitor'), baseMon)

      await apply(makeCtx(), { defaultCwd: dataDir, dataDir, enableRemoteRelay: false, enableDesktopBridge: false })
      const nullProto = Object.create(null)
      nullProto.secret = 'ok'
      const circ = { name: 'circ' }
      circ.self = circ
      const throwingGetter = {}
      Object.defineProperty(throwingGetter, 'message', { get() { throw new Error('getter-boom') } })
      Object.defineProperty(throwingGetter, 'stack', { get() { throw new Error('stack-boom') } })

      Promise.reject(new Error('normal-err'))
      Promise.reject('raw-string')
      Promise.reject(null)
      Promise.reject(undefined)
      Promise.reject(Symbol('my-sym'))
      Promise.reject(nullProto)
      Promise.reject(circ)
      Promise.reject(throwingGetter)
      Promise.reject('H'.repeat(500_000))

      await new Promise((r) => setTimeout(r, 120))
      const logPath = join(dataDir, 'crash.log')
      const logText = readFileSync(logPath, 'utf8')
      assert.ok(logText.includes('normal-err'))
      assert.ok(logText.includes('raw-string'))
      assert.ok(logText.includes('my-sym'))
      assert.ok(logText.includes('secret'))
      assert.ok(logText.includes('[Circular'))
      assert.ok(logText.includes('[truncated '))
      assert.ok(hub.diagnosticLog.length >= 9, 'expected >=9 diagnostics, got ' + hub.diagnosticLog.length)

      // Seed >1MB crash.log and trigger rotation
      writeFileSync(logPath, 'B'.repeat(1_050_000), 'utf8')
      Promise.reject(new Error('after-rotate'))
      await new Promise((r) => setTimeout(r, 80))
      assert.ok(existsSync(logPath + '.prev'))
      assert.ok(statSync(logPath).size < 2048)
      assert.ok(readFileSync(logPath, 'utf8').includes('after-rotate'))

      disposers.pop()()
      assert.equal(process.listenerCount('unhandledRejection'), baseRej)
      assert.equal(process.listenerCount('uncaughtExceptionMonitor'), baseMon)
      process.exit(0)
    `
    const run1 = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15_000 })
    assert.equal(run1.status, 0, `Subprocess failed:\nSTDOUT: ${run1.stdout}\nSTDERR: ${run1.stderr}`)

    // 2. Fatal uncaughtException MUST still exit non-zero AND write full stack trace to crash.log
    const fatalDir = join(dir, 'fatal')
    mkdirSync(fatalDir, { recursive: true })
    const fatalScript = `
      import { apply } from ${JSON.stringify(INDEX_URL)}
      const dataDir = ${JSON.stringify(fatalDir)}
      await apply({
        provide() {},
        effect() {},
        connection: { fetch: { register() {} } },
      }, { defaultCwd: dataDir, dataDir, enableRemoteRelay: false, enableDesktopBridge: false })
      setTimeout(() => { throw new Error('FATAL_BOOM_MARKER') }, 20)
    `
    const run2 = spawnSync(process.execPath, ['--input-type=module', '-e', fatalScript], { encoding: 'utf8', timeout: 10_000 })
    assert.notEqual(run2.status, 0, 'uncaughtException must still crash the process instead of leaving corrupt state')
    const fatalLog = readFileSync(join(fatalDir, 'crash.log'), 'utf8')
    assert.ok(fatalLog.includes('uncaughtException'))
    assert.ok(fatalLog.includes('FATAL_BOOM_MARKER'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('launch.py start(): rotates non-empty logs, keeps .prev on 0-byte logs, tolerates unwritable .prev, and entry() ignores stale .prev URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siling-launch-rot-'))
  try {
    const script = [
      'import os, sys, stat',
      'from pathlib import Path',
      `sys.path.insert(0, ${JSON.stringify(WORKSPACE_DIR)})`,
      'import launch',
      `log = Path(${JSON.stringify(join(dir, 'web-3081.log'))})`,
      `prev = log.with_name('web-3081.log.prev')`,
      'log.write_text("previous crash stderr\\n", encoding="utf-8")',
      `proc = launch.start([sys.executable, "-c", "print('new run ok')"], Path(${JSON.stringify(dir)}), None, log)`,
      'proc.wait(timeout=5)',
      'assert prev.read_text(encoding="utf-8") == "previous crash stderr\\n"',
      'assert "new run ok" in log.read_text(encoding="utf-8")',
      'assert stat.S_IMODE(log.stat().st_mode) == 0o600',
      // 0-byte current log must NOT wipe out non-empty .prev
      'log.write_text("", encoding="utf-8")',
      `proc2 = launch.start([sys.executable, "-c", "print('after empty')"], Path(${JSON.stringify(dir)}), None, log)`,
      'proc2.wait(timeout=5)',
      'assert prev.read_text(encoding="utf-8") == "previous crash stderr\\n"',
      // 5 consecutive crash-loops with 2MB payloads + stale URL in .prev
      'for i in range(5):',
      '    code = f"import sys; sys.stdout.write(\'X\' * (2 * 1024 * 1024) + \'\\\\ndsh web: http://127.0.0.1:65531/?token=tok{i}\\\\n\')"',
      '    p = launch.start([sys.executable, "-c", code], Path(' + JSON.stringify(dir) + '), None, log)',
      '    p.wait(timeout=10)',
      '    assert f"tok{i}" in log.read_text(encoding="utf-8")',
      '    if i > 0:',
      '        assert f"tok{i-1}" in prev.read_text(encoding="utf-8")',
      // entry() reads only log, never .prev (mock healthy to inspect URL selection)
      'prev.write_text("dsh web: http://127.0.0.1:3081/?token=STALE\\n", encoding="utf-8")',
      'log.write_text("booting...\\n", encoding="utf-8")',
      'launch.healthy = lambda u: True',
      'assert launch.entry(log, 3081) is None',
      'log.write_text("dsh web: http://127.0.0.1:3081/?token=FRESH\\n", encoding="utf-8")',
      'assert launch.entry(log, 3081).endswith("FRESH")',
      // Unwritable .prev (directory blocking os.replace) must NOT break start()
      'prev.unlink()',
      'prev.mkdir()',
      '(prev / "keep").write_text("x", encoding="utf-8")',
      `proc3 = launch.start([sys.executable, "-c", "print('survived blocked prev')"], Path(${JSON.stringify(dir)}), None, log)`,
      'proc3.wait(timeout=5)',
      'assert "survived blocked prev" in log.read_text(encoding="utf-8")',
      'print("OK")',
    ].join('\n')
    const out = execFileSync('python3', ['-c', script], { encoding: 'utf8', timeout: 20_000 })
    assert.equal(out.trim(), 'OK')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime-loader.mjs: adaptive GC avoids thrashing on resident heap, respects cooldown, catches gc throws, and runs cleanly under real --expose-gc', () => {
  const source = readFileSync(RUNTIME_LOADER_PATH, 'utf8')
  const gcSection = source.slice(source.indexOf('// 3. Post-boot GC'))
  assert.ok(gcSection.includes('MIN_IDLE_GC_INTERVAL_MS'))

  // Deterministic unit harness for the adaptive GC state machine
  const harness = `
    let fakeNow = 1000
    let fakeHeap = 15 * 1024 * 1024
    let gcCalls = 0
    let gcAction = () => {}
    const origNow = Date.now
    Date.now = () => fakeNow
    const origMem = process.memoryUsage
    process.memoryUsage = () => ({ heapUsed: fakeHeap })
    const timers = []
    let intervalFn = null
    const origST = globalThis.setTimeout
    const origSI = globalThis.setInterval
    globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} } }
    globalThis.setInterval = (fn) => { intervalFn = fn; return { unref() {} } }
    globalThis.gc = () => { gcCalls++; gcAction() }

    ${gcSection}

    // Boot sweeps establish floor at 15MB
    timers.sort((a, b) => a.ms - b.ms)
    for (const t of timers) t.fn()
    const bootCalls = gcCalls

    // Scenario A: 40MB live resident store.json (non-reclaimable), 20 ticks x 15s (5 min)
    // Old bug would fire 40 GC calls; adaptive logic must settle in <=2 calls!
    fakeHeap = 40 * 1024 * 1024
    gcAction = () => { fakeHeap -= 1 * 1024 * 1024 } // only 1MB reclaimable
    gcCalls = 0
    for (let i = 0; i < 20; i++) { fakeNow += 15_000; intervalFn() }
    if (gcCalls > 2) throw new Error('Scenario A thrashed GC: ' + gcCalls)

    // Scenario B: reclaimable spike 40MB -> 120MB (frees 70MB) after cooldown
    fakeHeap = 120 * 1024 * 1024
    gcAction = () => { fakeHeap = 50 * 1024 * 1024 }
    gcCalls = 0
    fakeNow += 31_000
    intervalFn()
    if (gcCalls !== 1) throw new Error('Scenario B expected 1 GC, got ' + gcCalls)

    // Scenario C: cooldown prevents firing twice inside 30s
    fakeHeap = 130 * 1024 * 1024
    fakeNow += 10_000
    intervalFn()
    if (gcCalls !== 1) throw new Error('Scenario C violated 30s cooldown: ' + gcCalls)

    // Scenario D: gc() throwing must not crash interval
    gcAction = () => { throw new Error('gc-err') }
    fakeNow += 35_000
    intervalFn()
    if (gcCalls !== 2) throw new Error('Scenario D failed to recover after gc throw: ' + gcCalls)

    // Scenario E: non-reclaimable jump 50MB -> 150MB adapts floor and stops thrashing
    fakeHeap = 150 * 1024 * 1024
    gcAction = () => { fakeHeap -= 512 * 1024 }
    gcCalls = 0
    for (let i = 0; i < 10; i++) { fakeNow += 15_000; intervalFn() }
    if (gcCalls > 2) throw new Error('Scenario E thrashed after non-reclaimable jump: ' + gcCalls)

    Date.now = origNow
    process.memoryUsage = origMem
    globalThis.setTimeout = origST
    globalThis.setInterval = origSI
    console.log('OK:' + bootCalls)
  `
  const unitRun = spawnSync(process.execPath, ['-e', harness], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(unitRun.status, 0, `GC harness failed:\n${unitRun.stdout}\n${unitRun.stderr}`)
  assert.ok(unitRun.stdout.startsWith('OK:'), unitRun.stdout)

  // Real Node --expose-gc --import runtime-loader.mjs smoke & allocation stress
  const loaderUrl = pathToFileURL(RUNTIME_LOADER_PATH).href
  const realRun = spawnSync(
    process.execPath,
    [
      '--expose-gc',
      '--optimize-for-size',
      '--max-semi-space-size=4',
      '--max-opt=1',
      '--max-old-space-size=512',
      '--import',
      loaderUrl,
      '-e',
      'let chunks = []; for (let i = 0; i < 16; i++) chunks.push(Buffer.alloc(4 * 1024 * 1024, i)); chunks = null; setTimeout(() => process.exit(0), 200)',
    ],
    { encoding: 'utf8', timeout: 15_000 },
  )
  assert.equal(realRun.status, 0, `Real runtime-loader run failed:\n${realRun.stderr}`)
})
