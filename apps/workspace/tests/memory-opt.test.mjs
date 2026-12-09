import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyLosslessTransforms, buildRuntimeCache, cacheFileFor } from '../build-runtime-cache.mjs'
import { makeSessionKey } from '../agent-hub/contract.mjs'
import { AgentHub } from '../agent-hub/hub.mjs'
import { AntigravityProvider } from '../agent-plugins/antigravity/index.mjs'
import { CodexProvider } from '../agent-plugins/codex/index.mjs'
import { MailHub } from '../mail-hub/hub.mjs'
import { apply as applyMailPlugin } from '../mail-hub/index.mjs'
import { apply as applyWorkspacePlugin } from '../workspace/index.mjs'
import { library } from './library-root.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = resolve(__dirname, '..')

function resolveDshDir() {
  for (const rel of ['vendor/deepseek-harness', 'code/deepseek-harness']) {
    const direct = resolve(library, rel)
    if (existsSync(join(direct, 'packages'))) return direct
  }
  try {
    const common = execFileSync(
      'git',
      ['-C', PLUGIN_DIR, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8' },
    ).trim()
    for (const rel of ['vendor/deepseek-harness', 'code/deepseek-harness']) {
      const cand = resolve(dirname(common), rel)
      if (existsSync(join(cand, 'packages'))) return cand
    }
  } catch {}
  return resolve(library, 'vendor/deepseek-harness')
}

const DSH_DIR = resolveDshDir()

test('build-runtime-cache: all lossless transforms match real DSH sources and stamp hit is fast', () => {
  assert.ok(existsSync(join(DSH_DIR, 'packages')), `Expected DSH packages at ${DSH_DIR}`)
  const tmpCache = mkdtempSync(join(tmpdir(), 'dsh-cache-test-'))
  try {
    const targets = [
      'packages/client/modules/lib/index.js',
      'packages/web/tool-web/lib/index.js',
      'packages/ptc-runtime/ptc-runtime-node/lib/index.js',
      'packages/util/time/lib/index.js',
      'packages/schedule/schedule/lib/index.js',
      'packages/mcp/mcp-manager/lib/index.js',
      'packages/boot/plugin-manager/lib/index.js',
      'packages/extensions/cordis-host-runner/lib/index.js',
      'packages/llm/llm-pi-ai/lib/index.js',
      'packages/llm/llm-pi-ai/lib/provider-row.js',
      'packages/typert/registry/lib/index.js',
      'packages/typert/loader/lib/index.js',
      'packages/api/session-controller/lib/typert.host.js',
      'packages/preset/agent-preset-registry/lib/index.js',
      'packages/sandbox/sandbox-local/lib/index.js',
      'packages/session/session-format-catalog/lib/index.js',
      'packages/session/session-persistence-jsonl/lib/index.js',
      'packages/session-query/session-log-export/lib/index.js',
      'packages/deliverables/workspace-changes/lib/index.js',
      'packages/fs/tool-fs/lib/index.js',
      'packages/util/text-search/lib/index.js',
    ]

    for (const rel of targets) {
      const fp = join(DSH_DIR, rel)
      assert.ok(existsSync(fp), `Expected DSH file to exist: ${rel}`)
      const src = readFileSync(fp, 'utf8')
      const res = applyLosslessTransforms(fp, src, tmpCache)
      assert.equal(res.transformed, true, `Transform did not apply to ${rel}`)
      assert.notEqual(res.code, src, `Transform produced unchanged code for ${rel}`)
    }

    // Verify generated sidecars exist and contain valid structured data
    const cordisCat = JSON.parse(readFileSync(join(tmpCache, 'cordis-api-catalog.json'), 'utf8'))
    assert.ok(cordisCat.services.length > 10 && cordisCat.events.length > 5 && cordisCat.types.length > 10)

    const piCat = JSON.parse(readFileSync(join(tmpCache, 'pi-ai-catalog.json'), 'utf8'))
    assert.ok(Array.isArray(piCat) && piCat.length >= 20)
    assert.ok(piCat.some((p) => p.id === 'openai' || p.id === 'anthropic'))

    // Verify workspace cache build + fast stamp hit (<200ms)
    const r1 = buildRuntimeCache({ dshDir: '', pluginDir: PLUGIN_DIR, cacheDir: tmpCache, quiet: true })
    assert.ok(r1.built > 0)
    assert.equal(r1.stampHit, false)
    const r2 = buildRuntimeCache({ dshDir: '', pluginDir: PLUGIN_DIR, cacheDir: tmpCache, quiet: true })
    assert.equal(r2.stampHit, true)
    assert.equal(r2.built, 0)
    assert.ok(r2.durationMs < 200, `Expected fast stamp hit (<200ms), got ${r2.durationMs}ms`)

    // Verify full DSH build populates typert-lazy-index.json + CJS named-export wrappers for yaml/semver
    const fullCache = mkdtempSync(join(tmpdir(), 'dsh-cache-full-'))
    try {
      const rf = buildRuntimeCache({ dshDir: DSH_DIR, pluginDir: '', cacheDir: fullCache, quiet: true })
      assert.ok(rf.typertIndexed >= 40, `Expected >=40 typert manifests indexed, got ${rf.typertIndexed}`)
      assert.ok(existsSync(join(fullCache, 'typert-lazy-index.json')))

      const pnpmDir = join(DSH_DIR, 'node_modules/.pnpm')
      const yamlVer = readdirSync(pnpmDir).find((d) => d.startsWith('yaml@'))
      if (yamlVer) {
        const yamlIdx = join(pnpmDir, yamlVer, 'node_modules/yaml/dist/index.js')
        const yamlUtil = join(pnpmDir, yamlVer, 'node_modules/yaml/dist/util.js')
        const idxSrc = readFileSync(cacheFileFor(fullCache, yamlIdx), 'utf8')
        assert.ok(idxSrc.includes('exports.parse=') && idxSrc.includes('exports.isScalar='))
        const utilSrc = readFileSync(cacheFileFor(fullCache, yamlUtil), 'utf8')
        assert.ok(utilSrc.includes('exports.stringifyString='))
      }
      const semverVer = readdirSync(pnpmDir).find((d) => d.startsWith('semver@7'))
      if (semverVer) {
        const svIdx = join(pnpmDir, semverVer, 'node_modules/semver/index.js')
        const svSrc = readFileSync(cacheFileFor(fullCache, svIdx), 'utf8')
        assert.ok(svSrc.includes('exports.valid=') && svSrc.includes('exports.satisfies='))
      }
    } finally {
      rmSync(fullCache, { recursive: true, force: true })
    }
  } finally {
    rmSync(tmpCache, { recursive: true, force: true })
  }
})

test('AgentHub: persists runtime-cache.json across restart and bounds liveSessions LRU without evicting active runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uaw-mem-test-'))
  try {
    let statusCalls = 0
    const quotaCalls = []
    const makeProvider = () => ({
      id: 'codex',
      name: 'Codex',
      protocol: 'app-server',
      capabilities: { quotaTracking: true },
      async getRuntimeStatus() {
        statusCalls++
        return { state: 'ready', available: true, installed: true, authenticated: true, ready: true, version: '1.0.0' }
      },
      async getConfig() {
        return { defaultModel: 'o3', models: [{ id: 'o3', label: 'o3' }] }
      },
      async refreshQuota(_t, opts) {
        quotaCalls.push(opts)
        return { available: true, remaining: 99 }
      },
      async listSessions() {
        return Array.from({ length: 16 }, (_, i) => ({
          id: `sess-${i}`,
          title: `Session ${i}`,
          cwd: dir,
          updatedAt: new Date(Date.now() - i * 1000).toISOString(),
        }))
      },
      async createSession() {
        return { id: 'sess-new', title: 'New', cwd: dir }
      },
      async loadSession(nativeId) {
        return {
          id: nativeId,
          title: `Loaded ${nativeId}`,
          cwd: dir,
          turns: [{ id: `t-${nativeId}`, role: 'assistant', items: [] }],
        }
      },
      async sendPrompt() {
        return { runId: 'r1' }
      },
      subscribe() {
        return () => {}
      },
    })

    const hub1 = new AgentHub({ defaultCwd: dir, dataDir: dir, autoWarmup: false })
    await hub1.init()
    hub1.registerProvider(makeProvider())
    await hub1.warmup('local')

    // Wait briefly for debounced runtime-cache write
    await new Promise((r) => setTimeout(r, 950))
    assert.ok(existsSync(join(dir, 'runtime-cache.json')), 'runtime-cache.json should be persisted')
    assert.equal(quotaCalls[0]?.passive, true, 'passive warmup should pass { passive: true } to refreshQuota')

    // Explicit refreshQuota should pass { force: true }
    await hub1.refreshQuota('codex', 'local')
    assert.equal(quotaCalls.at(-1)?.force, true)

    // Load 15 sessions while marking sess-0 as actively running; LRU cap (12) must retain sess-0
    const activeKey = makeSessionKey('codex', 'local', 'sess-0')
    hub1.activeRuns.set(activeKey, { runId: 'r1', startedAt: Date.now() })
    for (let i = 0; i < 15; i++) {
      await hub1.loadSession(makeSessionKey('codex', 'local', `sess-${i}`))
    }
    assert.ok(hub1.liveSessions.size <= 12, `Expected liveSessions <= 12, got ${hub1.liveSessions.size}`)
    assert.ok(hub1.liveSessions.has(activeKey), 'Active running session must never be evicted by LRU')
    hub1.activeRuns.delete(activeKey)
    await hub1.dispose()

    // Second hub hydrates instantly from runtime-cache.json without blocking on live provider calls
    const callsBefore = statusCalls
    const hub2 = new AgentHub({ defaultCwd: dir, dataDir: dir, autoWarmup: false })
    await hub2.init()
    hub2.registerProvider(makeProvider())
    const boot = await hub2.getBootstrap({ targetId: 'local' })
    assert.equal(statusCalls, callsBefore, 'Cold bootstrap with disk cache should not block on live provider calls')
    assert.equal(boot.sessions.length, 16)
    await hub2.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AntigravityProvider & CodexProvider: idle hibernation and quota TTL/passive guards', async () => {
  // 1. AntigravityProvider quota passive guard + hibernation
  const agy = new AntigravityProvider({
    binaryOverride: '/nonexistent/agy-mock',
    idleTimeoutMs: 50,
  })
  const passiveQuota = await agy.refreshQuota('local', { passive: true })
  assert.equal(passiveQuota, null)

  let closedCount = 0
  const fakeConn = {
    ready: true,
    connectedAt: Date.now() - 500,
    lastActivityAt: Date.now() - 500,
    loadedSessions: new Set(['s1']),
    rpc: {
      closed: false,
      close() {
        this.closed = true
        closedCount++
      },
    },
  }
  agy.connections.set('local', fakeConn)
  agy.sessions.set('local:s1', { activeTurnId: 'turn-1' })
  agy._sweepIdleConnections()
  assert.equal(fakeConn.rpc.closed, false, 'Must not hibernate Antigravity while turn is active')
  assert.equal(agy.connections.has('local'), true)

  agy.sessions.delete('local:s1')
  fakeConn.lastActivityAt = Date.now() - 500
  agy._sweepIdleConnections()
  assert.equal(fakeConn.rpc.closed, true, 'Idle Antigravity connection should hibernate after idleTimeoutMs')
  assert.equal(agy.connections.has('local'), false)
  assert.equal(closedCount, 1)
  await agy.dispose()

  // 2. CodexProvider passive quota + idle hibernation
  const codex = new CodexProvider({
    binaryOverride: '/nonexistent/codex-mock',
    idleTimeoutMs: 50,
  })
  const codexPassive = await codex.refreshQuota('local', { passive: true })
  assert.equal(codexPassive, null)

  let codexClosed = false
  const fakeCodexConn = {
    ready: true,
    connectedAt: Date.now() - 500,
    lastActivityAt: Date.now() - 500,
    rpc: {
      closed: false,
      close() {
        this.closed = true
        codexClosed = true
      },
    },
  }
  codex.connections.set('local', fakeCodexConn)
  codex._sweepIdleConnections()
  assert.equal(codexClosed, true, 'Idle Codex connection should hibernate after idleTimeoutMs')
  assert.equal(codex.connections.has('local'), false)
  await codex.dispose()
})

