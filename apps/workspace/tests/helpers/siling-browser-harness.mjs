/**
 * Reusable Real-Chromium Test & UX Audit Harness for Siling Workspace.
 *
 * Eliminates the 250–400 lines of repeated DSH boot + mock provider + Playwright
 * login boilerplate across browser tests, and provides a 1-call `assertUxHealth()`
 * geometric/runtime UX invariant checker so Agents can easily verify real user
 * experience across Main Window, Floating Chat, and Quick Chat before finishing.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { library } from '../library-root.mjs'

const pluginDir = fileURLToPath(new URL('../..', import.meta.url))
const worktreeRoot = fileURLToPath(new URL('../../../..', import.meta.url))

export function resolveDshDir() {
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

export function loadPlaywrightChromium() {
  const dshDir = resolveDshDir()
  const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')
  return { chromium, dshDir }
}

/**
 * Generates a realistic full-capability mock providers plugin supporting:
 * - Streaming replies + tool calls + reasoning
 * - Native fork (`codex`) AND context-prefix branch (`antigravity`)
 * - Native edit-and-resend / revert AND replacement branch
 * - Side questions (`askSideQuestion`)
 * - Interactive approvals (`[ASK_APPROVAL]`), ask-user (`[ASK_QUESTION]`),
 *   slow turns (`[SLOW_STREAM]`), and rollback error simulation (`[FAIL_SEND]`)
 */
