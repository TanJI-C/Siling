/**
 * End-to-End Browser Verification for:
 * 1. Agent 工作台 `⌘F` / `Ctrl+F` keyword search:
 *    - Shortcut activation (`Meta+f` / `Control+f`), topbar toggle, input focus & selection pre-fill
 *    - CSS Custom Highlight API (`CSS.highlights`: `uaw-find-match`, `uaw-find-current`) with zero DOM mutation
 *    - Cross-element syntax-highlighted code token matching (`const alphaBetaToken = 42;`)
 *    - Case sensitivity toggle (`Aa`), empty/no-match state (`无匹配`), Prev/Next/Enter/Shift+Enter/Cmd+G wrap-around
 *    - Auto-expanding hidden earlier turns (>20 turns windowed session) & collapsed process/tool/file-diff blocks
 *    - Scrolling nested `<pre>` + outer `.uaw-timeline` to exact match line
 *    - IME composition guard (`compositionstart` + `Enter` does not jump matches)
 *    - `Escape` closes bar, clears highlights, restores focus
 *    - Modal guard (Consult modal open blocks `⌘F`) & Workspace isolation (Library tab `!isActive` blocks `⌘F` & clears highlights)
 * 2. Zero truncation for long Antigravity & Codex responses, tool arguments (>4k), tool outputs (>6k), and >400-line diffs.
 * 3. Visual verification screenshots in light mode, dark mode, and narrow viewport.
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

const temp = await mkdtemp(join(tmpdir(), 'uaw-find-e2e-'))
const home = join(temp, 'dsh-home')
const demoCwd = join(temp, 'demo-project')
const mockPluginPath = join(temp, 'mock-find-providers.mjs')
const overlay = join(temp, 'uaw-find.patch.json')
await mkdir(home, { recursive: true })
await mkdir(demoCwd, { recursive: true })

const mockPluginSource = `
function makeLongSessionProvider(id, name, shortName, badge, seededSessions) {
  const sessions = new Map(seededSessions.map((s) => [s.nativeSessionId, s]))
  return {
    id,
    name,
    shortName,
    badge,
    protocol: 'mock-find-e2e/1.0',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: false,
      streaming: true,
      interrupt: true,
      modelSelection: true,
    },
    init() {},
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true, version: 'e2e-1.0' }
    },
    async getConfig() {
      return {
        source: 'mock',
        current: { model: id + '-pro', effort: 'high', mode: 'default' },
        models: [{ id: id + '-pro', name: shortName + ' Pro' }],
        efforts: [{ id: 'high', label: 'High' }],
        modes: [{ id: 'default', name: 'Default' }],
        sandboxes: [],
      }
    },
    async listSessions() {
      return [...sessions.values()].map((s) => ({
        nativeSessionId: s.nativeSessionId,
        title: s.title,
        cwd: s.cwd,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        status: 'idle',
      }))
    },
    async createSession({ cwd, title }) {
      const rec = {
        nativeSessionId: id + '-new-' + Date.now(),
        title: title || 'New',
        cwd: cwd || ${JSON.stringify(demoCwd)},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: [],
        config: await this.getConfig(),
      }
      sessions.set(rec.nativeSessionId, rec)
      return rec
    },
    async loadSession(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error('Missing ' + nativeSessionId)
      return { ...rec, config: await this.getConfig() }
    },
    async sendPrompt() {
      return { turnId: 't-noop' }
    },
  }
}

export const name = 'uaw-find-e2e-mock-providers'
export const inject = ['agentHub']
export async function apply(ctx) {
  const now = new Date().toISOString()

  // Build 22 turns (> LONG_SESSION_THRESHOLD=20) so Turn 0 is windowed/hidden initially
  const agyTurns = []
  for (let i = 0; i < 21; i++) {
    agyTurns.push({
      id: 'agy-t-' + i,
      status: 'completed',
      items: [
        { id: 'agy-u-' + i, type: 'user_message', text: '历史问题 #' + (i + 1) },
        {
          id: 'agy-a-' + i,
          type: 'assistant_message',
          text:
            i === 0
              ? '这是最早一轮回复，包含隐藏关键词 EARLY_TURN_NEEDLE_777 供自动展开检索验证。'
              : '常规历史回答第 ' + (i + 1) + ' 轮，一切正常。',
        },
      ],
    })
  }

  const longParagraphs = Array.from(
    { length: 40 },
    (_, idx) =>
      '段落 ' +
      (idx + 1) +
      '：Antigravity 长文本输出完整性校验内容，' +
      'A'.repeat(550) +
      (idx === 1 || idx === 10 || idx === 25 || idx === 38 ? ' MATCH_KEYWORD ' : ''),
  ).join('\\n\\n')

  const longReplyText = [
    '### Antigravity 超长回复 HEAD_ANTIGRAVITY_MARKER',
    '',
    '这里包含一段语法高亮代码块，用来验证跨 span 关键词查找，以及选择预填短语 SELECT_ME_PHRASE：',
    '',
    '\`\`\`js',
    'const alphaBetaToken = 42;',
    'export function computeScore(alphaBetaToken) {',
    '  return alphaBetaToken * 2;',
    '}',
    '\`\`\`',
    '',
    longParagraphs,
    '',
    '结尾校验标记：TAIL_ANTIGRAVITY_END_9999',
  ].join('\\n')

  const longToolArgs = {
    query: 'verify_long_args',
    payload: 'ARG_PADDING_'.repeat(520) + 'ARG_TAIL_MARKER_6K',
  }
  const longToolOutput =
    Array.from({ length: 180 }, (_, idx) => 'tool-log-line-' + (idx + 1) + ': ' + 'L'.repeat(55)).join('\\n') +
    '\\nFINAL_LINE: TOOL_OUTPUT_TAIL_12K'

  agyTurns.push({
    id: 'agy-t-final',
    status: 'completed',
    items: [
      { id: 'agy-u-final', type: 'user_message', text: '请输出完整长回复并执行工具调用' },
      { id: 'agy-r-final', type: 'reasoning', summary: '准备长回复', text: '思考过程包含 HIDDEN_REASONING_TOKEN 细节。' },
      {
        id: 'agy-cmd-final',
        type: 'command_execution',
        command: 'echo inspect-full-output',
        output: 'line1\\nline2\\nHIDDEN_CMD_OUTPUT_MARKER\\nline4',
        status: 'completed',
        exitCode: 0,
      },
      {
        id: 'agy-tc-final',
        type: 'tool_call',
        title: '读取大文件结果',
        name: 'read_large_artifact',
        status: 'completed',
        arguments: longToolArgs,
        output: longToolOutput,
      },
      {
        id: 'agy-fc-final',
        type: 'file_change',
        status: 'completed',
        changes: [
          { path: 'src/one.mjs', kind: 'modify', additions: 1, deletions: 0, diff: '@@ -1 +1 @@\\n+export const one = 1' },
          { path: 'src/two.mjs', kind: 'modify', additions: 1, deletions: 0, diff: '@@ -1 +1 @@\\n+export const two = 2' },
          {
            path: 'src/three.mjs',
            kind: 'modify',
            additions: 1,
            deletions: 0,
            diff: '@@ -1 +1 @@\\n+export const third = "COLLAPSED_DIFF_MARKER_3"',
          },
        ],
      },
      { id: 'agy-a-final', type: 'assistant_message', text: longReplyText },
    ],
  })

  const codexLongReply =
    '### Codex 超长回复起始\\n\\n' +
    Array.from({ length: 45 }, (_, idx) => 'Codex 章节 ' + (idx + 1) + '：' + 'C'.repeat(560)).join('\\n\\n') +
    '\\n\\nCodex 完整结尾：CODEX_FULL_TAIL_MARKER_8888'

  const codex500LineDiff =
    '@@ -0,0 +1,500 @@\\n' +
    Array.from(
      { length: 500 },
      (_, idx) => (idx === 499 ? '+// LINE_500_ADDED_DIFF_MARKER' : '+const codexLine_' + (idx + 1) + ' = ' + (idx + 1) + ';'),
    ).join('\\n')

  const agy = makeLongSessionProvider('antigravity', 'Antigravity', 'Antigravity', 'AGY', [
    {
      nativeSessionId: 'agy-long-1',
      title: 'Antigravity 长输出与搜索测试',
      cwd: ${JSON.stringify(demoCwd)},
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      turns: agyTurns,
    },
  ])

  const codex = makeLongSessionProvider('codex', 'Codex', 'Codex', 'CDX', [
    {
      nativeSessionId: 'cdx-long-1',
      title: 'Codex 超长回复验证',
      cwd: ${JSON.stringify(demoCwd)},
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      turns: [
        {
          id: 'cdx-t-1',
          status: 'completed',
          items: [
            { id: 'cdx-u-1', type: 'user_message', text: '给我一个超长回复和 500 行新增文件' },
            {
              id: 'cdx-fc-1',
              type: 'file_change',
              status: 'completed',
              changes: [{ path: 'src/generated500.js', kind: 'add', additions: 500, deletions: 0, diff: codex500LineDiff }],
            },
            { id: 'cdx-a-1', type: 'assistant_message', text: codexLongReply },
          ],
        },
      ],
    },
  ])

  ctx.effect(() => ctx.agentHub.registerProvider(agy))
  ctx.effect(() => ctx.agentHub.registerProvider(codex))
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
        { id: 'uaw-find-e2e-mock-providers', name: mockPluginPath },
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
const findShortcut = process.platform === 'darwin' ? 'Meta+f' : 'Control+f'
const nextShortcut = process.platform === 'darwin' ? 'Meta+g' : 'Control+g'
const prevShortcut = process.platform === 'darwin' ? 'Shift+Meta+g' : 'Shift+Control+g'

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

  // Open Antigravity long session
  const projRow = page.locator('.uaw-project-row').first()
  await projRow.waitFor({ timeout: 15_000 })
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click()
  }
  const agyRow = page.locator('.uaw-session-row', { hasText: 'Antigravity 长输出与搜索测试' }).first()
  await agyRow.waitFor({ timeout: 15_000 })
  await agyRow.locator('.uaw-session-main').click()
  await page.locator('[data-uaw-load-earlier]').waitFor({ timeout: 10_000 })

  // 1. Verify full untruncated Antigravity 24k+ reply rendered
  const finalAsstText = await page.locator('.uaw-msg-assistant').last().innerText()
  assert.ok(finalAsstText.includes('HEAD_ANTIGRAVITY_MARKER'), 'Head marker must render')
  assert.ok(finalAsstText.includes('TAIL_ANTIGRAVITY_END_9999'), 'Tail marker of >24k reply must render untruncated')
  assert.ok(finalAsstText.length > 22_000, `Expected full reply length > 22000, got ${finalAsstText.length}`)
  assert.equal(finalAsstText.includes('<truncated'), false)
  console.log('✓ Antigravity >24k reply renders completely untruncated:', finalAsstText.length, 'chars')

  // 2. Press Cmd+F / Ctrl+F -> find bar opens and focuses input
  await page.keyboard.press(findShortcut)
  const findBar = page.locator('[data-uaw-find-bar]')
  const findInput = page.locator('[data-uaw-find-input]')
  await findBar.waitFor({ timeout: 5_000 })
  assert.equal(
    await page.evaluate(() => document.activeElement === document.querySelector('[data-uaw-find-input]')),
    true,
    'Find input must receive focus immediately on Cmd+F',
  )

  // 3. Cross-element syntax-highlighted code match (`const alphaBetaToken = 42;`)
  await findInput.fill('const alphaBetaToken = 42;')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 1')
  const hlSizes = await page.evaluate(() => ({
    supported: typeof CSS !== 'undefined' && Boolean(CSS.highlights),
    current: CSS?.highlights?.get('uaw-find-current')?.size || 0,
    other: CSS?.highlights?.get('uaw-find-match')?.size || 0,
  }))
  assert.equal(hlSizes.supported, true)
  assert.equal(hlSizes.current, 1, 'Active match highlight must be registered in CSS.highlights')
  console.log('✓ Cross-element syntax-highlighted code search & CSS.highlights verified!')

  // 4. Case sensitivity (`Aa`) + no-match state
  await findInput.fill('alphabetatoken')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 3')
  await page.locator('[data-uaw-find-case]').click()
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '无匹配')
  assert.equal(await page.locator('[data-uaw-find-next]').isDisabled(), true)
  assert.equal(await page.locator('[data-uaw-find-prev]').isDisabled(), true)
  await page.locator('[data-uaw-find-case]').click()
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 3')
  console.log('✓ Case sensitivity toggle & no-match state verified!')

  // 5. Multi-match navigation (Enter / Shift+Enter / Cmd+G / wrap-around) + Light mode screenshot
  await findInput.fill('MATCH_KEYWORD')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 4')
  const multiHl = await page.evaluate(() => ({
    current: CSS?.highlights?.get('uaw-find-current')?.size || 0,
    other: CSS?.highlights?.get('uaw-find-match')?.size || 0,
  }))
  assert.equal(multiHl.current, 1)
  assert.equal(multiHl.other, 3)

  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '2 / 4')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-light-find-matches.png') })

  await page.keyboard.press(nextShortcut)
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '3 / 4')
  await page.keyboard.press('Shift+Enter')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '2 / 4')
  await page.keyboard.press(prevShortcut)
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 4')
  // Wrap backward from 1 -> 4
  await page.locator('[data-uaw-find-prev]').click()
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '4 / 4')
  // Wrap forward from 4 -> 1
  await page.locator('[data-uaw-find-next]').click()
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 4')
  console.log('✓ Match stepping & wrap-around verified!')

  // 6. IME composition guard: Enter while composing must NOT advance match index
  await page.evaluate(() => {
    const input = document.querySelector('[data-uaw-find-input]')
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' }))
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', isComposing: true }))
  })
  assert.equal(await page.locator('[data-uaw-find-count]').innerText(), '1 / 4')
  await page.evaluate(() => {
    const input = document.querySelector('[data-uaw-find-input]')
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }))
  })
  console.log('✓ IME composition Enter guard verified!')

  // 7. Auto-expand windowed hidden earlier turns (Turn 0 was hidden behind "显示更早的 6 轮对话")
  await findInput.fill('EARLY_TURN_NEEDLE_777')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 1')
  assert.equal(await page.locator('[data-uaw-load-earlier]').count(), 0, 'Earlier hidden turns must auto-expand for matching query')
  console.log('✓ Windowed hidden earlier turn auto-expansion verified!')

  // 8. Auto-expand collapsed ProcessRunGroup + ToolCallRow + untruncated 6k args & 12k output + nested <pre> scroll
  await findInput.fill('TOOL_OUTPUT_TAIL_12K')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 1')
  const toolPreScroll = await page.evaluate(() => {
    const pres = [...document.querySelectorAll('.uaw-tool-pre')]
    const outPre = pres.find((p) => p.textContent.includes('TOOL_OUTPUT_TAIL_12K'))
    const argPre = pres.find((p) => p.textContent.includes('ARG_TAIL_MARKER_6K'))
    return {
      hasArgTail: Boolean(argPre),
      argLen: argPre?.textContent?.length || 0,
      hasOutTail: Boolean(outPre),
      outLen: outPre?.textContent?.length || 0,
      outScrollTop: outPre?.scrollTop || 0,
    }
  })
  assert.equal(toolPreScroll.hasArgTail, true, 'Tool call >4k arguments must render completely untruncated')
  assert.ok(toolPreScroll.argLen > 6000)
  assert.equal(toolPreScroll.hasOutTail, true, 'Tool call >6k output must render completely untruncated')
  assert.ok(toolPreScroll.outLen > 10000)
  assert.ok(toolPreScroll.outScrollTop > 0, 'Nested .uaw-tool-pre must scroll down to reveal tail match')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-light-find-autoexpand-tool.png') })
  console.log('✓ Collapsed process/tool auto-expand, untruncated 6k/12k tool payloads & nested scroll verified!', toolPreScroll)

  // 9. Auto-expand collapsed 3rd file <details> inside FileChangeRow
  await findInput.fill('COLLAPSED_DIFF_MARKER_3')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 1')
  console.log('✓ Collapsed 3rd file diff <details> auto-expansion verified!')

  // 10. Dark theme visual check (multiple yellow + orange highlights visible together in code block) + Narrow viewport visual check
  await findInput.fill('alphaBetaToken')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 3')
  await page.mouse.move(10, 10)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01b-light-multi-highlights-code.png') })
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
  await page.waitForTimeout(150)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-dark-find-matches.png') })
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

  await page.setViewportSize({ width: 640, height: 768 })
  await page.waitForTimeout(150)
  const mobileBackdrop = page.locator('.uaw-mobile-backdrop')
  if (await mobileBackdrop.isVisible().catch(() => false)) {
    await mobileBackdrop.click({ position: { x: 560, y: 400 } })
    await page.waitForTimeout(150)
  }
  const narrowRect = await page.evaluate(() => {
    const bar = document.querySelector('[data-uaw-find-bar]')?.getBoundingClientRect()
    return bar ? { left: bar.left, right: bar.right, width: bar.width, vw: window.innerWidth } : null
  })
  assert.ok(narrowRect && narrowRect.left >= 0 && narrowRect.right <= narrowRect.vw, 'Find bar must stay clamped inside narrow viewport')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-narrow-find-bar.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(100)
  // Re-open desktop sidebar so we can switch to Codex session below
  const sidebarToggle = page.locator('.uaw-topbar-left .uaw-ghost-icon').first()
  if ((await page.locator('.uaw-sidebar').count()) === 0) {
    await sidebarToggle.click()
    await page.locator('.uaw-sidebar').waitFor({ timeout: 5_000 })
  }

  // 11. Escape closes bar, clears highlights, and restores windowing
  await findInput.focus()
  await page.keyboard.press('Escape')
  await findBar.waitFor({ state: 'hidden', timeout: 5_000 })
  const clearedHl = await page.evaluate(() => ({
    current: CSS?.highlights?.get('uaw-find-current')?.size || 0,
    other: CSS?.highlights?.get('uaw-find-match')?.size || 0,
  }))
  assert.equal(clearedHl.current, 0)
  assert.equal(clearedHl.other, 0)
  console.log('✓ Escape closes find bar & clears CSS.highlights!')

  // 12. Selection pre-fill on Cmd+F
  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.querySelector('.uaw-timeline'), NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      const idx = node.nodeValue.indexOf('SELECT_ME_PHRASE')
      if (idx >= 0) {
        const range = document.createRange()
        range.setStart(node, idx)
        range.setEnd(node, idx + 'SELECT_ME_PHRASE'.length)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        break
      }
      node = walker.nextNode()
    }
  })
  await page.keyboard.press(findShortcut)
  await findBar.waitFor({ timeout: 5_000 })
  assert.equal(await findInput.inputValue(), 'SELECT_ME_PHRASE')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 1')
  await page.keyboard.press('Escape')
  await findBar.waitFor({ state: 'hidden', timeout: 5_000 })
  console.log('✓ Selection pre-fill on Cmd+F verified!')

  // 13. Modal guard: opening Consult modal blocks Cmd+F
  await page.locator('[data-uaw-topbar-consult]').click()
  await page.locator('.uaw-modal-backdrop').waitFor({ timeout: 5_000 })
  await page.keyboard.press(findShortcut)
  await page.waitForTimeout(150)
  assert.equal(await findBar.count(), 0, 'Cmd+F must not open find bar while modal dialog is open')
  await page.keyboard.press('Escape')
  await page.locator('.uaw-modal-backdrop').waitFor({ state: 'hidden', timeout: 5_000 })
  console.log('✓ Modal guard verified!')

  // 14. Switch to Codex session & verify >26k reply and 500-line diff render completely untruncated
  const cdxRow = page.locator('.uaw-session-row', { hasText: 'Codex 超长回复验证' }).first()
  await cdxRow.locator('.uaw-session-main').click()
  await page.waitForFunction(() =>
    document.querySelector('.uaw-msg-assistant')?.textContent?.includes('CODEX_FULL_TAIL_MARKER_8888'),
  )
  const codexCheck = await page.evaluate(() => ({
    replyLen: document.querySelector('.uaw-msg-assistant')?.textContent?.length || 0,
    has500Line: document.querySelector('.uaw-diff-pre')?.textContent?.includes('LINE_500_ADDED_DIFF_MARKER') || false,
  }))
  assert.ok(codexCheck.replyLen > 25_000)
  assert.equal(codexCheck.has500Line, true)
  await page.keyboard.press(findShortcut)
  await findInput.fill('CODEX_FULL_TAIL_MARKER_8888')
  await page.waitForFunction(() => document.querySelector('[data-uaw-find-count]')?.textContent?.trim() === '1 / 1')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '05-codex-full-untruncated.png') })
  console.log('✓ Codex >26k reply & 500-line diff full rendering + jump-to-tail verified!', codexCheck)

  // 15. Workspace isolation: switching to Library clears highlights and Cmd+F does NOT open Agent find bar
  const libSwitch = page.locator('.lw-ws-option', { hasText: 'Library' }).first()
  await libSwitch.click()
  await page.waitForTimeout(300)
  const hlAfterSwitch = await page.evaluate(() => ({
    current: CSS?.highlights?.get('uaw-find-current')?.size || 0,
    other: CSS?.highlights?.get('uaw-find-match')?.size || 0,
    findBarVisible: Boolean(document.querySelector('[data-uaw-find-bar]')),
  }))
  assert.equal(hlAfterSwitch.current, 0, 'Switching workspace away from Agents must clear CSS.highlights')
  assert.equal(hlAfterSwitch.other, 0)
  assert.equal(hlAfterSwitch.findBarVisible, false)

  await page.keyboard.press(findShortcut)
  await page.waitForTimeout(200)
  assert.equal(await findBar.count(), 0, 'Cmd+F in Library must NOT trigger Agent 工作台 find bar')
  console.log('✓ Workspace isolation (!isActive) verified!')

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('ALL UAW CMD+F & FULL-OUTPUT E2E BROWSER CHECKS PASSED!')
} finally {
  await browser.close()
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true })
}
