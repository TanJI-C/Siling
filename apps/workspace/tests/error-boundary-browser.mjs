/**
 * Real Headless Chromium test for `WorkspaceErrorBoundary`.
 *
 * Bundles `workspace/shell/error-boundary.jsx` with esbuild + Preact compat
 * (zero React install needed) and exercises render crashes, non-Error / null-proto
 * throws, retry recovery, persistent-error fallback, resetKey primitive/array/NaN
 * edge cases, and sibling isolation inside real Chromium.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { library } from './library-root.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const workspaceDir = resolve(__dirname, '..')
const repoRoot = resolve(workspaceDir, '../..')

function resolveDshDir() {
  for (const cand of [
    process.env.SILING_DSH_CHECKOUT,
    join(repoRoot, 'vendor/deepseek-harness'),
    join(library, 'code/deepseek-harness'),
  ]) {
    if (cand && existsSync(join(cand, 'apps/web/package.json'))) return cand
  }
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim()
  return join(dirname(common), 'vendor/deepseek-harness')
}

const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const dir = await mkdtemp(join(tmpdir(), 'siling-eb-browser-'))
let browser
try {
  const entryPath = join(dir, 'entry.jsx')
  const bundlePath = join(dir, 'bundle.js')
  await writeFile(
    entryPath,
    `
    import React, { useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { WorkspaceErrorBoundary } from ${JSON.stringify(join(workspaceDir, 'workspace/shell/error-boundary.jsx'))}

    function Flaky({ mode }) {
      if (mode === 'error') throw new Error('BOOM_RENDER_ERR')
      if (mode === 'string') throw 'RAW_STRING_CRASH'
      if (mode === 'nullproto') {
        const obj = Object.create(null)
        obj.code = 42
        throw obj
      }
      if (mode === 'null') throw null
      if (mode === 'getter') {
        const err = new Error('fallback-msg')
        Object.defineProperty(err, 'message', { get() { throw new Error('bad-getter') } })
        Object.defineProperty(err, 'stack', { get() { throw new Error('bad-stack') } })
        throw err
      }
      return <div id="healthy-child">HEALTHY:{mode}</div>
    }

    function App() {
      const [mode, setMode] = useState('ok')
      const [keyMode, setKeyMode] = useState('prim-1')
      const [tick, setTick] = useState(0)
      const [sibCount, setSibCount] = useState(0)
      const resetKey =
        keyMode === 'arr-a' ? ['git', 's1', NaN]
        : keyMode === 'arr-b' ? ['files', 's1', NaN]
        : keyMode === 'arr-len' ? ['git', 's1']
        : keyMode
      return (
        <div>
          <button id="sib-btn" onClick={() => setSibCount((c) => c + 1)}>SIB:{sibCount}</button>
          <button id="btn-ok" onClick={() => setMode('ok')}>ok</button>
          <button id="btn-err" onClick={() => setMode('error')}>err</button>
          <button id="btn-str" onClick={() => setMode('string')}>str</button>
          <button id="btn-np" onClick={() => setMode('nullproto')}>np</button>
          <button id="btn-null" onClick={() => setMode('null')}>null</button>
          <button id="btn-getter" onClick={() => setMode('getter')}>getter</button>
          <button id="btn-key-p2" onClick={() => setKeyMode('prim-2')}>p2</button>
          <button id="btn-key-aa" onClick={() => setKeyMode('arr-a')}>aa</button>
          <button id="btn-key-ab" onClick={() => setKeyMode('arr-b')}>ab</button>
          <button id="btn-key-al" onClick={() => setKeyMode('arr-len')}>al</button>
          <button id="btn-tick" onClick={() => setTick((t) => t + 1)}>TICK:{tick}</button>
          <WorkspaceErrorBoundary title="测试面板出错" resetKey={resetKey} compact>
            <Flaky mode={mode} />
          </WorkspaceErrorBoundary>
        </div>
      )
    }

    createRoot(document.getElementById('root')).render(<App />)
    `,
    'utf8',
  )

  const webRequire = createRequire(join(dshDir, 'apps/web/package.json'))
  const reactDir = dirname(webRequire.resolve('react/package.json'))
  const reactDomDir = dirname(webRequire.resolve('react-dom/package.json'))
  await build({
    entryPoints: [entryPath],
    bundle: true,
    outfile: bundlePath,
    format: 'iife',
    alias: {
      react: reactDir,
      'react-dom': reactDomDir,
      'react-dom/client': join(reactDomDir, 'client.js'),
    },
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  })

  const htmlPath = join(dir, 'index.html')
  await writeFile(htmlPath, `<!doctype html><html><body><div id="root"></div><script src="bundle.js"></script></body></html>`, 'utf8')

  const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  browser = await chromium.launch({
    headless: true,
    ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
  })
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.goto(`file://${htmlPath}`)

  // 1. Healthy render
  assert.equal(await page.textContent('#healthy-child'), 'HEALTHY:ok')

  // 2. Standard Error caught; sibling remains clickable
  await page.click('#btn-err')
  await page.waitForSelector('[role="alert"]')
  assert.ok((await page.textContent('[role="alert"]')).includes('BOOM_RENDER_ERR'))
  await page.click('#sib-btn')
  assert.equal(await page.textContent('#sib-btn'), 'SIB:1')

  // 3. Clicking retry while child still crashes stays safely in fallback
  await page.click('button:has-text("重试渲染")')
  assert.ok((await page.textContent('[role="alert"]')).includes('BOOM_RENDER_ERR'))

  // 4. Fixing mode + clicking retry recovers cleanly
  await page.click('#btn-ok')
  await page.click('button:has-text("重试渲染")')
  assert.equal(await page.textContent('#healthy-child'), 'HEALTHY:ok')

  // 5. Raw string, null, null-proto object, and throwing message/stack getters
  for (const [btn, expected] of [
    ['#btn-str', 'RAW_STRING_CRASH'],
    ['#btn-null', 'Unknown render error'],
    ['#btn-np', 'Unknown render error'],
    ['#btn-getter', 'Unknown render error'],
  ]) {
    await page.click(btn)
    try {
      await page.waitForSelector('[role="alert"]', { timeout: 3000 })
    } catch (e) {
      throw new Error(`Failed waiting for [role="alert"] after ${btn}; body=${await page.textContent('body')}; pageErrors=${JSON.stringify(pageErrors)}`)
    }
    assert.ok((await page.textContent('[role="alert"]')).includes(expected), `${btn} mismatch`)
    await page.click('#btn-ok')
    await page.click('button:has-text("重试渲染")')
    assert.equal(await page.textContent('#healthy-child'), 'HEALTHY:ok')
  }

  // 6. Primitive resetKey auto-recovers
  await page.click('#btn-err')
  await page.waitForSelector('[role="alert"]')
  await page.click('#btn-ok')
  await page.click('#btn-key-p2')
  assert.equal(await page.textContent('#healthy-child'), 'HEALTHY:ok')

  // 7. New array instance with identical elements (including NaN) must NOT spuriously reset error
  await page.click('#btn-key-aa')
  await page.click('#btn-err')
  await page.waitForSelector('[role="alert"]')
  await page.click('#btn-tick')
  await page.waitForSelector('[role="alert"]')
  assert.ok((await page.textContent('[role="alert"]')).includes('BOOM_RENDER_ERR'))

  // 8. Different array element auto-recovers; length change auto-recovers too
  await page.click('#btn-ok')
  await page.click('#btn-key-ab')
  assert.equal(await page.textContent('#healthy-child'), 'HEALTHY:ok')

  await page.click('#btn-err')
  await page.waitForSelector('[role="alert"]')
  await page.click('#btn-ok')
  await page.click('#btn-key-al')
  assert.equal(await page.textContent('#healthy-child'), 'HEALTHY:ok')

  assert.equal(pageErrors.length, 0, `Unexpected uncaught pageerror: ${pageErrors.join('; ')}`)
  console.log('✔ WorkspaceErrorBoundary real Chromium stress & corner-case test passed (0 pageerrors)')
} finally {
  await browser?.close()
  await rm(dir, { recursive: true, force: true })
}