test('MailHub & mail-hub plugin: single-owner watcher.lock and lazy hub initialization', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-mem-test-'))
  try {
    const lockPath = join(dir, 'watcher.lock')
    writeFileSync(lockPath, String(process.pid), 'utf8')

    const routes = new Map()
    let provided = null
    const mockCtx = {
      provide(key, val) {
        if (key === 'mailHub') provided = val
      },
      effect() {},
      on() {},
      connection: {
        fetch: {
          register(spec) {
            routes.set(spec.path, spec)
          },
        },
      },
      systemPrompt: { context() {} },
      tools: { register() {} },
    }
    await applyMailPlugin(mockCtx, { dataDir: dir, libraryRoot: dir, enableBackgroundSync: false })
    assert.ok(routes.has('/api/mail.rpc'))
    assert.ok(routes.has('/api/mail.events'))
    assert.equal(provided.instance, null, 'MailHub must stay uninitialized at plugin boot')

    const resp = await routes.get('/api/mail.rpc').fetch(
      new Request('http://127.0.0.1/api/mail.rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'bootstrap' }),
      }),
    )
    assert.equal(resp.status, 200)
    const data = await resp.json()
    assert.ok(Array.isArray(data.accounts))
    assert.ok(provided.instance instanceof MailHub, 'MailHub should materialize on first RPC')
    await provided.instance.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace plugin: registers all lazy routes at boot and mounts features on demand or agent/created', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-lazy-test-'))
  try {
    const routes = new Map()
    const tools = new Set()
    const listeners = new Map()
    const mockCtx = {
      libraryPapers: {
        root: dir,
        generation: 1,
        async refresh() {},
        compare() {
          return { rows: [] }
        },
      },
      sessions: { get: () => null },
      workingDirectory: { get: () => dir },
      attachments: {},
      sessionQuery: {},
      agents: {},
      connection: {
        fetch: {
          register(spec) {
            routes.set(spec.path, spec)
          },
        },
      },
      systemPrompt: { context() {} },
      tools: {
        register(spec) {
          tools.add(spec.name)
        },
      },
      on(ev, fn) {
        listeners.set(ev, fn)
      },
      effect() {},
    }

    applyWorkspacePlugin(mockCtx)
    for (const p of [
      '/api/siling.workspace',
      '/api/siling.prompts',
      '/api/siling.journal',
      '/api/siling.notes',
      '/api/siling.clip',
      '/api/siling.meeting',
      '/api/siling.personal',
      '/api/siling.news',
      '/api/siling.research',
      '/api/siling.survey',
    ]) {
      assert.ok(routes.has(p), `Missing lazy route ${p}`)
    }
    assert.equal(tools.has('siling_meeting'), false)
    assert.equal(tools.has('siling_clip'), false)
    assert.equal(tools.has('siling_workspace'), true)

    const res = await routes.get('/api/siling.prompts').fetch(
      new Request('http://127.0.0.1/api/siling.prompts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'list', session: 'browse-00000000-0000-0000-0000-000000000000' }),
      }),
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.ok(Array.isArray(body.screens) && body.screens.length > 0)
    assert.equal(tools.has('siling_meeting'), false, 'Prompts request must not eagerly mount meeting')

    await listeners.get('agent/created')({ agent: { session: { id: 'sess-1' } } })
    assert.equal(tools.has('siling_meeting'), true)
    assert.equal(tools.has('siling_clip'), true)
    assert.equal(tools.has('siling_journal'), true)
    assert.equal(tools.has('siling_notes'), true)
    assert.equal(tools.has('siling_survey'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('build-runtime-cache: transformed ClientModuleRegistry supports rebuilt() without throwing on lazy bundle getter', async () => {
  const fp = join(DSH_DIR, 'packages/client/modules/lib/index.js')
  const src = readFileSync(fp, 'utf8')
  const tmpCache = mkdtempSync(join(tmpdir(), 'dsh-client-modules-rebuilt-'))
  try {
    const res = applyLosslessTransforms(fp, src, tmpCache)
    assert.equal(res.transformed, true)
    assert.ok(res.code.includes('get bundle() { return readFileSync(clientPath); }, set bundle(_) {},'))
    assert.equal(res.code.includes('record.bundle = bundle;'), false, 'rebuilt() must not assign read-only lazy bundle')

    // Also verify runtime-loader.mjs and build-runtime-cache.mjs share the same CACHE_VERSION
    const loaderSrc = readFileSync(join(PLUGIN_DIR, 'runtime-loader.mjs'), 'utf8')
    const cacheSrc = readFileSync(join(PLUGIN_DIR, 'build-runtime-cache.mjs'), 'utf8')
    const loaderVer = /CACHE_VERSION\s*=\s*'([^']+)'/.exec(loaderSrc)?.[1]
    const cacheVer = /CACHE_VERSION\s*=\s*'([^']+)'/.exec(cacheSrc)?.[1]
    assert.ok(loaderVer && cacheVer && loaderVer === cacheVer, `CACHE_VERSION mismatch: ${loaderVer} vs ${cacheVer}`)
  } finally {
    rmSync(tmpCache, { recursive: true, force: true })
  }
})
