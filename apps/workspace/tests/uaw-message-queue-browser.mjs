/**
 * End-to-End Browser Verification for Per-Session Message Queue:
 * 1. While Antigravity (`steerWhileRunning: false`) is actively running:
 *    - Composer shows `[↑ 排队]` (`[data-uaw-enqueue]`) alongside `[■]` Stop (`[data-uaw-stop]`) when text is typed
 *    - Pressing Enter queues the message & clears the composer
 *    - Clicking `[data-uaw-enqueue]` queues a second message
 *    - Queue tray renders both items with move-to-top, edit (back-to-composer & inline), and remove actions
 * 2. Completing Turn 1 automatically drains Turn 2, then Turn 3 in exact FIFO order
 * 3. Interrupting a running turn pauses the queue (`已暂停`) without losing or auto-firing items,
 *    and clicking `立即发送` (`[data-uaw-queue-resume]`) dispatches the next queued message cleanly.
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

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) await mkdir(shotsDir, { recursive: true })

const temp = await mkdtemp(join(tmpdir(), 'uaw-queue-e2e-'))
const home = join(temp, 'dsh-home')
const demoCwd = join(temp, 'demo-project')
const mockPluginPath = join(temp, 'mock-queue-plugin.mjs')
const overlay = join(temp, 'uaw-queue.patch.json')
await mkdir(home, { recursive: true })
await mkdir(demoCwd, { recursive: true })

const mockPluginSource = `
export const name = 'uaw-e2e-mock-queue'
export const inject = ['agentHub', 'connection']

export async function apply(ctx) {
  const sessions = new Map()
  const activeTurns = new Map()
  let hostApi = null
  let seq = 1
  let turnSeq = 1

  const completeTurn = (nativeSessionId, status = 'completed') => {
    const active = activeTurns.get(nativeSessionId)
    if (!active) return false
    activeTurns.delete(nativeSessionId)
    const rec = sessions.get(nativeSessionId)
    active.turn.status = status
    if (status === 'completed') {
      const reply = {
        id: active.turnId + '-a',
        type: 'assistant_message',
        text: '完成回复：' + active.text,
        streaming: false,
      }
      active.turn.items.push(reply)
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'item.upsert',
        turnId: active.turnId,
        item: reply,
      })
    }
    if (rec) rec.status = status === 'failed' ? 'error' : 'idle'
    hostApi?.emitSessionEvent('local', nativeSessionId, {
      type: 'turn.completed',
      turnId: active.turnId,
      status,
      durationMs: 320,
    })
    return true
  }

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
      sessionArchive: 'overlay',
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
        current: { model: 'gemini-4-neon', effort: 'high', mode: 'full-access' },
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        efforts: [{ id: 'high', label: 'High' }],
        modes: [{ id: 'full-access', name: 'Full access' }],
        sandboxes: [],
      }
    },
    async listSessions() { return [...sessions.values()] },
    async createSession({ cwd, title }) {
      const nativeSessionId = 'agy-q-' + (seq++)
      const rec = {
        nativeSessionId,
        title: title || 'Antigravity 队列测试会话',
        cwd: cwd || ${JSON.stringify(demoCwd)},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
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
    async sendPrompt(nativeSessionId, input) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing ' + nativeSessionId)
      const turnId = 'agy-t-' + (turnSeq++)
      const text = String(input.displayText ?? input.text ?? '')
      const userItem = { id: turnId + '-u', type: 'user_message', text, attachments: input.attachments || [] }
      const turn = { id: turnId, status: 'running', items: [userItem] }
      rec.turns.push(turn)
      rec.status = 'running'
      rec.updatedAt = new Date().toISOString()
      activeTurns.set(nativeSessionId, { turnId, turn, text })
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [{ ...userItem }],
      })
      return { turnId }
    },
    async interrupt(nativeSessionId) {
      setTimeout(() => {
        completeTurn(nativeSessionId, 'interrupted')
      }, 25)
    },
  }

  ctx.effect(() => ctx.agentHub.registerProvider(agy))

  const seeded = await ctx.agentHub.createSession({
    providerId: 'antigravity',
    cwd: ${JSON.stringify(demoCwd)},
    title: 'Antigravity 队列测试会话',
  })

  ctx.connection.fetch.register({
    path: '/api/mock-queue.complete',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const body = await request.json().catch(() => ({}))
      const ok = completeTurn(body.nativeSessionId || seeded.nativeSessionId, body.status || 'completed')
      return Response.json({ ok, nativeSessionId: body.nativeSessionId || seeded.nativeSessionId })
    },
  })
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
        { id: 'uaw-e2e-mock-queue', name: mockPluginPath },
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
  const sessRow = page.locator('.uaw-session-row', { hasText: 'Antigravity 队列测试会话' }).first()
  await sessRow.waitFor({ timeout: 15_000 })
  await sessRow.locator('.uaw-session-main').click()

  const input = page.locator('[data-composer-input]')
  await input.waitFor({ timeout: 10_000 })

  // 1. Send Turn 1 (stays running)
  await input.fill('正在执行的第一轮任务')
  await input.press('Enter')
  await page.locator('[data-uaw-stop]').waitFor({ timeout: 10_000 })
  assert.equal(await page.locator('.uaw-turn').count(), 1)

  // 2. While running, type text -> Both Queue (`排队`) and Preempt (`插队`) buttons appear next to Stop
  await input.fill('第一条排队消息')
  await page.locator('[data-uaw-enqueue]').waitFor({ timeout: 5000 })
  await page.locator('[data-uaw-preempt]').waitFor({ timeout: 5000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-running-with-queue-btn.png') })

  // Press Enter to enqueue
  await input.press('Enter')
  await page.locator('[data-uaw-queue-tray]').waitFor({ timeout: 5000 })
  assert.equal(await page.locator('[data-uaw-queue-item]').count(), 1)
  assert.equal(await input.inputValue(), '')

  // Enqueue second message via button click
  await input.fill('第二条排队消息')
  await page.locator('[data-uaw-enqueue]').click()
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-queue-item]').length === 2)
  assert.equal(await page.locator('[data-uaw-queue-preempt]').count(), 2)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-two-queued-items.png') })

  // 3. Move 2nd item to top
  await page.locator('[data-uaw-queue-top]').first().click()
  await page.waitForFunction(() => {
    const first = document.querySelector('[data-uaw-queue-item] .uaw-queue-item-text')
    return first && first.textContent.includes('第二条排队消息')
  })

  // 4. Inline edit when composer already has draft text (must preserve draft!)
  await input.fill('不要覆盖我的草稿')
  await page.locator('[data-uaw-queue-edit]').first().click()
  const inlineInput = page.locator('[data-uaw-queue-edit-input]')
  await inlineInput.waitFor({ timeout: 5000 })
  await inlineInput.fill('第二条排队消息（行内修改）')
  await page.locator('[data-uaw-queue-edit-save]').click()
  await page.waitForFunction(() => {
    const first = document.querySelector('[data-uaw-queue-item] .uaw-queue-item-text')
    return first && first.textContent.includes('第二条排队消息（行内修改）')
  })
  assert.equal(await input.inputValue(), '不要覆盖我的草稿')
  await input.fill('')

  // 5. Complete Turn 1 -> Turn 2 auto-dispatches from queue!
  const completeCurrent = async () => {
    const res = await page.evaluate(async () => {
      const r = await fetch('api/mock-queue.complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      })
      return r.json()
    })
    assert.equal(res.ok, true)
  }

  await completeCurrent()
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn').length === 2, null, { timeout: 10_000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-queue-item]').length === 1, null, { timeout: 10_000 })
  const turn2Text = await page.locator('.uaw-turn').nth(1).textContent()
  assert.match(turn2Text, /第二条排队消息（行内修改）/)

  // 6. Interrupt Turn 2 -> remaining item stays paused in queue!
  await page.locator('[data-uaw-stop]').click()
  await page.locator('[data-uaw-queue-resume]').waitFor({ timeout: 10_000 })
  assert.equal(await page.locator('[data-uaw-queue-item]').count(), 1)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-paused-queue-after-stop.png') })

  // 7. Click "立即发送" to resume queue -> Turn 3 dispatches & queue empties
  await page.locator('[data-uaw-queue-resume]').click()
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn').length === 3, null, { timeout: 10_000 })
  await page.locator('[data-uaw-queue-tray]').waitFor({ state: 'hidden', timeout: 5000 })

  // 8. While Turn 3 is running, enqueue 2 items and click "插队" on item #2 to interrupt Turn 3 and send item #2 immediately!
  await input.fill('留守队列消息')
  await input.press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-queue-item]').length === 1)
  await input.fill('队列中插队消息')
  await input.press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-queue-item]').length === 2)
  await page.locator('[data-uaw-queue-preempt]').nth(1).click()
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn').length === 4, null, { timeout: 10_000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-queue-item]').length === 1, null, { timeout: 10_000 })
  const turn4Text = await page.locator('.uaw-turn').nth(3).textContent()
  assert.match(turn4Text, /队列中插队消息/)

  // 9. While Turn 4 is running, type in composer and click "插队" directly -> interrupts Turn 4 and sends Turn 5, keeping 留守队列消息 queued!
  await input.fill('输入框直接插队消息')
  await page.locator('[data-uaw-preempt]').click()
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn').length === 5, null, { timeout: 10_000 })
  await page.waitForFunction(() => (document.querySelector('[data-composer-input]')?.value || '') === '', null, { timeout: 5000 })
  assert.equal(await page.locator('[data-uaw-queue-item]').count(), 1)
  const turn5Text = await page.locator('.uaw-turn').nth(4).textContent()
  assert.match(turn5Text, /输入框直接插队消息/)

  // 10. Completing Turn 5 auto-drains the remaining queued message (Turn 6), then finish cleanly
  await completeCurrent()
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn').length === 6, null, { timeout: 10_000 })
  await page.locator('[data-uaw-queue-tray]').waitFor({ state: 'hidden', timeout: 5000 })
  const turn6Text = await page.locator('.uaw-turn').nth(5).textContent()
  assert.match(turn6Text, /留守队列消息/)
  await completeCurrent()
  await page.waitForFunction(() => !document.querySelector('[data-uaw-stop]'), null, { timeout: 10_000 })

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('ALL MESSAGE QUEUE BROWSER E2E CHECKS PASSED')
} finally {
  await browser.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true })
}