export function buildFullMockProvidersPlugin(demoLib) {
  return `
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

function makeParityProvider(id, name, shortName, badge, caps = {}) {
  const sessions = new Map()
  const pendingResolvers = new Map()
  let hostApi = null
  let seq = 1
  let turnSeq = 1

  const defaultConfig = () => ({
    source: 'mock',
    current: { model: id === 'antigravity' ? 'gemini-neon' : id + '-fast', effort: 'high', mode: 'auto' },
    models: [
      { id: id === 'antigravity' ? 'gemini-neon' : id + '-fast', name: id === 'antigravity' ? 'Gemini Neon' : shortName + ' Fast' },
      { id: id + '-pro', name: shortName + ' Pro' },
    ],
    efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }, { id: 'xhigh', label: 'xhigh' }],
    modes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Full access' }],
    sandboxes: [],
  })

  return {
    id,
    name,
    shortName,
    badge,
    protocol: 'parity-mock/1.0',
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
      return { state: 'ready', available: true, authenticated: true, version: 'parity-1.0' }
    },
    async getConfig() {
      return defaultConfig()
    },
    async updateConfig(nativeSessionId, patch) {
      const cfg = defaultConfig()
      if (patch?.model) cfg.current.model = patch.model
      if (patch?.effort) cfg.current.effort = patch.effort
      if (patch?.mode) cfg.current.mode = patch.mode
      return cfg
    },
    async listSessions() {
      return [...sessions.values()].map((r) => ({ ...r }))
    },
    async createSession({ cwd, title }) {
      await delay(30)
      const nativeSessionId = id + '-parity-' + (seq++)
      const rec = {
        nativeSessionId,
        title: title || '新 ' + shortName + ' 会话',
        cwd: cwd || ${JSON.stringify(demoLib)},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: [],
        config: defaultConfig(),
      }
      sessions.set(nativeSessionId, rec)
      return { ...rec }
    },
    async loadSession(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing session ' + nativeSessionId)
      return {
        ...rec,
        turns: rec.turns.map((t) => ({ ...t, items: (t.items || []).map((it) => ({ ...it })) })),
      }
    },
    async forkSession(nativeSessionId, opts = {}) {
      const src = sessions.get(nativeSessionId)
      if (!src) throw new Error('Missing source session ' + nativeSessionId)
      const cutCount =
        typeof opts.turnIndex === 'number'
          ? Math.max(0, Math.min(src.turns.length, opts.turnIndex + 1))
          : src.turns.length
      const nextId = id + '-fork-' + (seq++)
      const cloned = {
        ...src,
        nativeSessionId: nextId,
        title: (src.title || '会话') + ' (分支)',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: src.turns.slice(0, cutCount).map((t) => ({
          ...t,
          items: (t.items || []).map((it) => ({ ...it })),
        })),
      }
      sessions.set(nextId, cloned)
      return { ...cloned }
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
      if (rec && rec.activeTurnId) rec.interrupted = true
    },
    async sendPrompt(nativeSessionId, input) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing session ' + nativeSessionId)
      const visible = String(input.displayText ?? input.text ?? '')
      if (visible.includes('[FAIL_SEND]')) {
        await delay(40)
        throw new Error('模拟发送失败：网络波动请重试')
      }
      const turnId = id + '-turn-' + (turnSeq++)
      rec.activeTurnId = turnId
      rec.interrupted = false
      const userItem = {
        id: turnId + '-user',
        type: 'user_message',
        text: visible,
        ...(Array.isArray(input.quotes) && input.quotes.length ? { quotes: input.quotes } : {}),
        ...(Array.isArray(input.attachments) && input.attachments.length ? { attachments: input.attachments } : {}),
      }
      const turn = { id: turnId, status: 'running', startedAt: new Date().toISOString(), items: [userItem] }
      rec.turns.push(turn)
      rec.status = 'running'
      rec.updatedAt = new Date().toISOString()

      const runAsync = async () => {
        try {
          hostApi?.emitSessionEvent('local', nativeSessionId, {
            type: 'turn.started',
            turnId,
            initialItems: [userItem],
          })

          if (visible.includes('[ASK_APPROVAL]')) {
            const reqId = 'apr-' + turnId
            const p = new Promise((resolve) => pendingResolvers.set(reqId, resolve))
            hostApi?.registerPendingRequest({
              requestId: reqId,
              nativeSessionId,
              targetId: 'local',
              kind: 'approval',
              title: '允许执行模拟检查命令？',
              command: 'echo parity-check',
              options: [
                { id: 'accept', label: '允许' },
                { id: 'decline', label: '拒绝' },
              ],
            })
            const dec = await Promise.race([p, delay(10_000).then(() => 'timeout')])
            hostApi?.resolvePendingRequest(reqId, { decision: dec })
            const msg = { id: turnId + '-asst', type: 'assistant_message', text: '审批结果：' + String(dec) }
            turn.items.push(msg)
            hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'item.upsert', turnId, item: msg })
          } else if (visible.includes('[ASK_QUESTION]')) {
            const reqId = 'ask-' + turnId
            const p = new Promise((resolve) => pendingResolvers.set(reqId, resolve))
            hostApi?.registerPendingRequest({
              requestId: reqId,
              nativeSessionId,
              targetId: 'local',
              kind: 'user_input',
              title: '选择输出格式',
              questions: [
                {
                  id: 'fmt',
                  question: '偏好的格式？',
                  options: [{ label: '简洁要点' }, { label: '详细表格' }],
                },
              ],
            })
            const ans = await Promise.race([p, delay(10_000).then(() => ({}))])
            hostApi?.resolvePendingRequest(reqId, { answers: ans })
            const msg = { id: turnId + '-asst', type: 'assistant_message', text: '已按回答处理：' + JSON.stringify(ans) }
            turn.items.push(msg)
            hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'item.upsert', turnId, item: msg })
          } else {
            const toolItem = {
              id: turnId + '-tool',
              type: 'tool_call',
              name: 'read_context',
              title: '检查上下文',
              status: 'completed',
              output: 'PARITY_TOOL_OK',
            }
            turn.items.push(toolItem)
            hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'item.upsert', turnId, item: toolItem })

            const holdMs = visible.includes('[SLOW_STREAM]') ? 900 : 40
            const stepMs = 45
            let elapsed = 0
            while (elapsed < holdMs && !rec.interrupted) {
              await delay(stepMs)
              elapsed += stepMs
            }

            const quoteNote =
              Array.isArray(input.quotes) && input.quotes.length
                ? ' [引用已收到:' + input.quotes.map((q) => q.text).join('|') + ']'
                : ''
            const replyText =
              'PARITY_REPLY(' + shortName + '): 已收到「' + visible.slice(0, 80) + '」' + quoteNote + ' · FIND_TOKEN_ALPHA'
            const asstId = turnId + '-asst'
            hostApi?.emitSessionEvent('local', nativeSessionId, {
              type: 'item.delta',
              turnId,
              itemId: asstId,
              itemType: 'assistant_message',
              field: 'text',
              delta: replyText,
            })
            const asstItem = { id: asstId, type: 'assistant_message', text: replyText, streaming: false }
            turn.items.push(asstItem)
            hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'item.completed', turnId, item: asstItem })
          }

          turn.status = rec.interrupted ? 'interrupted' : 'completed'
          rec.status = 'idle'
          rec.activeTurnId = null
          rec.updatedAt = new Date().toISOString()
          hostApi?.emitSessionEvent('local', nativeSessionId, {
            type: 'turn.completed',
            turnId,
            status: turn.status,
          })
        } catch (err) {
          turn.status = 'failed'
          rec.status = 'error'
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

export const name = 'siling-parity-mock-providers'
export const inject = ['agentHub']
export async function apply(ctx) {
  const codex = makeParityProvider('codex', 'Codex CLI', 'Codex', 'CDX', { steerWhileRunning: true })
  const agy = makeParityProvider('antigravity', 'Antigravity', 'Antigravity', 'AGY', { steerWhileRunning: false })
  ctx.effect(() => ctx.agentHub.registerProvider(codex))
  ctx.effect(() => ctx.agentHub.registerProvider(agy))
}
`
}

