/**
 * End-to-End Browser Verification for Window-Level File Drag-and-Drop Attachments:
 * 1. Agent 工作台 Hero page:
 *    - Dragging external files onto the Hero background (outside composer card) shows the drop overlay
 *      (`[data-uaw-file-drop-overlay="ready"]`) and highlights the composer card.
 *    - Dropping both a code file (`notes.py`, empty browser MIME) and an image (`diagram.png`) attaches
 *      both as chips (paperclip chip + image thumbnail), clears the overlay, and does NOT duplicate.
 *    - Sending from Hero creates the session and dispatches `turns.send` with both attachments intact on disk.
 * 2. Agent 工作台 Active Session:
 *    - Dragging a file onto the timeline area (`.uaw-timeline`, far outside composer) shows the drop overlay
 *      in both Light and Dark themes (with optional `--shots <dir>` screenshots).
 *    - Dropping directly onto `.uaw-composer-card` uploads exactly ONCE and clears the workspace overlay.
 *    - Internal sidebar drag (`text/plain`, no `Files`) does NOT trigger the file-drop overlay.
 *    - Dropping a directory (`webkitGetAsEntry().isDirectory = true`) displays a clear Chinese warning.
 *    - Switching between sessions isolates unsent attachments and preserves them when returning.
 * 3. QuickChatView (`?view=quick-chat`):
 *    - Dragging a file onto `.qchat-body` shows the compact drop overlay and attaches the file to the composer.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const temp = await mkdtemp(join(tmpdir(), 'uaw-file-drop-e2e-'))
const home = join(temp, 'dsh-home')
const demoCwd = join(temp, 'demo-project')
const mockPluginPath = join(temp, 'mock-drop-plugin.mjs')
const overlay = join(temp, 'uaw-drop.patch.json')
await mkdir(home, { recursive: true })
await mkdir(demoCwd, { recursive: true })

const mockPluginSource = `
export const name = 'uaw-e2e-mock-drop'
export const inject = ['agentHub', 'connection']

export async function apply(ctx) {
  const sessions = new Map()
  const receivedTurns = []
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
      sessionArchive: 'overlay',
      streaming: true,
      interrupt: true,
      steerWhileRunning: false,
      imageAttachments: true,
      fileReferences: true,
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
      const nativeSessionId = 'agy-drop-' + (seq++)
      const rec = {
        nativeSessionId,
        title: title || '拖拽附件测试会话 ' + nativeSessionId,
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
      const atts = Array.isArray(input.attachments) ? input.attachments : []
      receivedTurns.push({ nativeSessionId, turnId, text, attachments: atts })
      const userItem = { id: turnId + '-u', type: 'user_message', text, attachments: atts }
      const replyItem = {
        id: turnId + '-a',
        type: 'assistant_message',
        text: '已收到 ' + atts.length + ' 个附件：' + atts.map((a) => a.name).join(', '),
        streaming: false,
      }
      const turn = { id: turnId, status: 'completed', items: [userItem, replyItem] }
      rec.turns.push(turn)
      rec.status = 'idle'
      rec.updatedAt = new Date().toISOString()
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [{ ...userItem }],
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
      return { turnId }
    },
  }

  ctx.effect(() => ctx.agentHub.registerProvider(agy))

  await ctx.agentHub.createSession({
    providerId: 'antigravity',
    cwd: ${JSON.stringify(demoCwd)},
    title: '历史对照会话 B',
  })

  ctx.connection.fetch.register({
    path: '/api/mock-drop.turns',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      return Response.json({ turns: receivedTurns })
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
        { id: 'uaw-e2e-mock-drop', name: mockPluginPath },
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

async function dispatchFileDrag(page, selector, eventType, filesSpec = []) {
  await page.evaluate(
    ({ sel, evType, specs }) => {
      const target = document.querySelector(sel)
      if (!target) throw new Error(`Missing target selector: ${sel}`)
      const dt = new DataTransfer()
      for (const spec of specs) {
        let bytes
        if (spec.base64) {
          const bin = atob(spec.base64)
          bytes = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        } else {
          bytes = new TextEncoder().encode(spec.text ?? '')
        }
        const file = new File([bytes], spec.name, { type: spec.type || '' })
        dt.items.add(file)
      }
      const ev = new DragEvent(evType, {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      })
      target.dispatchEvent(ev)
    },
    { sel: selector, evType: eventType, specs: filesSpec },
  )
}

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

  // Select our mock Antigravity provider on Hero
  const agyPill = page.locator('[data-agent-option="antigravity"]').first()
  await agyPill.waitFor({ timeout: 10_000 })
  await agyPill.click()

  // 1. Hero window-level drag-over (outside composer card) shows overlay & composer highlight
  const heroFiles = [
    { name: 'notes.py', text: 'print("siling-file-drop-ok")\n', type: '' },
    { name: 'diagram.png', base64: TINY_PNG_B64, type: 'image/png' },
  ]
  await dispatchFileDrag(page, '.uaw-hero-heading', 'dragenter', heroFiles)
  await dispatchFileDrag(page, '.uaw-hero-heading', 'dragover', heroFiles)
  await page.locator('[data-uaw-file-drop-overlay="ready"]').waitFor({ timeout: 5000 })
  const heroComposerHighlighted = await page.locator('.uaw-composer-card.is-file-drag-over').count()
  assert.equal(heroComposerHighlighted, 1, 'Composer card should highlight during workspace file drag')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-hero-drag-overlay-light.png') })

  // Drop onto Hero heading (outside composer!)
  await dispatchFileDrag(page, '.uaw-hero-heading', 'drop', heroFiles)
  await page.locator('[data-uaw-file-drop-overlay]').waitFor({ state: 'hidden', timeout: 5000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-attachment-chip]').length === 2, null, {
    timeout: 10_000,
  })
  const heroChipNames = await page
    .locator('[data-uaw-attachment-chip]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-uaw-attachment-chip')))
  assert.deepEqual(heroChipNames, ['notes.py', 'diagram.png'])
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-hero-attached-chips-light.png') })

  // Send from Hero -> verifies both attachments delivered & exact Python bytes preserved on disk
  const heroInput = page.locator('[data-composer-input]')
  await heroInput.fill('请查看我拖进来的两个附件')
  await heroInput.press('Enter')
  await page.locator('.uaw-session-stage').waitFor({ timeout: 10_000 })
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn.is-completed').length === 1, null, { timeout: 10_000 })

  const turnsRes1 = await page.evaluate(async () => (await fetch('api/mock-drop.turns')).json())
  assert.equal(turnsRes1.turns.length, 1)
  assert.equal(turnsRes1.turns[0].attachments.length, 2)
  const pyAtt = turnsRes1.turns[0].attachments.find((a) => a.name === 'notes.py')
  assert.ok(pyAtt?.path, 'notes.py attachment should have saved disk path')
  assert.equal(await readFile(pyAtt.path, 'utf8'), 'print("siling-file-drop-ok")\n')

  // 2. Active Session: drag over conversation timeline (outside composer), verify overlay in Light & Dark
  const timelineFile = [{ name: 'paper-report.md', text: '# 实验报告\n内容正常\n', type: 'text/markdown' }]
  await dispatchFileDrag(page, '.uaw-timeline', 'dragenter', timelineFile)
  await dispatchFileDrag(page, '.uaw-timeline', 'dragover', timelineFile)
  await page.locator('[data-uaw-file-drop-overlay="ready"]').waitFor({ timeout: 5000 })

  // Switch to dark theme while overlay is visible to verify dark-mode contrast visually
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-session-drag-overlay-dark.png') })

  // Drop onto timeline
  await dispatchFileDrag(page, '.uaw-timeline', 'drop', timelineFile)
  await page.locator('[data-uaw-file-drop-overlay]').waitFor({ state: 'hidden', timeout: 5000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-attachment-chip]').length === 1, null, {
    timeout: 10_000,
  })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-session-attached-chip-dark.png') })

  // Restore light theme
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

  // 3. Drop directly onto `.uaw-composer-card` -> must upload ONCE (not twice!) AND clear parent overlay
  const composerFile = [{ name: 'config.json', text: '{"ok":true}\n', type: 'application/json' }]
  await dispatchFileDrag(page, '.uaw-composer-card', 'dragenter', composerFile)
  await dispatchFileDrag(page, '.uaw-composer-card', 'dragover', composerFile)
  await page.locator('[data-uaw-file-drop-overlay="ready"]').waitFor({ timeout: 5000 })
  await dispatchFileDrag(page, '.uaw-composer-card', 'drop', composerFile)
  await page.locator('[data-uaw-file-drop-overlay]').waitFor({ state: 'hidden', timeout: 5000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-attachment-chip]').length === 2, null, {
    timeout: 10_000,
  })
  // Give a brief pause to verify no duplicate second upload arrives
  await page.waitForTimeout(350)
  assert.equal(await page.locator('[data-uaw-attachment-chip]').count(), 2, 'Dropping on composer must NOT double-upload')

  // 4. Internal sidebar text/plain drag MUST NOT trigger the file-drop overlay
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.setData('text/plain', 'antigravity:local:demo')
    const target = document.querySelector('.uaw-timeline')
    target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  assert.equal(await page.locator('[data-uaw-file-drop-overlay]').count(), 0, 'Internal text drag must not trigger overlay')

  // 5. Dropping a directory shows a clear error banner without crashing
  await page.evaluate(() => {
    const target = document.querySelector('.uaw-timeline')
    const fakeDt = {
      types: ['Files'],
      dropEffect: 'none',
      items: [
        {
          kind: 'file',
          webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }),
          getAsFile: () => new File([], 'my-folder'),
        },
      ],
      files: [new File([], 'my-folder')],
    }
    const dropEv = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(dropEv, 'dataTransfer', { value: fakeDt })
    target.dispatchEvent(dropEv)
  })
  await page.locator('[data-uaw-upload-error]').waitFor({ timeout: 5000 })
  const dirErrText = await page.locator('[data-uaw-upload-error]').textContent()
  assert.match(dirErrText, /暂不支持直接拖入文件夹/)

  // 6. Session switching isolates unsent attachments and preserves them on return
  const projRow = page.locator('.uaw-project-row').first()
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click()
  }
  const sessionBRow = page.locator('.uaw-session-row', { hasText: '历史对照会话 B' }).first()
  await sessionBRow.waitFor({ timeout: 10_000 })
  await sessionBRow.locator('.uaw-session-main').click()
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-attachment-chip]').length === 0, null, {
    timeout: 5000,
  })
  // Return to Session A -> 2 unsent attachments are still preserved!
  const sessionARow = page.locator('.uaw-session-row', { hasText: '拖拽附件测试会话' }).first()
  await sessionARow.waitFor({ timeout: 10_000 })
  await sessionARow.locator('.uaw-session-main').click()
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-attachment-chip]').length === 2, null, {
    timeout: 5000,
  })

  // 7. QuickChatView (`?view=quick-chat`) window-level file drop
  const origin = new URL(url).origin
  await page.goto(`${origin}/?view=quick-chat`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-quick-chat="true"]').waitFor({ timeout: 15_000 })
  await page.locator('.qchat-body').waitFor({ timeout: 10_000 })
  const qFile = [{ name: 'quick-note.txt', text: 'hello quick chat\n', type: 'text/plain' }]
  await dispatchFileDrag(page, '.qchat-body', 'dragenter', qFile)
  await dispatchFileDrag(page, '.qchat-body', 'dragover', qFile)
  await page.locator('[data-uaw-file-drop-overlay="ready"]').waitFor({ timeout: 5000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '05-quickchat-drag-overlay.png') })
  await dispatchFileDrag(page, '.qchat-body', 'drop', qFile)
  await page.locator('[data-uaw-file-drop-overlay]').waitFor({ state: 'hidden', timeout: 5000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-uaw-attachment-chip]').length === 1, null, {
    timeout: 10_000,
  })
  const qChipName = await page.locator('[data-uaw-attachment-chip]').first().getAttribute('data-uaw-attachment-chip')
  assert.equal(qChipName, 'quick-note.txt')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('ALL FILE DROP BROWSER E2E CHECKS PASSED')
} finally {
  await browser.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true })
}
