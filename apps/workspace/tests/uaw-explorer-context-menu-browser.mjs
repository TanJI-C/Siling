/**
 * Real Browser Verification for Explorer (Files) & Git Panel Right-Click Context Menus.
 *
 * Mounts the real `UawInspector` component against deterministic mock RPC responses and verifies:
 * 1. Directory tree file right-click: menu items, Copy Path, Copy Relative Path, Copy Filename,
 *    Insert @mention, Reveal in Finder, Escape focus restoration, and `.is-ctx-open` highlight.
 * 2. Directory tree folder right-click: Expand/Collapse folder, Open in Terminal, Copy Path,
 *    Copy Relative Path, Copy Folder Name, Reveal in Finder.
 * 3. Root directory crumb right-click omits redundant "复制相对路径".
 * 4. Global Search (`全局搜索`) grouped file header and match hit row right-click (with `:line`).
 * 5. All Files (`全部文件`) row right-click.
 * 6. Editor tabs right-click: Close Others, Close Right, Close All (and verifies stale preview clears).
 * 7. Preview breadcrumb right-click (including line suffix when highlighted).
 * 8. Git panel changed-file tree directory & file right-click (View Diff, Open Preview, Copy Path,
 *    Copy Relative Path, Copy Name, Reveal in Finder).
 * 9. Missing file Finder reveal error toast (`role="alert"`) + dismiss button.
 * 10. Remote SSH target disables Finder reveal with `仅本地` hint while keeping copy enabled.
 * 11. Keyboard navigation (`ArrowDown` / `Enter` / `Escape`) & viewport clamping near right/bottom edge.
 * 12. Visual screenshots in Light and Dark themes for inspection.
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

const REPO_ROOT = '/Users/demo/rsi-robotwin-tools'

const cssBundle = await esbuild.build({
  stdin: {
    contents: [
      "@import './workspace/shell/style.css';",
      "@import './workspace/agents/uaw.css';",
      "@import './workspace/agents/uaw-composer-v2.css';",
      "@import './workspace/agents/uaw-sidebar-v2.css';",
      "@import './workspace/agents/uaw-inspector-v2.css';",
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
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { UawInspector } from './workspace/agents/uaw-inspector.jsx';

      const REPO_ROOT = ${JSON.stringify(REPO_ROOT)};
      const PREVIEW_FILES = {
        [REPO_ROOT + '/paper/AGENTS.md']: {
          path: REPO_ROOT + '/paper/AGENTS.md',
          relativePath: 'paper/AGENTS.md',
          name: 'AGENTS.md',
          language: 'markdown',
          preferRender: false,
          content: '# RoboTwin 论文写作\\n\\n起草、评估或润色正文时，先读本目录规范。\\n\\n## 实验部分主基调\\n\\n- 围绕社区关心的科学问题组织。\\n- 砍掉软件 debug 与琐碎工程特性。\\n',
          lineCount: 8,
        },
        [REPO_ROOT + '/paper/CLAUDE.md']: {
          path: REPO_ROOT + '/paper/CLAUDE.md',
          relativePath: 'paper/CLAUDE.md',
          name: 'CLAUDE.md',
          language: 'markdown',
          preferRender: false,
          content: '# CLAUDE.md\\n\\nProject conventions for paper writing.\\n',
          lineCount: 4,
        },
        [REPO_ROOT + '/paper/README.md']: {
          path: REPO_ROOT + '/paper/README.md',
          relativePath: 'paper/README.md',
          name: 'README.md',
          language: 'markdown',
          preferRender: false,
          content: '# Paper README\\n\\nBuild with latexmk.\\n',
          lineCount: 4,
        },
        [REPO_ROOT + '/paper/MISSING.md']: {
          path: REPO_ROOT + '/paper/MISSING.md',
          relativePath: 'paper/MISSING.md',
          name: 'MISSING.md',
          language: 'markdown',
          preferRender: false,
          content: '# Missing\\n',
          lineCount: 2,
        },
      };

      const GIT_INFO = {
        isGitRepo: true,
        cwd: REPO_ROOT,
        repoRoot: REPO_ROOT,
        branch: 'rsi/robotwin-tools',
        ahead: 0,
        behind: 0,
        dirtyCount: 3,
        stagedFiles: [],
        unstagedFiles: [
          { path: 'paper/AGENTS.md', status: 'M', additions: 4, deletions: 1 },
        ],
        untrackedFiles: [
          { path: 'paper/CLAUDE.md', status: 'untracked' },
          { path: 'paper/MISSING.md', status: 'untracked' },
        ],
        dirtyFiles: [
          { path: 'paper/AGENTS.md', status: 'M' },
          { path: 'paper/CLAUDE.md', status: '??' },
          { path: 'paper/MISSING.md', status: '??' },
        ],
        commits: [],
        branches: [{ name: 'rsi/robotwin-tools', current: true }],
        worktrees: [{ path: REPO_ROOT, branch: 'rsi/robotwin-tools', isPrimary: true, isCurrent: true, dirtyCount: 3 }],
      };

      function App() {
        const [tab, setTab] = useState('files');
        const [targetId, setTargetId] = useState('local');
        const [preview, setPreview] = useState(PREVIEW_FILES[REPO_ROOT + '/paper/AGENTS.md']);
        const [mentions, setMentions] = useState([]);
        const [lastOpen, setLastOpen] = useState('');

        return (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', width: '100vw', overflow: 'hidden' }}>
            <div style={{ display: 'none' }}>
              <button id="toggle-target" onClick={() => setTargetId((t) => (t === 'local' ? 'ssh-gpu-1' : 'local'))}>toggle</button>
              <button id="open-claude" onClick={() => setPreview(PREVIEW_FILES[REPO_ROOT + '/paper/CLAUDE.md'])}>open-claude</button>
              <button id="open-readme" onClick={() => setPreview(PREVIEW_FILES[REPO_ROOT + '/paper/README.md'])}>open-readme</button>
              <button id="open-highlighted" onClick={() => setPreview({ ...PREVIEW_FILES[REPO_ROOT + '/paper/AGENTS.md'], highlightLine: 5, highlightEndLine: 7 })}>open-hl</button>
              <span id="mentions">{JSON.stringify(mentions)}</span>
              <span id="last-open">{lastOpen}</span>
              <span id="active-tab">{tab}</span>
            </div>
            <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
              <UawInspector
                tab={tab}
                onTabChange={setTab}
                isFocusMode={true}
                cwd={REPO_ROOT}
                targetId={targetId}
                gitInfo={GIT_INFO}
                filePreview={preview}
                onOpenFile={(payload) => {
                  setLastOpen(JSON.stringify(payload));
                  const match = PREVIEW_FILES[payload.filePath];
                  if (match) {
                    setPreview({ ...match, highlightLine: payload.line || null, highlightEndLine: payload.endLine || null });
                  }
                  setTab('files');
                }}
                onInsertToComposer={(text) => setMentions((prev) => [...prev, text])}
              />
            </div>
          </div>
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
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (body.op === 'files.listEntries') {
      if (body.path === REPO_ROOT) {
        return json(200, {
          dirs: [
            { name: 'paper', path: `${REPO_ROOT}/paper`, isGitRepo: false },
            { name: 'recipes', path: `${REPO_ROOT}/recipes`, isGitRepo: false },
          ],
          files: [
            { name: 'README.md', path: `${REPO_ROOT}/README.md` },
          ],
        })
      }
      if (body.path === `${REPO_ROOT}/paper`) {
        return json(200, {
          dirs: [{ name: 'sections', path: `${REPO_ROOT}/paper/sections`, isGitRepo: false }],
          files: [
            { name: 'AGENTS.md', path: `${REPO_ROOT}/paper/AGENTS.md` },
            { name: 'CLAUDE.md', path: `${REPO_ROOT}/paper/CLAUDE.md` },
            { name: 'README.md', path: `${REPO_ROOT}/paper/README.md` },
            { name: 'MISSING.md', path: `${REPO_ROOT}/paper/MISSING.md` },
          ],
        })
      }
      return json(200, { dirs: [], files: [] })
    }
    if (body.op === 'files.search') {
      return json(200, {
        items: [
          { name: 'AGENTS.md', path: 'paper/AGENTS.md', absolutePath: `${REPO_ROOT}/paper/AGENTS.md` },
          { name: 'CLAUDE.md', path: 'paper/CLAUDE.md', absolutePath: `${REPO_ROOT}/paper/CLAUDE.md` },
        ],
      })
    }
    if (body.op === 'files.grep') {
      return json(200, {
        fileCount: 1,
        truncated: false,
        matches: [
          {
            path: 'paper/AGENTS.md',
            absolutePath: `${REPO_ROOT}/paper/AGENTS.md`,
            line: 5,
            text: '## 实验部分主基调',
            ranges: [{ start: 3, end: 5 }],
          },
        ],
      })
    }
    if (body.op === 'git.diff') {
      return json(200, { diff: '@@ -1,1 +1,1 @@\n-old\n+new\n', additions: 1, deletions: 1, truncated: false })
    }
    if (body.op === 'files.reveal') {
      revealCalls.push({ filePath: body.filePath, cwd: body.cwd, targetId: body.targetId })
      if (String(body.filePath || '').includes('MISSING.md')) {
        return json(400, { ok: false, error: `文件或目录不存在：${body.filePath}` })
      }
      return json(200, { ok: true, path: body.filePath })
    }
    if (body.op === 'terminal.state' || body.op === 'terminal.list') {
      return json(200, { ok: true, sessions: [], cwd: REPO_ROOT })
    }
    return json(200, { ok: true })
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
      body[data-ds-dark-theme] {
        background: #141519;
        color: #f3f4f6;
        --dsw-alias-bg-base: #141519;
        --dsw-alias-bg-primary: #141519;
        --dsw-alias-bg-layer-1: #1e2026;
        --dsw-alias-bg-layer-2: #181a20;
        --dsw-alias-markdown-code-block: #181a20;
        --dsw-specific-menu: rgba(36, 38, 44, 0.96);
        --dsw-specific-sidebar-fill: #18191e;
        --dsw-specific-input-major: #23252c;
        --dsw-specific-selector: #24262e;
        --dsw-alias-border-l1: rgba(255,255,255,0.08);
        --dsw-alias-border-l2: rgba(255,255,255,0.12);
        --dsw-alias-label-primary: #f3f4f6;
        --dsw-alias-label-secondary: #a1a6b3;
        --dsw-alias-label-tertiary: #7c8291;
        --dsw-alias-interactive-bg-hover: rgba(255,255,255,0.07);
      }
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

async function readMenuLabels(page) {
  const menu = page.locator('[data-uaw-context-menu]')
  await menu.waitFor({ state: 'visible', timeout: 3000 })
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-uaw-context-menu]')
    return el && getComputedStyle(el).opacity === '1'
  }, null, { timeout: 2000 })
  return (await menu.locator('[role="menuitem"]').allInnerTexts()).map((t) =>
    t.replace(/\s+/g, ' ').trim(),
  )
}

let browser
try {
  const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  try {
    browser = await chromium.launch({ headless: true })
  } catch (err) {
    if (!existsSync(systemChrome)) throw err
    browser = await chromium.launch({ headless: true, executablePath: systemChrome })
  }
  const context = await browser.newContext({ viewport: { width: 1280, height: 780 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })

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
  // Open additional tabs for tab-menu tests
  await page.evaluate(() => document.getElementById('open-claude').click())
  await page.evaluate(() => document.getElementById('open-readme').click())

  // Expand `paper` folder in tree
  const paperDirRow = page.locator('.uaw-tree-row.is-dir', { hasText: 'paper' })
  await paperDirRow.click()
  const agentsRow = page.locator('.uaw-tree-row.is-file', { hasText: 'AGENTS.md' })
  await agentsRow.waitFor({ state: 'visible', timeout: 3000 })

  // 1. Right-click file in tree (Dark mode screenshot matches user's screenshot!)
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
  await page.waitForTimeout(80)
  await agentsRow.click({ button: 'right' })
  assert.deepEqual(await readMenuLabels(page), [
    '打开预览',
    '引用到对话',
    '复制路径',
    '复制相对路径',
    '复制文件名',
    '在 Finder 中显示',
  ])
  assert.equal(
    await page.locator('.uaw-tree-row-wrap.is-ctx-open').count(),
    1,
    'Right-clicked tree row must show .is-ctx-open highlight',
  )
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'explorer-ctx-file-dark.png') })

  // Escape restores focus to tree row button & clears .is-ctx-open
  await page.keyboard.press('Escape')
  await page.locator('[data-uaw-context-menu]').waitFor({ state: 'hidden' })
  assert.equal(await agentsRow.evaluate((el) => document.activeElement === el), true)
  assert.equal(await page.locator('.uaw-tree-row-wrap.is-ctx-open').count(), 0)

  // Copy Path / Copy Relative Path / Copy Name / @mention
  await agentsRow.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-path"]').click()
  await page.locator('[data-uaw-file-link-toast="success"]').waitFor({ state: 'visible' })
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), `${REPO_ROOT}/paper/AGENTS.md`)

  await agentsRow.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-rel-path"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), 'paper/AGENTS.md')

  await agentsRow.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-name"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), 'AGENTS.md')

  await agentsRow.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="insert-mention"]').click()
  assert.deepEqual(JSON.parse(await page.locator('#mentions').innerText()), ['@paper/AGENTS.md '])

  // Keyboard navigation (`ArrowDown` x3 -> `复制路径`, Enter)
  await agentsRow.click({ button: 'right' })
  await page.locator('[data-uaw-context-menu]').waitFor({ state: 'visible' })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(50)
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), `${REPO_ROOT}/paper/AGENTS.md`)

  // 2. Right-click directory in tree (Light mode screenshot)
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
  await page.waitForTimeout(80)
  await paperDirRow.click({ button: 'right' })
  assert.deepEqual(await readMenuLabels(page), [
    '收起文件夹',
    '在终端中打开',
    '复制路径',
    '复制相对路径',
    '复制文件夹名',
    '在 Finder 中显示',
  ])
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'explorer-ctx-dir-light.png') })
  await page.locator('[data-uaw-ctx-item="copy-rel-path"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), 'paper')

  // 3. Root directory crumb omits Copy Relative Path
  await page.locator('.uaw-files-dir-crumb').click({ button: 'right' })
  assert.deepEqual(await readMenuLabels(page), [
    '在终端中打开',
    '复制路径',
    '复制文件夹名',
    '在 Finder 中显示',
  ])
  await page.locator('[data-uaw-ctx-item="copy-path"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), REPO_ROOT)

  // 4. Global Search grouped file header & match hit row with `:line`
  await page.locator('[data-uaw-files-mode="grep"]').click()
  await page.locator('[data-uaw-files-search]').fill('实验')
  const grepHit = page.locator('.uaw-grep-hit-row').first()
  await grepHit.waitFor({ state: 'visible', timeout: 4000 })
  await page.locator('.uaw-grep-file-head').first().click({ button: 'right' })
  assert.deepEqual(await readMenuLabels(page), [
    '打开预览',
    '折叠结果',
    '引用到对话',
    '复制路径',
    '复制相对路径',
    '复制文件名',
    '在 Finder 中显示',
  ])
  await page.keyboard.press('Escape')

  await grepHit.click({ button: 'right' })
  assert.deepEqual(await readMenuLabels(page), [
    '打开预览',
    '引用到对话',
    '复制路径',
    '复制相对路径',
    '复制路径（含行号） :5',
    '复制文件名',
    '在 Finder 中显示',
  ])
  await page.locator('[data-uaw-ctx-item="copy-path-line"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), `${REPO_ROOT}/paper/AGENTS.md:5`)

  // 5. All Files list right-click
  await page.locator('[data-uaw-files-mode="files"]').click()
  await page.locator('[data-uaw-files-search]').fill('')
  const allFileRow = page.locator('.uaw-files-row', { hasText: 'CLAUDE.md' }).first()
  await allFileRow.waitFor({ state: 'visible', timeout: 4000 })
  await allFileRow.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-rel-path"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), 'paper/CLAUDE.md')

  // 6. Preview breadcrumb with line highlight copies `:5-7`
  await page.evaluate(() => document.getElementById('open-highlighted').click())
  const crumb = page.locator('.uaw-files-crumb-bar')
  await crumb.waitFor({ state: 'visible' })
  await crumb.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="copy-path-line"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), `${REPO_ROOT}/paper/AGENTS.md:5-7`)

  // 7. Editor tab context menu: Close Right, Close Others, Close All
  await page.evaluate(() => document.getElementById('open-claude').click())
  await page.evaluate(() => document.getElementById('open-readme').click())
  const tabs = page.locator('.uaw-editor-tab')
  assert.equal(await tabs.count(), 3)
  await tabs.nth(1).click({ button: 'right' }) // CLAUDE.md
  assert.deepEqual(await readMenuLabels(page), [
    '关闭标签',
    '关闭其他标签',
    '关闭右侧标签',
    '关闭全部标签',
    '引用到对话',
    '复制路径',
    '复制相对路径',
    '复制文件名',
    '在 Finder 中显示',
  ])
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'explorer-ctx-tab-light.png') })
  await page.locator('[data-uaw-ctx-item="tab-close-right"]').click()
  assert.equal(await tabs.count(), 2)
  await tabs.nth(0).click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="tab-close-all"]').click()
  assert.equal(await tabs.count(), 0)
  assert.equal(await page.locator('.uaw-files-preview-empty').isVisible(), true, 'Closing all tabs must clear stale preview')

  // 8. Missing file Finder reveal error toast (`role="alert"`)
  await page.locator('[data-uaw-files-mode="tree"]').click()
  const missingRow = page.locator('.uaw-tree-row.is-file', { hasText: 'MISSING.md' })
  await missingRow.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="reveal-finder"]').click()
  const errToast = page.locator('[data-uaw-file-link-toast="error"]')
  await errToast.waitFor({ state: 'visible', timeout: 3000 })
  assert.equal(await errToast.getAttribute('role'), 'alert')
  assert.match(await errToast.innerText(), /找不到「MISSING\.md」/)
  await errToast.locator('button[aria-label="关闭提示"]').click()
  await errToast.waitFor({ state: 'hidden' })

  // 9. Git panel changed-file tree directory & file right-click (Dark theme screenshot)
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
  await page.locator('[data-uaw-insp-tab="git"]').click()
  const gitFileRow = page.locator('[data-uaw-change-file="paper/AGENTS.md"]').first()
  await gitFileRow.waitFor({ state: 'visible', timeout: 4000 })
  await gitFileRow.click({ button: 'right' })
  assert.deepEqual(await readMenuLabels(page), [
    '查看差异',
    '打开预览',
    '引用到对话',
    '复制路径',
    '复制相对路径',
    '复制文件名',
    '在 Finder 中显示',
  ])
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'git-ctx-file-dark.png') })
  await page.locator('[data-uaw-ctx-item="copy-rel-path"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), 'paper/AGENTS.md')

  const gitDirRow = page.locator('[data-uaw-change-dir="paper"]').first()
  await gitDirRow.click({ button: 'right' })
  assert.deepEqual(await readMenuLabels(page), [
    '收起文件夹',
    '在终端中打开',
    '复制路径',
    '复制相对路径',
    '复制文件夹名',
    '在 Finder 中显示',
  ])
  await page.locator('[data-uaw-ctx-item="copy-path"]').click()
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), `${REPO_ROOT}/paper`)

  // 10. Remote SSH target disables Finder reveal with `仅本地`
  await page.evaluate(() => document.getElementById('toggle-target').click())
  await gitFileRow.click({ button: 'right' })
  const revealBtn = page.locator('[data-uaw-ctx-item="reveal-finder"]')
  assert.equal(await revealBtn.isDisabled(), true)
  assert.match(await revealBtn.innerText(), /仅本地/)
  await page.keyboard.press('Escape')

  // 11. Git Diff tab context menu & viewport clamping
  await page.evaluate(() => document.getElementById('toggle-target').click())
  const gitTab = page.locator('.uaw-editor-tab', { hasText: 'AGENTS.md' }).first()
  await gitTab.click({ button: 'right' })
  assert.deepEqual(await readMenuLabels(page), [
    '关闭标签',
    '关闭其他标签',
    '关闭右侧标签',
    '关闭全部标签',
    '打开预览',
    '引用到对话',
    '复制路径',
    '复制相对路径',
    '复制文件名',
    '在 Finder 中显示',
  ])
  await page.keyboard.press('Escape')

  await page.locator('[data-uaw-insp-tab="files"]').click()
  await page.evaluate(() => document.getElementById('open-claude').click())
  await page.setViewportSize({ width: 520, height: 340 })
  await page.waitForTimeout(80)
  await page.locator('.uaw-tree-row.is-file', { hasText: 'README.md' }).last().click({ button: 'right' })
  await readMenuLabels(page)
  const menuBox = await page.locator('[data-uaw-context-menu]').boundingBox()
  assert.ok(
    menuBox && menuBox.x >= 8 && menuBox.y >= 8 && menuBox.x + menuBox.width <= 520 - 8 && menuBox.y + menuBox.height <= 340 - 8,
    `menu out of viewport: ${JSON.stringify(menuBox)}`,
  )
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1280, height: 780 })
  await page.waitForTimeout(80)

  // 12. Verify Finder reveal RPC actually fired cleanly for valid path
  await page.locator('.uaw-tree-row.is-dir', { hasText: 'paper' }).click()
  const agentsRow2 = page.locator('.uaw-tree-row.is-file', { hasText: 'AGENTS.md' })
  await agentsRow2.waitFor({ state: 'visible', timeout: 3000 })
  await agentsRow2.click({ button: 'right' })
  await page.locator('[data-uaw-ctx-item="reveal-finder"]').click()
  await page.locator('[data-uaw-file-link-toast="success"]').waitFor({ state: 'visible' })
  assert.equal(revealCalls.some((c) => c.filePath === `${REPO_ROOT}/paper/AGENTS.md` && c.targetId === 'local'), true)

  const unexpectedErrors = errors.filter((e) => !e.includes('400 (Bad Request)'))
  assert.deepEqual(unexpectedErrors, [], `unexpected console/page errors: ${unexpectedErrors.join(' | ')}`)
  console.log('✔ uaw-explorer-context-menu browser verification passed (12 checks)')
} finally {
  if (browser) await browser.close()
  server.close()
}
