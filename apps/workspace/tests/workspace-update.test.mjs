import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { activateRelease, findRunningHostRecords, readRelease, writeRelease, writeRunningHost } from '../workspace-release.mjs'
import { registerWorkspaceUpdate } from '../workspace/shell/workspace-update-host.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const WS_DIR = path.join(ROOT, 'workspace')

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'siling-update-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('workspace-release writes, reads, verifies, and atomically activates staged builds', async (t) => {
  const dir = await makeTempDir(t)
  const live = path.join(dir, 'client.js')
  const staged = path.join(dir, 'update.js')
  const hostA = 'a'.repeat(64)
  const hostB = 'b'.repeat(64)

  assert.equal(readRelease(live), null)

  const v1 = await writeRelease(staged, 'console.log("v1")', hostA, { announce: false })
  const r1 = readRelease(staged)
  assert.deepEqual(r1, { version: v1, host: hostA, announced: false })
  activateRelease(staged, live, v1)
  assert.deepEqual(readRelease(live), r1)

  // Verify fails when release is only built (not announced)
  await assert.rejects(
    () => writeRelease(staged, 'console.log("v1")', hostA, { verify: v1 }),
    /重新发送更新信号/,
  )

  // Announcing writes the announced header and wraps output with __SILING_WORKSPACE_BUILD__
  const v2 = await writeRelease(staged, 'console.log("v2")', hostB, { announce: true })
  assert.notEqual(v2, v1)
  const r2 = readRelease(staged)
  assert.deepEqual(r2, { version: v2, host: hostB, announced: true })
  const raw = await readFile(staged, 'utf8')
  assert.ok(raw.includes(`(function(__SILING_WORKSPACE_BUILD__) {\nconsole.log("v2")\n})("${v2}");`))

  // Verify passes when output + host match the announced staged file
  assert.equal(await writeRelease(staged, 'console.log("v2")', hostB, { verify: v2 }), v2)
  // Verify fails if code changed after announce
  await assert.rejects(
    () => writeRelease(staged, 'console.log("v3")', hostB, { verify: v2 }),
    /重新发送更新信号/,
  )

  // activateRelease rejects mismatched version and installs matching version
  assert.throws(() => activateRelease(staged, live, v1), /待更新版本已变化/)
  activateRelease(staged, live, v2)
  assert.deepEqual(readRelease(live), r2)
})

test('workspace-update host endpoint gates on announced signal and handles frontend hot-reload', async (t) => {
  const dir = await makeTempDir(t)
  const live = path.join(dir, 'client.js')
  const staged = path.join(dir, 'update.js')
  const hostA = '1'.repeat(64)

  const v1 = await writeRelease(staged, 'console.log("v1")', hostA, { announce: false })
  activateRelease(staged, live, v1)

  let route = null
  const rebuiltIds = []
  const ctx = {
    connection: { fetch: { register: (r) => { route = r } } },
    clientModules: {
      rebuilt(id) {
        rebuiltIds.push(id)
        return `rev-${rebuiltIds.length}`
      },
    },
  }
  registerWorkspaceUpdate(ctx, { live, staged, restart: () => { throw new Error('unexpected restart') } })
  assert.equal(route.path, '/api/siling.workspace-update')

  // Unannounced build produces no update signal
  let res = await route.fetch(new Request('http://localhost/api/siling.workspace-update'))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await res.json(), { version: null, requiresRestart: false, restarting: false, error: '' })

  // Announcing a frontend-only change surfaces version with requiresRestart=false
  const v2 = await writeRelease(staged, 'console.log("v2-ui")', hostA, { announce: true })
  res = await route.fetch(new Request('http://localhost/api/siling.workspace-update'))
  assert.deepEqual(await res.json(), { version: v2, requiresRestart: false, restarting: false, error: '' })

  // Non-JSON POST rejected with 415
  res = await route.fetch(new Request('http://localhost/api/siling.workspace-update', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ version: v2 }),
  }))
  assert.equal(res.status, 415)

  // Stale version rejected with 409
  res = await route.fetch(new Request('http://localhost/api/siling.workspace-update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v1 }),
  }))
  assert.equal(res.status, 409)

  // Matching version activates client.js and recomposes clientModules without restart
  res = await route.fetch(new Request('http://localhost/api/siling.workspace-update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ version: v2 }),
  }))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { version: v2, restarting: false })
  assert.deepEqual(rebuiltIds, ['siling-workspace'])
  assert.equal(readRelease(live)?.version, v2)
})

test('workspace-update host endpoint triggers single restart on host fingerprint change and reports failure', async (t) => {
  const dir = await makeTempDir(t)
  const live = path.join(dir, 'client.js')
  const staged = path.join(dir, 'update.js')
  const hostA = '1'.repeat(64)
  const hostB = '2'.repeat(64)

  const v1 = await writeRelease(staged, 'console.log("v1")', hostA, { announce: false })
  activateRelease(staged, live, v1)
  const v2 = await writeRelease(staged, 'console.log("v2-host")', hostB, { announce: true })

  let route = null
  const spawned = []
  const ctx = {
    connection: { fetch: { register: (r) => { route = r } } },
    clientModules: { rebuilt: () => 'rev-1' },
  }
  registerWorkspaceUpdate(ctx, {
    live,
    staged,
    restart(version) {
      const child = new EventEmitter()
      spawned.push({ version, child })
      return child
    },
  })

  // GET detects host change -> requiresRestart: true
  let res = await route.fetch(new Request('http://localhost/api/siling.workspace-update'))
  assert.deepEqual(await res.json(), { version: v2, requiresRestart: true, restarting: false, error: '' })

  // Two concurrent POSTs spawn only one restart child
  const req = () => new Request('http://localhost/api/siling.workspace-update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v2 }),
  })
  const rA = await route.fetch(req())
  const rB = await route.fetch(req())
  assert.equal(rA.status, 202)
  assert.equal(rB.status, 202)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].version, v2)

  // If the restart helper exits without replacing the host, error is surfaced and retry becomes possible
  spawned[0].child.emit('exit', 1)
  res = await route.fetch(new Request('http://localhost/api/siling.workspace-update'))
  const status = await res.json()
  assert.equal(status.restarting, false)
  assert.ok(status.error.length > 0)
})

