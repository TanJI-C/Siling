/**
 * End-to-End Browser Verification for UAW Message Actions:
 * 1. User message Copy (exact clipboard content + copied visual state)
 * 2. User message Edit & Resend:
 *    - Native in-place revert & resend (Codex-class `turnRevert: true`)
 *    - Normal in-session resend (Antigravity-class `turnRevert: false`, no new branch)
 * 3. Agent reply Copy (raw Markdown source clipboard verification)
 * 4. Agent reply Branch:
 *    - Native mid-turn fork (`sessionForkAtTurn: true`) + lineage banner + sidebar tree + jump back
 *    - Context-prefix mid-turn branch (`sessionForkAtTurn: false`) + inherited divider + clean follow-up
 *
 * Boots a real DeepSeek Harness Web server with isolated temporary DSH_HOME and two mock
 * Cordis provider plugins so zero external API calls or real sessions are modified.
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

const temp = await mkdtemp(join(tmpdir(), 'uaw-msg-e2e-'))
const home = join(temp, 'dsh-home')
const demoCwd = join(temp, 'demo-project')
const mockPluginPath = join(temp, 'mock-providers-plugin.mjs')
const overlay = join(temp, 'uaw-msg.patch.json')
await mkdir(home, { recursive: true })
await mkdir(demoCwd, { recursive: true })

const mockPluginSource = `
function makeProvider(id, name, shortName, badge, caps) {
  const sessions = new Map()
  let hostApi = null
  let seq = 1
  let turnSeq = 1
  return {
    id,
    name,
    shortName,
    badge,
    protocol: 'mock-e2e/1.0',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionRename: 'native',
      sessionArchive: 'overlay',
      streaming: true,
      interrupt: true,
      modelSelection: true,
      ...caps,
    },
    init(api) { hostApi = api },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true, version: 'e2e-1.0' }
    },
    async getConfig() {
      return {
        source: 'mock',
        current: { model: id + '-fast', effort: 'high', mode: 'default' },
        models: [{ id: id + '-fast', name: shortName + ' Fast' }],
        efforts: [{ id: 'high', label: 'High' }],
        modes: [{ id: 'default', name: 'Default' }],
        sandboxes: [],
      }
    },
    async listSessions() { return [...sessions.values()] },
    async createSession({ cwd, title }) {
      const nativeSessionId = id + '-s-' + (seq++)
      const rec = {
        nativeSessionId,
        title: title || shortName + ' 会话 ' + nativeSessionId,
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
    async renameSession(nativeSessionId, title) {
      const rec = sessions.get(nativeSessionId)
      if (rec) rec.title = title
    },
    async forkSession(nativeSessionId, opts = {}) {
      const orig = sessions.get(nativeSessionId)
      if (!orig) throw new Error('Missing ' + nativeSessionId)
      let copied = orig.turns.map((t) => ({ ...t, items: t.items.map((i) => ({ ...i })) }))
      if (opts.lastTurnId) {
        const idx = copied.findIndex((t) => t.id === opts.lastTurnId)
        if (idx >= 0) copied = copied.slice(0, idx + 1)
      }
      const forkedId = id + '-s-' + (seq++)
      const rec = {
        ...orig,
        nativeSessionId: forkedId,
        title: orig.title + ' (fork)',
        turns: copied,
        updatedAt: new Date().toISOString(),
      }
      sessions.set(forkedId, rec)
      return rec
    },
    async revertTurn(nativeSessionId, beforeTurnId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing ' + nativeSessionId)
      const idx = rec.turns.findIndex((t) => t.id === beforeTurnId)
      if (idx < 0) throw new Error('Unknown turn ' + beforeTurnId)
      rec.turns = rec.turns.slice(0, idx)
      rec.updatedAt = new Date().toISOString()
      return this.loadSession(nativeSessionId)
    },
    async sendPrompt(nativeSessionId, input) {
      const rec = sessions.get(nativeSessionId)
      const turnId = id + '-t-' + (turnSeq++)
      const visiblePrompt = input.displayText ?? input.text
      const replyMd = '**' + shortName + ' Reply #' + (rec.turns.length + 1) + '** to \`' + visiblePrompt + '\` — formula $E = mc^2$'
      const userItem = { id: turnId + '-u', type: 'user_message', text: input.text, attachments: input.attachments || [] }
      const asstItem = { id: turnId + '-a', type: 'assistant_message', text: replyMd, streaming: false }
      const turnItems =
        rec.turns.length === 1
          ? [
              userItem,
              { id: turnId + '-t1', type: 'tool_call', name: 'read_file', title: '读取文件', status: 'completed' },
              { id: turnId + '-t2', type: 'reasoning', text: '分析上下文', streaming: false },
              { id: turnId + '-a-mid', type: 'assistant_message', text: '中间进度说明：已完成核查，接下来整理最终结论。', streaming: false },
              { id: turnId + '-t3', type: 'tool_call', name: 'run_check', title: '执行检查', status: 'completed' },
              { id: turnId + '-t4', type: 'reasoning', text: '汇总输出', streaming: false },
              asstItem,
            ]
          : [userItem, asstItem]
      rec.turns.push({ id: turnId, status: 'completed', durationMs: 420, usage: { totalTokens: 128 }, items: turnItems })
      rec.updatedAt = new Date().toISOString()
      hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'turn.started', turnId, initialItems: [{ ...userItem }] })
      for (const extra of turnItems.slice(1)) {
        hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'item.upsert', turnId, item: { ...extra } })
      }
      hostApi?.emitSessionEvent('local', nativeSessionId, { type: 'turn.completed', turnId, status: 'completed', durationMs: 420, usage: { totalTokens: 128 } })
      return { turnId }
    },
  }
}

export const name = 'uaw-e2e-mock-providers'
export const inject = ['agentHub']
export async function apply(ctx) {
  const codex = makeProvider('codex', 'Codex CLI', 'Codex', 'CDX', { sessionForkAtTurn: true, turnRevert: true })
  const agy = makeProvider('antigravity', 'Antigravity', 'Antigravity', 'AGY', { sessionForkAtTurn: false, turnRevert: false })
  ctx.effect(() => ctx.agentHub.registerProvider(codex))
  ctx.effect(() => ctx.agentHub.registerProvider(agy))

  // Pre-seed two realistic 2-turn sessions (one Codex, one Antigravity)
  const sCdx = await ctx.agentHub.createSession({ providerId: 'codex', cwd: ${JSON.stringify(demoCwd)}, title: 'Codex 双轮对话' })
  await ctx.agentHub.sendPrompt(sCdx.sessionKey, { text: '第一轮 Codex 问题' })
  await ctx.agentHub.sendPrompt(sCdx.sessionKey, { text: '第二轮 Codex 问题' })

  const sAgy = await ctx.agentHub.createSession({ providerId: 'antigravity', cwd: ${JSON.stringify(demoCwd)}, title: 'Antigravity 双轮对话' })
  await ctx.agentHub.sendPrompt(sAgy.sessionKey, { text: '第一轮 Antigravity 问题' })
  await ctx.agentHub.sendPrompt(sAgy.sessionKey, { text: '第二轮 Antigravity 问题' })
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
        { id: 'uaw-e2e-mock-providers', name: mockPluginPath },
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
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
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

  // Expand project group if needed and open pre-seeded Codex 2-turn session
  const projRow = page.locator('.uaw-project-row').first()
  await projRow.waitFor({ timeout: 15_000 })
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click()
  }
  const cdxRow = page.locator('.uaw-session-row', { hasText: 'Codex 双轮对话' }).first()
  await cdxRow.waitFor({ timeout: 15_000 })
  await cdxRow.locator('.uaw-session-main').click()
  await page.locator('.uaw-turn').nth(1).waitFor({ timeout: 10_000 })
  assert.equal(await page.locator('.uaw-turn').count(), 2)

  // Verify action bars exist on BOTH user and assistant messages
  const turn0 = page.locator('.uaw-turn').nth(0)
  const turn1 = page.locator('.uaw-turn').nth(1)

  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-codex-session-actions.png') })

  // 1. Copy User Message (Turn 1) -> verify exact clipboard text + is-copied state
  const userCopyBtn = turn1.locator('.uaw-msg-user [data-uaw-msg-action="copy"]')
  await userCopyBtn.click()
  await page.waitForFunction(() => document.querySelector('.uaw-turn:nth-of-type(2) .uaw-msg-user [data-uaw-msg-action="copy"]')?.classList.contains('is-copied'))
  const copiedUser = await page.evaluate(() => navigator.clipboard.readText())
  assert.equal(copiedUser, '第二轮 Codex 问题')
  console.log('✓ User message copy verified:', copiedUser)

  // 2. Copy Agent Reply (Turn 1, multi-segment turn) -> ONLY final assistant segment has copy/actions
  assert.equal(await turn1.locator('.uaw-msg-assistant').count(), 2, 'Turn 1 should render intermediate + final assistant segments')
  assert.equal(
    await turn1.locator('.uaw-msg-assistant').first().locator('.uaw-msg-actions').count(),
    0,
    'Intermediate assistant segment must NOT render action bar or copy button',
  )
  assert.equal(
    await turn1.locator('.uaw-msg-assistant [data-uaw-msg-action="copy"]').count(),
    1,
    'Multi-segment turn must render exactly ONE assistant copy button at the end',
  )
  const asstCopyBtn = turn1.locator('.uaw-msg-assistant [data-uaw-msg-action="copy"]')
  await asstCopyBtn.click()
  await page.waitForFunction(() => document.querySelector('.uaw-turn:nth-of-type(2) .uaw-msg-assistant [data-uaw-msg-action="copy"]')?.classList.contains('is-copied'))
  const copiedAsst = await page.evaluate(() => navigator.clipboard.readText())
  assert.match(copiedAsst, /\*\*Codex Reply #2\*\*/)
  assert.match(copiedAsst, /\$E = mc\^2\$/)
  console.log('✓ Agent reply copy verified (single copy button at turn end, raw Markdown):', copiedAsst)

  // 3. Branch from Agent Reply at Turn 0 (mid-turn native Codex fork!)
  await turn0.locator('.uaw-msg-assistant').hover()
  await turn0.locator('.uaw-msg-assistant [data-uaw-msg-action="branch"]').click()
  await page.locator('[data-uaw-branch-banner]').waitFor({ timeout: 10_000 })
  await page.locator('[data-uaw-inherited-divider]').waitFor({ timeout: 10_000 })
  assert.equal(await page.locator('.uaw-turn').count(), 1, 'Mid-turn Codex branch must keep ONLY Turn 0')
  assert.match(await page.locator('[data-uaw-branch-banner]').innerText(), /第 1 轮分支/)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-codex-branched-turn1.png') })
  console.log('✓ Codex mid-turn Agent reply branch verified!')

  // Jump back to parent session via banner button
  await page.locator('[data-uaw-jump-parent]').click()
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn').length === 2)
  console.log('✓ Parent session preserved untouched (2 turns)!')

  // 4. Edit User Message & Resend in-place on Codex (Turn 0 -> replaces Turn 0 and drops Turn 1!)
  const t0Again = page.locator('.uaw-turn').nth(0)
  await t0Again.locator('.uaw-msg-user').hover()
  await t0Again.locator('.uaw-msg-user [data-uaw-msg-action="edit"]').click()
  const editInput = page.locator('[data-uaw-edit-input]')
  await editInput.waitFor({ timeout: 5_000 })
  assert.equal(await editInput.inputValue(), '第一轮 Codex 问题')
  assert.match(await page.locator('.uaw-msg-edit-hint').innerText(), /覆盖此轮及后续对话并重新发送/)
  await editInput.fill('第一轮 Codex 编辑后的新问题')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-codex-inline-edit.png') })
  await page.locator('[data-uaw-edit-submit]').click()

  await page.waitForFunction(
    () =>
      document.querySelectorAll('.uaw-turn').length === 1 &&
      document.querySelector('.uaw-user-text')?.textContent?.trim() === '第一轮 Codex 编辑后的新问题',
  )
  assert.match(await page.locator('.uaw-msg-assistant').first().innerText(), /第一轮 Codex 编辑后的新问题/)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-codex-after-edit-resend.png') })
  console.log('✓ Codex in-place edit & resend verified!')

  // 5. Switch to Antigravity 2-turn session -> test mid-turn context-prefix branch & non-destructive edit-resend!
  const agyRow = page.locator('.uaw-session-row', { hasText: 'Antigravity 双轮对话' }).first()
  await agyRow.locator('.uaw-session-main').click()
  await page.waitForFunction(
    () =>
      document.querySelectorAll('.uaw-turn').length === 2 &&
      document.querySelector('.uaw-user-text')?.textContent?.includes('第一轮 Antigravity 问题'),
  )

  // Mid-turn branch on Antigravity Turn 0
  const agyTurn0 = page.locator('.uaw-turn').nth(0)
  await agyTurn0.locator('.uaw-msg-assistant').hover()
  await agyTurn0.locator('.uaw-msg-assistant [data-uaw-msg-action="branch"]').click()
  await page.locator('[data-uaw-branch-banner]').waitFor({ timeout: 10_000 })
  await page.locator('[data-uaw-inherited-divider]').waitFor({ timeout: 10_000 })
  assert.equal(await page.locator('.uaw-turn.is-inherited').count(), 1)
  // Composer stays clean -> send follow-up and verify clean user bubble
  await page.locator('.uaw-composer-input').fill('Antigravity 分支追问')
  await page.locator('[data-uaw-send]').click()
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn:not(.is-inherited)').length === 1)
  const liveUserText = await page.locator('.uaw-turn:not(.is-inherited) .uaw-user-text').innerText()
  assert.equal(liveUserText.trim(), 'Antigravity 分支追问', 'Injected branch context envelope must stay hidden from user bubble')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '05-antigravity-context-branch.png') })
  console.log('✓ Antigravity mid-turn context-prefix branch + clean follow-up verified!')

  // Jump back to original Antigravity session & test Edit & Resend on Turn 1 (in-place overwrite without opening extra session)
  await page.locator('[data-uaw-jump-parent]').click()
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn:not(.is-inherited)').length === 2)
  const agyTurn1 = page.locator('.uaw-turn').nth(1)
  await agyTurn1.locator('.uaw-msg-user [data-uaw-msg-action="edit"]').click()
  assert.match(await page.locator('.uaw-msg-edit-hint').innerText(), /覆盖此轮及后续对话并重新发送/)
  await page.locator('[data-uaw-edit-input]').fill('第二轮 Antigravity 编辑重发')
  await page.locator('[data-uaw-edit-submit]').click()
  await page.waitForFunction(
    () =>
      !document.querySelector('[data-uaw-branch-banner]') &&
      !document.querySelector('[data-uaw-inherited-divider]') &&
      document.querySelectorAll('.uaw-turn:not(.is-inherited)').length === 2 &&
      document.querySelectorAll('.uaw-turn:not(.is-inherited) .uaw-user-text')[0]?.textContent?.includes('第一轮 Antigravity 问题') &&
      document.querySelectorAll('.uaw-turn:not(.is-inherited) .uaw-user-text')[1]?.textContent?.includes('第二轮 Antigravity 编辑重发'),
  )
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '06-antigravity-edit-resend-in-session.png') })
  console.log('✓ Antigravity in-place overwrite edit & resend verified!')

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('ALL UAW MESSAGE ACTIONS E2E BROWSER CHECKS PASSED!')
} finally {
  await browser.close()
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true })
}
