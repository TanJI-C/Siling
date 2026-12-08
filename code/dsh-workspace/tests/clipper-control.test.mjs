import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DesktopAssistantController,
  computeMacClipperSourceFingerprint,
  readBundleSourceFingerprint,
  registerClipperControl,
  sanitizeClipperPatch,
} from '../workspace/clipper-control.mjs'

async function startMockBridge(handlers = {}) {
  const token = 'test-bridge-token-abc'
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.headers['x-recorder-token'] !== token) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    requests.push({ method: req.method, url: req.url, body })
    const key = `${req.method} ${req.url}`
    const fn = handlers[key]
    if (!fn) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }
    try {
      const result = await fn(body)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err.message }))
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return {
    port,
    token,
    requests,
    close: () => new Promise((r) => server.close(r)),
  }
}

async function createFakeApp(appDir) {
  const binDir = join(appDir, 'Contents/MacOS')
  await mkdir(binDir, { recursive: true })
  const bin = join(binDir, 'LibraryQuickClip')
  await writeFile(bin, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(bin, 0o755)
}

test('sanitizeClipperPatch filters unknown keys and syncs autoStartWorkspace with followDshLifecycle', () => {
  const clean = sanitizeClipperPatch({
    showFloatingDock: false,
    hotkeysEnabled: true,
    openMode: 'panel',
    alwaysOnTop: false,
    followDshLifecycle: false,
    autoLaunchOnWorkspaceStart: false,
    mailNotificationsEnabled: false,
    evil: 'ignored',
  })
  assert.deepEqual(clean, {
    showFloatingDock: false,
    hotkeysEnabled: true,
    openMode: 'panel',
    alwaysOnTop: false,
    followDshLifecycle: false,
    autoStartWorkspace: true,
    autoLaunchOnWorkspaceStart: false,
    mailNotificationsEnabled: false,
  })
  assert.deepEqual(sanitizeClipperPatch({ openMode: 'invalid' }), {})
})

test('DesktopAssistantController handles live bridge status, config toggle, actions, and stop protection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clipper-ctrl-'))
  let dockVisible = true
  let openMode = 'web'
  let autoLaunch = true
  let mailNotify = true
  let recordingState = 'idle'
  let quitCalled = false
  let bridgeAlive = true

  const bridge = await startMockBridge({
    'GET /assistant/status': () => {
      if (!bridgeAlive) throw new Error('stopped')
      return {
        running: true,
        supportsLiveControl: true,
        pid: process.pid,
        bundlePath: join(dir, 'code/mac-clipper/build/LibraryQuickClip.app'),
        port: 3082,
        dockVisible,
        showFloatingDock: dockVisible,
        hotkeysEnabled: true,
        openMode,
        alwaysOnTop: true,
        followDshLifecycle: true,
        autoLaunchOnWorkspaceStart: autoLaunch,
        mailNotificationsEnabled: mailNotify,
        panelVisible: false,
        accessibilityTrusted: true,
        hotkeyStatus: 'CGEventTap',
        recordingState,
      }
    },
    'POST /assistant/config': (patch) => {
      if (typeof patch.showFloatingDock === 'boolean') dockVisible = patch.showFloatingDock
      if (patch.openMode) openMode = patch.openMode
      if (typeof patch.autoLaunchOnWorkspaceStart === 'boolean') autoLaunch = patch.autoLaunchOnWorkspaceStart
      if (typeof patch.mailNotificationsEnabled === 'boolean') mailNotify = patch.mailNotificationsEnabled
      return { ok: true, dockVisible, openMode, autoLaunchOnWorkspaceStart: autoLaunch, mailNotificationsEnabled: mailNotify }
    },
    'POST /assistant/action': (payload) => {
      if (payload.action === 'quit') {
        if (recordingState !== 'idle' && !payload.force) {
          throw new Error('正在录音中')
        }
        quitCalled = true
        bridgeAlive = false
        return { ok: true, quitting: true }
      }
      return { ok: true, action: payload.action }
    },
  })

  try {
    const appDir = join(dir, 'code/mac-clipper/build/LibraryQuickClip.app')
    await createFakeApp(appDir)
    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
    await writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }))
    const configFile = join(dir, '.library-quick-clip.json')

    const ctrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      checkoutRoot: dir,
      homeDir: dir,
      configFile,
      bridgeFile,
      dshPort: 3082,
      dshPid: process.pid,
    })

    const st1 = await ctrl.status()
    assert.equal(st1.supported, true)
    assert.equal(st1.appInstalled, true)
    assert.equal(st1.running, true)
    assert.equal(st1.supportsLiveControl, true)
    assert.equal(st1.dockVisible, true)
    assert.equal(st1.accessibilityTrusted, true)

    // Toggle floating dock off live and verify persistence (including mailNotificationsEnabled)
    const st2 = await ctrl.updateConfig({
      showFloatingDock: false,
      openMode: 'panel',
      autoLaunchOnWorkspaceStart: false,
      mailNotificationsEnabled: false,
    })
    assert.equal(st2.dockVisible, false)
    assert.equal(st2.config.showFloatingDock, false)
    assert.equal(st2.config.openMode, 'panel')
    assert.equal(st2.config.autoLaunchOnWorkspaceStart, false)
    assert.equal(st2.config.mailNotificationsEnabled, false)

    const persisted = JSON.parse(await readFile(configFile, 'utf8'))
    assert.equal(persisted.showFloatingDock, false)
    assert.equal(persisted.autoLaunchOnWorkspaceStart, false)
    assert.equal(persisted.mailNotificationsEnabled, false)

    // Perform openPanel & testMailNotice actions
    await ctrl.performAction('openPanel')
    assert.ok(bridge.requests.some((r) => r.url === '/assistant/action' && r.body.action === 'openPanel'))
    await ctrl.performAction('testMailNotice')
    assert.ok(bridge.requests.some((r) => r.url === '/assistant/action' && r.body.action === 'testMailNotice'))

    // Recording protection blocks stop unless forced
    recordingState = 'recording'
    await assert.rejects(() => ctrl.stop(), /录音中/)
    assert.equal(quitCalled, false)

    recordingState = 'idle'
    const st3 = await ctrl.stop({ waitMs: 600 })
    assert.equal(quitCalled, true)
    assert.equal(st3.running, false)
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('DesktopAssistantController auto-starts app when toggling showFloatingDock on while stopped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clipper-autostart-'))
  const launchedCommands = []
  let bridgeStarted = false

  const bridge = await startMockBridge({
    'GET /assistant/status': () => ({
      running: true,
      supportsLiveControl: true,
      pid: process.pid,
      dockVisible: true,
      showFloatingDock: true,
      hotkeysEnabled: true,
      openMode: 'web',
      alwaysOnTop: true,
      followDshLifecycle: true,
      autoLaunchOnWorkspaceStart: true,
      recordingState: 'idle',
    }),
  })

  try {
    const appDir = join(dir, 'code/mac-clipper/build/LibraryQuickClip.app')
    await createFakeApp(appDir)
    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    const configFile = join(dir, '.library-quick-clip.json')

    const ctrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      checkoutRoot: dir,
      homeDir: dir,
      configFile,
      bridgeFile,
      dshPort: 3082,
      dshPid: 99999,
      execFileImpl: async (cmd, args) => {
        launchedCommands.push([cmd, args])
        if (cmd === '/usr/bin/open' && !bridgeStarted) {
          bridgeStarted = true
          await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
          await writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }))
        }
        return { stdout: '', stderr: '' }
      },
    })

    const initial = await ctrl.status()
    assert.equal(initial.running, false)
    assert.equal(initial.dockVisible, false)

    const afterToggle = await ctrl.updateConfig({ showFloatingDock: true })
    assert.equal(launchedCommands.length, 1)
    assert.equal(launchedCommands[0][0], '/usr/bin/open')
    assert.ok(launchedCommands[0][1].includes('--show-dock'))
    assert.ok(launchedCommands[0][1].includes('3082'))
    assert.equal(afterToggle.running, true)
    assert.equal(afterToggle.dockVisible, true)
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('DesktopAssistantController gracefully detects legacy bridge without /assistant/status and supports HTTP route registration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clipper-legacy-'))
  const bridge = await startMockBridge({
    'GET /status': () => ({ state: 'idle', elapsedMs: 0 }),
  })

  try {
    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
    await writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }))

    let routeHandler = null
    registerClipperControl(
      {
        connection: {
          fetch: {
            register(route) {
              if (route.path === '/api/library.clipper') routeHandler = route.fetch
            },
          },
        },
      },
      { root: dir },
      {
        platform: 'darwin',
        checkoutRoot: dir,
        homeDir: dir,
        configFile: join(dir, '.library-quick-clip.json'),
        bridgeFile,
      },
    )
    assert.ok(routeHandler, '/api/library.clipper route registered')

    const res = await routeHandler(
      new Request('http://127.0.0.1/api/library.clipper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'status' }),
      }),
    )
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.running, true)
    assert.equal(data.supportsLiveControl, false)
    assert.equal(data.needsRebuild, true)

    const badRes = await routeHandler(
      new Request('http://127.0.0.1/api/library.clipper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'nonexistent' }),
      }),
    )
    assert.equal(badRes.status, 400)
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('DesktopAssistantController default checkout resolves to repo root and self-heals legacy /code config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clipper-checkout-'))
  try {
    const repoRoot = join(import.meta.dirname, '../../..')
    const defaultCtrl = new DesktopAssistantController(repoRoot, {
      platform: 'darwin',
      homeDir: dir,
      configFile: join(dir, '.library-quick-clip.json'),
      bridgeFile: join(dir, 'missing-bridge.json'),
    })
    assert.equal(defaultCtrl.checkoutRoot, repoRoot)
    assert.equal(defaultCtrl.isLinkedWorktree, false)

    // Legacy bug wrote <libraryRoot>/code into workspaceCheckout; reading/writing must heal it.
    const cfgFile = join(dir, '.library-quick-clip.json')
    await writeFile(
      cfgFile,
      JSON.stringify({
        workspaceCheckout: join(dir, 'code'),
        libraryRoot: dir,
        port: 3081,
      }),
      'utf8',
    )
    const healCtrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      checkoutRoot: dir,
      homeDir: dir,
      configFile: cfgFile,
      bridgeFile: join(dir, 'missing-bridge.json'),
    })
    const readCfg = await healCtrl.readSavedConfig()
    assert.equal(readCfg.workspaceCheckout, dir)
    const written = await healCtrl.writeSavedConfig({ showFloatingDock: true })
    assert.equal(written.workspaceCheckout, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DesktopAssistantController detects stale installed and running bundles via source fingerprint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clipper-fp-'))
  let runningFp = 'old-running-fingerprint'
  const bridge = await startMockBridge({
    'GET /assistant/status': () => ({
      running: true,
      supportsLiveControl: true,
      pid: process.pid,
      bundlePath: join(dir, 'Applications/LibraryQuickClip.app'),
      sourceFingerprint: runningFp,
      port: 3081,
      dockVisible: true,
      showFloatingDock: true,
      hotkeysEnabled: true,
      openMode: 'web',
      alwaysOnTop: true,
      followDshLifecycle: true,
      autoLaunchOnWorkspaceStart: true,
      recordingState: 'idle',
    }),
  })

  try {
    const clipperDir = join(dir, 'code/mac-clipper')
    await mkdir(join(clipperDir, 'Sources/QuickClipApp'), { recursive: true })
    await writeFile(join(clipperDir, 'build_app.sh'), '#!/bin/sh\necho build\n', 'utf8')
    await writeFile(join(clipperDir, 'Sources/QuickClipApp/FloatingDock.swift'), 'let v = 1\n', 'utf8')

    const expectedFp = await computeMacClipperSourceFingerprint(clipperDir)
    assert.match(expectedFp, /^[0-9a-f]{64}$/)

    // Create stale canonical app in Applications/ and fresh build in code/mac-clipper/build/
    const canonicalApp = join(dir, 'Applications/LibraryQuickClip.app')
    await createFakeApp(canonicalApp)
    await writeFile(
      join(canonicalApp, 'Contents/Info.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>LibrarySourceFingerprint</key><string>stale-fp</string></dict></plist>',
      'utf8',
    )
    assert.equal(await readBundleSourceFingerprint(canonicalApp), 'stale-fp')

    const freshApp = join(clipperDir, 'build/LibraryQuickClip.app')
    await createFakeApp(freshApp)
    await writeFile(
      join(freshApp, 'Contents/Info.plist'),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>LibrarySourceFingerprint</key><string>${expectedFp}</string></dict></plist>`,
      'utf8',
    )

    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
    await writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }))

    const ctrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      checkoutRoot: dir,
      homeDir: dir,
      configFile: join(dir, '.library-quick-clip.json'),
      bridgeFile,
      dshPort: 3081,
    })

    // findAppBundle prefers the fresh bundle matching sourceFingerprint
    assert.equal(await ctrl.findAppBundle(expectedFp), freshApp)

    // Running process with stale fingerprint flags needsRebuild
    const stStale = await ctrl.status()
    assert.equal(stStale.running, true)
    assert.equal(stStale.runningOutdated, true)
    assert.equal(stStale.needsRebuild, true)
    assert.equal(stStale.outdatedReason, 'running_outdated')
    assert.equal(stStale.sourceFingerprint, expectedFp)

    // Matching running fingerprint clears needsRebuild
    runningFp = expectedFp
    const stFresh = await ctrl.status()
    assert.equal(stFresh.runningOutdated, false)
    assert.equal(stFresh.needsRebuild, false)
    assert.equal(stFresh.outdatedReason, '')
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})
