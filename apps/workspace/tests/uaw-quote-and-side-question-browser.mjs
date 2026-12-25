/**
 * End-to-End Browser Verification for Quote (`⌘L`), Side Question (`⌘E`),
 * and Antigravity Native Quote Rendering:
 * 1. Pre-seeded Antigravity session with a native `@[Quote]` turn renders
 *    `.uaw-user-quote` inside the user bubble alongside the clean user text.
 * 2. Selecting text inside an assistant message displays the floating pill
 *    `[data-uaw-selection-toolbar]` with `Quote` and `Side Question` actions.
 * 3. Clicking `Quote` attaches a quote card `[data-uaw-composer-quote]` in the
 *    composer, focuses the input, and sending produces a new turn whose user
 *    bubble displays the quoted excerpt cleanly.
 * 4. Selecting text and clicking `Side Question` (or pressing `⌘E`/`Ctrl+E`)
 *    opens `[data-uaw-side-question-panel]`, answers the side question without
 *    adding turns to the main timeline, and supports `引用到主对话` & `Esc`.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { library } from './library-root.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const worktreeRoot = fileURLToPath(new URL('../../..', import.meta.url))

function resolveDshDir() {
  if (process.env.SILING_DSH_CHECKOUT) return process.env.SILING_DSH_CHECKOUT
  const direct = join(library, 'code', 'deepseek-harness')
  if (existsSync(join(direct, 'apps/web/package.json'))) return direct
  const vendor = join(worktreeRoot, 'vendor', 'deepseek-harness')
  if (existsSync(join(vendor, 'apps/web/package.json'))) return vendor
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: worktreeRoot,
    encoding: 'utf8',
  }).trim()
  return join(dirname(common), 'code', 'deepseek-harness')
}

const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const temp = await mkdtemp(join(tmpdir(), 'uaw-quote-sq-e2e-'))
const home = join(temp, 'dsh-home')
const demoCwd = join(temp, 'demo-project')
const mockPluginPath = join(temp, 'mock-quote-plugin.mjs')
const overlay = join(temp, 'uaw-quote.patch.json')
await mkdir(home, { recursive: true })
await mkdir(demoCwd, { recursive: true })

const mockPluginSource = `
export const name = 'uaw-e2e-mock-quote'
export const inject = ['agentHub']

export async function apply(ctx) {
  const sessions = new Map()
  let hostApi = null
  let seq = 1
  let turnSeq = 1

  const agy = {
    id: 'antigravity',
    name: 'Antigravity',
    shortName: 'Antigravity',
    badge: 'AGY',
    protocol: 'mock-e2e/1.0',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionRename: 'native',
      sessionArchive: 'native',
      streaming: true,
      interrupt: true,
      steerWhileRunning: false,
      modelSelection: true,
    },
    init(api) { hostApi = api },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true, version: 'e2e-1.0' }
    },
    async getConfig() {
      return {
        source: 'mock',
        current: { model: 'gemini-4-neon', effort: 'high', mode: 'default' },
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        efforts: [{ id: 'high', label: 'High' }],
        modes: [{ id: 'default', name: 'Default' }],
        sandboxes: [],
      }
    },
    async listSessions() { return [...sessions.values()] },
    async createSession({ cwd, title }) {
      const nativeSessionId = 'agy-quote-' + (seq++)
      const rec = {
        nativeSessionId,
        title: title || 'Antigravity Quote 测试会话',
        cwd: cwd || ${JSON.stringify(demoCwd)},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        archivedNative: false,
        turns: [],
        config: await this.getConfig(),
      }
      sessions.set(nativeSessionId, rec)
      return rec
    },
    async loadSession(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing ' + nativeSessionId)
      return { ...rec, turns: rec.turns.map((t) => ({ ...t, items: t.items.map((i) => ({ ...i })) })) }
    },
    async archiveSession(nativeSessionId, archived = true) {
      const rec = sessions.get(nativeSessionId)
      if (rec) rec.archivedNative = Boolean(archived)
    },
    async sendPrompt(nativeSessionId, input) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing ' + nativeSessionId)
      const turnId = 'agy-t-' + (turnSeq++)
      const text = String(input.displayText ?? input.text ?? '')
      const userItem = {
        id: turnId + '-u',
        type: 'user_message',
        text,
        ...(Array.isArray(input.quotes) && input.quotes.length > 0 ? { quotes: input.quotes } : {}),
        attachments: input.attachments || [],
      }
      const turn = { id: turnId, status: 'running', items: [userItem] }
      rec.turns.push(turn)
      rec.status = 'running'
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [{ ...userItem }],
      })

      const isSide = String(input.text || '').includes('<quoted_selection>')
      const replyText = isSide
        ? '这是侧边追问的简明解释：无需污染主对话即可理解该片段。'
        : '收到你的引用追问：这段机制通过本地快速解析与统一 Quote 卡片完成兼容。'
      setTimeout(() => {
        const replyItem = { id: turnId + '-a', type: 'assistant_message', text: replyText, streaming: false }
        turn.items.push(replyItem)
        turn.status = 'completed'
        rec.status = 'idle'
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'item.delta',
          turnId,
          itemId: replyItem.id,
          itemType: 'assistant_message',
          field: 'text',
          delta: replyText,
        })
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'item.upsert',
          turnId,
          item: replyItem,
        })
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'turn.completed',
          turnId,
          status: 'completed',
          durationMs: 120,
        })
      }, 30)

      return { turnId }
    },
  }

  ctx.effect(() => ctx.agentHub.registerProvider(agy))

  const seeded = await ctx.agentHub.createSession({
    providerId: 'antigravity',
    cwd: ${JSON.stringify(demoCwd)},
    title: 'Antigravity Quote 测试会话',
  })
  const rec = sessions.get(seeded.nativeSessionId)
  rec.turns = [
    {
      id: 'seed-turn-1',
      status: 'completed',
      items: [
        {
          id: 'seed-u-1',
          type: 'user_message',
          text: '说人话',
          quotes: [
            {
              label: 'Quote',
              text: 'Newton articulation batches require homogeneous named body/joint topology, native DOF order and drive modes.',
              source: 'antigravity',
            },
          ],
        },
        {
          id: 'seed-a-1',
          type: 'assistant_message',
          text: '简单说就是：同一个批次里的所有仿真槽位必须有完全一致的关节拓扑结构，否则重置阶段会直接报错。',
          streaming: false,
        },
      ],
    },
  ]
}
`

await writeFile(mockPluginPath, mockPluginSource, 'utf8')
await writeFile(
  overlay,
  JSON.stringify([
    { id: 'ui-settings-models', config: { credentialOnboarding: false } },
    {
      insert: [
        { id: 'siling-paper-index', name: join(pluginDir, 'paper-index/index.mjs'), config: { root: library } },
        { id: 'siling-workspace', name: join(pluginDir, 'workspace/index.mjs') },
        { id: 'unified-agent-hub', name: join(pluginDir, 'agent-hub/index.mjs'), config: { defaultCwd: demoCwd } },
        { id: 'uaw-e2e-mock-quote', name: mockPluginPath },
      ],
    },
  ]),
)

const dshProc = spawn(
  process.execPath,
  ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--patch', overlay, '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
  { cwd: dshDir, env: { ...process.env, DSH_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
)

let logs = ''
const url = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`DSH startup timed out.\n${logs}`)), 30_000)
  const onData = (chunk) => {
    logs += chunk.toString('utf8')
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
    reject(new Error(`DSH exited early (${code}).\n${logs}`))
  })
})

const browser = await chromium.launch(
  process.platform === 'darwin' ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] } : { headless: true },
)
const pageErrors = []
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.on('pageerror', (err) => pageErrors.push(err.message))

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

  const projRow = page.locator('.uaw-project-row').first()
  await projRow.waitFor({ timeout: 15_000 })
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click()
  }
  const sessRow = page.locator('.uaw-session-row', { hasText: 'Antigravity Quote 测试会话' }).first()
  await sessRow.waitFor({ timeout: 15_000 })
  await sessRow.locator('.uaw-session-main').click()

  // 1. Verify Antigravity native quote renders inside user bubble
  const nativeQuote = page.locator('[data-uaw-user-quote]').first()
  await nativeQuote.waitFor({ timeout: 10_000 })
  assert.ok((await nativeQuote.textContent()).includes('Newton articulation batches'))
  assert.equal((await page.locator('.uaw-user-text').first().textContent()).trim(), '说人话')

  // Helper to select text inside the assistant message
  const selectAssistantText = async () => {
    await page.evaluate(() => {
      const p = document.querySelector('.uaw-msg-assistant .uaw-md p')
      if (!p || !p.firstChild) throw new Error('Missing assistant paragraph')
      const range = document.createRange()
      range.setStart(p.firstChild, 0)
      range.setEnd(p.firstChild, Math.min(22, p.firstChild.textContent.length))
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      document.dispatchEvent(new Event('selectionchange'))
    })
  }

  // 2. Select text -> floating toolbar pops up with Quote & Side Question
  await selectAssistantText()
  const toolbar = page.locator('[data-uaw-selection-toolbar]')
  await toolbar.waitFor({ timeout: 5000 })
  assert.ok(await toolbar.locator('[data-uaw-sel-action="quote"]').isVisible())
  assert.ok(await toolbar.locator('[data-uaw-sel-action="side-question"]').isVisible())

  // 3. Click Quote -> quote chip added to composer, send -> new turn displays quote cleanly
  await toolbar.locator('[data-uaw-sel-action="quote"]').click()
  const composerQuote = page.locator('[data-uaw-composer-quote]').first()
  await composerQuote.waitFor({ timeout: 5000 })
  assert.ok((await composerQuote.textContent()).includes('同一个批次里的所有仿真槽位'))

  const composerInput = page.locator('[data-composer-input]')
  await composerInput.fill('怎么绕过这个限制？')
  await composerInput.press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn').length === 2, { timeout: 8000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-user-quote]').length === 2, { timeout: 8000 })

  // 4. Select text -> Click Side Question -> Right Inspector opens on the `追问` tab (docked, not floating),
  //    answers without polluting main turns, and preserves thread when switching inspector tabs
  await selectAssistantText()
  await toolbar.waitFor({ timeout: 5000 })
  await toolbar.locator('[data-uaw-sel-action="side-question"]').click()

  const inspector = page.locator('[data-uaw-inspector]')
  await inspector.waitFor({ timeout: 5000 })
  const sqTab = inspector.locator('[data-uaw-insp-tab="side-question"]')
  assert.equal(await sqTab.getAttribute('aria-selected'), 'true')
  const tabMetrics = await inspector.evaluate((el) => {
    const seg = el.querySelector('.uaw-insp-seg')
    const tabs = [...el.querySelectorAll('.uaw-insp-tab')].map((btn) => ({
      id: btn.getAttribute('data-uaw-insp-tab'),
      width: Math.round(btn.getBoundingClientRect().width),
      overflow: btn.scrollWidth > btn.clientWidth + 1,
    }))
    return {
      segOverflow: seg ? seg.scrollWidth > seg.clientWidth + 1 : true,
      tabCount: tabs.length,
      tabs,
    }
  })
  assert.equal(tabMetrics.tabCount, 5, 'Right Inspector should display 5 tabs including side-question')
  assert.equal(tabMetrics.segOverflow, false, `5-tab segmented bar should fit without overflow: ${JSON.stringify(tabMetrics)}`)
  assert.ok(tabMetrics.tabs.every((t) => !t.overflow), `No inspector tab text should clip: ${JSON.stringify(tabMetrics)}`)

  const sqPanel = inspector.locator('[data-uaw-side-question-panel]')
  await sqPanel.waitFor({ timeout: 5000 })
  const sqStyle = await sqPanel.evaluate((el) => {
    const cs = getComputedStyle(el)
    return {
      isDocked: el.classList.contains('is-docked'),
      position: cs.position,
      insideInspector: Boolean(el.closest('[data-uaw-inspector]')),
    }
  })
  assert.equal(sqStyle.isDocked, true, 'Side Question panel should use docked inspector styling')
  assert.equal(sqStyle.position, 'static', 'Side Question panel should not be a floating overlay')
  assert.equal(sqStyle.insideInspector, true, 'Side Question panel should render inside Right Inspector')
  assert.ok((await sqPanel.locator('[data-uaw-sq-quote]').textContent()).includes('同一个批次里的所有仿真槽位'))

  await sqPanel.locator('[data-uaw-sq-input]').fill('举个具体例子')
  await sqPanel.locator('[data-uaw-sq-send]').click()
  await page.waitForFunction(
    () => {
      const panel = document.querySelector('[data-uaw-inspector] [data-uaw-side-question-panel]')
      return panel && panel.textContent.includes('这是侧边追问的简明解释')
    },
    { timeout: 10_000 },
  )

  // Verify switching to another inspector tab and back preserves the Side Question thread
  await inspector.locator('[data-uaw-insp-tab="files"]').click()
  await sqPanel.waitFor({ state: 'hidden', timeout: 5000 })
  await sqTab.click()
  await sqPanel.waitFor({ state: 'visible', timeout: 5000 })
  assert.ok((await sqPanel.textContent()).includes('这是侧边追问的简明解释'))

  // Verify main timeline still has ONLY 2 turns (zero pollution!)
  assert.equal(await page.locator('.uaw-turn').count(), 2)

  // Close with Esc (since inspector was originally closed before Side Question, Esc collapses it)
  await page.keyboard.press('Escape')
  await sqPanel.waitFor({ state: 'hidden', timeout: 5000 })

  // 5. Verify keyboard shortcut (Cmd+E on macOS, Ctrl+E elsewhere) opens docked Side Question
  //    When inspector is already open on `files`, Esc returns cleanly to `files` instead of closing inspector
  await page.locator('[data-uaw-inspector-toggle]').click()
  await inspector.waitFor({ timeout: 5000 })
  await inspector.locator('[data-uaw-insp-tab="files"]').click()
  await selectAssistantText()
  await toolbar.waitFor({ timeout: 5000 })
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+e' : 'Control+e')
  await sqPanel.waitFor({ state: 'visible', timeout: 5000 })
  assert.equal(await sqTab.getAttribute('aria-selected'), 'true')
  await page.keyboard.press('Escape')
  await sqPanel.waitFor({ state: 'hidden', timeout: 5000 })
  assert.equal(await inspector.isVisible(), true, 'Inspector should remain open on previous tab after Esc')
  assert.equal(await inspector.locator('[data-uaw-insp-tab="files"]').getAttribute('aria-selected'), 'true')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('ALL QUOTE & SIDE QUESTION BROWSER E2E CHECKS PASSED!')
} finally {
  await browser.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }).catch(() => {})
}
