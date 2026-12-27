/**
 * End-to-End Real-Runtime Browser Verification for Unified Agent Workspace.
 *
 * Boots a REAL DeepSeek Harness Web server loading:
 * - unified-agent-hub
 * - unified-agent-codex (real codex app-server)
 * - unified-agent-antigravity (real agy acp + agy usage)
 * - siling-paper-index + siling-workspace
 *
 * Drives the real UI in Playwright Chromium, tests live streaming, native session
 * loading, Markdown/KaTeX/code-location click-to-preview, cross-agent handoff,
 * Git worktrees inspector, and Remote Targets modal, and saves visual screenshots
 * to an optional `--shots <dir>` directory.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { library } from './library-root.mjs'
import { resolveDshDir } from './helpers/siling-browser-harness.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const worktreeRoot = fileURLToPath(new URL('../../..', import.meta.url))
const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) await mkdir(shotsDir, { recursive: true })

const temp = await mkdtemp(join(tmpdir(), 'uaw-e2e-'))
const home = join(temp, 'dsh-home')
const overlay = join(temp, 'uaw.patch.json')
await mkdir(home, { recursive: true })

const testAppDir = `antigravity-cli-e2e-${process.pid}`
await writeFile(
  overlay,
  JSON.stringify([
    { id: 'ui-settings-models', config: { credentialOnboarding: false } },
    {
      insert: [
        {
          id: 'siling-paper-index',
          name: join(pluginDir, 'paper-index/index.mjs'),
          config: { root: library },
        },
        {
          id: 'siling-workspace',
          name: join(pluginDir, 'workspace/index.mjs'),
        },
        {
          id: 'unified-agent-hub',
          name: join(pluginDir, 'agent-hub/index.mjs'),
          config: { defaultCwd: worktreeRoot },
        },
        {
          id: 'unified-agent-codex',
          name: join(pluginDir, 'agent-plugins/codex/index.mjs'),
        },
        {
          id: 'unified-agent-antigravity',
          name: join(pluginDir, 'agent-plugins/antigravity/index.mjs'),
          config: { appDataDir: testAppDir },
        },
        {
          id: 'unified-agent-chatgpt-web',
          name: join(pluginDir, 'agent-plugins/chatgpt-web/index.mjs'),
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
      DSH_HOME: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)

let logs = ''
const url = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`DSH Web startup timed out.\nLogs:\n${logs}`)), 30_000)
  const onData = (chunk) => {
    const s = chunk.toString('utf8')
    logs += s
    const m = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/.exec(logs)
    if (m) {
      clearTimeout(timer)
      resolve(m[1])
    }
  }
  dshProc.stdout.on('data', onData)
  dshProc.stderr.on('data', onData)
  dshProc.on('exit', (code) => {
    clearTimeout(timer)
    reject(new Error(`DSH exited early (${code}).\nLogs:\n${logs}`))
  })
})

console.log('DSH Web booted:', url)

const browser = await chromium.launch(
  process.platform === 'darwin' ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] } : { headless: true },
)
const pageErrors = []
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.on('pageerror', (err) => pageErrors.push(err.message))

  // 1. Open DSH Web, dismiss first-run welcome dialog if present, and switch into Unified Agent Workspace
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 4000 }).catch(() => {})
  if (await welcome.isVisible().catch(() => false)) {
    await welcome.click()
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  }
  const agentsSwitch = page.locator('.lw-ws-option', { hasText: 'Agent 工作台' }).first()
  await agentsSwitch.waitFor({ timeout: 25_000 })
  await agentsSwitch.click()

  await page.locator('[data-uaw-workspace]').waitFor({ timeout: 15_000 })
  await page.locator('[data-uaw-hero-agent-switcher] [data-agent-option]').first().waitFor({ timeout: 25_000 })

  // Verify deformed sidebar coding-agent buttons are removed, keeping ONLY 新会话 + 自动化 + collapsible 常驻 Bots
  assert.equal(await page.locator('.uaw-sidebar .uaw-rt-chip, .uaw-sidebar .uaw-rt-grid').count(), 0, 'Sidebar should have no coding agent chips')
  assert.equal(await page.locator('.uaw-sidebar .uaw-all-chip').count(), 0, 'Sidebar should have no 全部 pill beside 新会话')
  await page.locator('[data-uaw-new-session]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-open-automations]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-bots-toggle]').waitFor({ timeout: 5_000 })

  // Verify collapsible Bots toggles cleanly
  const botsToggle = page.locator('[data-uaw-bots-toggle]')
  const botsInitial = await botsToggle.getAttribute('aria-expanded')
  await botsToggle.click()
  assert.notEqual(await botsToggle.getAttribute('aria-expanded'), botsInitial, 'Bots section should toggle aria-expanded')
  await botsToggle.click()
  assert.equal(await botsToggle.getAttribute('aria-expanded'), botsInitial, 'Bots section should restore aria-expanded')

  // Verify both Codex and Antigravity appear directly in the right main Hero Coding Agent switcher
  const heroAgents = await page.locator('[data-uaw-hero-agent-switcher] [data-agent-option]').allInnerTexts()
  console.log('Hero Coding Agents:', heroAgents.map((t) => t.replace(/\s+/g, ' ').trim()))
  assert.ok(heroAgents.some((t) => /Codex/i.test(t)), 'Codex switcher option missing in Hero')
  assert.ok(heroAgents.some((t) => /Antigravity/i.test(t)), 'Antigravity switcher option missing in Hero')

  // Verify Coding Agent filtering lives inside the sidebar filter menu and shows dismissible active filter chip
  await page.locator('[data-uaw-filter-trigger]').click()
  await page.locator('[data-uaw-filter-menu]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-filter-agent="codex"]').click()
  await page.locator('[data-uaw-active-agent-filter="codex"]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-active-agent-filter="codex"]').click()
  assert.equal(await page.locator('[data-uaw-active-filters]').count(), 0, 'Clearing active agent filter chip should dismiss bar')

  // Verify 自动化 button opens Automations Center view cleanly and 新会话 returns to Hero
  await page.locator('[data-uaw-open-automations]').click()
  await page.locator('[data-uaw-automation-view]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-new-session]').click()
  await page.locator('[data-uaw-hero-agent-switcher]').waitFor({ timeout: 5_000 })

  // Verify real native Codex historical sessions streamed/loaded into collapsible project groups!
  const projectRows = page.locator('.uaw-project-row')
  await projectRows.first().waitFor({ timeout: 25_000 })
  await page.locator('.uaw-session-badge', { hasText: 'CDX' }).first().waitFor({ timeout: 25_000 })
  const projectCount = await projectRows.count()
  console.log('Discovered collapsible project groups:', projectCount)
  assert.ok(projectCount >= 2, 'Expected multiple collapsible project groups')

  // Verify Hero has ONE unified permission control (no duplicate Hero mode dropdown) & workspace clear button
  assert.equal(await page.locator('.uaw-hero-mode-select').count(), 0, 'Duplicate Hero mode dropdown should be removed')
  const heroPermCount = await page.locator('[data-uaw-select="permission"]').count()
  assert.ok(heroPermCount <= 1, `Expected at most 1 unified permission control, got ${heroPermCount}`)
  const clearWsBtn = page.locator('[data-uaw-clear-workspace]')
  if ((await clearWsBtn.count()) > 0) {
    await clearWsBtn.click()
    assert.match(await page.locator('[data-uaw-picker="workspace"]').innerText(), /无工作区/)
    // Re-select default worktree workspace via picker
    await page.locator('[data-uaw-picker="workspace"]').click()
    const firstWsOpt = page.locator('.uaw-picker-scroll .uaw-menu-item').first()
    if ((await firstWsOpt.count()) > 0) await firstWsOpt.click()
    else await page.keyboard.press('Escape')
  }

  // Verify clicking a project header toggles collapse/expand cleanly
  const firstProj = projectRows.first()
  const initiallyExpanded = await firstProj.getAttribute('aria-expanded')
  await firstProj.click()
  assert.notEqual(await firstProj.getAttribute('aria-expanded'), initiallyExpanded, 'Project row should toggle aria-expanded')
  await firstProj.click()
  assert.equal(await firstProj.getAttribute('aria-expanded'), initiallyExpanded, 'Project row should restore aria-expanded')

  // Verify minimal session hover actions (ONLY Pin + Archive = 2 buttons)
  const firstSessionRow = page.locator('.uaw-session-row').first()
  assert.equal(
    await firstSessionRow.locator('.uaw-session-actions button').count(),
    2,
    'Session row hover actions should contain ONLY Pin and Archive',
  )

  const codexSessionCount = await page.locator('.uaw-session-badge', { hasText: 'CDX' }).count()
  console.log('Visible Codex sessions in expanded projects:', codexSessionCount)
  assert.ok(codexSessionCount > 0, 'Expected real native Codex historical sessions')

  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-launchpad.png') })

  // 2. Click a real native Codex session inside the Library repo project and inspect its loaded timeline + Git worktrees
  const libraryGroup = page.locator('.uaw-project-group', { has: page.locator('.uaw-project-name', { hasText: /^Library$/ }) }).first()
  if ((await libraryGroup.count()) > 0) {
    const projBtn = libraryGroup.locator('.uaw-project-row').first()
    if ((await projBtn.getAttribute('aria-expanded')) !== 'true') {
      await projBtn.click()
    }
    await libraryGroup.locator('.uaw-session-row', { has: page.locator('.uaw-session-badge', { hasText: 'CDX' }) }).first().locator('.uaw-session-main').click()
  } else {
    await page.locator('.uaw-session-row', { has: page.locator('.uaw-session-badge', { hasText: 'CDX' }) }).first().locator('.uaw-session-main').click()
  }
  await page.locator('.uaw-session-stage').waitFor({ timeout: 15_000 })
  await page.locator('.uaw-turn').first().waitFor({ timeout: 15_000 })
  console.log('Loaded real Codex thread turns:', await page.locator('.uaw-turn').count())
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-codex-session.png') })

  // 3. Open Right Inspector via top-right panel toggle, verify default 2 pinned tabs (Git · 文件) + `+` add-page menu,
  //    always-visible expand/focus header controls, Git Graph, Worktrees, File Tree, Terminal, Artifacts, and Side Question
  await page.locator('[data-uaw-inspector-toggle]').click()
  await page.locator('[data-uaw-inspector]').waitFor({ timeout: 5_000 })
  assert.equal(await page.locator('[data-uaw-insp-expand]').isVisible(), true, 'Expand control should be directly visible without opening ⋯')
  assert.equal(await page.locator('[data-uaw-insp-focus]').isVisible(), true, 'Focus control should be directly visible without opening ⋯')
  const inspTabs = await page.locator('.uaw-insp-tab').allInnerTexts()
  console.log('Right Inspector default tabs:', inspTabs.map((t) => t.replace(/\s+/g, ' ').trim()))
  assert.equal(inspTabs.length, 2, 'Right Inspector should default to 2 pinned tabs (Git + 文件)')
  await page.locator('[data-uaw-insp-add-tab]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-insp-tab="git"]').click()
  await page.locator('[data-uaw-git-subtab="graph"]').click()
  await page.locator('.uaw-gg-row').first().waitFor({ timeout: 10_000 })
  await page.locator('.uaw-gg-svg').first().waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-git-subtab="worktrees"]').click()
  await page.locator('.uaw-wt-card').first().waitFor({ timeout: 10_000 })
  const wtCount = await page.locator('.uaw-wt-card').count()
  console.log('Detected Git worktrees:', wtCount)
  assert.ok(wtCount >= 1, 'Expected Git worktrees in Library repo')
  await page.locator('[data-uaw-insp-tab="files"]').click()
  await page.locator('[data-uaw-files-pane]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-insp-add-tab]').click()
  await page.locator('[data-uaw-insp-add-item="terminal"]').click()
  await page.locator('[data-uaw-terminal-panel]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-insp-add-tab]').click()
  await page.locator('[data-uaw-insp-add-item="artifacts"]').click()
  await page.locator('[data-uaw-artifacts-panel]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-insp-add-tab]').click()
  await page.locator('[data-uaw-insp-add-item="side-question"]').click()
  await page.locator('[data-uaw-side-question-panel]').waitFor({ timeout: 5_000 })
  assert.equal(await page.locator('.uaw-insp-tab').count(), 5, 'All 5 inspector tabs should be visible after adding optional pages')
  await page.locator('[data-uaw-insp-tab-close="side-question"]').click()
  assert.equal(await page.locator('.uaw-insp-tab').count(), 4, 'Closing side-question tab should reduce visible tabs to 4')
  await page.locator('[data-uaw-inspector-toggle]').click()

  // 4. Launch a brand-new REAL Antigravity session from the centered DSH Hero (1-click Hero Coding Agent switcher)
  await page.locator('.uaw-new-btn').click()
  await page.locator('[data-uaw-hero-agent-switcher] [data-agent-option="antigravity"]').click()
  // Pick fast low-effort model using the unified Codex-style Model + Effort slider popover
  const modelEffortTrigger = page.locator('[data-uaw-select="model-effort"]')
  await modelEffortTrigger.waitFor({ timeout: 10_000 }).catch(() => {})
  if (await modelEffortTrigger.count()) {
    await modelEffortTrigger.click()
    const carbonOpt = page.locator('[data-option-value="gemini-4-carbon"]')
    if (await carbonOpt.count()) await carbonOpt.click()
    const lowOpt = page.locator('[data-effort-value="low"]')
    if (await lowOpt.count()) await lowOpt.click()
    if (await page.locator('[data-uaw-popover="model-effort"]').count()) {
      await page.keyboard.press('Escape')
    }
  }

  const promptBox = page.locator('.uaw-composer-input')
  await promptBox.fill(
    'Please respond with a short markdown demo containing:\n1. The mass-energy formula $E = mc^2$\n2. A code reference `code/dsh-workspace/agent-hub/hub.mjs:1`\n3. A fenced javascript code block with `const uaw = "ok"`',
  )
  await page.locator('[data-uaw-send]').click()

  // Wait for live streaming response to render KaTeX + code block + clickable file location
  await page.locator('.uaw-msg-assistant').first().waitFor({ timeout: 30_000 })
  await page.locator('.uaw-codeblock').first().waitFor({ timeout: 30_000 })
  await page.locator('.uaw-turn.is-completed').first().waitFor({ timeout: 35_000 })
  const codeLocBtn = page.locator('.uaw-code-loc', { hasText: 'hub.mjs' }).first()
  await codeLocBtn.waitFor({ timeout: 10_000 })
  console.log('Antigravity real streaming turn completed with Markdown + KaTeX + file:line chip!')

  // 5. Click the file:line chip -> opens Right Inspector File Preview scrolled to line 1!
  await codeLocBtn.click()
  await page.locator('.uaw-code-preview .uaw-code-line.is-hit').first().waitFor({ timeout: 10_000 })
  console.log('File preview opened and highlighted target line!')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-antigravity-live-and-preview.png') })

  // 6. Test Unified Settings Modal (General / Desktop / Runtimes / Capabilities / Bridge / Diagnostics + Workspace tab)
  await page.locator('[data-workspace-settings-trigger="agents"]').click()
  await page.locator('[data-uaw-settings-modal]').waitFor({ timeout: 5_000 })
  assert.equal(await page.locator('[data-uaw-settings-tab]').count(), 13, 'Settings modal should have 9 global tabs + 4 workspace tabs')
  await page.locator('[data-uaw-settings-tab="desktop"]').click()
  await page.locator('[data-uaw-settings-tab="shortcuts"]').click()
  await page.locator('[data-uaw-settings-tab="bridge"]').click()
  await page.locator('[data-uaw-settings-tab="diag"]').click()
  await page.locator('[data-uaw-settings-tab="ws-agents"]').click()
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-settings-modal]').waitFor({ state: 'hidden', timeout: 5_000 })
  console.log('Unified Settings Modal (including Desktop, Bridge & Workspace tabs) verified cleanly!')

  // 7. Test Cross-Agent Handoff Modal via left sidebar right-click menu (Antigravity -> Codex, review-before-send)
  await page.locator('.uaw-session-row.is-active').first().click({ button: 'right' })
  await page.locator('.uaw-ctx-menu [role="menuitem"]', { hasText: '迁移到其他 Agent' }).click()
  await page.locator('.uaw-modal', { hasText: '跨 Agent 迁移会话' }).waitFor({ timeout: 5_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-handoff-modal.png') })
  await page.locator('.uaw-modal button[type="submit"]').click()
  await page.locator('.uaw-handoff-banner').waitFor({ timeout: 15_000 })
  const handoffDraft = await page.locator('.uaw-composer-input').inputValue()
  assert.match(handoffDraft, /Cross-Agent Session Handoff/)
  console.log('Cross-agent handoff created Codex session with pre-filled context & lineage banner!')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '05-codex-handoff-result.png') })

  // 8. Test Remote Targets panel inside Unified Settings (opened from sidebar bottom-left Settings button)
  await page.locator('.uaw-side-footer [data-workspace-settings-trigger="agents"]').click()
  await page.locator('[data-uaw-settings-modal]').waitFor({ timeout: 5_000 })
  await page.locator('[data-uaw-settings-tab="ws-agents"]').click()
  await page.locator('[data-uaw-settings-modal]', { hasText: '远程服务器' }).waitFor({ timeout: 5_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '06-remote-targets-modal.png') })
  await page.keyboard.press('Escape')

  assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join('; ')}`)
  console.log('ALL UAW REAL-RUNTIME E2E BROWSER CHECKS PASSED!')
} finally {
  await browser.close()
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true })
  await rm(join(homedir(), '.gemini', testAppDir), { recursive: true, force: true }).catch(() => {})
}
