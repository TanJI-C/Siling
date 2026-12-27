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
} from '../workspace/shell/clipper-control.mjs'
import { AgentDesktopNotifier } from '../agent-hub/desktop-bridge.mjs'
import {
  findHotKeyConflict,
  formatHotKeyBinding,
  parseKeyboardEventToHotKey,
  resolveEffectiveBinding,
  sanitizeHotKeyBindings,
} from '../workspace/shell/hotkey-bindings.mjs'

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
  const bin = join(binDir, 'Siling')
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
  assert.deepEqual(sanitizeClipperPatch({ openMode: 'native' }), { openMode: 'native' })
  assert.deepEqual(
    sanitizeClipperPatch({
      launchAtLogin: true,
      launchAtLoginSilently: false,
      autoStartWorkspace: true,
      stopBackendOnQuit: false,
      hibernateOnWindowClose: true,
      screenshotHotkeysEnabled: false,
      screenshotAutoDetectElements: true,
    }),
    {
      launchAtLogin: true,
      launchAtLoginSilently: false,
      autoStartWorkspace: true,
      stopBackendOnQuit: false,
      hibernateOnWindowClose: true,
      screenshotHotkeysEnabled: false,
      screenshotAutoDetectElements: true,
    },
  )
  assert.deepEqual(sanitizeClipperPatch({ openMode: 'invalid' }), {})
})