test('all workspace navbars mount WorkspaceToolbarActions/WorkspaceUpdateButton and client.js bundles update UI', () => {
  const agentsTopbar = fs.readFileSync(path.join(WS_DIR, 'agents/uaw-topbar.jsx'), 'utf8')
  assert.match(agentsTopbar, /<WorkspaceUpdateButton\b/, 'agents/uaw-topbar.jsx should render WorkspaceUpdateButton in its topbar')
  const agentsSidebar = fs.readFileSync(path.join(WS_DIR, 'agents/uaw-sidebar.jsx'), 'utf8')
  assert.match(agentsSidebar, /<WorkspaceSettingsButton\b/, 'agents/uaw-sidebar.jsx should render WorkspaceSettingsButton in its bottom-left footer')

  for (const rel of [
    'library/research-desk.jsx',
    'personal/personal-view.jsx',
    'mail/mail-workspace.jsx',
  ]) {
    const src = fs.readFileSync(path.join(WS_DIR, rel), 'utf8')
    assert.match(src, /<WorkspaceToolbarActions\b/, `${rel} should render WorkspaceToolbarActions in its topbar`)
  }
  const clientSrc = fs.readFileSync(path.join(WS_DIR, 'shell/client.jsx'), 'utf8')
  assert.match(clientSrc, /<WorkspaceUpdateButton\s*\/>/, 'client.jsx should inject WorkspaceUpdateButton for ordinary mode')

  const clientJs = fs.readFileSync(path.join(WS_DIR, 'dist/client.js'), 'utf8')
  assert.match(
    clientJs,
    /^\/\/ siling-release [0-9a-f]{64} [0-9a-f]{64} (built|announced)\n/,
    'built client.js should start with a siling-release header',
  )
  assert.ok(clientJs.includes('api/siling.workspace-update'), 'built client.js should poll api/siling.workspace-update')
  assert.ok(clientJs.includes('siling-update-button'), 'built client.js should bundle siling-update-button styles and component')
})

test('running host fingerprint survives plain npm run build overwriting client.js', async (t) => {
  const dir = await makeTempDir(t)
  const runtimeRoot = path.join(dir, 'data/runtime')
  const dshHome = path.join(runtimeRoot, 'dsh-siling/harness')
  const otherWorktreeHome = path.join(runtimeRoot, 'dsh-worktree-3082/harness')
  const live = path.join(dir, 'client.js')
  const staged = path.join(dir, 'update.js')
  const hostA = 'a'.repeat(64)
  const hostB = 'b'.repeat(64)
  const repoA = path.join(dir, 'repo-main')
  const repoB = path.join(dir, 'repo-wt')

  // Server boots at hostA and records running-host.json inside DSH_HOME
  const v1 = await writeRelease(staged, 'console.log("v1")', hostA, { announce: false })
  activateRelease(staged, live, v1)

  let route = null
  const ctx = {
    connection: { fetch: { register: (r) => { route = r } } },
    clientModules: { rebuilt: () => 'rev-1' },
  }
  registerWorkspaceUpdate(ctx, {
    live,
    staged,
    dshHome,
    hostHash: hostA,
    codeRoot: repoA,
    restart: () => {
      const child = new EventEmitter()
      return child
    },
  })

  // Write a stale/other-checkout record that must be ignored
  assert.equal(writeRunningHost(otherWorktreeHome, { host: hostB, codeRoot: repoB, pid: process.pid }), true)
  const records = findRunningHostRecords({ runtimeRoot, codeRoot: repoA })
  assert.equal(records.length, 1)
  assert.equal(records[0].host, hostA)

  // Simulate dead PID being ignored
  assert.equal(findRunningHostRecords({ runtimeRoot, codeRoot: repoA, checkPidAlive: () => false }).length, 0)

  // Simulate a plain `npm run build` overwriting live client.js with hostB BEFORE update:notify runs
  const v2 = await writeRelease(staged, 'console.log("v2-host")', hostB, { announce: false })
  activateRelease(staged, live, v2)
  assert.equal(readRelease(live)?.host, hostB)

  // Now update:notify announces v2 (matching client.js on disk, NOT the running process hostA!)
  await writeRelease(staged, 'console.log("v2-host")', hostB, { announce: true })

  // Running host still accurately reports requiresRestart=true
  const res = await route.fetch(new Request('http://localhost/api/siling.workspace-update'))
  assert.deepEqual(await res.json(), { version: v2, requiresRestart: true, restarting: false, error: '' })
  // And findRunningHostRecords still reports hostA so CLI update:notify flags server changes too
  assert.equal(findRunningHostRecords({ runtimeRoot, codeRoot: repoA })[0].host, hostA)
})
