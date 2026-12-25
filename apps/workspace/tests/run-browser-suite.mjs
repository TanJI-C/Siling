/**
 * Unified Browser E2E Test Runner for Siling Workspace.
 *
 * Makes it trivial for developers and Agents to discover and run real-Chromium
 * UX verification scripts in one command instead of memorizing file paths.
 *
 * Usage:
 *   npm run test:browser -- --list
 *   npm run test:browser -- parity floating
 *   npm run test:browser -- --all
 */

import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshDir } from './helpers/siling-browser-harness.mjs'

const testsDir = fileURLToPath(new URL('.', import.meta.url))
const resolvedDsh = resolveDshDir()
const args = process.argv.slice(2)
const listOnly = args.includes('--list')
const runAll = args.includes('--all')
const shotsIdx = args.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? args[shotsIdx + 1] : ''
const filters = args.filter((a, i) => !a.startsWith('--') && (shotsIdx < 0 || i !== shotsIdx + 1))

const entries = (await readdir(testsDir))
  .filter((name) => name.endsWith('-browser.mjs') || name === 'browser-smoke.mjs')
  .sort()

if (listOnly) {
  console.log('Available browser UX test suites:')
  for (const f of entries) console.log(`  - ${f}`)
  process.exit(0)
}

const DEFAULT_CORE_SUITES = ['chat-surface-parity-browser.mjs', 'floating-chat-stress-browser.mjs']
const selected = runAll
  ? entries
  : filters.length > 0
    ? entries.filter((f) => filters.some((kw) => f.toLowerCase().includes(kw.toLowerCase())))
    : DEFAULT_CORE_SUITES.filter((f) => entries.includes(f))

if (selected.length === 0) {
  console.error(`No browser test matched filters: ${filters.join(', ')}`)
  process.exit(1)
}

let failed = 0
for (const file of selected) {
  console.log(`\n▶ Running browser UX suite: ${file}`)
  const childArgs = [join(testsDir, file)]
  if (shotsDir) childArgs.push('--shots', join(shotsDir, file.replace(/\.mjs$/, '')))
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, childArgs, {
      stdio: 'inherit',
      env: { ...process.env, SILING_DSH_CHECKOUT: process.env.SILING_DSH_CHECKOUT || resolvedDsh },
    })
    p.on('exit', (c) => resolve(c ?? 1))
  })
  if (code !== 0) {
    console.error(`✖ FAILED: ${file} (exit ${code})`)
    failed += 1
  } else {
    console.log(`✔ PASSED: ${file}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${selected.length} browser UX suite(s) failed.`)
  process.exit(1)
}
console.log(`\n✅ All ${selected.length} browser UX suite(s) passed!`)