test('DesktopAssistantController handles live bridge status, config toggle, actions, and stop protection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clipper-ctrl-'))
  let dockVisible = true
  let openMode = 'web'
  let autoLaunch = true
  let mailNotify = true
  let workspaceWindowVisible = false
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
        bundlePath: join(dir, 'code/mac-clipper/build/Siling.app'),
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
        workspaceWindowVisible,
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
      if (payload.action === 'openWorkspace') {
        workspaceWindowVisible = true
        return { ok: true, workspaceWindowVisible }
      }
      if (payload.action === 'closeWorkspace' || payload.action === 'hibernateWorkspace') {
        workspaceWindowVisible = false
        return { ok: true, workspaceWindowVisible }
      }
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
    const appDir = join(dir, 'code/mac-clipper/build/Siling.app')
    await createFakeApp(appDir)
    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
    await writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }))
    const configFile = join(dir, '.siling.json')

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

    // Perform openWorkspace / closeWorkspace / openPanel / testMailNotice actions
    const stNativeOpen = await ctrl.performAction('openWorkspace', { hash: '#workspace=agents' })
    assert.equal(stNativeOpen.workspaceWindowVisible, true)
    assert.ok(bridge.requests.some((r) => r.url === '/assistant/action' && r.body.action === 'openWorkspace'))
    const stNativeClose = await ctrl.performAction('closeWorkspace')
    assert.equal(stNativeClose.workspaceWindowVisible, false)
    const stNativeMode = await ctrl.updateConfig({ openMode: 'native' })
    assert.equal(stNativeMode.config.openMode, 'native')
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
    const appDir = join(dir, 'code/mac-clipper/build/Siling.app')
    await createFakeApp(appDir)
    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    const configFile = join(dir, '.siling.json')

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
              if (route.path === '/api/siling.clipper') routeHandler = route.fetch
            },
          },
        },
      },
      { root: dir },
      {
        platform: 'darwin',
        checkoutRoot: dir,
        homeDir: dir,
        configFile: join(dir, '.siling.json'),
        bridgeFile,
      },
    )
    assert.ok(routeHandler, '/api/siling.clipper route registered')

    const res = await routeHandler(
      new Request('http://127.0.0.1/api/siling.clipper', {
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
      new Request('http://127.0.0.1/api/siling.clipper', {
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
      configFile: join(dir, '.siling.json'),
      bridgeFile: join(dir, 'missing-bridge.json'),
    })
    assert.equal(defaultCtrl.checkoutRoot, repoRoot)
    assert.equal(defaultCtrl.isLinkedWorktree, false)

    // Legacy bug wrote <libraryRoot>/code into workspaceCheckout; reading/writing must heal it.
    const cfgFile = join(dir, '.siling.json')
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
      bundlePath: join(dir, 'Applications/Siling.app'),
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
    const canonicalApp = join(dir, 'Applications/Siling.app')
    await createFakeApp(canonicalApp)
    await writeFile(
      join(canonicalApp, 'Contents/Info.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>SilingSourceFingerprint</key><string>stale-fp</string></dict></plist>',
      'utf8',
    )
    assert.equal(await readBundleSourceFingerprint(canonicalApp), 'stale-fp')

    const freshApp = join(clipperDir, 'build/Siling.app')
    await createFakeApp(freshApp)
    await writeFile(
      join(freshApp, 'Contents/Info.plist'),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>SilingSourceFingerprint</key><string>${expectedFp}</string></dict></plist>`,
      'utf8',
    )

    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
    await writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }))

    const ctrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      checkoutRoot: dir,
      homeDir: dir,
      configFile: join(dir, '.siling.json'),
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

test('sanitizeClipperPatch and DesktopAssistantController support Codex V2 pet settings, discovery, and reactions', async () => {
  const clean = sanitizeClipperPatch({
    petEnabled: true,
    petId: 'yuezheng-ling',
    petSize: 'large',
    petFollowCursor: false,
    petRoamEnabled: true,
    petEdgeSnapEnabled: false,
    petIdleActionsEnabled: false,
    petRestReminderEnabled: false,
    petRestReminderIntervalMinutes: 30,
    petRestReminderStyle: 'tsundere',
    petRestReminderMode: 'aggressive',
    petRestBreakDurationMinutes: 8,
    petRestAggressiveAction: ' PLAY-GUITAR ',
    evil: 123,
  })
  assert.deepEqual(clean, {
    petEnabled: true,
    petId: 'yuezheng-ling',
    petSize: 'large',
    petFollowCursor: false,
    petRoamEnabled: true,
    petEdgeSnapEnabled: false,
    petIdleActionsEnabled: false,
    petRestReminderEnabled: false,
    petRestReminderIntervalMinutes: 30,
    petRestReminderStyle: 'tsundere',
    petRestReminderMode: 'aggressive',
    petRestBreakDurationMinutes: 8,
    petRestAggressiveAction: 'play-guitar',
  })
  assert.deepEqual(sanitizeClipperPatch({ petSize: 'giant' }), {})
  assert.deepEqual(sanitizeClipperPatch({ petRestReminderStyle: 'unknown' }), {})
  assert.deepEqual(sanitizeClipperPatch({ petRestReminderMode: 'invalid' }), {})
  assert.deepEqual(sanitizeClipperPatch({ petRestReminderMode: 'center' }), { petRestReminderMode: 'aggressive' })
  assert.deepEqual(sanitizeClipperPatch({ petRestBreakDurationMinutes: 0 }), { petRestBreakDurationMinutes: 1 })
  assert.deepEqual(sanitizeClipperPatch({ petRestBreakDurationMinutes: 120 }), { petRestBreakDurationMinutes: 60 })
  assert.deepEqual(sanitizeClipperPatch({ petRestAggressiveAction: '   ' }), { petRestAggressiveAction: 'auto' })
  assert.deepEqual(sanitizeClipperPatch({ petRestReminderIntervalMinutes: 0 }), { petRestReminderIntervalMinutes: 1 })
  assert.deepEqual(sanitizeClipperPatch({ petRestReminderIntervalMinutes: 999 }), { petRestReminderIntervalMinutes: 240 })

  const dir = await mkdtemp(join(tmpdir(), 'clipper-pet-'))
  try {
    // Seed a custom Codex pet in ~/.codex/pets/demo-fox and a bundled pet in Resources/pets/yuezheng-ling
    const codexPetDir = join(dir, '.codex/pets/demo-fox')
    await mkdir(codexPetDir, { recursive: true })
    await writeFile(
      join(codexPetDir, 'pet.json'),
      JSON.stringify({
        id: 'demo-fox',
        displayName: 'Demo Fox',
        description: 'A custom Codex pet',
        spriteVersionNumber: 2,
        spritesheetPath: 'spritesheet.webp',
      }),
      'utf8',
    )
    await writeFile(join(codexPetDir, 'spritesheet.webp'), Buffer.from('RIFF....WEBP'))

    const bundledPetDir = join(dir, 'code/mac-clipper/Resources/pets/yuezheng-ling')
    await mkdir(bundledPetDir, { recursive: true })
    await writeFile(join(dir, 'code/mac-clipper/build_app.sh'), '#!/bin/sh\n', 'utf8')
    await writeFile(
      join(bundledPetDir, 'pet.json'),
      JSON.stringify({
        id: 'yuezheng-ling',
        displayName: '乐正绫',
        spriteVersionNumber: 2,
        spritesheetPath: 'spritesheet.webp',
        extraSpritesheetPath: 'extra-actions.webp',
        extraActions: [
          { id: 'play-guitar', label: '弹吉他', row: 1, frameDurations: [0.14, 0.14] },
          { id: 'edge-cling-right', label: '吸附右边缘', row: 2, frameDurations: [0.3, 0.3], dockEdge: 'right' },
        ],
      }),
      'utf8',
    )
    await writeFile(join(bundledPetDir, 'spritesheet.webp'), Buffer.from('RIFF....WEBP2'))
    await writeFile(join(bundledPetDir, 'extra-actions.webp'), Buffer.from('RIFF....EXTRA'))

    const fpBefore = await computeMacClipperSourceFingerprint(join(dir, 'code/mac-clipper'))
    await writeFile(join(bundledPetDir, 'spritesheet.webp'), Buffer.from('RIFF....WEBP3'))
    const fpAfter = await computeMacClipperSourceFingerprint(join(dir, 'code/mac-clipper'))
    assert.notEqual(fpBefore, fpAfter, 'Resources asset changes must invalidate source fingerprint')

    const ctrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      checkoutRoot: dir,
      homeDir: dir,
      configFile: join(dir, '.siling.json'),
      bridgeFile: join(dir, 'missing-bridge.json'),
    })
    const st = await ctrl.status()
    assert.equal(st.config.petEnabled, true)
    assert.equal(st.config.petId, 'yuezheng-ling')
    assert.equal(st.config.petSize, 'medium')
    assert.equal(st.config.petEdgeSnapEnabled, true)
    assert.equal(st.config.petIdleActionsEnabled, true)
    assert.equal(st.config.petRestReminderEnabled, true)
    assert.equal(st.config.petRestReminderIntervalMinutes, 45)
    assert.equal(st.config.petRestReminderStyle, 'random')
    assert.equal(st.config.petRestReminderMode, 'bubble')
    assert.equal(st.config.petRestBreakDurationMinutes, 5)
    assert.equal(st.config.petRestAggressiveAction, 'auto')
    assert.equal(st.petRestReminderRemainingSeconds, null)
    assert.equal(st.petRestBreakActive, false)
    assert.equal(st.petRestBreakRemainingSeconds, null)
    assert.ok(st.availablePets.some((p) => p.id === 'demo-fox' && p.source === 'codex'))
    const bundledLing = st.availablePets.find((p) => p.id === 'yuezheng-ling' && p.source === 'bundled')
    assert.ok(bundledLing)
    assert.equal(bundledLing.supportsEdgeDock, true)
    assert.equal(bundledLing.extraActions.length, 2)
    assert.equal(bundledLing.extraActions[0].id, 'play-guitar')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AgentDesktopNotifier bridges running, waiting, review, and failed AgentHub states to POST /agent/status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-pet-bridge-'))
  const received = []
  const bridge = await startMockBridge({
    'POST /agent/status': (body) => {
      received.push(body)
      return { ok: true, state: body.state }
    },
  })

  try {
    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
    await writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }))

    // Minimal in-memory AgentHub mock
    const listeners = new Set()
    const fakeHub = {
      disposed: false,
      activeRuns: new Map(),
      pendingRequests: new Map(),
      subscribe(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      emit(type, payload) {
        for (const fn of listeners) fn({ type, payload })
      },
    }

    const notifier = new AgentDesktopNotifier({
      libraryRoot: dir,
      platform: 'darwin',
      bridgeFile,
      debounceMs: 0,
    })
    notifier.attach(fakeHub)

    // 1. Turn started -> running
    fakeHub.activeRuns.set('codex:local:s1', {
      sessionKey: 'codex:local:s1',
      providerId: 'codex',
      status: 'running',
    })
    fakeHub.emit('session.event', {
      sessionKey: 'codex:local:s1',
      providerId: 'codex',
      event: { type: 'turn.started' },
    })
    await notifier.flush()
    assert.equal(received.at(-1)?.state, 'running')
    assert.equal(received.at(-1)?.label, 'Codex 工作中…')

    // 2. Approval requested -> waiting overrides running
    fakeHub.pendingRequests.set('req-1', {
      requestId: 'req-1',
      sessionKey: 'codex:local:s1',
      providerId: 'codex',
      kind: 'approval',
      title: 'Run tests',
    })
    fakeHub.emit('interaction.requested', { request: { requestId: 'req-1' } })
    await notifier.flush()
    assert.equal(received.at(-1)?.state, 'waiting')
    assert.equal(received.at(-1)?.label, 'Codex 待审批')

    // 3. Turn completed -> review
    fakeHub.pendingRequests.clear()
    fakeHub.activeRuns.clear()
    fakeHub.emit('session.event', {
      sessionKey: 'codex:local:s1',
      providerId: 'codex',
      event: { type: 'turn.completed', status: 'completed' },
    })
    await notifier.flush()
    assert.equal(received.at(-1)?.state, 'review')
    assert.equal(notifier.getSnapshot().state, 'review')

    // 4. Turn failed -> failed
    fakeHub.emit('session.event', {
      sessionKey: 'dsh:local:s2',
      providerId: 'dsh',
      event: { type: 'turn.completed', status: 'failed', error: 'boom' },
    })
    await notifier.flush()
    assert.equal(received.at(-1)?.state, 'failed')
    assert.equal(received.at(-1)?.label, 'DSH 任务出错')

    notifier.dispose()
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('sanitizeClipperPatch validates Quick Launcher and Clipboard History config keys and clamps bounds', () => {
  const clean = sanitizeClipperPatch({
    launcherEnabled: false,
    launcherAnchorMode: 'dock',
    clipboardHistoryEnabled: true,
    clipboardHistoryMaxItems: 500,
    clipboardHistoryRetentionDays: 14,
    clipboardAutoPaste: false,
  })
  assert.deepEqual(clean, {
    launcherEnabled: false,
    launcherAnchorMode: 'dock',
    clipboardHistoryEnabled: true,
    clipboardHistoryMaxItems: 500,
    clipboardHistoryRetentionDays: 14,
    clipboardAutoPaste: false,
  })

  const clamped = sanitizeClipperPatch({
    launcherAnchorMode: 'invalid-anchor',
    clipboardHistoryMaxItems: 99999,
    clipboardHistoryRetentionDays: 0,
  })
  assert.deepEqual(clamped, {
    clipboardHistoryMaxItems: 1000,
    clipboardHistoryRetentionDays: 1,
  })
})

test('DesktopAssistantController proxies Quick Launcher and Clipboard History actions to live bridge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clipper-launcher-'))
  let clipboardCount = 12
  const executedActions = []

  const bridge = await startMockBridge({
    'GET /assistant/status': () => ({
      running: true,
      supportsLiveControl: true,
      pid: process.pid,
      port: 3081,
      dockVisible: true,
      launcherVisible: false,
      launcherEnabled: true,
      launcherAnchorMode: 'auto',
      clipboardHistoryEnabled: true,
      clipboardHistoryMaxItems: 200,
      clipboardHistoryRetentionDays: 30,
      clipboardAutoPaste: true,
      clipboardHistoryCount: clipboardCount,
      indexedAppCount: 88,
      recordingState: 'idle',
    }),
    'POST /assistant/action': (body) => {
      executedActions.push(body.action)
      if (body.action === 'clearClipboardHistory') {
        clipboardCount = 1
      }
      return { ok: true }
    },
  })

  try {
    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
    await writeFile(
      bridgeFile,
      JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }),
      'utf8',
    )

    const ctrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      homeDir: dir,
      bridgeFile,
      dshPort: 3081,
    })

    const initial = await ctrl.status()
    assert.equal(initial.clipboardHistoryCount, 12)
    assert.equal(initial.indexedAppCount, 88)
    assert.equal(initial.config.launcherAnchorMode, 'auto')

    await ctrl.performAction('openLauncher')
    await ctrl.performAction('openClipboardHistory')
    const afterClear = await ctrl.performAction('clearClipboardHistory')
    assert.deepEqual(executedActions, ['openLauncher', 'openClipboardHistory', 'clearClipboardHistory'])
    assert.equal(afterClear.clipboardHistoryCount, 1)
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('sanitizeClipperPatch validates port switching and controller proxies service/log/permission actions', async () => {
  assert.deepEqual(sanitizeClipperPatch({ port: 3082 }), { port: 3082 })
  assert.deepEqual(sanitizeClipperPatch({ port: 3081 }), { port: 3081 })
  assert.deepEqual(sanitizeClipperPatch({ port: 9999 }), {})

  const dir = await mkdtemp(join(tmpdir(), 'clipper-services-'))
  const executedActions = []
  let activePort = 3081
  const bridge = await startMockBridge({
    'GET /assistant/status': () => ({
      running: true,
      supportsLiveControl: true,
      pid: process.pid,
      port: activePort,
      apiRunning: true,
      apiPort: 8787,
      dshRunning: true,
      dshPort: activePort,
      loginItemTarget: '/Applications/Siling.app',
      launcherLogPath: '/tmp/backend-launcher.log',
      recordingState: 'idle',
    }),
    'POST /assistant/config': (body) => {
      if (body.port === 3081 || body.port === 3082) activePort = body.port
      return { ok: true, port: activePort }
    },
    'POST /assistant/action': (body) => {
      executedActions.push(body.action)
      return { ok: true }
    },
  })

  try {
    const bridgeFile = join(dir, 'data/runtime/meetings/recorder-bridge.json')
    const configFile = join(dir, '.siling.json')
    await mkdir(join(dir, 'data/runtime/meetings'), { recursive: true })
    await writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: bridge.port, token: bridge.token }))

    const ctrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      homeDir: dir,
      configFile,
      bridgeFile,
      dshPort: 3081,
    })

    const st = await ctrl.status()
    assert.equal(st.apiRunning, true)
    assert.equal(st.apiPort, 8787)
    assert.equal(st.dshRunning, true)
    assert.equal(st.loginItemTarget, '/Applications/Siling.app')
    assert.equal(st.launcherLogPath, '/tmp/backend-launcher.log')

    const switched = await ctrl.updateConfig({ port: 3082 })
    assert.equal(switched.port, 3082)
    const saved = JSON.parse(await readFile(configFile, 'utf8'))
    assert.equal(saved.port, 3082)

    await ctrl.performAction('openLog')
    await ctrl.performAction('resetAccessibility')
    await ctrl.performAction('revealApp')
    assert.deepEqual(executedActions, ['openLog', 'resetAccessibility', 'revealApp'])
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('hotkey-bindings validates, formats, detects conflicts, and persists custom/unbound overrides', async () => {
  assert.deepEqual(
    sanitizeHotKeyBindings({
      summonWorkbench: null,
      clipSelection: { key: 'J', modifiers: ['command', 'control', 'option'] },
      toggleLauncher: { key: 'q', modifiers: ['command'] },
      openClipboardHistory: { key: 'x', modifiers: [] },
      captureScreenshot: { key: 'f9', modifiers: [] },
      unknownAction: { key: 'k', modifiers: ['option'] },
    }),
    {
      summonWorkbench: { key: '', modifiers: [], disabled: true },
      clipSelection: { key: 'j', modifiers: ['control', 'option', 'command'], disabled: false },
      captureScreenshot: { key: 'f9', modifiers: [], disabled: false },
    },
  )

  assert.equal(formatHotKeyBinding({ key: 'j', modifiers: ['control', 'option'], disabled: false }), '⌃⌥J')
  assert.equal(formatHotKeyBinding({ key: '', modifiers: [], disabled: true }), '未绑定')
  assert.equal(resolveEffectiveBinding('summonWorkbench', { summonWorkbench: { disabled: true } }).disabled, true)
  assert.equal(findHotKeyConflict('clipSelection', { key: 'x', modifiers: ['option'], disabled: false }, {})?.id, 'summonWorkbench')
  assert.equal(findHotKeyConflict('clipSelection', { key: 'x', modifiers: ['option'], disabled: false }, { summonWorkbench: { disabled: true } }), null)

  assert.deepEqual(parseKeyboardEventToHotKey({ code: 'Escape', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }), { kind: 'cancel' })
  assert.deepEqual(parseKeyboardEventToHotKey({ code: 'ShiftLeft', shiftKey: true }), { kind: 'ignore' })
  assert.equal(parseKeyboardEventToHotKey({ code: 'KeyQ', metaKey: true }).kind, 'error')
  assert.equal(parseKeyboardEventToHotKey({ code: 'KeyK' }).kind, 'error')
  assert.deepEqual(
    parseKeyboardEventToHotKey({ code: 'KeyJ', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false }),
    { kind: 'binding', binding: { key: 'j', modifiers: ['control', 'option'], disabled: false } },
  )

  const dir = await mkdtemp(join(tmpdir(), 'clipper-hotkeys-'))
  try {
    const configFile = join(dir, '.siling.json')
    const ctrl = new DesktopAssistantController(dir, {
      platform: 'darwin',
      homeDir: dir,
      configFile,
      bridgeFile: join(dir, 'missing-bridge.json'),
      dshPort: 3081,
    })

    const updated = await ctrl.updateConfig({
      hotkeyBindings: {
        summonWorkbench: null,
        clipSelection: { key: 'j', modifiers: ['control', 'option'] },
      },
    })
    assert.deepEqual(updated.config.hotkeyBindings, {
      summonWorkbench: { key: '', modifiers: [], disabled: true },
      clipSelection: { key: 'j', modifiers: ['control', 'option'], disabled: false },
    })

    const saved = JSON.parse(await readFile(configFile, 'utf8'))
    assert.deepEqual(saved.hotkeyBindings.summonWorkbench, { key: '', modifiers: [], disabled: true })

    const reset = await ctrl.updateConfig({ hotkeyBindings: {} })
    assert.deepEqual(reset.config.hotkeyBindings, {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
