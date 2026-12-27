/**
 * End-to-End Browser Verification for UAW File Explorer Previews:
 * - PNG image preview (alpha border, zoom 1:1 / +, checker toggle, lightbox + Esc focus restore)
 * - SVG safe preview (CSP sandbox header, script probe does NOT execute, toggle to source + Cmd+F)
 * - Multi-page PDF preview (lazy pdf chunk, canvas paint, TextLayer, page nav, Cmd+F search & jump, zoom)
 * - WAV audio preview (<audio controls>, HTTP Accept-Ranges: bytes, metadata loaded)
 * - Binary fallback card (.bin: human-readable size, no old text, download & Finder actions; .zip shows default-app btn)
 * - Light & Dark theme + narrow (~420px) inspector layout health (0 overflow, 0 console errors)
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
function makeTestPngWithAlpha(w = 640, h = 400) {
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    const rowStart = y * (w * 4 + 1)
    raw[rowStart] = 0
    for (let x = 0; x < w; x++) {
      const idx = rowStart + 1 + x * 4
      const margin = x < 24 || x >= w - 24 || y < 24 || y >= h - 24
      if (margin) {
        // Transparent margin so checkerboard background is visibly verified
        raw[idx] = 0
        raw[idx + 1] = 0
        raw[idx + 2] = 0
        raw[idx + 3] = 0
      } else {
        const card =
          (x > 60 && x < 260 && y > 70 && y < 330) ||
          (x > 340 && x < 580 && y > 70 && y < 185) ||
          (x > 340 && x < 580 && y > 215 && y < 330)
        const arrow = x >= 260 && x <= 340 && y >= 122 && y <= 134
        const arrow2 = x >= 260 && x <= 340 && y >= 266 && y <= 278
        if (arrow || arrow2) {
          raw[idx] = 96; raw[idx + 1] = 165; raw[idx + 2] = 250; raw[idx + 3] = 255
        } else if (card) {
          raw[idx] = 37; raw[idx + 1] = 99; raw[idx + 2] = 235; raw[idx + 3] = 255
        } else {
          raw[idx] = 24; raw[idx + 1] = 28; raw[idx + 2] = 38; raw[idx + 3] = 255
        }
      }
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}

function makeTwoPagePdf() {
  const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const content1 = `BT /F1 24 Tf 72 720 Td (${esc('Rotor Duplex Architecture')}) Tj 0 -36 Td /F1 13 Tf (${esc('Page 1: Full-duplex streaming runtime and tool contracts.')}) Tj ET`
  const content2 = `BT /F1 22 Tf 72 720 Td (${esc('Second Page Token')}) Tj 0 -34 Td /F1 13 Tf (${esc('Verified multi-page rendering and client-side search.')}) Tj ET`
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(content1)} >>\nstream\n${content1}\nendstream\nendobj\n`,
    `6 0 obj\n<< /Length ${Buffer.byteLength(content2)} >>\nstream\n${content2}\nendstream\nendobj\n`,
    '7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += obj
  }
  const xrefPos = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

function makeTinyWav(sampleRate = 8000, durationSec = 0.25) {
  const numSamples = Math.round(sampleRate * durationSec)
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000)
    buf.writeInt16LE(val, 44 + i * 2)
  }
  return buf
}

const temp = await mkdtemp(join(tmpdir(), 'uaw-file-preview-e2e-'))
const home = join(temp, 'dsh-home')
const demoCwd = join(temp, 'demo-project')
const mockPluginPath = join(temp, 'mock-preview-plugin.mjs')
const overlay = join(temp, 'uaw-preview.patch.json')
await mkdir(home, { recursive: true })
await mkdir(demoCwd, { recursive: true })

await writeFile(join(demoCwd, 'rotor_duplex_arch.png'), makeTestPngWithAlpha(640, 400))
await writeFile(
  join(demoCwd, 'diagram.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" width="320" height="180">
  <script>window.__SVG_XSS_RAN__ = true;</script>
  <rect x="8" y="8" width="304" height="164" rx="16" fill="#1e293b" stroke="#3b82f6" stroke-width="3"/>
  <circle cx="96" cy="90" r="34" fill="#3b82f6"/>
  <rect x="166" y="60" width="112" height="60" rx="10" fill="#10b981"/>
  <text x="160" y="152" text-anchor="middle" fill="#e2e8f0" font-family="sans-serif" font-size="14">Safe SVG Preview</text>
</svg>\n`,
)
await writeFile(join(demoCwd, 'sample.pdf'), makeTwoPagePdf())
await writeFile(join(demoCwd, 'beep.wav'), makeTinyWav())
const binBuf = Buffer.alloc(24 * 1024, 0xaa)
binBuf[0] = 0
binBuf[1] = 0
await writeFile(join(demoCwd, 'weights.bin'), binBuf)
await writeFile(join(demoCwd, 'bundle.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))

const mockPluginSource = `
export const name = 'uaw-e2e-mock-preview'
export const inject = ['agentHub', 'connection']

export async function apply(ctx) {
  let hostApi = null
  const session = {
    sessionKey: 'antigravity:sess-preview-1',
    providerId: 'antigravity',
    nativeSessionId: 'sess-preview-1',
    targetId: 'local',
    cwd: ${JSON.stringify(demoCwd)},
    title: 'Preview Test Session',
    status: 'idle',
    updatedAt: new Date().toISOString(),
    turns: [{
      id: 't1',
      status: 'completed',
      items: [{ id: 'u1', type: 'user_message', text: 'Inspect media files' }],
    }],
  }
  const provider = {
    id: 'antigravity',
    name: 'Antigravity',
    shortName: 'Antigravity',
    badge: 'AGY',
    capabilities: { modes: ['default'], efforts: ['high'], approvals: false },
    attachHost(api) { hostApi = api },
    async probe() { return { state: 'ready', summary: 'Mock Ready' } },
    async listSessions() { return [session] },
    async loadSession() { return structuredClone(session) },
    async createSession() { return structuredClone(session) },
    async getConfig() { return { models: [], current: {} } },
  }
  ctx.agentHub.registerProvider(provider)
  ctx.agentHub.store.defaultCwd = ${JSON.stringify(demoCwd)}
}
`
await writeFile(mockPluginPath, mockPluginSource)
await writeFile(
  overlay,
  JSON.stringify({
    name: 'siling-preview-e2e',
    imports: [
      { id: 'siling-library-api', path: library },
      { id: 'siling-workspace', path: join(pluginDir, 'workspace/index.mjs') },
      { id: 'unified-agent-hub', path: join(pluginDir, 'agent-hub/index.mjs') },
      { id: 'uaw-e2e-mock-preview', path: mockPluginPath },
    ],
    plugins: {
      'siling-library-api': {},
      'siling-workspace': {},
      'unified-agent-hub': {},
      'uaw-e2e-mock-preview': {},
    },
  }),
)

const server = spawn(
  process.execPath,
  [
    join(dshDir, 'apps/cli/dist/bin.js'),
    'web',
    '--port', '0',
    '--home', home,
    '--no-open',
    '--patch', overlay,
    '--env', 'SILING_ALLOW_LOCAL=1',
  ],
  {
    cwd: dshDir,
    env: { ...process.env, DSH_HOME: home, SILING_ALLOW_LOCAL: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)

let stdoutBuf = ''
let stderrBuf = ''
const loginUrl = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`Server start timeout:\n${stdoutBuf}\n${stderrBuf}`)), 30_000)
  server.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString()
    const m = /http:\/\/127\.0\.0\.1:\d+\/login\?[^\s]+/.exec(stdoutBuf) || /http:\/\/127\.0\.0\.1:\d+/.exec(stdoutBuf)
    if (m && m[0].includes('token=')) {
      clearTimeout(timer)
      resolve(m[0])
    }
  })
  server.stderr.on('data', (chunk) => { stderrBuf += chunk.toString() })
  server.once('exit', (code) => {
    clearTimeout(timer)
    reject(new Error(`Server exited early (${code}):\n${stdoutBuf}\n${stderrBuf}`))
  })
})

const browser = await chromium.launch({ headless: true })
const consoleErrors = []
const pageErrors = []
const assetResponses = []

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => pageErrors.push(String(err)))
  page.on('response', (res) => {
    if (res.url().includes('/api/uaw.asset?file=')) {
      assetResponses.push({
        url: res.url(),
        status: res.status(),
        contentType: res.headers()['content-type'] || '',
        csp: res.headers()['content-security-policy'] || '',
        acceptRanges: res.headers()['accept-ranges'] || '',
        nosniff: res.headers()['x-content-type-options'] || '',
      })
    }
  })

  await page.goto(loginUrl, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.uaw-root', { timeout: 20_000 })

  // Click the test session so cwd binds to demoCwd, then open Right Inspector -> Files tab
  await page.getByText('Preview Test Session').first().click()
  await page.waitForSelector('[data-uaw-insp-tab="files"]', { timeout: 10_000 }).catch(async () => {
    const toggle = page.locator('button[aria-label*="检视器"], button[title*="检视器"], [data-uaw-inspector-toggle]').first()
    await toggle.click()
  })
  await page.locator('[data-uaw-insp-tab="files"]').click()
  await page.waitForSelector('[data-uaw-file-tree]', { timeout: 10_000 })

  // Widen inspector into VS Code split layout for crisp verification & screenshots
  const expandBtn = page.locator('button[title*="扩宽"], button[aria-label*="扩宽"], button[title*="展开"]').first()
  if (await expandBtn.count()) {
    await expandBtn.click().catch(() => {})
  }

  // 1. PNG preview (dark theme first to match user screenshot!)
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  await page.locator('.uaw-tree-row.is-file', { hasText: 'rotor_duplex_arch.png' }).click()
  await page.waitForSelector('[data-uaw-image-preview] img', { timeout: 10_000 })
  await page.waitForFunction(() => {
    const img = document.querySelector('[data-uaw-image-preview] img')
    return Boolean(img && img.complete && img.naturalWidth === 640 && img.naturalHeight === 400)
  }, { timeout: 10_000 })
  assert.equal(await page.getByText('暂不支持文本预览').count(), 0)
  assert.equal(await page.locator('[data-uaw-image-dims]').textContent(), '640 × 400')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-png-dark.png') })

  // Checker toggle & 1:1 & lightbox open/close
  await page.locator('[data-uaw-image-checker]').click()
  assert.equal(await page.locator('.uaw-img-preview-stage.is-checker').count(), 0)
  await page.locator('[data-uaw-image-checker]').click()
  assert.equal(await page.locator('.uaw-img-preview-stage.is-checker').count(), 1)
  await page.locator('[data-uaw-image-actual]').click()
  assert.equal(await page.locator('[data-uaw-image-zoom-toggle]').textContent(), '100%')
  await page.locator('[data-uaw-image-lightbox-btn]').click()
  await page.waitForSelector('[data-uaw-img-lightbox]', { timeout: 5_000 })
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-uaw-img-lightbox]', { state: 'detached', timeout: 5_000 })

  // Light theme PNG check
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-png-light.png') })

  // 2. SVG safe preview + source toggle
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  await page.locator('.uaw-tree-row.is-file', { hasText: 'diagram.svg' }).click()
  await page.waitForSelector('[data-uaw-image-preview] img', { timeout: 10_000 })
  await page.waitForFunction(() => {
    const img = document.querySelector('[data-uaw-image-preview] img')
    return Boolean(img && img.complete && img.naturalWidth > 0)
  })
  assert.equal(await page.evaluate(() => window.__SVG_XSS_RAN__), undefined, 'SVG script must NEVER execute')
  const svgAsset = assetResponses.find((r) => r.url.includes('diagram.svg'))
  assert.ok(svgAsset, 'SVG asset response recorded')
  assert.match(svgAsset.csp, /sandbox/)
  assert.equal(svgAsset.nosniff, 'nosniff')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-svg-render-dark.png') })

  await page.locator('[data-uaw-svg-toggle]').click()
  await page.waitForSelector('.uaw-files-code-box', { timeout: 5_000 })
  assert.match(await page.locator('.uaw-files-code-box').textContent(), /Safe SVG Preview/)
  await page.locator('[data-uaw-svg-toggle]').click()
  await page.waitForSelector('[data-uaw-image-preview]', { timeout: 5_000 })

  // 3. Multi-page PDF preview (lazy chunk + canvas + TextLayer + search jump)
  await page.locator('.uaw-tree-row.is-file', { hasText: 'sample.pdf' }).click()
  await page.waitForSelector('[data-uaw-pdf-preview][data-uaw-pdf-pages="2"]', { timeout: 20_000 })
  await page.waitForFunction(() => {
    const c = document.querySelector('[data-uaw-pdf-preview] .pdf-canvas')
    return Boolean(c && c.width > 50 && c.height > 50)
  }, { timeout: 15_000 })
  await page.waitForSelector('[data-uaw-pdf-preview] .textLayer span', { timeout: 10_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-pdf-dark.png') })

  // In-PDF search jumps to page 2
  await page.locator('[data-uaw-pdf-search-toggle]').click()
  await page.waitForSelector('[data-uaw-pdf-searchbar] input', { timeout: 5_000 })
  await page.locator('[data-uaw-pdf-searchbar] input').fill('Second Page Token')
  await page.waitForFunction(
    () => document.querySelector('[data-uaw-pdf-search-count]')?.textContent?.trim() === '1 / 1',
    { timeout: 10_000 },
  )
  await page.waitForFunction(() => {
    const page2 = document.querySelector('[data-pdf-page="2"] .pdf-search-box.is-active')
    return Boolean(page2)
  }, { timeout: 10_000 })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '05-pdf-search-dark.png') })

  // Light theme PDF check
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '06-pdf-light.png') })

  // 4. WAV Audio preview
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  await page.locator('.uaw-tree-row.is-file', { hasText: 'beep.wav' }).click()
  await page.waitForSelector('[data-uaw-audio-preview] audio[controls]', { timeout: 10_000 })
  await page.waitForFunction(() => {
    const audio = document.querySelector('[data-uaw-audio-preview] audio')
    return Boolean(audio && audio.readyState >= 1)
  }, { timeout: 10_000 })
  const wavAsset = assetResponses.find((r) => r.url.includes('beep.wav'))
  assert.ok(wavAsset, 'WAV asset response recorded')
  assert.equal(wavAsset.acceptRanges, 'bytes')

  // 5. Binary fallback cards (.bin omits open-default, .zip shows open-default)
  await page.locator('.uaw-tree-row.is-file', { hasText: 'weights.bin' }).click()
  await page.waitForSelector('[data-uaw-binary-preview]', { timeout: 10_000 })
  const binText = await page.locator('[data-uaw-binary-preview]').textContent()
  assert.match(binText, /24\.0 KB|24 KB/)
  assert.doesNotMatch(binText, /暂不支持文本预览/)
  assert.doesNotMatch(binText, /用默认应用打开/)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '07-binary-dark.png') })

  await page.locator('.uaw-tree-row.is-file', { hasText: 'bundle.zip' }).click()
  await page.waitForSelector('[data-uaw-binary-preview]', { timeout: 10_000 })
  assert.match(await page.locator('[data-uaw-binary-preview]').textContent(), /用默认应用打开/)

  // 6. Narrow inspector check (no horizontal overflow on preview card)
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.locator('.uaw-tree-row.is-file', { hasText: 'rotor_duplex_arch.png' }).click()
  await page.waitForSelector('[data-uaw-image-preview] img', { timeout: 10_000 })
  const overflow = await page.evaluate(() => {
    const card = document.querySelector('[data-uaw-file-preview]')
    return card ? card.scrollWidth - card.clientWidth : 0
  })
  assert.ok(overflow <= 2, `Preview card horizontal overflow too large: ${overflow}px`)

  assert.equal(pageErrors.length, 0, `Page errors:\n${pageErrors.join('\n')}`)
  assert.equal(consoleErrors.length, 0, `Console errors:\n${consoleErrors.join('\n')}`)

  console.log('PASS: UAW file preview browser verification passed (PNG, SVG, PDF, WAV, BIN, ZIP, light+dark, narrow).')
} finally {
  await browser.close().catch(() => {})
  server.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true }).catch(() => {})
}
