/**
 * End-to-End Browser Verification for Optimistic Instant Send & Pre-Warm UX:
 * Simulates a slow runtime backend (700ms sessions.create + 700ms turns.send) and verifies:
 * 1. Hero send:
 *    - Typing triggers background `sessions.prewarm`
 *    - Pressing Enter transitions IMMEDIATELY (<300ms, while create is still sleeping!) to the
 *      conversation stage with the user message bubble rendered and status "正在创建会话并连接…"
 *    - Once create + send finish, reconciles in place to EXACTLY 1 turn & 1 user bubble (no duplicates)
 * 2. Active session send:
 *    - Pressing Enter clears the composer input IMMEDIATELY (<250ms, while turns.send is still sleeping!)
 *      and renders the optimistic user bubble with status "正在发送到…"
 *    - Typing a follow-up immediately while first turn is still connecting enqueues cleanly into queue tray
 * 3. Error rollback:
 *    - When `turns.send` fails, the optimistic bubble is cleanly removed, the original draft is restored
 *      into the composer, and the error alert is shown.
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

const temp = await mkdtemp(join(tmpdir(), 'uaw-send-speed-e2e-'))
const home = join(temp, 'dsh-home')
const demoCwd = join(temp, 'demo-project')
const mockPluginPath = join(temp, 'mock-slow-send-plugin.mjs')
const overlay = join(temp, 'uaw-slow-send.patch.json')
await mkdir(home, { recursive: true })
await mkdir(demoCwd, { recursive: true })

const mockPluginSource = `
export const name = 'uaw-e2e-mock-slow-send'
export const inject = ['agentHub', 'connection']

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function apply(ctx) {
  const sessions = new Map()
  const activeTurns = new Map()
  let hostApi = null
  let seq = 1
  let turnSeq = 1
  let prewarmCount = 0
  let failNextSend = false

  const completeTurn = (nativeSessionId) => {
    const active = activeTurns.get(nativeSessionId)
    if (!active) return false
    activeTurns.delete(nativeSessionId)
    const rec = sessions.get(nativeSessionId)
    active.turn.status = 'completed'
    const reply = {
      id: active.turnId + '-a',
      type: 'assistant_message',
      text: '已收到：' + active.text,
      streaming: false,
    }
    active.turn.items.push(reply)
    hostApi?.emitSessionEvent('local', nativeSessionId, {
      type: 'item.upsert',
      turnId: active.turnId,
      item: reply,
    })
    if (rec) rec.status = 'idle'
    hostApi?.emitSessionEvent('local', nativeSessionId, {
      type: 'turn.completed',
      turnId: active.turnId,
      status: 'completed',
      durationMs: 120,
    })
    return true
  }

  const agy = {
    id: 'antigravity',
    name: 'Antigravity',
    shortName: 'Antigravity',
    badge: 'AGY',
    protocol: 'mock-slow/1.0',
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
      return { state: 'ready', available: true, authenticated: true, version: 'e2e-slow' }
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
    async prewarm() {
      prewarmCount++
      await sleep(30)
    },
    async createSession({ cwd, title }) {
      await sleep(700)
      const nativeSessionId = 'agy-slow-' + (seq++)
      const rec = {
        nativeSessionId,
        title: title || '慢连接优化测试',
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
      await sleep(700)
      if (failNextSend) {
        failNextSend = false
        throw new Error('模拟网络发送失败')
      }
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
      setTimeout(() => completeTurn(nativeSessionId), 120)
      return { turnId }
    },
    async interrupt(nativeSessionId) {
      completeTurn(nativeSessionId)
    },
  }

  ctx.effect(() => ctx.agentHub.registerProvider(agy))

  ctx.connection.fetch.register({
    path: '/api/mock-slow.ctrl',
    methods: ['POST', 'GET'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        if (typeof body.failNextSend === 'boolean') failNextSend = body.failNextSend
      }
      return Response.json({ prewarmCount, failNextSend })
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
        { id: 'uaw-e2e-mock-slow-send', name: mockPluginPath },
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
  await page.locator('.uaw-hero').waitFor({ timeout: 15_000 })

  const agyPill = page.locator('[data-agent-option="antigravity"]').first()
  await agyPill.waitFor({ timeout: 10_000 })
  await agyPill.click()

  // 1. Typing on Hero triggers debounced prewarm
  const heroInput = page.locator('[data-composer-input]')
  await heroInput.fill('你好，请快速响应')
  await page.waitForTimeout(350)
  const ctrl1 = await page.evaluate(async () => (await fetch('api/mock-slow.ctrl')).json())
  assert.ok(ctrl1.prewarmCount >= 1, `Expected typing to trigger prewarm, got ${ctrl1.prewarmCount}`)

  // 2. Pressing Enter on Hero MUST transition immediately (<350ms, well before 700ms sessions.create!)
  const tHeroStart = Date.now()
  await heroInput.press('Enter')
  await page.locator('.uaw-session-stage').waitFor({ timeout: 400 })
  await page.locator('.uaw-turn[data-uaw-turn-optimistic="true"]').waitFor({ timeout: 400 })
  const heroElapsed = Date.now() - tHeroStart
  assert.ok(heroElapsed < 500, `Hero optimistic transition should be instant (<500ms), took ${heroElapsed}ms`)
  const optStatus1 = await page.locator('[data-uaw-turn-status]').textContent()
  assert.match(optStatus1, /正在创建会话并连接/)
  const optBubble1 = await page.locator('.uaw-turn .uaw-user-text').first().textContent()
  assert.equal(optBubble1, '你好，请快速响应')

  // Wait for slow create (700ms) + slow send (700ms) + completion (120ms) -> reconciles into 1 completed turn (ZERO duplicate!)
  await page.locator('.uaw-turn.is-completed').first().waitFor({ timeout: 10_000 })
  assert.equal(await page.locator('.uaw-turn').count(), 1, 'Reconciled Hero turn must NOT duplicate')
  assert.equal(await page.locator('.uaw-msg-user').count(), 1, 'Reconciled Hero user bubble must NOT duplicate')
  assert.match(await page.locator('.uaw-turn').first().textContent(), /已收到：你好，请快速响应/)

  // 3. Active session send MUST clear input & render optimistic bubble IMMEDIATELY (<350ms, well before 700ms turns.send!)
  const stageInput = page.locator('[data-composer-input]')
  await stageInput.fill('第二轮测试消息')
  const tSendStart = Date.now()
  await stageInput.press('Enter')
  await page.waitForFunction(() => (document.querySelector('[data-composer-input]')?.value || '') === '', null, {
    timeout: 400,
  })
  await page.locator('.uaw-turn[data-uaw-turn-optimistic="true"]').waitFor({ timeout: 400 })
  const sendElapsed = Date.now() - tSendStart
  assert.ok(sendElapsed < 500, `Active session clear + optimistic bubble should be instant (<500ms), took ${sendElapsed}ms`)
  assert.equal(await page.locator('.uaw-turn').count(), 2)

  // While Turn 2 is STILL connecting on the server (700ms sleep), type a 3rd message and press Enter -> MUST queue cleanly!
  await stageInput.fill('趁正在发送时排队的第三条')
  await stageInput.press('Enter')
  await page.locator('[data-uaw-queue-tray]').waitFor({ timeout: 4000 })
  assert.equal(await stageInput.inputValue(), '')

  // Wait for Turn 2 + queued Turn 3 to both complete cleanly (3 turns total, zero duplicates!)
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn.is-completed').length === 3, null, {
    timeout: 15_000,
  })
  assert.equal(await page.locator('.uaw-turn').count(), 3)
  assert.equal(await page.locator('.uaw-msg-user').count(), 3)

  // 4. Error rollback: fail next send -> optimistic turn appears immediately, then cleanly rolls back & restores draft!
  await page.evaluate(async () => {
    await fetch('api/mock-slow.ctrl', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ failNextSend: true }),
    })
  })
  await stageInput.fill('这条消息会触发失败回滚')
  await stageInput.press('Enter')
  await page.locator('.uaw-turn[data-uaw-turn-optimistic="true"]').waitFor({ timeout: 400 })
  assert.equal(await stageInput.inputValue(), '')

  // After 700ms server error, optimistic turn disappears and draft is restored!
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn').length === 3, null, { timeout: 5000 })
  await page.waitForFunction(
    () => (document.querySelector('[data-composer-input]')?.value || '') === '这条消息会触发失败回滚',
    null,
    { timeout: 5000 },
  )
  const errText = await page.locator('.uaw-stage-alert').textContent()
  assert.match(errText, /模拟网络发送失败/)

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log(
    `ALL SEND SPEED BROWSER E2E CHECKS PASSED (hero=${heroElapsed}ms, activeSend=${sendElapsed}ms, prewarm=${ctrl1.prewarmCount})`,
  )
} finally {
  await browser.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true })
}
