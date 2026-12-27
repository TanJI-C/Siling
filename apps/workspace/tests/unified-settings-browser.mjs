/**
 * End-to-End Browser Verification for:
 * 1. Unified Settings Entry Point (far right of the 44px topbar across ALL 4 workspaces)
 * 2. Identical Unified Settings Modal & shared logic (opening in-place without leaving current workspace)
 * 3. Per-workspace extra settings tabs (`ws-agents`, `ws-library`, `ws-personal`, `ws-mail`)
 * 4. One-stop Web control for macOS Desktop Floating Assistant (`Siling` via `/api/siling.clipper`)
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { library } from './library-root.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const worktreeRoot = fileURLToPath(new URL('../../..', import.meta.url))

function resolveDshDir() {
  if (process.env.SILING_DSH_CHECKOUT) return process.env.SILING_DSH_CHECKOUT
  const vendored = join(worktreeRoot, 'vendor', 'deepseek-harness')
  if (existsSync(join(vendored, 'apps/web/package.json'))) return vendored
  const direct = join(library, 'code', 'deepseek-harness')
  if (existsSync(join(direct, 'apps/web/package.json'))) return direct
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: worktreeRoot,
    encoding: 'utf8',
  }).trim()
  const commonVendored = join(dirname(common), 'vendor', 'deepseek-harness')
  if (existsSync(join(commonVendored, 'apps/web/package.json'))) return commonVendored
  return join(dirname(common), 'code', 'deepseek-harness')
}

const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) await mkdir(shotsDir, { recursive: true })

const temp = await mkdtemp(join(tmpdir(), 'unified-settings-e2e-'))
const tempHome = join(temp, 'home')
const dshHome = join(temp, 'dsh-home')
const tempLib = join(temp, 'library')
const overlay = join(temp, 'patch.json')

await mkdir(tempHome, { recursive: true })
await mkdir(dshHome, { recursive: true })
await mkdir(join(tempLib, 'papers'), { recursive: true })
await mkdir(join(tempLib, 'data/runtime/meetings'), { recursive: true })
await mkdir(join(tempLib, '具身学习日志/专题笔记'), { recursive: true })
await mkdir(join(tempLib, '普通笔记/专题笔记'), { recursive: true })

// Create a mock macOS Siling.app under isolated tempHome/Applications
const fakeAppBinDir = join(tempHome, 'Applications/Siling.app/Contents/MacOS')
await mkdir(fakeAppBinDir, { recursive: true })
const fakeBin = join(fakeAppBinDir, 'Siling')
await writeFile(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8')
await chmod(fakeBin, 0o755)

// Start a real loopback mock RecorderBridgeServer simulating Siling.app
const bridgeToken = 'e2e-bridge-token-xyz'
let mockState = {
  running: true,
  supportsLiveControl: true,
  pid: process.pid,
  bundlePath: join(tempHome, 'Applications/Siling.app'),
  port: 3082,
  dockVisible: true,
  showFloatingDock: true,
  hotkeysEnabled: true,
  openMode: 'web',
  alwaysOnTop: true,
  followDshLifecycle: true,
  autoLaunchOnWorkspaceStart: true,
  panelVisible: false,
  accessibilityTrusted: true,
  hotkeyBindings: {},
  hotkeyStatuses: {},
  hotkeyStatus: 'Carbon (mock)',
  recordingState: 'idle',
}

const bridgeServer = createServer(async (req, res) => {
  if (req.headers['x-recorder-token'] !== bridgeToken) {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Unauthorized' }))
    return
  }
  const chunks = []
  for await (const c of req) chunks.push(c)
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}

  if (req.method === 'GET' && req.url === '/assistant/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(mockState))
    return
  }
  if (req.method === 'POST' && req.url === '/assistant/config') {
    if (typeof body.showFloatingDock === 'boolean') {
      mockState.showFloatingDock = body.showFloatingDock
      mockState.dockVisible = body.showFloatingDock
    }
    if (typeof body.hotkeysEnabled === 'boolean') mockState.hotkeysEnabled = body.hotkeysEnabled
    if (body.openMode === 'web' || body.openMode === 'panel') mockState.openMode = body.openMode
    if (typeof body.alwaysOnTop === 'boolean') mockState.alwaysOnTop = body.alwaysOnTop
    if (typeof body.followDshLifecycle === 'boolean') mockState.followDshLifecycle = body.followDshLifecycle
    if (typeof body.autoLaunchOnWorkspaceStart === 'boolean') {
      mockState.autoLaunchOnWorkspaceStart = body.autoLaunchOnWorkspaceStart
    }
    if (body.hotkeyBindings && typeof body.hotkeyBindings === 'object') {
      mockState.hotkeyBindings = body.hotkeyBindings
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(mockState))
    return
  }
  if (req.method === 'POST' && req.url === '/assistant/action') {
    if (body.action === 'openPanel') mockState.panelVisible = true
    if (body.action === 'closePanel') mockState.panelVisible = false
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(mockState))
    return
  }
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'Not found' }))
})
await new Promise((r) => bridgeServer.listen(0, '127.0.0.1', r))
const bridgePort = bridgeServer.address().port
await writeFile(
  join(tempLib, 'data/runtime/meetings/recorder-bridge.json'),
  JSON.stringify({ pid: process.pid, port: bridgePort, token: bridgeToken }),
)

await writeFile(
  overlay,
  JSON.stringify([
    { id: 'ui-settings-models', config: { credentialOnboarding: false } },
    {
      insert: [
        {
          id: 'siling-paper-index',
          name: join(pluginDir, 'paper-index/index.mjs'),
          config: { root: tempLib },
        },
        {
          id: 'unified-agent-hub',
          name: join(pluginDir, 'agent-hub/index.mjs'),
          config: { defaultCwd: tempLib },
        },
        {
          id: 'unified-agent-dsh',
          name: join(pluginDir, 'agent-plugins/dsh/index.mjs'),
        },
        {
          id: 'siling-workspace',
          name: join(pluginDir, 'workspace/index.mjs'),
        },
        {
          id: 'siling-mail-hub',
          name: join(pluginDir, 'mail-hub/index.mjs'),
          config: { libraryRoot: tempLib },
        },
      ],
    },
  ]),
)

const dshProc = spawn(
  process.execPath,
  [
    '--import',
    'tsx/esm',
    'apps/cli/src/bin.ts',
    '--patch',
    overlay,
    '--profile',
    'web',
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--no-open',
  ],
  {
    cwd: dshDir,
    env: {
      ...process.env,
      HOME: tempHome,
      DSH_HOME: dshHome,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)

let logs = ''
const urlPromise = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`DSH startup timed out:\n${logs}`)), 30_000)
  const onData = (chunk) => {
    logs += chunk.toString('utf8')
    const match = logs.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/m)
    if (match) {
      clearTimeout(timer)
      resolve(match[1])
    }
  }
  dshProc.stdout.on('data', onData)
  dshProc.stderr.on('data', onData)
  dshProc.on('exit', (code) => {
    clearTimeout(timer)
    reject(new Error(`DSH exited early (${code}):\n${logs}`))
  })
})

let browser
try {
  const loginUrl = await urlPromise
  browser = await chromium.launch(
    process.platform === 'darwin'
      ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] }
      : { headless: true },
  )
  const context = await browser.newContext({ viewport: { width: 1380, height: 860 } })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (err) => {
    console.error('[E2E pageerror]', err?.stack || err?.message || err)
    pageErrors.push(err.message)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error('[E2E console.error]', msg.text())
  })

  await page.goto(loginUrl, { waitUntil: 'domcontentloaded' })
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 4000 }).catch(() => {})
  if (await welcome.isVisible().catch(() => false)) {
    await welcome.click()
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  }
  await page.locator('[data-uaw-workspace]').waitFor({ timeout: 20_000 })

  const GLOBAL_TAB_IDS = ['general', 'desktop', 'shortcuts', 'dsh-native', 'remote-connection', 'runtimes', 'capabilities', 'bridge', 'diag']
  const ALL_WS_TAB_IDS = ['ws-agents', 'ws-library', 'ws-personal', 'ws-mail']

  async function verifyTopbarRightSettingsButton(wsId) {
    const trigger = page.locator(`[data-workspace-settings-trigger="${wsId}"]`)
    await trigger.waitFor({ state: 'visible', timeout: 10_000 })
    const box = await trigger.boundingBox()
    assert.ok(box && box.x > 1100 && box.y < 50, `${wsId} settings button must sit at topbar right (got ${JSON.stringify(box)})`)
    return trigger
  }

  async function verifyUnifiedModalTabs(expectedWsId, expectedWsTabId) {
    const modal = page.locator('[data-unified-settings-modal]')
    await modal.waitFor({ state: 'visible', timeout: 6_000 })
    assert.equal(await modal.getAttribute('data-settings-workspace'), expectedWsId)
    const tabs = await modal.locator('[data-uaw-settings-tab]').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-uaw-settings-tab')),
    )
    assert.deepEqual(tabs, [...GLOBAL_TAB_IDS, ...ALL_WS_TAB_IDS], `Unified tabs mismatch in ${expectedWsId}`)
    assert.equal(
      await modal.locator('button', { hasText: 'DSH 模型与快捷键设置' }).count(),
      0,
      'Must not expose a separate DSH settings window trigger',
    )
    assert.equal(
      await modal.locator('button', { hasText: 'Mac 偏好' }).count(),
      0,
      'Must not expose a separate Mac preferences window trigger',
    )
    assert.equal(
      await modal.locator(`[data-uaw-settings-tab="${expectedWsTabId}"] .uaw-settings-nav-badge`).textContent(),
      '当前',
    )
    return modal
  }

  // 1. Agent 工作台: verify single canonical settings button at bottom-left of session sidebar (NO settings gear in topbar)
  assert.equal(
    await page.locator('.uaw-topbar [data-workspace-settings-trigger="agents"]').count(),
    0,
    'Agent workspace topbar must not render a settings gear icon',
  )
  const agentsTrigger = page.locator('.uaw-side-footer [data-workspace-settings-trigger="agents"]')
  await agentsTrigger.waitFor({ state: 'visible', timeout: 10_000 })
  const agentsTriggerBox = await agentsTrigger.boundingBox()
  assert.ok(
    agentsTriggerBox && agentsTriggerBox.x < 120 && agentsTriggerBox.y > 400,
    `agents settings button must sit at bottom-left of sidebar footer (got ${JSON.stringify(agentsTriggerBox)})`,
  )
  await agentsTrigger.click()
  const agentsModal = await verifyUnifiedModalTabs('agents', 'ws-agents')

  // Test theme switching directly inside Unified Settings
  await agentsModal.locator('[data-settings-theme="dark"]').click()
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme') === true)
  await agentsModal.locator('[data-settings-theme="light"]').click()
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme') === false)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '00-general-appearance-and-quick-dock.png') })

  // Test one-stop Desktop Floating Assistant tab
  await agentsModal.locator('[data-uaw-settings-tab="desktop"]').click()
  await agentsModal.locator('[data-desktop-assistant-panel]').waitFor({ timeout: 5_000 })
  await page.waitForFunction(
    () => document.querySelector('[data-desktop-assistant-panel]')?.textContent?.includes('悬浮栏已显示'),
    null,
    { timeout: 6_000 },
  )
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-agents-desktop-assistant.png') })

  // Toggle floating dock OFF -> verify live mock bridge + persisted ~/.siling.json
  const dockToggle = agentsModal.locator('[data-clipper-dock-toggle]')
  assert.equal(await dockToggle.isChecked(), true)
  await dockToggle.click({ force: true })
  await page.waitForFunction(
    () => document.querySelector('[data-desktop-assistant-panel]')?.textContent?.includes('悬浮栏已隐藏'),
    null,
    { timeout: 6_000 },
  )
  assert.equal(mockState.showFloatingDock, false)
  const savedClipper = JSON.parse(await readFile(join(tempHome, '.siling.json'), 'utf8'))
  assert.equal(savedClipper.showFloatingDock, false)

  // Toggle floating dock back ON
  await dockToggle.click({ force: true })
  await page.waitForFunction(
    () => document.querySelector('[data-desktop-assistant-panel]')?.textContent?.includes('悬浮栏已显示'),
    null,
    { timeout: 6_000 },
  )
  assert.equal(mockState.showFloatingDock, true)

  // Verify consolidated macOS port selector & backend service controls exist inside Desktop tab
  await agentsModal.locator('[data-clipper-port="3081"]').waitFor({ state: 'visible', timeout: 5_000 })
  await agentsModal.locator('[data-clipper-port="3082"]').waitFor({ state: 'visible', timeout: 5_000 })
  await agentsModal.locator('[data-clipper-open-log]').waitFor({ state: 'visible', timeout: 5_000 })
  await agentsModal.locator('[data-clipper-reset-ax]').waitFor({ state: 'visible', timeout: 5_000 })
  await agentsModal.locator('[data-clipper-reveal-app]').waitFor({ state: 'visible', timeout: 5_000 })

  // Verify Shortcuts management tab (view, delete, modify, reset)
  await agentsModal.locator('[data-uaw-settings-tab="shortcuts"]').click()
  const shortcutsPanel = agentsModal.locator('[data-shortcuts-settings-panel]')
  await shortcutsPanel.waitFor({ state: 'visible', timeout: 5_000 })
  await shortcutsPanel.locator('[data-shortcut-delete="summonWorkbench"]').click()
  await page.waitForFunction(
    () => document.querySelector('[data-shortcut-value="summonWorkbench"]')?.textContent?.includes('未绑定'),
    null,
    { timeout: 6_000 },
  )
  await shortcutsPanel.locator('[data-shortcut-edit="clipSelection"]').click()
  await shortcutsPanel.locator('[data-shortcut-recording="clipSelection"]').waitFor({ state: 'visible', timeout: 5_000 })
  await page.keyboard.press('Control+Alt+KeyJ')
  await page.waitForFunction(
    () => document.querySelector('[data-shortcut-value="clipSelection"]')?.textContent?.includes('⌃⌥J'),
    null,
    { timeout: 6_000 },
  )
  const savedHotkeys = JSON.parse(await readFile(join(tempHome, '.siling.json'), 'utf8'))
  assert.equal(savedHotkeys.hotkeyBindings?.summonWorkbench?.disabled, true)
  assert.equal(savedHotkeys.hotkeyBindings?.clipSelection?.key, 'j')
  await shortcutsPanel.locator('[data-shortcut-reset-all]').click()
  await page.waitForFunction(
    () => document.querySelector('[data-shortcut-value="summonWorkbench"]')?.textContent?.includes('⌥X'),
    null,
    { timeout: 6_000 },
  )
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01s-shortcuts-management.png') })

  // Verify embedded DSH native settings tab (`models` + `general`) renders directly inside Unified Settings
  await agentsModal.locator('[data-uaw-settings-tab="dsh-native"]').click()
  const dshPanel = agentsModal.locator('[data-dsh-native-settings-panel]')
  await dshPanel.waitFor({ state: 'visible', timeout: 6_000 })
  await dshPanel.locator('[data-dsh-native-section="models"]').waitFor({ state: 'visible', timeout: 6_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01a-dsh-native-models.png') })
  const dshGeneralSubtab = dshPanel.locator('[data-dsh-native-subtab="general"]')
  await dshGeneralSubtab.waitFor({ state: 'visible', timeout: 5_000 })
  await dshGeneralSubtab.click()
  await dshPanel.locator('[data-dsh-native-section="general"]').waitFor({ state: 'visible', timeout: 6_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01a2-dsh-native-general.png') })

  // Test native DSH Remote Connection tab (login link + real cross-browser device pairing approval)
  await agentsModal.locator('[data-uaw-settings-tab="remote-connection"]').click()
  const remoteHost = agentsModal.locator('[data-remote-connection-panel]')
  await remoteHost.waitFor({ state: 'visible', timeout: 6_000 })
  const remoteRegion = remoteHost.getByRole('region', { name: '远程连接', exact: true })
  await remoteRegion.waitFor({ state: 'visible', timeout: 8_000 })
  await page.waitForFunction(
    () => {
      const code = document.querySelector('[data-remote-connection-panel] code')
      return Boolean(code && code.textContent && code.textContent.includes('?token='))
    },
    null,
    { timeout: 8_000 },
  )
  const displayedLoginLink = (await remoteHost.locator('code').first().textContent())?.trim() || ''
  assert.ok(displayedLoginLink.includes('?token='), `Expected tokenized login link, got: ${displayedLoginLink}`)
  await remoteRegion.getByRole('button', { name: '复制链接', exact: true }).waitFor({ state: 'visible', timeout: 5_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01b-remote-connection-light.png') })

  // Spin up an unauthenticated second browser context to request pairing and verify live approval inside unified settings
  const cleanRootUrl = new URL('/', loginUrl).toString()
  const applicantCtx = await browser.newContext({ viewport: { width: 1180, height: 800 } })
  try {
    const applicantPage = await applicantCtx.newPage()
    await applicantPage.goto(cleanRootUrl, { waitUntil: 'domcontentloaded' })
    const pairBtn = applicantPage.getByRole('button', { name: '申请配对', exact: true })
    await pairBtn.waitFor({ state: 'visible', timeout: 10_000 })
    await pairBtn.click()
    await applicantPage.waitForFunction(
      () => {
        const text = document.body.innerText || ''
        return /\b[A-Z0-9]{4}\s+[A-Z0-9]{4}\b/.test(text)
      },
      null,
      { timeout: 10_000 },
    )
    const applicantText = await applicantPage.evaluate(() => document.body.innerText || '')
    const codeMatch = applicantText.match(/\b([A-Z0-9]{4}\s+[A-Z0-9]{4})\b/)
    assert.ok(codeMatch, `Could not read pairing code from applicant page: ${applicantText}`)
    const pairCode = codeMatch[1].replace(/\s+/g, ' ').trim()

    // Wait for the exact pairing code to appear inside our Unified Settings -> 远程连接 tab
    await page.waitForFunction(
      (expectedCode) => {
        const host = document.querySelector('[data-remote-connection-panel]')
        return Boolean(host && (host.textContent || '').replace(/\s+/g, ' ').includes(expectedCode))
      },
      pairCode,
      { timeout: 10_000 },
    )
    if (shotsDir) await page.screenshot({ path: join(shotsDir, '01c-remote-connection-pairing-request.png') })

    // Approve pairing right from Unified Settings and verify applicant auto-logs in
    const approveBtn = remoteRegion.getByRole('button', { name: '批准', exact: true })
    await approveBtn.click()
    await page.waitForFunction(
      (expectedCode) => {
        const host = document.querySelector('[data-remote-connection-panel]')
        return Boolean(host && !(host.textContent || '').replace(/\s+/g, ' ').includes(expectedCode))
      },
      pairCode,
      { timeout: 10_000 },
    )
    // Verify DSH toast renders cleanly above our settings modal (`z-index: 1100` > portal `1000`)
    const toast = page.locator('[role="alert"]').filter({ hasText: /批准|已允许|已同意|approved/i }).first()
    await toast.waitFor({ state: 'visible', timeout: 6_000 })
    const toastZ = await toast.evaluate((el) => Number(getComputedStyle(el).zIndex || 0))
    const portalZ = await page.locator('.unified-settings-portal').evaluate((el) => Number(getComputedStyle(el).zIndex || 0))
    assert.ok(toastZ > portalZ, `DSH Toast z-index (${toastZ}) must sit above settings portal (${portalZ})`)

    // Confirm applicant browser automatically transitioned into authenticated workspace
    await applicantPage.locator('[data-uaw-workspace]').waitFor({ timeout: 15_000 })
  } finally {
    await applicantCtx.close().catch(() => {})
  }

  // Capture dark mode screenshot of 远程连接 tab too
  await agentsModal.locator('[data-uaw-settings-tab="general"]').click()
  await agentsModal.locator('[data-settings-theme="dark"]').click()
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme') === true)
  await agentsModal.locator('[data-uaw-settings-tab="remote-connection"]').click()
  await remoteRegion.waitFor({ state: 'visible', timeout: 6_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01d-remote-connection-dark.png') })
  await agentsModal.locator('[data-uaw-settings-tab="general"]').click()
  await agentsModal.locator('[data-settings-theme="light"]').click()
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme') === false)

  // Check Agent workspace-specific tab (including embedded Remote Targets manager)
  await agentsModal.locator('[data-uaw-settings-tab="ws-agents"]').click()
  await agentsModal.locator('[data-workspace-specific-panel="agents"]').waitFor({ timeout: 5_000 })
  await agentsModal.locator('[data-remote-targets-manager]').waitFor({ state: 'visible', timeout: 5_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01e-agents-remote-targets.png') })

  await page.keyboard.press('Escape')
  await agentsModal.waitFor({ state: 'hidden', timeout: 5_000 })
  console.log('1/4 Agent 工作台 unified settings + desktop floating dock control verified!')

  // 2. Switch to Library -> open settings -> must stay on Library & show ws-library extra tab
  await page.locator('.uaw-topbar .lw-ws-option', { hasText: 'Library' }).click()
  const libTrigger = await verifyTopbarRightSettingsButton('library')
  await libTrigger.click()
  const libModal = await verifyUnifiedModalTabs('library', 'ws-library')
  // Confirm we did NOT jump to Agent 工作台
  assert.equal(await page.locator('[data-uaw-keepalive]').getAttribute('data-uaw-active'), 'false')
  await libModal.locator('[data-uaw-settings-tab="ws-library"]').click()
  await libModal.locator('[data-workspace-specific-panel="library"]').waitFor({ timeout: 5_000 })
  await libModal.locator('[data-siling-clip-enabled]').waitFor({ timeout: 6_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-siling-unified-settings.png') })

  // Toggle Quick Clip off inside unified settings and verify Library topbar live-syncs to '剪藏: 关'
  await libModal.locator('[data-siling-clip-enabled]').click({ force: true })
  await page.waitForFunction(
    () => document.querySelector('.qc-nav-toggle')?.textContent?.includes('剪藏: 关'),
    null,
    { timeout: 6_000 },
  )
  await libModal.locator('[data-siling-clip-enabled]').click({ force: true })
  await page.waitForFunction(
    () => document.querySelector('.qc-nav-toggle')?.textContent?.includes('剪藏: 开'),
    null,
    { timeout: 6_000 },
  )
  await page.keyboard.press('Escape')
  await libModal.waitFor({ state: 'hidden', timeout: 5_000 })
  console.log('2/4 Library unified settings + live ws-library clip sync verified!')

  // 3. Switch to 个人管家 -> open settings -> must stay on Personal & show ws-personal extra tab
  await page.locator('.lw-top .lw-ws-option', { hasText: '个人管家' }).click()
  const personalTrigger = await verifyTopbarRightSettingsButton('personal')
  await personalTrigger.click()
  const personalModal = await verifyUnifiedModalTabs('personal', 'ws-personal')
  assert.equal(await page.locator('[data-uaw-keepalive]').getAttribute('data-uaw-active'), 'false')
  await personalModal.locator('[data-uaw-settings-tab="ws-personal"]').click()
  await personalModal.locator('[data-workspace-specific-panel="personal"]').waitFor({ timeout: 5_000 })
  const focusInput = personalModal.locator('[data-workspace-specific-panel="personal"] input[type="number"]').first()
  await focusInput.waitFor({ timeout: 6_000 })
  await focusInput.fill('5')
  await personalModal.locator('[data-personal-settings-save]').click()
  await page.waitForFunction(
    () => document.querySelector('[data-workspace-specific-panel="personal"]')?.textContent?.includes('个人管家设置已保存'),
    null,
    { timeout: 6_000 },
  )
  const savedPersonal = JSON.parse(await readFile(join(tempLib, 'data/user/personal-manager/state.json'), 'utf8'))
  assert.equal(savedPersonal.settings.dailyFocusLimit, 5, 'dailyFocusLimit should persist as 5')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-personal-unified-settings.png') })
  await page.keyboard.press('Escape')
  await personalModal.waitFor({ state: 'hidden', timeout: 5_000 })
  console.log('3/4 个人管家 unified settings + ws-personal persistence verified!')

  // 4. Switch to 邮件 -> open settings -> must stay on Mail & show ws-mail extra tab + same desktop tab
  await page.locator('.lw-top .lw-ws-option', { hasText: '邮件' }).click()
  const mailTrigger = await verifyTopbarRightSettingsButton('mail')
  await mailTrigger.click()
  const mailModal = await verifyUnifiedModalTabs('mail', 'ws-mail')
  assert.equal(await page.locator('[data-mail-keepalive]').getAttribute('data-mail-active'), 'true')
  await mailModal.locator('[data-uaw-settings-tab="ws-mail"]').click()
  await mailModal.locator('[data-workspace-specific-panel="mail"]').waitFor({ timeout: 5_000 })
  // Verify inline Mail Account Editor opens right inside Siling Settings without popping a second modal
  await mailModal.locator('[data-mail-add-account-btn]').click()
  await mailModal.locator('[data-mail-account-editor]').waitFor({ state: 'visible', timeout: 5_000 })
  await mailModal.locator('[data-mail-account-editor] button', { hasText: '返回账号列表' }).click()
  await mailModal.locator('[data-mail-add-account-btn]').waitFor({ state: 'visible', timeout: 5_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-mail-unified-settings.png') })

  // Verify desktop tab works identically from Mail workspace too
  await mailModal.locator('[data-uaw-settings-tab="desktop"]').click()
  await page.waitForFunction(
    () => document.querySelector('[data-desktop-assistant-panel]')?.textContent?.includes('悬浮栏已显示'),
    null,
    { timeout: 6_000 },
  )
  await page.keyboard.press('Escape')
  await mailModal.waitFor({ state: 'hidden', timeout: 5_000 })
  console.log('4/4 邮件 unified settings + ws-mail + shared desktop tab verified!')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('ALL unified settings & desktop floating dock browser E2E checks passed!')
} finally {
  if (browser) await browser.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await bridgeServer.close()
  await rm(temp, { recursive: true, force: true })
}
