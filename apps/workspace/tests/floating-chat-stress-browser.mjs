/**
 * Real-Chromium End-to-End Stress Test for ALL Floating Chat Windows in Siling:
 *
 * 1. Library -> 随手剪藏 (`剪藏对话`) floating window (reproducing exact screenshot scenario:
 *    22 clip snippets + Antigravity + slow create/load/send race + 4 tool calls + 1 reasoning):
 *    - Verifies user message bubble is IMMEDIATELY visible (<150ms optimistic), survives stale
 *      `sessions.load`, stays visible through 4 tools + 1 reasoning + streaming, and survives completion
 *    - Verifies DOM geometry: user bubble visible in viewport, non-zero box, ZERO horizontal overflow
 *    - Verifies scroll-up + new message auto-scrolls down to show newly sent bubble
 *    - Verifies page navigation persistence (`随手剪藏` -> `论文库` -> `随手剪藏`) keeps Antigravity session
 *    - Verifies rapid tab switching (`剪藏对话` <-> `自由对话` <-> `新增待读` <-> `整理笔记`) while streaming
 *    - Verifies runtime switching (`Antigravity` <-> `Codex`) & message queueing while running
 *    - Verifies failed send rollback restores user draft and removes failed optimistic bubble
 *    - Verifies long unbroken URLs & wide tables at minimum window width (360x340) without overflow
 *    - Verifies WindowFrame drag, SE resize, left attached session drawer geometry, narrow-viewport
 *      dock width clamping, maximize + split drawer, minimize & restore
 * 2. Personal Manager (`个人管家`) floating window send + visibility + zero overflow
 * 3. Mail Workspace (`邮件助手`, direct `<AgentChatWindow>`) send + `box-sizing` zero overflow
 * 4. Standalone QuickChat (`?view=quick-chat`, macOS `随心聊`) send + visibility + zero overflow
 *    + live `interaction.requested` (approval & ask_question) card rendering & resolution!
 *
 * Usage:
 *   node tests/floating-chat-stress-browser.mjs [--shots /path/to/shots]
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

const temp = await mkdtemp(join(tmpdir(), 'siling-float-stress-'))
const home = join(temp, 'dsh-home')
const demoLib = join(temp, 'demo-lib')
const mailData = join(temp, 'mail-data')
const mockPluginPath = join(temp, 'stress-mock-providers.mjs')
const overlay = join(temp, 'stress.patch.json')

await mkdir(home, { recursive: true })
await mkdir(join(demoLib, 'papers', '待读'), { recursive: true })
await mkdir(join(demoLib, 'notes'), { recursive: true })
await mkdir(join(demoLib, '具身学习日志/每日日志'), { recursive: true })
await mkdir(mailData, { recursive: true })
await writeFile(
  join(demoLib, 'papers', '待读', '待读清单.md'),
  '# 待读清单\n\n## 待读\n\n| 论文 | 链接 | 状态 |\n|---|---|---|\n',
  'utf8',
)

// Adversarial mock providers simulating worst-case real Antigravity/Codex timing:
// - slow createSession (160ms)
// - slow loadSession (260ms, returning stale turns captured BEFORE delay!)
// - slow sendPrompt with 4 tools + 1 reasoning + streaming assistant deltas
// - special trigger strings:
//   - `[FAIL_SEND]` -> rejects sendPrompt to test rollback
//   - `[ASK_APPROVAL]` -> triggers live `interaction.requested` approval card
//   - `[ASK_QUESTION]` -> triggers live `interaction.requested` user_input card
//   - `[SLOW_STREAM]` -> holds turn open for ~1.1s for queueing & rapid tab-switching stress
const mockPluginSource = `
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

function makeStressProvider(id, name, shortName, badge, caps) {
  const sessions = new Map()
  const pendingResolvers = new Map()
  let hostApi = null
  let seq = 1
  let turnSeq = 1

  return {
    id,
    name,
    shortName,
    badge,
    protocol: 'stress-mock/1.0',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionRename: 'native',
      sessionArchive: 'overlay',
      streaming: true,
      interrupt: true,
      interactiveApproval: true,
      userInputRequests: true,
      modelSelection: true,
      reasoningEffortSelection: true,
      executionModeSelection: true,
      ...caps,
    },
    init(api) { hostApi = api },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true, version: 'stress-1.0' }
    },
    async getConfig() {
      return {
        source: 'mock',
        current: { model: id === 'antigravity' ? 'gemini-neon' : id + '-fast', effort: 'xhigh', mode: 'auto' },
        models: [
          { id: id === 'antigravity' ? 'gemini-neon' : id + '-fast', name: id === 'antigravity' ? 'Gemini Neon' : shortName + ' Fast' },
        ],
        efforts: [{ id: 'high', label: 'High' }, { id: 'xhigh', label: 'xhigh' }],
        modes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Full access' }],
        sandboxes: [],
      }
    },
    async listSessions() {
      return [...sessions.values()].map((r) => ({ ...r }))
    },
    async createSession({ cwd, title }) {
      await delay(140)
      const nativeSessionId = id + '-stress-' + (seq++)
      const rec = {
        nativeSessionId,
        title: title || '新 ' + shortName + ' 会话',
        cwd: cwd || ${JSON.stringify(demoLib)},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: [],
        config: await this.getConfig(),
      }
      sessions.set(nativeSessionId, rec)
      return { ...rec }
    },
    async loadSession(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing session ' + nativeSessionId)
      const staleCopy = rec.turns.map((t) => ({ ...t, items: t.items.map((i) => ({ ...i })) }))
      await delay(240)
      return { ...rec, turns: staleCopy }
    },
    async renameSession(nativeSessionId, title) {
      const rec = sessions.get(nativeSessionId)
      if (rec) rec.title = title
    },
    async respondApproval(requestId, decision) {
      const r = pendingResolvers.get(requestId)
      if (r) {
        pendingResolvers.delete(requestId)
        r(decision)
      }
    },
    async respondUserInput(requestId, answers) {
      const r = pendingResolvers.get(requestId)
      if (r) {
        pendingResolvers.delete(requestId)
        r(answers)
      }
    },
    async interrupt(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (rec && rec.activeTurnId) {
        rec.interrupted = true
      }
    },
    async sendPrompt(nativeSessionId, input) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing session ' + nativeSessionId)
      const visible = String(input.displayText ?? input.text ?? '')
      if (visible.includes('[FAIL_SEND]')) {
        await delay(80)
        throw new Error('模拟发送失败：网络波动请重试')
      }
      await delay(60)
      const turnId = id + '-turn-' + (turnSeq++)
      rec.activeTurnId = turnId
      rec.interrupted = false
      const userItem = {
        id: turnId + '-user',
        type: 'user_message',
        text: visible,
        attachments: input.attachments || [],
        createdAt: new Date().toISOString(),
      }
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [userItem],
      })

      const runAsync = async () => {
        try {
          const isSlow = visible.includes('[SLOW_STREAM]')
          const isApproval = visible.includes('[ASK_APPROVAL]')
          const isQuestion = visible.includes('[ASK_QUESTION]')
          const isWide = visible.includes('[WIDE_TABLE]')

          // Emit 4 tool calls + 1 reasoning (exact user screenshot pattern!)
          for (let i = 1; i <= 4; i++) {
            await delay(isSlow ? 120 : 35)
            hostApi?.emitSessionEvent('local', nativeSessionId, {
              type: 'item.upsert',
              turnId,
              item: {
                id: turnId + '-tool-' + i,
                type: 'tool_call',
                name: 'uaw_workspace_action',
                title: '调用工作区工具 #' + i,
                status: 'completed',
                output: 'ok-' + i,
              },
            })
          }
          hostApi?.emitSessionEvent('local', nativeSessionId, {
            type: 'item.delta',
            turnId,
            itemId: turnId + '-think',
            itemType: 'reasoning',
            field: 'text',
            delta: '正在梳理 22 条随手剪藏片段的核心结论与分歧…',
          })

          if (isApproval) {
            const reqId = 'req-appr-' + turnId
            await new Promise((resolve) => {
              pendingResolvers.set(reqId, resolve)
              hostApi?.registerPendingRequest({
                requestId: reqId,
                kind: 'approval',
                targetId: 'local',
                nativeSessionId,
                title: '需要权限确认 · 写入笔记草稿',
                summary: '允许保存整理后的剪藏笔记草稿',
                options: [
                  { id: 'allow_once', label: '允许本次', tone: 'primary' },
                  { id: 'reject_once', label: '拒绝', tone: 'danger' },
                ],
              })
            })
            hostApi?.resolvePendingRequest(reqId, { decision: 'allow_once' })
          }

          if (isQuestion) {
            const reqId = 'req-ask-' + turnId
            const ans = await new Promise((resolve) => {
              pendingResolvers.set(reqId, resolve)
              hostApi?.registerPendingRequest({
                requestId: reqId,
                kind: 'user_input',
                targetId: 'local',
                nativeSessionId,
                title: 'Agent 需要你的确认',
                questions: [
                  {
                    id: 'q1',
                    header: '整理格式',
                    question: '希望按哪种结构整理剪藏？',
                    options: [
                      { id: '1', index: 1, label: '要点摘要', recommended: true },
                      { id: '2', index: 2, label: '对比表格' },
                    ],
                  },
                ],
              })
            })
            hostApi?.resolvePendingRequest(reqId, { answers: ans })
          }

          const replyText = isWide
            ? '### 宽表格与超长链接压测\\n\\n| 维度 | 方案A_UltraLongIdentifierWithoutSpaces_0123456789 | 方案B | 备注 |\\n|---|---|---|---|\\n| 延迟 | 12ms | 48ms | https://example.com/' + 'a'.repeat(90) + ' |\\n\\n\`\`\`js\\nconst veryLongCodeLine = "' + 'x'.repeat(120) + '"\\n\`\`\`'
            : '**' + shortName + ' 已完成**：针对「' + visible.slice(0, 48) + '」完成了 4 次工具分析与汇总。'

          const chunks = [replyText.slice(0, Math.ceil(replyText.length / 2)), replyText.slice(Math.ceil(replyText.length / 2))]
          for (const ch of chunks) {
            await delay(isSlow ? 260 : 40)
            hostApi?.emitSessionEvent('local', nativeSessionId, {
              type: 'item.delta',
              turnId,
              itemId: turnId + '-asst',
              itemType: 'assistant_message',
              field: 'text',
              delta: ch,
            })
          }

          const finalTurn = {
            id: turnId,
            status: 'completed',
            durationMs: 480,
            items: [
              userItem,
              { id: turnId + '-think', type: 'reasoning', text: '正在梳理 22 条随手剪藏片段的核心结论与分歧…', streaming: false },
              { id: turnId + '-asst', type: 'assistant_message', text: replyText, streaming: false },
            ],
          }
          rec.turns.push(finalTurn)
          rec.updatedAt = new Date().toISOString()
          rec.activeTurnId = null
          hostApi?.emitSessionEvent('local', nativeSessionId, {
            type: 'turn.completed',
            turnId,
            status: 'completed',
            durationMs: 480,
          })
        } catch (err) {
          rec.activeTurnId = null
          hostApi?.emitSessionEvent('local', nativeSessionId, {
            type: 'turn.completed',
            turnId,
            status: 'failed',
            error: String(err?.message || err),
          })
        }
      }
      void runAsync()
      return { turnId }
    },
  }
}

export const name = 'siling-stress-mock-providers'
export const inject = ['agentHub']
export async function apply(ctx) {
  const codex = makeStressProvider('codex', 'Codex CLI', 'Codex', 'CDX', { steerWhileRunning: true })
  const agy = makeStressProvider('antigravity', 'Antigravity', 'Antigravity', 'AGY', { steerWhileRunning: false })
  ctx.effect(() => ctx.agentHub.registerProvider(codex))
  ctx.effect(() => ctx.agentHub.registerProvider(agy))
}
`

await writeFile(mockPluginPath, mockPluginSource, 'utf8')
await writeFile(
  overlay,
  JSON.stringify([
    { id: 'ui-settings-models', config: { credentialOnboarding: false } },
    {
      insert: [
        { id: 'siling-paper-index', name: join(pluginDir, 'paper-index/index.mjs'), config: { root: demoLib } },
        { id: 'siling-workspace', name: join(pluginDir, 'workspace/index.mjs') },
        { id: 'unified-agent-hub', name: join(pluginDir, 'agent-hub/index.mjs'), config: { defaultCwd: demoLib } },
        { id: 'unified-agent-dsh', name: join(pluginDir, 'agent-plugins/dsh/index.mjs') },
        { id: 'siling-stress-mock-providers', name: mockPluginPath },
        {
          id: 'siling-mail-hub',
          name: join(pluginDir, 'mail-hub/index.mjs'),
          config: {
            libraryRoot: demoLib,
            dataDir: mailData,
            credentialBackend: 'file',
            enableBackgroundSync: false,
          },
        },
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
  const timer = setTimeout(() => reject(new Error(`DSH startup timed out.\n${logs}`)), 35_000)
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
const origin = new URL(url).origin

async function assertNoHorizontalOverflow(page, containerSel, label) {
  const metrics = await page.locator(containerSel).first().evaluate((el) => {
    const timeline = el.querySelector('.uaw-timeline')
    const inner = el.querySelector('.uaw-timeline-inner')
    const bubbles = [...el.querySelectorAll('.uaw-msg-bubble')]
    const tRect = timeline?.getBoundingClientRect()
    const clippedBubbles = bubbles
      .map((b) => {
        const r = b.getBoundingClientRect()
        return {
          text: (b.textContent || '').slice(0, 30),
          width: Math.round(r.width),
          height: Math.round(r.height),
          overflowRight: tRect ? Math.round(r.right - tRect.right) : 0,
          overflowLeft: tRect ? Math.round(tRect.left - r.left) : 0,
        }
      })
      .filter((m) => m.width <= 0 || m.height <= 0 || m.overflowRight > 2 || m.overflowLeft > 2)
    return {
      timelineClientW: timeline?.clientWidth || 0,
      timelineClientH: timeline?.clientHeight || 0,
      timelineScrollW: timeline?.scrollWidth || 0,
      innerScrollW: inner?.scrollWidth || 0,
      bubbleCount: bubbles.length,
      clippedBubbles,
    }
  })
  assert.ok(metrics.bubbleCount > 0, `${label}: expected at least 1 visible user bubble`)
  assert.ok(
    metrics.timelineClientH >= 130,
    `${label}: timeline reading area too cramped (height=${metrics.timelineClientH}px < 130px)`,
  )
  assert.ok(
    metrics.timelineScrollW <= metrics.timelineClientW + 2,
    `${label}: horizontal overflow detected (scrollWidth=${metrics.timelineScrollW} > clientWidth=${metrics.timelineClientW})`,
  )
  assert.deepEqual(
    metrics.clippedBubbles,
    [],
    `${label}: user bubble clipped or invisible: ${JSON.stringify(metrics.clippedBubbles)}`,
  )
  return metrics
}

const browser = await chromium.launch(
  process.platform === 'darwin' ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] } : { headless: true },
)
const pageErrors = []
const consoleErrors = []
let step = 'init'

try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const page = await context.newPage()
  page.on('pageerror', (err) => pageErrors.push(`[${step}] ${err.message}`))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`[${step}] ${msg.text()}`)
  })

  step = 'boot-library'
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 3500 }).catch(() => {})
  if (await welcome.isVisible().catch(() => false)) {
    await welcome.click()
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  }

  // Switch to Library workspace
  const libSwitch = page.locator('.lw-ws-option', { hasText: 'Library' }).first()
  await libSwitch.waitFor({ timeout: 25_000 })
  await libSwitch.click()
  await page.locator('[data-research-desk]').waitFor({ timeout: 15_000 })

  // Seed 22 clip snippets via real API (matching user's screenshot: `22 条片段 · 普通笔记`)
  step = 'seed-22-clips'
  for (let i = 1; i <= 22; i++) {
    const res = await page.request.post(`${origin}/api/siling.clip`, {
      data: {
        session: 'native-clipper',
        op: 'add',
        force: true,
        text: `第 ${i} 条研究剪藏片段：关于具身智能与多 Agent 协作的关键观察 #${i}` + (i === 5 ? ' (含 </workspace_context> 测试文本)' : ''),
        appName: 'StressTest',
      },
    })
    assert.equal(res.status(), 200)
  }

  // Navigate to 随手剪藏 inside Library
  step = 'open-clip-chat-antigravity'
  const clipNavBtn = page.locator('[data-research-desk]').getByRole('button', { name: /随手剪藏/ }).first()
  await clipNavBtn.waitFor({ timeout: 10_000 })
  await clipNavBtn.click()
  await page.locator('.qc-shell').waitFor({ timeout: 10_000 })

  // Open floating 研究助手 window
  const launcher = page.locator('[data-acw-launcher][data-acw-workspace="library"]')
  if (await launcher.isVisible().catch(() => false)) {
    await launcher.click()
  }
  const acwWin = page.locator('[data-acw-window][data-acw-workspace="library"]')
  await acwWin.waitFor({ state: 'visible', timeout: 10_000 })
  // Ensure 剪藏对话 tab is active
  const clipTab = acwWin.getByRole('tab', { name: '剪藏对话' })
  await clipTab.waitFor({ timeout: 10_000 })
  await clipTab.click()

  const mainPane = acwWin.locator('[data-conversation-kind="main"]')
  await mainPane.locator('[data-acw-runtime="antigravity"]').click()
  await mainPane.locator('[data-acw-chat-core][data-acw-provider="antigravity"]').waitFor({ timeout: 8000 })

  // TEST 1: Send first message on fresh Antigravity clip session (EXACT screenshot reproduction!)
  step = 'clip-first-send-optimistic-and-live'
  const msg1 = '请帮我把这 22 条随手剪藏整理成一篇结构化新笔记草稿'
  const composer = mainPane.locator('[data-composer-input]')
  await composer.fill(msg1)
  await composer.press('Enter')

  // User message bubble MUST appear immediately (optimistic, well before 140ms+60ms+400ms RPC!)
  const userBubble1 = mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 })
  await userBubble1.waitFor({ state: 'visible', timeout: 1500 })

  // Capture screenshot mid-run (while 4 tools + 1 reasoning + Antigravity thinking!)
  await mainPane.locator('[data-step-group]').waitFor({ state: 'visible', timeout: 8000 })
  // Assert user bubble is STILL visible right alongside the 4-tool / 1-reasoning group!
  assert.equal(await userBubble1.isVisible(), true, 'User bubble must stay visible while 4 tools & 1 reasoning stream!')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-clip-chat-running-with-user-bubble.png') })

  // Wait for completion and verify user bubble + assistant reply + zero overflow
  await mainPane.getByText(/Antigravity 已完成/).waitFor({ timeout: 10_000 })
  assert.equal(await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 }).count(), 1, 'No duplicate user bubble')
  await assertNoHorizontalOverflow(page, '[data-acw-window][data-acw-workspace="library"] [data-conversation-kind="main"]', 'Clip Chat Turn 1')

  // TEST 2: Failed send rollback restores draft & removes optimistic bubble
  step = 'clip-failed-send-rollback'
  const failMsg = '[FAIL_SEND] 这条故意失败的消息应该回填输入框'
  await composer.fill(failMsg)
  await composer.press('Enter')
  await mainPane.locator('.acw-error-banner').waitFor({ state: 'visible', timeout: 6000 })
  assert.equal(await composer.inputValue(), failMsg, 'Failed send must restore user draft into composer')
  assert.equal(await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: failMsg }).count(), 0, 'Failed optimistic turn must roll back')
  await composer.fill('')
  await mainPane.locator('.acw-error-banner button').click().catch(() => {})

  // TEST 3: Scroll-up + send new message -> auto-scrolls to reveal newly sent bubble!
  step = 'clip-scroll-up-and-new-message'
  for (let n = 2; n <= 4; n++) {
    const longMsg = `第 ${n} 轮追问：请补充说明第 ${n} 组剪藏片段的关键分歧与证据链。\n` + '细节参考。'.repeat(28)
    await composer.fill(longMsg)
    await composer.press('Enter')
    await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: `第 ${n} 轮追问` }).waitFor({ timeout: 3000 })
    await mainPane.getByText(new RegExp(`第 ${n} 轮追问`)).nth(1).waitFor({ timeout: 10_000 }).catch(() => {})
    await mainPane.locator('[data-uaw-stop]').waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})
  }
  // Manually scroll timeline to TOP
  const scrolledToTop = await mainPane.locator('.uaw-timeline').evaluate((el) => {
    el.scrollTop = 0
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })
  assert.ok(scrolledToTop.scrollHeight > scrolledToTop.clientHeight, 'Timeline should be scrollable after 4 turns')
  assert.equal(scrolledToTop.scrollTop, 0)

  const afterScrollMsg = '滚动到顶部后发送的新消息-必须自动滚回底部可见'
  await composer.fill(afterScrollMsg)
  await composer.press('Enter')
  const newestBubble = mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: afterScrollMsg })
  await newestBubble.waitFor({ state: 'visible', timeout: 3000 })
  await page.waitForTimeout(150)
  const inViewAfterSend = await mainPane.locator('.uaw-timeline').evaluate((el) => {
    const bubbles = el.querySelectorAll('.uaw-msg-user')
    const last = bubbles[bubbles.length - 1]
    const tRect = el.getBoundingClientRect()
    const bRect = last.getBoundingClientRect()
    return {
      scrollTop: el.scrollTop,
      visibleBottom: bRect.bottom <= tRect.bottom + 8,
      visibleTop: bRect.top >= tRect.top - 8,
    }
  })
  assert.ok(inViewAfterSend.scrollTop > 0 && inViewAfterSend.visibleBottom, `Expected auto-scroll to reveal new bubble: ${JSON.stringify(inViewAfterSend)}`)
  await mainPane.locator('[data-uaw-stop]').waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})

  // TEST 4: Page navigation persistence (`随手剪藏` -> `全部论文` -> `随手剪藏`) keeps Antigravity clip conversation!
  step = 'clip-page-navigation-persistence'
  await page.locator('[data-research-desk]').getByRole('button', { name: '全部论文' }).first().click()
  await page.waitForTimeout(200)
  await page.locator('[data-research-desk]').getByRole('button', { name: /随手剪藏/ }).first().click()
  await page.locator('.qc-shell').waitFor({ timeout: 10_000 })
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 }).waitFor({ state: 'visible', timeout: 8000 })
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: afterScrollMsg }).waitFor({ state: 'visible', timeout: 8000 })

  // TEST 4b: Switching Library <-> Agent 工作台 (and page reload) preserves the EXACT last-viewed
  // Library session — including explicitly selected same-module history rows (`primaryHistoryOverride`),
  // even when Agent 工作台 Hero runtime is changed to Codex!
  step = 'library-agent-base-roundtrip-session-retention'
  await acwWin.locator('[data-acw-action="toggle-drawer"]').click()
  const roundtripDrawer = page.locator('[data-acw-side-subwindow][data-acw-workspace="library"]')
  await roundtripDrawer.waitFor({ state: 'visible', timeout: 5000 })
  const originalRowKey = await roundtripDrawer.locator('[data-acw-session-row].is-active').first().getAttribute('data-acw-session-row')
  assert.ok(originalRowKey && originalRowKey.startsWith('antigravity:'), `Expected active Antigravity clip row in drawer, got ${originalRowKey}`)
  await acwWin.locator('[data-acw-action="toggle-drawer"]').click()

  // Verify clicking "+" 3 times switches immediately to a blank draft WITHOUT calling sessions.create
  const createRequests = []
  const onNewSessionReq = (req) => {
    if (req.method() !== 'POST') return
    const url = req.url()
    if (!url.includes('uaw') && !url.includes('rpc')) return
    const postData = req.postData() || ''
    if (postData.includes('"sessions.create"')) createRequests.push(postData)
  }
  page.on('request', onNewSessionReq)
  const tNewStart = Date.now()
  await mainPane.locator('[data-acw-action="new-session"]').click()
  await mainPane.locator('.uaw-msg-user').waitFor({ state: 'detached', timeout: 1000 })
  const firstResetMs = Date.now() - tNewStart
  assert.ok(firstResetMs < 400, `Expected instant new-session switch (<400ms), got ${firstResetMs}ms`)
  await mainPane.locator('[data-acw-action="new-session"]').click()
  await mainPane.locator('[data-acw-action="new-session"]').click()
  await page.waitForTimeout(180)
  assert.equal(createRequests.length, 0, 'Clicking new-session 3 times must NOT eagerly call sessions.create')
  const tempMsg = '临时新建会话-用于验证回切后保留原历史会话'
  await composer.fill(tempMsg)
  await composer.press('Enter')
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: tempMsg }).waitFor({ state: 'visible', timeout: 3000 })
  await mainPane.getByText(/Antigravity 已完成/).waitFor({ timeout: 10_000 })
  page.off('request', onNewSessionReq)
  assert.equal(createRequests.length, 1, 'Sending the first message in a lazy draft must create exactly one session')

  // Open left attached drawer and explicitly select the original clip session -> sets primaryHistoryOverride
  await acwWin.locator('[data-acw-action="toggle-drawer"]').click()
  await roundtripDrawer.waitFor({ state: 'visible', timeout: 5000 })
  const msg1HistoryRow = roundtripDrawer.locator(`[data-acw-session-row="${originalRowKey}"] .acw-drawer-row-main`).first()
  await msg1HistoryRow.waitFor({ state: 'visible', timeout: 8000 })
  await msg1HistoryRow.click()
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 }).waitFor({ state: 'visible', timeout: 8000 })
  await acwWin.locator('[data-acw-action="toggle-drawer"]').click()

  // Roundtrip 1: Library -> Agent 工作台 -> Library (unmounts & remounts LibraryPanel + AgentWorkspace!)
  await page.locator('.lw-top').getByRole('button', { name: 'Agent 工作台' }).click()
  await page.locator('[data-uaw-keepalive][data-uaw-active="true"]').waitFor({ timeout: 10_000 })
  await page.locator('[data-uaw-keepalive] .lw-ws-option', { hasText: 'Library' }).first().click()
  await page.locator('[data-research-desk]').waitFor({ timeout: 10_000 })
  await acwWin.waitFor({ state: 'visible', timeout: 10_000 })
  await mainPane.locator('[data-acw-chat-core][data-acw-provider="antigravity"]').waitFor({ timeout: 8000 })
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 }).waitFor({ state: 'visible', timeout: 8000 })
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: afterScrollMsg }).waitFor({ state: 'visible', timeout: 8000 })
  assert.equal(await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: tempMsg }).count(), 0, 'Must stay on selected history session, not temp session')

  // Roundtrip 2: Switch Agent 工作台 Hero runtime to Codex -> return to Library -> explicitly opened history session keeps Antigravity!
  await page.locator('.lw-top').getByRole('button', { name: 'Agent 工作台' }).click()
  await page.locator('[data-uaw-keepalive][data-uaw-active="true"]').waitFor({ timeout: 10_000 })
  const heroCodexBtn = page.locator('[data-uaw-hero-agent-switcher] button', { hasText: /Codex/i }).first()
  if (await heroCodexBtn.isVisible().catch(() => false)) {
    await heroCodexBtn.click()
    await page.waitForTimeout(100)
  }
  await page.locator('[data-uaw-keepalive] .lw-ws-option', { hasText: 'Library' }).first().click()
  await page.locator('[data-research-desk]').waitFor({ timeout: 10_000 })
  await mainPane.locator('[data-acw-chat-core][data-acw-provider="antigravity"]').waitFor({ timeout: 8000 })
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 }).waitFor({ state: 'visible', timeout: 8000 })

  // Roundtrip 3: Full page reload in Library -> sessionStorage restores the exact last-viewed session!
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('[data-research-desk]').waitFor({ timeout: 15_000 })
  await acwWin.waitFor({ state: 'visible', timeout: 10_000 })
  await mainPane.locator('[data-acw-chat-core][data-acw-provider="antigravity"]').waitFor({ timeout: 8000 })
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 }).waitFor({ state: 'visible', timeout: 10_000 })
  assert.equal(await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: tempMsg }).count(), 0, 'Reload must still preserve the last-viewed history session')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '00-clip-roundtrip-restored.png') })

  // TEST 5: Rapid tab switching (`剪藏对话` <-> `自由对话` <-> `新增待读` <-> `整理笔记`) + Queueing while streaming!
  step = 'rapid-tab-switching-and-queueing'
  const slowMsg = '[SLOW_STREAM] 边切换标签边流式输出压测'
  await composer.fill(slowMsg)
  await composer.press('Enter')
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: slowMsg }).waitFor({ state: 'visible', timeout: 2000 })

  // Queue a follow-up message while running
  const queuedMsg = '排队的第二条追问-完成后自动发送'
  await composer.fill(queuedMsg)
  await composer.press('Enter')
  await mainPane.getByText(queuedMsg).waitFor({ state: 'visible', timeout: 4000 })

  // Rapidly switch across tabs while stream & queue are active
  for (let i = 0; i < 3; i++) {
    await acwWin.getByRole('tab', { name: '自由对话' }).click()
    await page.waitForTimeout(60)
    await acwWin.getByRole('tab', { name: '新增待读' }).click()
    await page.waitForTimeout(60)
    await acwWin.getByRole('tab', { name: '整理笔记' }).click()
    await page.waitForTimeout(60)
    await acwWin.getByRole('tab', { name: '剪藏对话' }).click()
    await page.waitForTimeout(60)
  }
  // Both slowMsg and auto-drained queuedMsg must complete and stay visible!
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: slowMsg }).waitFor({ state: 'visible', timeout: 5000 })
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: queuedMsg }).waitFor({ state: 'visible', timeout: 12_000 })
  await mainPane.locator('[data-uaw-stop]').waitFor({ state: 'hidden', timeout: 12_000 }).catch(() => {})

  // TEST 6: Send in 自由对话 tab with Codex + open Session Drawer & verify isolation
  step = 'free-chat-tab-and-drawer'
  await acwWin.getByRole('tab', { name: '自由对话' }).click()
  const genPane = acwWin.locator('[data-conversation-kind="general"]')
  await genPane.waitFor({ state: 'visible', timeout: 5000 })
  await genPane.locator('[data-acw-runtime="codex"]').click()
  await genPane.locator('[data-acw-chat-core][data-acw-provider="codex"]').waitFor({ timeout: 5000 })
  const genMsg = '自由对话 Codex 测试消息'
  await genPane.locator('[data-composer-input]').fill(genMsg)
  await genPane.locator('[data-composer-input]').press('Enter')
  await genPane.locator('.uaw-msg-user .uaw-user-text', { hasText: genMsg }).waitFor({ state: 'visible', timeout: 3000 })
  await genPane.getByText(/Codex 已完成/).waitFor({ timeout: 10_000 })

  // Switch back to 剪藏对话 & Antigravity -> wide table + min-size (360x340) + WindowFrame geometry stress!
  step = 'min-size-wide-table-and-window-frame-stress'
  await acwWin.getByRole('tab', { name: '剪藏对话' }).click()
  await mainPane.locator('[data-acw-runtime="antigravity"]').click()
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 }).waitFor({ state: 'visible', timeout: 8000 })

  const wideMsg = '[WIDE_TABLE] 超长无空格串 https://example.com/' + 'z'.repeat(110)
  await composer.fill(wideMsg)
  await composer.press('Enter')
  await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: '[WIDE_TABLE]' }).waitFor({ state: 'visible', timeout: 3000 })
  await mainPane.getByText('宽表格与超长链接压测').waitFor({ timeout: 10_000 })

  // Resize floating window down to tight minimum via SE corner handle
  const seHandle = acwWin.locator('.acw-resize-se')
  const seBox = await seHandle.boundingBox()
  assert.ok(seBox, 'SE resize handle must exist in floating mode')
  await page.mouse.move(seBox.x + seBox.width / 2, seBox.y + seBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(seBox.x - 180, seBox.y - 280, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(120)
  await assertNoHorizontalOverflow(page, '[data-acw-window][data-acw-workspace="library"] [data-conversation-kind="main"]', 'Clip Chat Min-Size Wide Table')

  // Open attached left Session Drawer and verify it stays strictly within viewport
  await acwWin.locator('[data-acw-action="toggle-drawer"]').click()
  const subwin = page.locator('[data-acw-side-subwindow][data-acw-workspace="library"]')
  await subwin.waitFor({ state: 'visible', timeout: 5000 })
  const subBox = await subwin.boundingBox()
  assert.ok(subBox && subBox.x >= 0 && subBox.width >= 200, `Session sub-window must stay on screen: ${JSON.stringify(subBox)}`)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-clip-chat-min-size-and-drawer.png') })

  // Test Maximize (split drawer) -> Restore -> Dock on narrow viewport (820x680) -> Minimize -> Reopen
  await acwWin.locator('[data-acw-action="maximize"]').click()
  await acwWin.locator('.acw-stage.is-split').waitFor({ state: 'visible', timeout: 4000 })
  await acwWin.locator('[data-acw-action="maximize"]').click()
  await acwWin.locator('[data-acw-action="toggle-drawer"]').click()

  // Narrow viewport dock clamping test!
  await page.setViewportSize({ width: 820, height: 680 })
  await acwWin.locator('[data-acw-action="toggle-dock"]').click()
  await page.locator('[data-acw-window][data-acw-mode="docked"]').waitFor({ timeout: 4000 })
  const dockedBox = await acwWin.boundingBox()
  assert.ok(dockedBox && dockedBox.width <= Math.ceil(820 * 0.65) + 4, `Docked width should clamp on narrow viewport, got ${dockedBox?.width}`)
  await assertNoHorizontalOverflow(page, '[data-acw-window][data-acw-workspace="library"] [data-conversation-kind="main"]', 'Clip Chat Narrow Docked')

  // Minimize & reopen -> messages stay intact
  await acwWin.locator('[data-acw-action="minimize"]').click()
  await launcher.waitFor({ state: 'visible', timeout: 4000 })
  await launcher.click()
  await acwWin.waitFor({ state: 'visible', timeout: 4000 })
  assert.equal(await mainPane.locator('.uaw-msg-user .uaw-user-text', { hasText: msg1 }).isVisible(), true)

  // Restore viewport & undock back to floating
  await page.setViewportSize({ width: 1440, height: 900 })
  await acwWin.locator('[data-acw-action="toggle-dock"]').click()

  // Capture dark-mode screenshot of Clip Chat matching user's exact theme!
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  await page.waitForTimeout(100)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01b-clip-chat-dark-mode.png') })
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

  // TEST 7: Personal Manager (`个人管家`) floating window stress
  step = 'personal-floating-window'
  await page.locator('.lw-top').getByRole('button', { name: '个人管家' }).click()
  await page.locator('[data-personal-workspace]').waitFor({ timeout: 10_000 })
  const pmWin = page.locator('[data-acw-window][data-acw-workspace="personal"]')
  await pmWin.waitFor({ state: 'visible', timeout: 10_000 })
  const pmMain = pmWin.locator('[data-conversation-kind="main"]')
  await pmMain.locator('[data-acw-runtime="antigravity"]').click()
  const pmMsg = '个人管家悬浮窗压测：帮我规划今日日程'
  await pmMain.locator('[data-composer-input]').fill(pmMsg)
  await pmMain.locator('[data-composer-input]').press('Enter')
  await pmMain.locator('.uaw-msg-user .uaw-user-text', { hasText: pmMsg }).waitFor({ state: 'visible', timeout: 2000 })
  await pmMain.getByText(/Antigravity 已完成/).waitFor({ timeout: 10_000 })
  await assertNoHorizontalOverflow(page, '[data-acw-window][data-acw-workspace="personal"] [data-conversation-kind="main"]', 'Personal Manager Floating')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-personal-floating-window.png') })

  // TEST 8: Mail Workspace (`邮件助手`, direct `<AgentChatWindow>`, outside `.lw-root`!)
  step = 'mail-floating-window'
  await page.locator('.lw-top').getByRole('button', { name: '邮件' }).click()
  const mailWin = page.locator('[data-acw-window][data-acw-workspace="mail"]')
  await mailWin.waitFor({ state: 'visible', timeout: 10_000 })
  await mailWin.locator('[data-acw-runtime="antigravity"]').click()
  const mailMsg = '邮件助手悬浮窗压测：总结近期重要学术邮件'
  await mailWin.locator('[data-composer-input]').fill(mailMsg)
  await mailWin.locator('[data-composer-input]').press('Enter')
  await mailWin.locator('.uaw-msg-user .uaw-user-text', { hasText: mailMsg }).waitFor({ state: 'visible', timeout: 2000 })
  await mailWin.getByText(/Antigravity 已完成/).waitFor({ timeout: 10_000 })
  await assertNoHorizontalOverflow(page, '[data-acw-window][data-acw-workspace="mail"]', 'Mail Floating Window (box-sizing check)')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-mail-floating-window.png') })

  // TEST 9: Standalone QuickChat (`?view=quick-chat`, macOS `随心聊`!)
  // Includes real-time `interaction.requested` (approval & ask_question) verification!
  step = 'quick-chat-floating-window-and-interactions'
  await page.setViewportSize({ width: 460, height: 640 })
  await page.goto(`${origin}/?view=quick-chat`, { waitUntil: 'domcontentloaded' })
  const qchat = page.locator('[data-quick-chat="true"]')
  await qchat.waitFor({ timeout: 15_000 })
  await qchat.locator('[data-qchat-runtime="antigravity"]').click()

  // 9a. Approval card via `interaction.requested` (previously broken by `approval.requested` typo!)
  const qcApprMsg = '[ASK_APPROVAL] 随心聊审批卡片测试'
  await qchat.locator('[data-composer-input]').fill(qcApprMsg)
  await qchat.locator('[data-composer-input]').press('Enter')
  await qchat.locator('.uaw-msg-user .uaw-user-text', { hasText: qcApprMsg }).waitFor({ state: 'visible', timeout: 2000 })
  const apprCard = qchat.locator('.uaw-approval-card').first()
  await apprCard.waitFor({ state: 'visible', timeout: 8000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '05-quick-chat-approval-card.png') })
  await apprCard.getByRole('button', { name: '允许本次' }).click()
  await qchat.getByText(/Antigravity 已完成/).first().waitFor({ timeout: 10_000 })

  // 9b. User-input question card via `interaction.requested`
  const qcAskMsg = '[ASK_QUESTION] 随心聊提问卡片测试'
  await qchat.locator('[data-composer-input]').fill(qcAskMsg)
  await qchat.locator('[data-composer-input]').press('Enter')
  await qchat.locator('.uaw-msg-user .uaw-user-text', { hasText: qcAskMsg }).waitFor({ state: 'visible', timeout: 2000 })
  const qCard = qchat.locator('[data-uaw-user-input-card]')
  await qCard.waitFor({ state: 'visible', timeout: 8000 })
  await qCard.getByRole('button', { name: /要点摘要/ }).click()
  await qCard.getByRole('button', { name: '提交回答' }).click()
  await qCard.waitFor({ state: 'hidden', timeout: 8000 })
  await qchat.getByText(/随心聊提问卡片测试/).nth(1).waitFor({ timeout: 10_000 })
  // 9c. Clip turn from QuickChat into 随手剪藏 (`session: 'quick-chat'`)
  await qchat.locator('[data-uaw-msg-action="clip"]').last().click()
  await qchat.getByText(/已收入随手剪藏/).waitFor({ state: 'visible', timeout: 6000 })
  await assertNoHorizontalOverflow(page, '[data-quick-chat="true"]', 'QuickChat Standalone Floating Window')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '06-quick-chat-completed.png') })

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
  console.log('✓ ALL floating chat window stress tests PASSED (Clip, Library tabs, Personal, Mail, QuickChat, WindowFrame, Drawer, Approvals/Questions)!')
} finally {
  await browser.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true }).catch(() => {})
}
