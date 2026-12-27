/**
 * End-to-End Browser Verification for Click-to-Zoom Image Lightbox across ALL chat surfaces:
 * 1. Agent 工作台 Hero launchpad:
 *    - Paste image into composer -> click chip preview button -> portaled `.uaw-img-lightbox`
 *      mounts directly on `document.body`, covers full viewport, zooms in/out/toggle/reset,
 *      closes cleanly on `Esc` (restoring focus to trigger), and `×` removes without opening lightbox.
 * 2. Agent 工作台 Active Session:
 *    - Paste image -> zoom & close -> send -> click sent message thumbnail -> lightbox opens;
 *    - Click edit message -> click image chip inside edit card -> lightbox opens;
 *    - While running, enqueue message with image -> click queued tray image chip -> lightbox opens;
 *    - Click inline Markdown image in assistant message -> lightbox opens (both Light & Dark themes).
 * 3. Floating `AgentChatWindow` (inside Library):
 *    - Paste image in floating composer -> click preview -> lightbox is portaled to `document.body`
 *      covering the FULL viewport (NOT clipped inside the 460px `.acw-window`!).
 * 4. Standalone `QuickChatView` (`?view=quick-chat`):
 *    - Inject screenshot context -> click `.qchat-image-thumb-btn` -> lightbox opens full viewport;
 *    - Paste image into QuickChat composer -> click chip preview -> lightbox opens full viewport.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { library } from './library-root.mjs'
import { resolveDshDir } from './helpers/siling-browser-harness.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) await mkdir(shotsDir, { recursive: true })

// Build a crisp 320x200 gradient PNG with border grid so visual inspection catches clipping/distortion.
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crc])
}
function makeTestPngBuffer(w = 320, h = 200) {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    const rowStart = y * (w * 3 + 1)
    raw[rowStart] = 0
    for (let x = 0; x < w; x++) {
      const idx = rowStart + 1 + x * 3
      const border = x < 6 || x >= w - 6 || y < 6 || y >= h - 6
      const grid = x % 40 === 0 || y % 40 === 0
      if (border) {
        raw[idx] = 65
        raw[idx + 1] = 118
        raw[idx + 2] = 230
      } else if (grid) {
        raw[idx] = 226
        raw[idx + 1] = 232
        raw[idx + 2] = 240
      } else {
        raw[idx] = Math.round(30 + (x / w) * 195)
        raw[idx + 1] = Math.round(80 + (y / h) * 150)
        raw[idx + 2] = Math.round(220 - (x / w) * 120)
      }
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const TEST_PNG_B64 = makeTestPngBuffer(320, 200).toString('base64')
const TEST_PNG_DATA_URL = `data:image/png;base64,${TEST_PNG_B64}`

const temp = await mkdtemp(join(tmpdir(), 'uaw-img-preview-e2e-'))
const home = join(temp, 'dsh-home')
const demoCwd = join(temp, 'demo-project')
const mockPluginPath = join(temp, 'mock-img-plugin.mjs')
const overlay = join(temp, 'uaw-img.patch.json')
await mkdir(home, { recursive: true })
await mkdir(demoCwd, { recursive: true })

const mockPluginSource = `
export const name = 'uaw-e2e-mock-img'
export const inject = ['agentHub', 'connection']

export async function apply(ctx) {
  const sessions = new Map()
  let hostApi = null
  let seq = 1
  let turnSeq = 1
  let holdNextTurn = false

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
      const nativeSessionId = 'agy-img-' + (seq++)
      const rec = {
        nativeSessionId,
        title: title || '图片预览测试会话 ' + nativeSessionId,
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
      const userItem = { id: turnId + '-u', type: 'user_message', text, attachments: atts }
      const turn = { id: turnId, status: 'running', items: [userItem] }
      rec.turns.push(turn)
      rec.status = 'running'
      rec.updatedAt = new Date().toISOString()
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [{ ...userItem }],
      })
      if (!holdNextTurn) {
        const replyItem = {
          id: turnId + '-a',
          type: 'assistant_message',
          text: '图片已收到：\\n\\n![assistant-diagram](' + ${JSON.stringify(TEST_PNG_DATA_URL)} + ')',
          streaming: false,
        }
        turn.items.push(replyItem)
        turn.status = 'completed'
        rec.status = 'idle'
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'item.upsert',
          turnId,
          item: replyItem,
        })
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'turn.completed',
          turnId,
          status: 'completed',
          durationMs: 80,
        })
      }
      return { turnId }
    },
  }

  ctx.effect(() => ctx.agentHub.registerProvider(agy))

  ctx.connection.fetch.register({
    path: '/api/mock-img.hold',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(req) {
      const body = await req.json()
      holdNextTurn = Boolean(body?.hold)
      return Response.json({ holdNextTurn })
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
        { id: 'uaw-e2e-mock-img', name: mockPluginPath },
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

async function pasteImageIntoComposer(page, selector, name, base64) {
  await page.evaluate(
    ({ sel, fileName, b64 }) => {
      const target = document.querySelector(sel)
      if (!target) throw new Error(`Missing composer input: ${sel}`)
      target.focus()
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const file = new File([bytes], fileName, { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(file)
      const ev = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      })
      target.dispatchEvent(ev)
    },
    { sel: selector, fileName: name, b64: base64 },
  )
}

async function assertLightboxPortaledFullViewport(page, label) {
  await page.locator('[data-uaw-img-lightbox]').waitFor({ timeout: 5000 })
  await page
    .waitForFunction(() => {
      const img = document.querySelector('[data-uaw-img-lightbox] .uaw-img-lightbox-img')
      return Boolean(img && img.complete && img.naturalWidth > 0)
    }, null, { timeout: 5000 })
    .catch(() => {})
  const info = await page.evaluate(() => {
    const el = document.querySelector('[data-uaw-img-lightbox]')
    if (!el) return null
    const rect = el.getBoundingClientRect()
    const img = el.querySelector('.uaw-img-lightbox-img')
    const imgRect = img?.getBoundingClientRect()
    return {
      parentTag: el.parentElement?.tagName,
      rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
      vw: window.innerWidth,
      vh: window.innerHeight,
      scale: el.getAttribute('data-uaw-lightbox-scale'),
      complete: Boolean(img?.complete && img?.naturalWidth > 0),
      imgW: imgRect?.width || 0,
      imgH: imgRect?.height || 0,
    }
  })
  assert.ok(info, `${label}: lightbox must be open`)
  assert.equal(info.parentTag, 'BODY', `${label}: lightbox must portal directly under document.body`)
  assert.ok(info.rect.w >= info.vw - 2 && info.rect.h >= info.vh - 2, `${label}: lightbox must cover full viewport (${JSON.stringify(info)})`)
  assert.equal(info.complete, true, `${label}: lightbox image must load cleanly`)
  return info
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
  await page.locator('.uaw-hero').waitFor({ timeout: 15_000 })
  await page.locator('[data-agent-option="antigravity"]').first().click()

  // 1. Hero Composer: paste image -> click chip preview -> zoom -> toggle -> Esc (restores focus) -> remove without lightbox
  await pasteImageIntoComposer(page, '[data-composer-input]', 'hero-paste.png', TEST_PNG_B64)
  await page.locator('[data-uaw-attachment-preview="hero-paste.png"]').waitFor({ timeout: 10_000 })
  const heroTrigger = page.locator('[data-uaw-attachment-preview="hero-paste.png"]')
  await heroTrigger.click()
  const heroBox = await assertLightboxPortaledFullViewport(page, 'Hero pasted image')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-hero-lightbox-light.png') })

  // Zoom via + button and click image to toggle/reset
  await page.locator('[data-uaw-lightbox-zoom-in]').click()
  assert.equal(await page.locator('[data-uaw-img-lightbox]').getAttribute('data-uaw-lightbox-scale'), '1.25')
  await page.locator('.uaw-img-lightbox-img').click()
  assert.equal(await page.locator('[data-uaw-img-lightbox]').getAttribute('data-uaw-lightbox-scale'), '1')
  await page.locator('.uaw-img-lightbox-img').click()
  assert.equal(await page.locator('[data-uaw-img-lightbox]').getAttribute('data-uaw-lightbox-scale'), '2')
  const zoomedInfo = await assertLightboxPortaledFullViewport(page, 'Hero zoomed 2x')
  assert.ok(zoomedInfo.imgW > heroBox.imgW * 1.8, `Expected zoomed width > 1.8x (${zoomedInfo.imgW} vs ${heroBox.imgW})`)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-hero-lightbox-zoomed-200.png') })

  // Esc closes and restores focus to trigger
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-img-lightbox]').waitFor({ state: 'hidden', timeout: 5000 })
  const restoredLabel = await page.evaluate(() => document.activeElement?.getAttribute('data-uaw-attachment-preview'))
  assert.equal(restoredLabel, 'hero-paste.png', 'Closing lightbox via Esc must restore focus to preview trigger')

  // Remove button must NOT open lightbox
  await page.locator('[data-uaw-attachment-chip="hero-paste.png"] .uaw-chip-remove-btn').click()
  assert.equal(await page.locator('[data-uaw-attachment-chip="hero-paste.png"]').count(), 0)
  assert.equal(await page.locator('[data-uaw-img-lightbox]').count(), 0)

  // 2. Active Session: paste image -> send -> click sent thumbnail -> edit card chip -> markdown image -> queued tray chip
  await pasteImageIntoComposer(page, '[data-composer-input]', 'session-shot.png', TEST_PNG_B64)
  await page.locator('[data-uaw-attachment-preview="session-shot.png"]').waitFor({ timeout: 10_000 })
  await page.locator('[data-composer-input]').fill('请看这张截图')
  await page.locator('[data-composer-input]').press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn.is-completed').length === 1, null, { timeout: 10_000 })

  // Sent thumbnail
  await page.locator('.uaw-att-img-btn').first().click()
  await assertLightboxPortaledFullViewport(page, 'Sent message thumbnail')
  await page.locator('[data-uaw-lightbox-close]').click()
  await page.locator('[data-uaw-img-lightbox]').waitFor({ state: 'hidden', timeout: 5000 })

  // Inline markdown image in assistant reply (Dark mode)
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  await page.locator('img.uaw-md-img').first().click()
  await assertLightboxPortaledFullViewport(page, 'Assistant markdown image (dark)')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-markdown-lightbox-dark.png') })
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-img-lightbox]').waitFor({ state: 'hidden', timeout: 5000 })
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

  // Edit user message card image chip
  await page.locator('[data-uaw-msg-action="edit"]').first().click()
  await page.locator('.uaw-msg-edit-atts .uaw-chip-preview-btn').first().click()
  await assertLightboxPortaledFullViewport(page, 'Edit card attachment chip')
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-img-lightbox]').waitFor({ state: 'hidden', timeout: 5000 })
  await page.locator('[data-uaw-edit-cancel]').click()

  // Running turn -> enqueue message with pasted image -> click queued tray image chip
  await page.evaluate(() => fetch('api/mock-img.hold', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hold: true }) }))
  await page.locator('[data-composer-input]').fill('保持运行中')
  await page.locator('[data-composer-input]').press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.uaw-turn.is-running').length === 1, null, { timeout: 10_000 })
  await pasteImageIntoComposer(page, '[data-composer-input]', 'queued-shot.png', TEST_PNG_B64)
  await page.locator('[data-uaw-attachment-preview="queued-shot.png"]').waitFor({ timeout: 10_000 })
  await page.locator('[data-composer-input]').fill('排队图片消息')
  await page.locator('[data-composer-input]').press('Enter')
  await page.locator('[data-uaw-queue-image-preview="queued-shot.png"]').waitFor({ timeout: 10_000 })
  await page.locator('[data-uaw-queue-image-preview="queued-shot.png"]').click()
  await assertLightboxPortaledFullViewport(page, 'Queued tray image chip')
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-img-lightbox]').waitFor({ state: 'hidden', timeout: 5000 })

  // 3. Floating AgentChatWindow inside Library: must escape 460px `.acw-window` stacking context!
  await page.locator('.lw-ws-option', { hasText: 'Library' }).first().click()
  await page.waitForTimeout(400)
  const acwLauncher = page.locator('.acw-launcher').first()
  if (await acwLauncher.isVisible().catch(() => false)) {
    await acwLauncher.click()
  }
  await page.locator('.acw-window [data-composer-input]').waitFor({ timeout: 15_000 })
  await pasteImageIntoComposer(page, '.acw-window [data-composer-input]', 'floating-paste.png', TEST_PNG_B64)
  await page.locator('.acw-window [data-uaw-attachment-preview="floating-paste.png"]').waitFor({ timeout: 10_000 })
  await page.locator('.acw-window [data-uaw-attachment-preview="floating-paste.png"]').click()
  await assertLightboxPortaledFullViewport(page, 'Floating AgentChatWindow pasted image')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-floating-acw-lightbox.png') })
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-img-lightbox]').waitFor({ state: 'hidden', timeout: 5000 })

  // 4. Standalone QuickChatView (`?view=quick-chat`): screenshot context card + pasted image
  const origin = new URL(url).origin
  await page.setViewportSize({ width: 460, height: 680 })
  await page.goto(`${origin}/?view=quick-chat`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-quick-chat="true"]').waitFor({ timeout: 15_000 })
  await page.evaluate((dataUrl) => {
    window.dispatchEvent(new CustomEvent('siling:quick-chat-context', {
      detail: {
        attach: true,
        imageDataBase64: dataUrl,
        imageName: 'f1-screenshot.png',
        imageMimeType: 'image/png',
        sourceApp: '框选截屏',
      },
    }))
  }, TEST_PNG_DATA_URL)
  await page.locator('[data-qchat-image-preview]').waitFor({ timeout: 10_000 })
  await page.locator('[data-qchat-image-preview]').click()
  await assertLightboxPortaledFullViewport(page, 'QuickChat screenshot card (460px narrow)')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '05-quickchat-lightbox-narrow.png') })
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-img-lightbox]').waitFor({ state: 'hidden', timeout: 5000 })

  await pasteImageIntoComposer(page, '[data-composer-input]', 'quick-paste.png', TEST_PNG_B64)
  await page.locator('[data-uaw-attachment-preview="quick-paste.png"]').waitFor({ timeout: 10_000 })
  await page.locator('[data-uaw-attachment-preview="quick-paste.png"]').click()
  await assertLightboxPortaledFullViewport(page, 'QuickChat pasted image')
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-img-lightbox]').waitFor({ state: 'hidden', timeout: 5000 })

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('ALL IMAGE PREVIEW LIGHTBOX BROWSER E2E CHECKS PASSED')
} finally {
  await browser.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true })
}
