import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  appendCrashLog,
  appendDiagnosticRecord,
  createSlidingRateLimiter,
  diagnosticsLogPath,
  MAX_DIAGNOSTICS_LOG_BYTES,
  redactSecrets,
  safeFormatError,
} from '../agent-hub/diagnostics-log.mjs'
import { apply as applyAgentHub } from '../agent-hub/index.mjs'
import { apply as applyMailHub } from '../mail-hub/index.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const WORKSPACE_DIR = resolve(__dirname, '..')
const RUNTIME_LOADER_PATH = join(WORKSPACE_DIR, 'runtime-loader.mjs')

test('diagnostics-log: redacts secrets, handles adversarial errors, rotates at 2MB, and mirrors crash.log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siling-diag-log-'))
  try {
    const raw =
      'GET http://127.0.0.1:3081/?token=secretTok123&api_key=ak_999 Authorization: Bearer abcdefghijklmnop X-Recorder-Token: rec99 {"password":"pw","companionToken":"ct"}'
    const redacted = redactSecrets(raw)
    assert.equal(redacted.includes('secretTok123'), false)
    assert.equal(redacted.includes('ak_999'), false)
    assert.equal(redacted.includes('abcdefghijklmnop'), false)
    assert.equal(redacted.includes('rec99'), false)
    assert.equal(redacted.includes('"pw"'), false)
    assert.equal(redacted.includes('"ct"'), false)
    assert.ok(redacted.includes('[REDACTED]'))

    const nullProto = Object.create(null)
    nullProto.token = 'nope'
    const formatted = safeFormatError(nullProto)
    assert.ok(formatted.includes('nope')) // inspector output still safe, no throw

    assert.equal(
      appendDiagnosticRecord(dir, {
        level: 'error',
        source: 'unit.test',
        message: 'failed http://127.0.0.1:3081/?token=HIDE_ME',
        details: { auth: 'Bearer SUPER_SECRET_TOKEN', ok: true },
        stack: 'Error: boom\n    at test.mjs:1:1',
      }),
      true,
    )
    const fp = diagnosticsLogPath(dir)
    const lines = readFileSync(fp, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.length, 1)
    assert.equal(lines[0].source, 'unit.test')
    assert.equal(lines[0].msg.includes('HIDE_ME'), false)
    assert.equal(JSON.stringify(lines[0]).includes('SUPER_SECRET_TOKEN'), false)

    // Seed > 2MB and trigger rotation to .prev
    writeFileSync(fp, 'A'.repeat(MAX_DIAGNOSTICS_LOG_BYTES + 1024), 'utf8')
    appendDiagnosticRecord(dir, { level: 'warn', source: 'rot', message: 'after-rot' })
    assert.equal(existsSync(`${fp}.prev`), true)
    assert.ok(statSync(fp).size < 2048)
    assert.ok(readFileSync(fp, 'utf8').includes('after-rot'))

    // crash.log mirrors to diagnostics.jsonl
    appendCrashLog(dir, 'unhandledRejection', new Error('CRASH_MIRROR_MARKER'))
    assert.ok(readFileSync(join(dir, 'crash.log'), 'utf8').includes('CRASH_MIRROR_MARKER'))
    assert.ok(readFileSync(fp, 'utf8').includes('CRASH_MIRROR_MARKER'))

    // Sliding window rate limiter
    const allow = createSlidingRateLimiter({ maxEvents: 2, windowMs: 1000 })
    assert.equal(allow(100), true)
    assert.equal(allow(200), true)
    assert.equal(allow(300), false)
    assert.equal(allow(1101), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agent-hub & mail-hub routes: persist RPC errors, /api/siling.client-log (with redaction, 413, 429), and hub.recordDiagnostic', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'siling-diag-routes-'))
  const disposers = []
  try {
    const routes = new Map()
    let hub = null
    const ctx = {
      provide(k, v) {
        if (k === 'agentHub') hub = v
      },
      effect(fn) {
        disposers.push(fn())
      },
      connection: {
        fetch: {
          register(spec) {
            routes.set(spec.path, spec)
          },
        },
      },
      tools: { register() {} },
      systemPrompt: { context() {} },
      sessions: { get: () => null },
      workingDirectory: { get: () => dir },
    }
    await applyAgentHub(ctx, { defaultCwd: dir, dataDir: dir, enableRemoteRelay: false, enableDesktopBridge: false })
    await applyMailHub(ctx, { libraryRoot: dir, dataDir: join(dir, 'mail'), diagnosticsDir: dir, enableBackgroundSync: false, enableDesktopBridge: false })

    // 1. hub.recordDiagnostic persists to diagnostics.jsonl
    hub.recordDiagnostic('plugin.test', 'warn', 'diag persist check ?token=DROPME')
    // 2. Failing uaw.rpc logs op & error
    const rpcRes = await routes.get('/api/uaw.rpc').fetch(
      new Request('http://127.0.0.1/api/uaw.rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'nonexistent.op.xyz' }),
      }),
    )
    assert.equal(rpcRes.status, 400)

    // 3. Failing mail.rpc logs op & error into shared diagnostics.jsonl
    const mailRes = await routes.get('/api/mail.rpc').fetch(
      new Request('http://127.0.0.1/api/mail.rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'mail.nonexistent.op' }),
      }),
    )
    assert.equal(mailRes.status, 400)

    // 4. Client log accepts redacted entry, enforces 413 >32KB, batch cap 10, and 429 >30/min
    const okRes = await routes.get('/api/siling.client-log').fetch(
      new Request('http://127.0.0.1/api/siling.client-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          level: 'error',
          source: 'boundary:Test',
          message: 'UI_BOOM',
          url: 'http://127.0.0.1:3081/?token=SECRET_UI_TOK#workspace=agents',
          stack: 'Error: UI_BOOM\n    at comp.jsx:1:1',
        }),
      }),
    )
    assert.equal(okRes.status, 200)

    const bigRes = await routes.get('/api/siling.client-log').fetch(
      new Request('http://127.0.0.1/api/siling.client-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'X'.repeat(40_000) }),
      }),
    )
    assert.equal(bigRes.status, 413)

    // Drain rate limiter (1 already sent; 3 batches of 10 -> 30 total -> 31st gets 429)
    for (let i = 0; i < 3; i++) {
      await routes.get('/api/siling.client-log').fetch(
        new Request('http://127.0.0.1/api/siling.client-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entries: Array.from({ length: 10 }, (_, j) => ({ source: 'burst', message: `m-${i}-${j}` })) }),
        }),
      )
    }
    const rateRes = await routes.get('/api/siling.client-log').fetch(
      new Request('http://127.0.0.1/api/siling.client-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'burst', message: 'overflow' }),
      }),
    )
    assert.equal(rateRes.status, 429)

    const entries = readFileSync(diagnosticsLogPath(dir), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.ok(entries.some((e) => e.source === 'plugin.test' && !e.msg.includes('DROPME')))
    assert.ok(entries.some((e) => e.source === 'uaw.rpc' && e.details?.op === 'nonexistent.op.xyz'))
    assert.ok(entries.some((e) => e.source === 'mail.rpc' && e.details?.op === 'mail.nonexistent.op'))
    const uiEntry = entries.find((e) => e.source === 'client:boundary:Test')
    assert.ok(uiEntry && uiEntry.msg === 'UI_BOOM' && !JSON.stringify(uiEntry).includes('SECRET_UI_TOK'))
  } finally {
    while (disposers.length) disposers.pop()()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime-loader.mjs: logs GC telemetry and highPressure warning to diagnostics.jsonl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siling-gc-diag-'))
  try {
    const source = readFileSync(RUNTIME_LOADER_PATH, 'utf8')
    const gcSection = source.slice(source.indexOf('// 3. Post-boot GC'))
    const script = `
      import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
      import { join } from 'node:path'
      process.env.DSH_HOME = ${JSON.stringify(dir)}
      let fakeNow = 1000
      let fakeHeap = 20 * 1024 * 1024
      Date.now = () => fakeNow
      process.memoryUsage = () => ({ heapUsed: fakeHeap, rss: 120 * 1024 * 1024 })
      const timers = []
      let intervalFn = null
      globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} } }
      globalThis.setInterval = (fn) => { intervalFn = fn; return { unref() {} } }
      globalThis.gc = () => { fakeHeap = Math.max(20 * 1024 * 1024, fakeHeap - 10 * 1024 * 1024) }
      ${gcSection}
      timers.sort((a, b) => a.ms - b.ms)
      for (const t of timers) t.fn()
      fakeHeap = 420 * 1024 * 1024 // > 75% of 512MB
      fakeNow += 31_000
      intervalFn()
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 })
    assert.equal(run.status, 0, run.stderr)
    const fp = join(dir, 'uaw', 'logs', 'diagnostics.jsonl')
    assert.equal(existsSync(fp), true)
    const row = JSON.parse(readFileSync(fp, 'utf8').trim().split('\n')[0])
    assert.equal(row.source, 'runtime.gc')
    assert.equal(row.level, 'warn')
    assert.equal(row.details.highPressure, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