/**
 * Boot an isolated real DSH + Siling Workspace server on an ephemeral port
 * and launch an authenticated headless Chromium context ready for UX verification.
 */
export async function launchSilingBrowserEnv({
  prefix = 'siling-ux-',
  viewport = { width: 1440, height: 900 },
  shotsDir = '',
  customMockPluginSource = null,
} = {}) {
  const { chromium, dshDir } = loadPlaywrightChromium()
  if (shotsDir) await mkdir(shotsDir, { recursive: true })

  const temp = await mkdtemp(join(tmpdir(), prefix))
  const home = join(temp, 'dsh-home')
  const demoLib = join(temp, 'demo-lib')
  const mailData = join(temp, 'mail-data')
  const mockPluginPath = join(temp, 'mock-providers.mjs')
  const overlay = join(temp, 'test.patch.json')

  await mkdir(home, { recursive: true })
  await mkdir(join(demoLib, 'papers', '待读'), { recursive: true })
  await mkdir(join(demoLib, 'notes'), { recursive: true })
  await mkdir(join(demoLib, '具身学习日志/每日日志'), { recursive: true })
  await mkdir(mailData, { recursive: true })
  await writeFile(
    join(demoLib, 'papers', '待读', '待读清单.md'),
    '# 待读清单\n\n## 我的清单\n\n| 论文 | 链接 | 状态 |\n|---|---|---|\n',
    'utf8',
  )

  await writeFile(mockPluginPath, customMockPluginSource || buildFullMockProvidersPlugin(demoLib), 'utf8')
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
          { id: 'siling-parity-mock-providers', name: mockPluginPath },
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
    'utf8',
  )

  const dshProc = spawn(
    process.execPath,
    ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--patch', overlay, '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { cwd: dshDir, env: { ...process.env, DSH_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
  )

  let logs = ''
  let serverExited = null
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
    dshProc.on('exit', (code, sig) => {
      serverExited = { code, sig }
      clearTimeout(timer)
      reject(new Error(`DSH exited early (${code}/${sig}).\n${logs}`))
    })
  })
  // Continue collecting logs after startup for failure diagnostics
  dshProc.stdout.on('data', (c) => { logs += c.toString('utf8') })
  dshProc.stderr.on('data', (c) => { logs += c.toString('utf8') })
  dshProc.on('exit', (code, sig) => { serverExited = { code, sig } })
  const origin = new URL(url).origin

  const browser = await chromium.launch(
    process.platform === 'darwin' ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] } : { headless: true },
  )

  const context = await browser.newContext({
    viewport,
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const pageErrors = []
  const consoleErrors = []
  let currentStep = 'init'
  let allowExpectedHttp400 = false

  const attachErrorListeners = (p) => {
    p.on('pageerror', (err) => pageErrors.push(`[${currentStep}] ${err.message}`))
    p.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text()
        if (allowExpectedHttp400 && /status of 400 \(Bad Request\)/i.test(txt)) return
        consoleErrors.push(`[${currentStep}] ${txt}`)
      }
    })
  }

  const page = await context.newPage()
  attachErrorListeners(page)

  // Authenticate once via the loopback token URL and dismiss welcome modal if shown
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 3500 }).catch(() => {})
  if (await welcome.isVisible().catch(() => false)) {
    await welcome.click()
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  }

  return {
    origin,
    url,
    demoLib,
    browser,
    context,
    page,
    setStep(name) {
      currentStep = name
    },
    async withExpectedHttpError(fn) {
      allowExpectedHttp400 = true
      try {
        return await fn()
      } finally {
        allowExpectedHttp400 = false
      }
    },
    getErrors() {
      return { pageErrors: [...pageErrors], consoleErrors: [...consoleErrors], serverExited, serverLogs: logs }
    },
    assertNoRuntimeErrors(label = currentStep) {
      assert.deepEqual(pageErrors, [], `${label}: unexpected pageerrors`)
      assert.deepEqual(consoleErrors, [], `${label}: unexpected console errors`)
    },
    async openAuthedPage(targetPath = '/', { viewport: pageViewport } = {}) {
      const p = await context.newPage()
      if (pageViewport) await p.setViewportSize(pageViewport)
      attachErrorListeners(p)
      await p.goto(`${origin}${targetPath}`, { waitUntil: 'domcontentloaded' })
      return p
    },
    async captureShot(p, filename) {
      if (!shotsDir) return
      await p.screenshot({ path: join(shotsDir, filename) })
    },
    async dispose() {
      try {
        await browser.close()
      } catch {}
      try {
        dshProc.kill('SIGTERM')
      } catch {}
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    },
  }
}

