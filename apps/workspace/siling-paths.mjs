import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF_DIR = dirname(fileURLToPath(import.meta.url))

function hasExactDirEntry(parent, name) {
  try {
    return readdirSync(parent).includes(name) && lstatSync(join(parent, name)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Locate the Siling code repository root in both Plan B (`apps/workspace`, `services/library-api`)
 * and legacy (`code/dsh-workspace`, `code/backend`) layouts.
 */
export function resolveCodeRoot(fromUrlOrDir = SELF_DIR) {
  const envRoot = (process.env.SILING_CODE_ROOT || '').trim()
  if (envRoot) return resolve(envRoot)

  let cursor =
    typeof fromUrlOrDir === 'string' && fromUrlOrDir.startsWith('file://')
      ? dirname(fileURLToPath(fromUrlOrDir))
      : resolve(String(fromUrlOrDir || SELF_DIR))
  try {
    if (lstatSync(cursor).isFile()) cursor = dirname(cursor)
  } catch {}

  for (let i = 0; i < 10; i++) {
    if (
      existsSync(join(cursor, 'services/library-api/backend')) ||
      existsSync(join(cursor, 'apps/workspace/launch.py')) ||
      existsSync(join(cursor, 'code/backend')) ||
      existsSync(join(cursor, 'code/dsh-workspace/launch.py'))
    ) {
      return cursor
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return resolve(SELF_DIR, '../..')
}

/**
 * Resolve SILING_HOME (personal corpus + runtime data root) with macOS APFS case-safety.
 */
export function resolveSilingHome(codeRoot = resolveCodeRoot(), explicitRoot = '') {
  if (explicitRoot && String(explicitRoot).trim()) return resolve(String(explicitRoot).trim())
  const envHome = (process.env.SILING_HOME || process.env.SILING_LIBRARY_ROOT || '').trim()
  if (envHome) return resolve(envHome)

  const repo = resolve(codeRoot)
  const dataContainer = join(repo, 'Data')
  if (
    hasExactDirEntry(repo, 'Data') &&
    (existsSync(join(dataContainer, 'data')) ||
      existsSync(join(dataContainer, 'papers')) ||
      existsSync(join(dataContainer, '具身学习日志')) ||
      existsSync(join(dataContainer, '普通笔记')))
  ) {
    return dataContainer
  }
  if (existsSync(join(repo, 'papers')) || existsSync(join(repo, 'data/runtime/siling.db'))) {
    return repo
  }
  return dataContainer
}

/**
 * Resolve the PYTHONPATH directory containing the `backend` Python package.
 */
export function resolvePythonPath(preferredRoot = '', fallbackCodeRoot = resolveCodeRoot()) {
  const roots = []
  if (preferredRoot) roots.push(resolve(preferredRoot))
  if (fallbackCodeRoot) roots.push(resolve(fallbackCodeRoot))
  for (const r of roots) {
    if (existsSync(join(r, 'services/library-api/backend'))) return join(r, 'services/library-api')
    if (existsSync(join(r, 'code/backend'))) return join(r, 'code')
  }
  const base = roots[0] || resolveCodeRoot()
  return existsSync(join(base, 'services/library-api')) ? join(base, 'services/library-api') : join(base, 'code')
}

export function resolveDocsDir(dataRoot = '', codeRoot = resolveCodeRoot()) {
  if (dataRoot && existsSync(join(dataRoot, 'docs'))) return join(dataRoot, 'docs')
  return join(codeRoot, 'docs')
}

export function resolveSkillsDir(dataRoot = '', codeRoot = resolveCodeRoot()) {
  if (dataRoot && existsSync(join(dataRoot, 'skills'))) return join(dataRoot, 'skills')
  return join(codeRoot, 'skills')
}

export function resolveDesktopDir(checkoutRoot = resolveCodeRoot(), fallbackRoot = '') {
  const candidates = [
    join(checkoutRoot, 'apps/desktop-macos'),
    join(checkoutRoot, 'code/mac-clipper'),
  ]
  if (fallbackRoot && resolve(fallbackRoot) !== resolve(checkoutRoot)) {
    candidates.push(join(fallbackRoot, 'apps/desktop-macos'), join(fallbackRoot, 'code/mac-clipper'))
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'Sources')) || existsSync(join(dir, 'build_app.sh'))) return dir
  }
  return candidates[0]
}

export function resolveBrowserExtDir(codeRoot = resolveCodeRoot()) {
  const candidates = [
    join(codeRoot, 'apps/browser-extension'),
    join(codeRoot, 'apps/workspace/chatgpt-companion-ext'),
    join(codeRoot, 'code/dsh-workspace/chatgpt-companion-ext'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'manifest.json'))) return dir
  }
  return candidates[0]
}

export function resolveBrandAssetsDir(codeRoot = resolveCodeRoot()) {
  const candidates = [
    join(codeRoot, 'assets/brand'),
    join(codeRoot, 'apps/desktop-macos/Assets/brand'),
    join(codeRoot, 'code/mac-clipper/Assets/brand'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return candidates[0]
}

/**
 * Determine whether `checkoutRoot` is a linked Git worktree rather than the primary checkout.
 * Never confuses a separated SILING_HOME (`<checkout>/Data` or external folder) for a worktree.
 */
export function isLinkedGitWorktree(checkoutRoot, libraryRoot = '') {
  const checkout = resolve(checkoutRoot)
  const gitEntry = join(checkout, '.git')
  try {
    const st = lstatSync(gitEntry)
    if (st.isFile()) {
      const content = readFileSync(gitEntry, 'utf8')
      return content.trimStart().startsWith('gitdir:')
    }
    if (st.isDirectory()) return false
  } catch {}
  if (!libraryRoot) return false
  const lib = resolve(libraryRoot)
  if (lib === checkout || lib === join(checkout, 'Data')) return false
  return true
}
