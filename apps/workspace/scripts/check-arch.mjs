#!/usr/bin/env node
/**
 * Siling Workspace Static Architecture & Bundle Budget Guard (`npm run check:arch`).
 *
 * Enforces structural health so the codebase does not drift back into giant monoliths,
 * duplicated chat engines, circular imports, or bloated eager bundles:
 *  1. Zero file-level circular imports across `workspace/`, `agent-chat-window/`, `agent-hub/`
 *  2. Pure leaf invariant for `workspace/shared/` (never imports shell or domain modules)
 *  3. Domain directories import shared primitives from `workspace/shared/` (not shell shims)
 *  4. Single chat engine parity (floating & quick-chat use `useUawChatSession` & `useUawFind`)
 *  5. Bundle budget (`workspace/dist/client.js` <= 3.2 MB + all 4 lazy chunks present)
 *  6. Anti-monolith file size ceilings on previously decomposed core files
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []
const warnings = []

const SCAN_ROOTS = ['workspace', 'agent-chat-window', 'agent-hub']
const CODE_EXTS = new Set(['.js', '.mjs', '.jsx'])

function collectFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name.startsWith('.')) continue
    const abs = join(dir, ent.name)
    if (ent.isDirectory()) collectFiles(abs, out)
    else if (CODE_EXTS.has(extname(ent.name))) out.push(abs)
  }
  return out
}

const files = []
for (const r of SCAN_ROOTS) collectFiles(join(rootDir, r), files)

// Build static ESM import graph (ignoring comments/strings roughly via anchored import/export statements)
const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/g

function resolveRelativeImport(fromAbs, spec) {
  const base = resolve(dirname(fromAbs), spec)
  if (existsSync(base) && statSync(base).isFile()) return base
  for (const ext of ['.mjs', '.jsx', '.js']) {
    if (existsSync(base + ext)) return base + ext
  }
  for (const idx of ['index.mjs', 'index.jsx', 'index.js']) {
    if (existsSync(join(base, idx))) return join(base, idx)
  }
  return null
}

const graph = new Map()
const relOf = (abs) => relative(rootDir, abs).replace(/\\/g, '/')

for (const abs of files) {
  const src = readFileSync(abs, 'utf8')
  const deps = []
  let m
  IMPORT_RE.lastIndex = 0
  while ((m = IMPORT_RE.exec(src)) !== null) {
    const resolved = resolveRelativeImport(abs, m[1])
    if (resolved) deps.push({ spec: m[1], target: resolved })
  }
  graph.set(abs, deps)
}

// 1. File-level circular import detection (DFS 3-color)
const color = new Map() // 0=unvisited, 1=visiting, 2=done
const stack = []
const reportedCycles = new Set()

function dfs(node) {
  color.set(node, 1)
  stack.push(node)
  for (const { target } of graph.get(node) || []) {
    const c = color.get(target) || 0
    if (c === 1) {
      const idx = stack.indexOf(target)
      const cycle = [...stack.slice(idx), target].map(relOf)
      const key = cycle.slice(0, -1).sort().join('|')
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key)
        errors.push(`Circular import: ${cycle.join(' -> ')}`)
      }
    } else if (c === 0 && graph.has(target)) {
      dfs(target)
    }
  }
  stack.pop()
  color.set(node, 2)
}

for (const abs of files) {
  if ((color.get(abs) || 0) === 0) dfs(abs)
}

// 2. Pure leaf invariant for workspace/shared/
for (const abs of files) {
  const rel = relOf(abs)
  if (!rel.startsWith('workspace/shared/')) continue
  for (const { target } of graph.get(abs) || []) {
    const targetRel = relOf(target)
    if (!targetRel.startsWith('workspace/shared/')) {
      errors.push(`workspace/shared/ upward dependency: ${rel} imports ${targetRel}`)
    }
  }
}

// 3. Domain modules must import shared primitives from workspace/shared/, not workspace/shell/ shims
const SHARED_SHIM_NAMES = new Set([
  'ime-guard.mjs',
  'client-log.mjs',
  'error-boundary.jsx',
  'siling-brand.jsx',
  'markdown.jsx',
  'hotkey-bindings.mjs',
])
for (const abs of files) {
  const rel = relOf(abs)
  if (rel.startsWith('workspace/shell/') || rel.startsWith('workspace/shared/')) continue
  for (const { target } of graph.get(abs) || []) {
    const targetRel = relOf(target)
    for (const name of SHARED_SHIM_NAMES) {
      if (targetRel === `workspace/shell/${name}`) {
        errors.push(`Import shared primitive directly: ${rel} imports ${targetRel} (use workspace/shared/${name})`)
      }
    }
  }
}

// 4. Unified chat surface parity guard
for (const surface of [
  'agent-chat-window/chat-session-view.jsx',
  'workspace/shell/quick-chat-view.jsx',
]) {
  const abs = join(rootDir, surface)
  const src = readFileSync(abs, 'utf8')
  if (!src.includes('useUawChatSession')) {
    errors.push(`Chat surface parity violation: ${surface} must use useUawChatSession`)
  }
  if (!src.includes('useUawFind')) {
    errors.push(`Chat surface parity violation: ${surface} must use useUawFind`)
  }
}

// 5. Bundle size & lazy chunk integrity (when dist/ is built)
const clientJsPath = join(rootDir, 'workspace/dist/client.js')
const MAX_CLIENT_BYTES = 3.2 * 1024 * 1024
if (existsSync(clientJsPath)) {
  const size = statSync(clientJsPath).size
  if (size > MAX_CLIENT_BYTES) {
    errors.push(
      `Bundle budget exceeded: workspace/dist/client.js is ${(size / 1024 / 1024).toFixed(2)} MB (limit: ${(MAX_CLIENT_BYTES / 1024 / 1024).toFixed(2)} MB)`,
    )
  }
  const chunksDir = join(rootDir, 'workspace/dist/chunks')
  const chunkFiles = existsSync(chunksDir) ? readdirSync(chunksDir) : []
  for (const id of ['editors', 'pdf', 'calendar', 'terminal', 'mermaid']) {
    const matched = chunkFiles.find((f) => new RegExp(`^chunk-${id}\\.[0-9a-f]{12}\\.js$`).test(f))
    if (!matched) {
      errors.push(`Missing lazy chunk in workspace/dist/chunks/: chunk-${id}.<hash>.js`)
    }
  }
} else {
  warnings.push('workspace/dist/client.js not built yet — skipped bundle size check (run npm run build first)')
}

// 6. Anti-monolith file size ceilings
const LINE_LIMITS = [
  ['agent-hub/hub.mjs', 3500],
  ['workspace/agents/uaw-workspace.jsx', 3400],
  ['workspace/agents/uaw-sidebar.jsx', 3400],
  ['workspace/shell/unified-settings-panels.jsx', 1400],
  ['agent-chat-window/chat-session-view.jsx', 500],
]
for (const [rel, maxLines] of LINE_LIMITS) {
  const abs = join(rootDir, rel)
  if (!existsSync(abs)) {
    errors.push(`Expected core file missing: ${rel}`)
    continue
  }
  const count = readFileSync(abs, 'utf8').split('\n').length
  if (count > maxLines) {
    errors.push(`Monolith regression: ${rel} has ${count} lines (ceiling: ${maxLines})`)
  }
}

if (warnings.length) {
  for (const w of warnings) console.warn(`[check:arch WARN] ${w}`)
}

if (errors.length) {
  console.error(`\n❌ check:arch failed with ${errors.length} violation(s):`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}

const clientMb = existsSync(clientJsPath)
  ? `${(statSync(clientJsPath).size / 1024 / 1024).toFixed(2)} MB`
  : 'n/a'
console.log(
  `✔ check:arch passed (${files.length} modules scanned, 0 cycles, shared/ pure, chat surfaces unified, client.js=${clientMb})`,
)
