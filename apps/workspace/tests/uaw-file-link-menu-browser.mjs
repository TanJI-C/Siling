/**
 * Real Browser Verification for Local File-Link Context Menu (`UawMarkdown` + `useUawFileLinkContextMenu`).
 *
 * Tests:
 * 1. No fake `href="#file"` anywhere in DOM; absolute paths carry encoded `file://` hrefs,
 *    relative paths carry `role="link" tabindex="0"`.
 * 2. Right-clicking file links / inline code location chips opens the portaled DSH frosted-glass
 *    `UawContextMenu` above `overflow: hidden` ancestors.
 * 3. Verifies Copy Path, Copy Relative Path, Copy Path with Line, and Reveal in Finder (`files.reveal` RPC).
 * 4. Verifies Escape closes the menu and restores focus to the opener.
 * 5. Verifies error toast (`role="alert"`) + dismiss button when `files.reveal` fails.
 * 6. Verifies remote SSH target disables Finder reveal with `仅本地` hint while keeping copy enabled.
 * 7. Verifies viewport clamping near bottom-right edge and light + dark themes with screenshots.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'
import { resolveDshDir } from './helpers/siling-browser-harness.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) await mkdir(shotsDir, { recursive: true })

const WORKSPACE_CWD = '/workspace/Siling'

const cssBundle = await esbuild.build({
  stdin: {
    contents: [
      "@import './workspace/shell/style.css';",
      "@import './workspace/agents/uaw.css';",
      "@import './workspace/agents/uaw-composer-v2.css';",
      "@import './workspace/agents/uaw-sidebar-v2.css';",
      "@import './workspace/shell/siling-theme.css';",
    ].join('\n'),
    resolveDir: pluginDir,
    loader: 'css',
  },
  bundle: true,
  write: false,
  minify: true,
  loader: { '.woff2': 'dataurl' },
})

const appBundle = await esbuild.build({
  stdin: {
    contents: `
      import React, { useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { UawMarkdown } from './workspace/agents/uaw-markdown.jsx';
      import { useUawFileLinkContextMenu } from './workspace/agents/uaw-file-link-menu.jsx';
      import { UawSelectionToolbar } from './workspace/agents/uaw-side-question.jsx';

      const SAMPLE_MD = [
        '4. 给桥接上下文瘦身并修正陈旧信息：把 [SINGLE_PAPER_WORKFLOW.md](file:///workspace/Siling/docs/SINGLE_PAPER_WORKFLOW.md#L12-L24) 里的 \`PYTHONPATH=code\` 改回 \`services/library-api\`。',
        '',
        '相对路径链接：[agent-hub/index.mjs](apps/workspace/agent-hub/index.mjs)',
        '',
        '行内代码位置：\`apps/workspace/workspace/agents/uaw-markdown.jsx:130\`',
        '',
        '缺失文件链接：[MISSING_DOC.md](docs/MISSING_DOC.md)',
        '',
        '空格与中文路径：[测试 文档.md](file:///workspace/Siling/docs/%E6%B5%8B%E8%AF%95%20%E6%96%87%E6%A1%A3.md)',
      ].join('\\n');

      function App() {
        const [targetId, setTargetId] = useState('local');
        const [opened, setOpened] = useState('');
        const containerRef = useRef(null);
        const menu = useUawFileLinkContextMenu({
          cwd: ${JSON.stringify(WORKSPACE_CWD)},
          targetId,
          onOpenFile: (payload) => setOpened(JSON.stringify(payload)),
          openLabel: '在右侧预览',
        });
        return (
          <main style={{ padding: 24, maxWidth: 820, margin: '0 auto', height: '100vh', display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
              <strong style={{ fontSize: 14 }}>文件超链接右键菜单测试</strong>
              <button type="button" id="toggle-target" onClick={() => setTargetId((t) => (t === 'local' ? 'ssh-gpu-1' : 'local'))}>
                target: {targetId}
              </button>
              <span id="opened-payload" style={{ fontSize: 12, opacity: 0.7 }}>{opened}</span>
            </div>
            <div
              id="clip-box"
              ref={containerRef}
              onContextMenu={menu.handleContextMenu}
              style={{
                padding: '18px 20px',
                borderRadius: 12,
                border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.1))',
                background: 'var(--dsw-alias-bg-layer-1, #fff)',
                overflow: 'hidden',
              }}
            >
              <UawMarkdown
                text={SAMPLE_MD}
                onOpenFile={(payload) => setOpened(JSON.stringify(payload))}
              />
            </div>
            <UawSelectionToolbar
              containerRef={containerRef}
              canQuote={true}
              canSideQuestion={true}
              onQuote={() => {}}
              onSideQuestion={() => {}}
            />
            <div
              id="corner-box"
              onContextMenu={menu.handleContextMenu}
              style={{
                marginTop: 'auto',
                marginLeft: 'auto',
                padding: '6px 10px',
              }}
            >
              <a
                className="uaw-file-link"
                href="file:///workspace/Siling/docs/SINGLE_PAPER_WORKFLOW.md"
                data-uaw-file="/workspace/Siling/docs/SINGLE_PAPER_WORKFLOW.md"
                id="corner-link"
              >
                EDGE_LINK.md
              </a>
            </div>
            {menu.overlay}
          </main>
        );
      }

      createRoot(document.getElementById('root')).render(React.createElement(App));
    `,
    resolveDir: pluginDir,
    loader: 'jsx',
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  minify: false,
  target: 'es2022',
  nodePaths: [
    join(dshDir, 'node_modules/.pnpm/node_modules'),
    join(dshDir, 'node_modules'),
    join(pluginDir, 'node_modules'),
  ],
  alias: {
    react: join(dshDir, 'node_modules/.pnpm/node_modules/react'),
    'react-dom': join(dshDir, 'node_modules/.pnpm/node_modules/react-dom'),
    'react-dom/client': join(dshDir, 'node_modules/.pnpm/node_modules/react-dom/client.js'),
  },
})

const revealCalls = []
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/api/uaw.rpc' && req.method === 'POST') {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (body.op === 'files.reveal') {
      const params = { filePath: body.filePath, cwd: body.cwd, targetId: body.targetId }
      revealCalls.push(params)
      const fp = String(params.filePath || '')
      if (fp.includes('MISSING_DOC.md')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: `文件或目录不存在：${fp}` }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: fp }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'unsupported rpc' }))
    return
  }
  if (url.pathname === '/bundle.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
    res.end(appBundle.outputFiles[0].text)
    return
  }
  if (url.pathname === '/bundle.css') {
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
    res.end(cssBundle.outputFiles[0].text)
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <link rel="stylesheet" href="/bundle.css" />
    <style>
      html, body, #root { margin: 0; padding: 0; height: 100%; background: var(--dsw-alias-bg-base, #f7f8fa); color: var(--dsw-alias-label-primary, #0f1115); }
      body[data-ds-dark-theme] { background: #141519; color: #f3f4f6; --dsw-alias-bg-base: #141519; --dsw-alias-bg-layer-1: #1e2026; --dsw-alias-border-l2: rgba(255,255,255,0.12); --dsw-alias-label-primary: #f3f4f6; --dsw-alias-label-secondary: #a1a6b3; --dsw-alias-label-tertiary: #7c8291; --dsw-alias-markdown-inline-code: rgba(255,255,255,0.1); }
      body[data-ds-dark-theme] main { background: #141519; }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script src="/bundle.js"></script>
  </body>
</html>`)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseUrl = `http://127.0.0.1:${port}/`

let browser
try {
  const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  try {
    browser = await chromium.launch({ headless: true })
  } catch (err) {
    if (!existsSync(systemChrome)) throw err
    browser = await chromium.launch({ headless: true, executablePath: systemChrome })
  }
  const context = await browser.newContext({ viewport: { width: 1280, height: 760 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })

  // Stub clipboard in-page so headless Chromium verifies exact copied text deterministically
  await page.addInitScript(() => {
    window.__copied = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__copied.push(String(text))
        },
      },
    })
  })

  await page.goto(baseUrl, { waitUntil: 'networkidle' })

  // 1. Verify no fake href="#file" anywhere in DOM
  const fakeHrefCount = await page.locator('a[href="#file"]').count()
  assert.equal(fakeHrefCount, 0, 'must never emit fake href="#file"')

  const absLink = page.locator('a.uaw-file-link').first()
  assert.equal(
    await absLink.getAttribute('href'),
    'file:///workspace/Siling/docs/SINGLE_PAPER_WORKFLOW.md#L12-L24',
  )

  const relLink = page.locator('a.uaw-file-link', { hasText: 'agent-hub/index.mjs' })
  assert.equal(await relLink.getAttribute('href'), null)
  assert.equal(await relLink.getAttribute('role'), 'link')

  // 2. Right-click absolute link (light theme) + check menu items & screenshot
  await absLink.click({ button: 'right' })
  const menu = page.locator('[data-uaw-context-menu]')
  await menu.waitFor({ state: 'visible', timeout: 3000 })
  const menuTexts = (await menu.locator('[role="menuitem"]').allInnerTexts()).map((t) =>
    t.replace(/\s+/g, ' ').trim(),
  )
  assert.deepEqual(menuTexts, [
    '在右侧预览',
    '复制路径',
    '复制相对路径',
    '复制路径（含行号） :12-24',
    '在 Finder 中打开',
  ])
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'file-link-menu-light.png') })

  // 3. Escape closes menu and restores focus to opener
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden', timeout: 3000 })
  assert.equal(await absLink.evaluate((el) => document.activeElement === el), true, 'Escape must restore focus')

  // 4. Copy absolute, relative, and line-range paths
  await absLink.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-path"]').click()
  await page.locator('[data-uaw-file-link-toast="success"]').waitFor({ state: 'visible' })
  assert.equal(
    await page.evaluate(() => window.__copied.at(-1)),
    '/workspace/Siling/docs/SINGLE_PAPER_WORKFLOW.md',
  )

  await absLink.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-rel-path"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), 'docs/SINGLE_PAPER_WORKFLOW.md')

  await absLink.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-path-line"]').click()
  assert.equal(
    await page.evaluate(() => window.__copied.at(-1)),
    '/workspace/Siling/docs/SINGLE_PAPER_WORKFLOW.md:12-24',
  )

  // 5. Decode Unicode/space file:// URL cleanly when copying
  const unicodeLink = page.locator('a.uaw-file-link', { hasText: '测试 文档.md' })
  await unicodeLink.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-path"]').click()
  assert.equal(
    await page.evaluate(() => window.__copied.at(-1)),
    '/workspace/Siling/docs/测试 文档.md',
  )

  // 6. Relative link & Finder reveal RPC
  await relLink.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="reveal-finder"]').click()
  await page.locator('[data-uaw-file-link-toast="success"]').waitFor({ state: 'visible' })
  assert.equal(revealCalls.length, 1)
  assert.deepEqual(revealCalls[0], {
    filePath: '/workspace/Siling/apps/workspace/agent-hub/index.mjs',
    cwd: WORKSPACE_CWD,
    targetId: 'local',
  })

  // 7. Inline code location chip supports right-click menu
  const codeChip = page.locator('button.uaw-code-loc', { hasText: 'uaw-markdown.jsx:130' })
  await codeChip.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-path-line"]').click()
  assert.equal(
    await page.evaluate(() => window.__copied.at(-1)),
    '/workspace/Siling/apps/workspace/workspace/agents/uaw-markdown.jsx:130',
  )

  // 8. Missing file Finder reveal shows dismissible role="alert" error toast
  const missingLink = page.locator('a.uaw-file-link', { hasText: 'MISSING_DOC.md' })
  await missingLink.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="reveal-finder"]').click()
  const errToast = page.locator('[data-uaw-file-link-toast="error"]')
  await errToast.waitFor({ state: 'visible', timeout: 3000 })
  assert.equal(await errToast.getAttribute('role'), 'alert')
  assert.match(await errToast.innerText(), /找不到「MISSING_DOC\.md」/)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'file-link-error-toast-light.png') })
  await errToast.locator('button[aria-label="关闭提示"]').click()
  await errToast.waitFor({ state: 'hidden', timeout: 3000 })

  // 9. Remote SSH target disables Finder reveal with hint
  await page.locator('#toggle-target').click()
  await absLink.click({ button: 'right' })
  const revealBtn = page.locator('[data-uaw-ctx-item="reveal-finder"]')
  assert.equal(await revealBtn.isDisabled(), true)
  assert.match(await revealBtn.innerText(), /仅本地/)
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
  await page.waitForTimeout(80)
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'file-link-menu-dark-remote.png') })
  await page.keyboard.press('Escape')

  // 10. Viewport boundary clamping near bottom-right corner
  await page.locator('#toggle-target').click()
  await page.locator('#corner-link').click({ button: 'right' })
  await menu.waitFor({ state: 'visible' })
  const box = await menu.boundingBox()
  assert.ok(box && box.x >= 8 && box.y >= 8 && box.x + box.width <= 1280 - 8 && box.y + box.height <= 760 - 8, `menu out of viewport: ${JSON.stringify(box)}`)
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })

  // 11. Mutual exclusion between UawSelectionToolbar and file-link UawContextMenu
  const selToolbar = page.locator('[data-uaw-selection-toolbar]')
  // First click normally (ending prior Escape right-click state) and select text -> UawSelectionToolbar must appear
  await page.locator('#clip-box').click({ position: { x: 8, y: 8 } })
  await page.evaluate(() => {
    const link = document.querySelector('a.uaw-file-link')
    const range = document.createRange()
    range.selectNodeContents(link)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
  })
  await selToolbar.waitFor({ state: 'visible', timeout: 3000 })

  // Right-click while text is selected -> selection toolbar must dismiss, only context menu visible
  await absLink.click({ button: 'right' })
  await menu.waitFor({ state: 'visible', timeout: 3000 })
  await page.evaluate(() => {
    // Emulate macOS auto-select firing selectionchange + right mouseup while menu is open
    document.dispatchEvent(new Event('selectionchange'))
    const link = document.querySelector('a.uaw-file-link')
    link.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 2 }))
  })
  await page.waitForTimeout(80)
  assert.equal(await selToolbar.count(), 0, 'Selection toolbar must NOT overlap file-link context menu')
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'file-link-menu-no-overlap-dark.png') })

  // Clicking Copy Path closes menu without flashing selection toolbar back on
  await page.locator('[data-uaw-ctx-item="copy-path"]').click()
  await page.waitForTimeout(80)
  assert.equal(await selToolbar.count(), 0, 'Selection toolbar must NOT flash after clicking menu item')

  // Escape dismissal also keeps selection toolbar hidden
  await absLink.click({ button: 'right' })
  await menu.waitFor({ state: 'visible', timeout: 3000 })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(80)
  assert.equal(await selToolbar.count(), 0, 'Selection toolbar must NOT flash after Escape')

  // Subsequent normal left mousedown + selection brings UawSelectionToolbar back cleanly
  await page.locator('#clip-box').click({ position: { x: 8, y: 8 } })
  await page.evaluate(() => {
    const link = document.querySelector('a.uaw-file-link')
    const range = document.createRange()
    range.selectNodeContents(link)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
  })
  await selToolbar.waitFor({ state: 'visible', timeout: 3000 })

  // Filter expected HTTP 400 console message triggered by step 8 missing-file test
  const unexpectedErrors = errors.filter((e) => !e.includes('400 (Bad Request)'))
  assert.deepEqual(unexpectedErrors, [], `unexpected console/page errors: ${unexpectedErrors.join(' | ')}`)
  console.log('✔ uaw-file-link-menu browser verification passed (11 checks incl. selection toolbar mutual exclusion)')
} finally {
  if (browser) await browser.close()
  server.close()
}