/**
 * Automated UX & Layout Health Audit helper.
 * Call after any interaction to verify geometry, visibility, overflow, single-alert discipline,
 * image integrity, and header/control bounds across main, floating, and quick-chat surfaces.
 */
export async function assertUxHealth(
  page,
  scopeSelector,
  label,
  { expectBubble = true, minTimelineHeight = 120, expectFindBar = false, maxVisibleAlerts = 1 } = {},
) {
  const metrics = await page.locator(scopeSelector).first().evaluate(
    (el, opts) => {
      const scopeRect = el.getBoundingClientRect()
      const timeline = el.querySelector('.uaw-timeline')
      const tRect = timeline?.getBoundingClientRect() || null
      const composer = el.querySelector('[data-composer-input], .uaw-composer-input')
      const cRect = composer?.getBoundingClientRect() || null
      const findBar = el.querySelector('[data-uaw-find-bar]')
      const fRect = findBar?.getBoundingClientRect() || null
      const pillBar = el.querySelector('.qchat-runtime-pills, .acw-runtime-pills')
      const pillBarOverflowX = pillBar ? Math.round(pillBar.scrollWidth - pillBar.clientWidth) : 0
      const header = el.querySelector('.uaw-topbar, .qchat-header, .acw-header')
      const headerOverflowX = header ? Math.round(header.scrollWidth - header.clientWidth) : 0
      const visibleAlerts = [...el.querySelectorAll('[role="alert"]')].filter((a) => {
        const r = a.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      }).length
      const brokenImages = [...el.querySelectorAll('img')]
        .filter((img) => {
          const r = img.getBoundingClientRect()
          return r.width > 0 && r.height > 0 && img.complete && img.naturalWidth === 0
        })
        .map((img) => img.getAttribute('src') || img.alt || '(img)')
      const bubbles = [...el.querySelectorAll('.uaw-msg-bubble')]
      const clippedBubbles = bubbles
        .map((b) => {
          const r = b.getBoundingClientRect()
          return {
            text: (b.textContent || '').slice(0, 32),
            w: Math.round(r.width),
            h: Math.round(r.height),
            overflowRight: tRect ? Math.round(r.right - tRect.right) : 0,
            overflowLeft: tRect ? Math.round(tRect.left - r.left) : 0,
          }
        })
        .filter((m) => m.w <= 0 || m.h <= 0 || m.overflowRight > 2 || m.overflowLeft > 2)

      return {
        scopeW: Math.round(scopeRect.width),
        scopeH: Math.round(scopeRect.height),
        scopeOverflowX: Math.round(el.scrollWidth - el.clientWidth),
        timelineClientW: timeline?.clientWidth || 0,
        timelineClientH: timeline?.clientHeight || 0,
        timelineOverflowX: timeline ? Math.round(timeline.scrollWidth - timeline.clientWidth) : 0,
        composerVisible: Boolean(cRect && cRect.width > 40 && cRect.height >= 16),
        composerClippedBottom: cRect ? Math.round(cRect.bottom - window.innerHeight) : 999,
        bubbleCount: bubbles.length,
        clippedBubbles,
        findBarVisible: Boolean(fRect && fRect.width > 80 && fRect.height >= 24),
        findBarOverflowRight: fRect && scopeRect ? Math.round(fRect.right - scopeRect.right) : 0,
        findBarOverflowLeft: fRect && scopeRect ? Math.round(scopeRect.left - fRect.left) : 0,
        pillBarOverflowX,
        headerOverflowX,
        visibleAlerts,
        brokenImages,
        expectFindBar: opts.expectFindBar,
      }
    },
    { expectFindBar },
  )

  assert.ok(metrics.scopeW > 200 && metrics.scopeH > 200, `${label}: container collapsed (${metrics.scopeW}x${metrics.scopeH})`)
  assert.ok(metrics.scopeOverflowX <= 2, `${label}: container horizontal overflow (${metrics.scopeOverflowX}px)`)
  assert.ok(metrics.pillBarOverflowX <= 2, `${label}: runtime pills clipped/overflowed (${metrics.pillBarOverflowX}px)`)
  assert.ok(metrics.headerOverflowX <= 2, `${label}: header horizontal overflow (${metrics.headerOverflowX}px)`)
  assert.ok(
    metrics.visibleAlerts <= maxVisibleAlerts,
    `${label}: duplicate error banners detected (${metrics.visibleAlerts} > ${maxVisibleAlerts})`,
  )
  assert.deepEqual(metrics.brokenImages, [], `${label}: broken images detected`)
  assert.ok(metrics.composerVisible, `${label}: composer input is not visible`)
  assert.ok(metrics.composerClippedBottom <= 2, `${label}: composer clipped below viewport by ${metrics.composerClippedBottom}px`)

  if (expectBubble) {
    assert.ok(metrics.bubbleCount > 0, `${label}: expected >= 1 visible user bubble`)
    assert.ok(
      metrics.timelineClientH >= minTimelineHeight,
      `${label}: timeline reading area too small (${metrics.timelineClientH}px < ${minTimelineHeight}px)`,
    )
    assert.ok(
      metrics.timelineOverflowX <= 2,
      `${label}: timeline horizontal overflow (${metrics.timelineOverflowX}px)`,
    )
    assert.deepEqual(metrics.clippedBubbles, [], `${label}: clipped bubbles ${JSON.stringify(metrics.clippedBubbles)}`)
  }

  if (expectFindBar) {
    assert.ok(metrics.findBarVisible, `${label}: find bar expected visible`)
    assert.ok(
      metrics.findBarOverflowRight <= 2 && metrics.findBarOverflowLeft <= 2,
      `${label}: find bar overflows container (left=${metrics.findBarOverflowLeft}, right=${metrics.findBarOverflowRight})`,
    )
  }

  return metrics
}
