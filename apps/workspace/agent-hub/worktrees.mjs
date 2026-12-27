/**
 * Native Git Worktree Lifecycle Manager for Unified Agent Workspace.
 *
 * Inspired by stablyai/orca's worktree engineering:
 * - Safe branch creation with `--no-track` (never pollutes upstream) + persisted `branch.<name>.base`
 *   lineage + local `push.autoSetupRemote = true`
 * - `.worktreeinclude` literal gitignored path copying (verified via `git check-ignore`)
 * - `uaw.yaml` / `orca.yaml` `worktree.sharedDirectories` symlinking + optional `scripts.setup`
 * - Two-layer removal preflight:
 *   1) Dirty / untracked / submodule check (`git status --porcelain --untracked-files=all --ignore-submodules=none`)
 *   2) At-risk gitignored local file detection (compares non-regenerable ignored files against main checkout)
 * - Safe worktree & branch deletion with protected-branch guards
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { cp, lstat, mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { enrichedEnv } from './jsonrpc.mjs'

const _require = createRequire(import.meta.url)
let _yamlMod = null
const parseDocument = (...args) => (_yamlMod ??= _require('yaml')).parseDocument(...args)

const execFileAsync = promisify(execFile)

export const WORKTREE_INCLUDE_FILE = '.worktreeinclude'
export const WORKTREE_STATUSES = Object.freeze(['todo', 'in-progress', 'in-review', 'completed'])
export const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'production', 'prod'])

const MAX_INCLUDE_BYTES = 256 * 1024
const MAX_INCLUDE_ENTRIES = 500
const MAX_YAML_BYTES = 128 * 1024
const MAX_SHARED_DIRS = 64
const MAX_AT_RISK_SCAN_FILES = 1500
const MAX_AT_RISK_COMPARE_BYTES = 24 * 1024 * 1024
const MAX_AT_RISK_SINGLE_FILE_BYTES = 4 * 1024 * 1024

const REGENERABLE_SEGMENTS = new Set([
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.gradle',
  'Pods',
  '.DS_Store',
])

async function runGit(args, { cwd, timeout = 20_000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  const { stdout, stderr } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    env: { ...enrichedEnv(), GIT_TERMINAL_PROMPT: '0' },
    timeout,
    maxBuffer,
  })
  return { stdout: String(stdout || ''), stderr: String(stderr || '') }
}

export function normalizePosix(p = '') {
  const s = String(p || '').trim().replace(/\\/g, '/')
  if (!s) return ''
  return s === '/' ? '/' : s.replace(/\/+$/, '')
}

export function slugifyWorktreeName(raw = '') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^(?:feat|fix|chore|docs|refactor|exp|research)\//, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
  if (!cleaned) return `task-${Date.now().toString(36).slice(-5)}`
  // Keep directory slug ASCII-safe when possible, falling back cleanly
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, '').replace(/-+/g, '-').replace(/^[-._]+|[-._]+$/g, '')
  return (ascii || `wt-${Date.now().toString(36).slice(-6)}`).slice(0, 48)
}

export function isValidBranchName(branch = '') {
  const s = String(branch || '').trim()
  if (!s || s.length > 160) return false
  if (s.startsWith('-') || s.startsWith('/') || s.endsWith('/') || s.endsWith('.lock')) return false
  if (s.includes('..') || s.includes('@{') || s.includes('//') || s.includes('\\')) return false
  return !/[\s~^:?*\[\]\x00-\x1f\x7f]/.test(s)
}

/**
 * Resolve the primary repository checkout root (the main checkout owning `.git`),
 * even when called from inside a linked worktree.
 */
export async function resolvePrimaryRepoRoot(cwd) {
  if (!cwd) throw new Error('缺少仓库路径')
  const { stdout: topRaw } = await runGit(['rev-parse', '--show-toplevel'], { cwd })
  const top = normalizePosix(topRaw.trim())
  if (!top) throw new Error(`不是有效的 Git 仓库: ${cwd}`)
  try {
    const { stdout: commonRaw } = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd })
    const commonDir = normalizePosix(commonRaw.trim())
    if (commonDir && commonDir.endsWith('/.git')) {
      return normalizePosix(dirname(commonDir))
    }
  } catch {
    // Fallback to toplevel
  }
  return top
}

/**
 * Parse `.worktreeinclude` entries: literal repo-relative paths, no globs, no parent traversal.
 */
export function parseWorktreeIncludeFile(content = '') {
  const seen = new Set()
  const out = []
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (!normalized || seen.has(normalized)) continue
    if (normalized.startsWith('!') || normalized.includes('*') || normalized.includes('?')) continue
    if (isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) continue
    const segs = normalized.split('/')
    if (segs.includes('..') || segs.includes('.') || segs.includes('') || segs[0] === '.git') continue
    seen.add(normalized)
    out.push(normalized)
    if (out.length >= MAX_INCLUDE_ENTRIES) break
  }
  return out
}

/**
 * Load lightweight `uaw.yaml` or `orca.yaml` from repo root.
 */
export async function loadWorkspaceSetupConfig(repoRoot) {
  for (const fileName of ['uaw.yaml', 'orca.yaml']) {
    const full = join(repoRoot, fileName)
    try {
      const st = await lstat(full)
      if (!st.isFile() || st.size > MAX_YAML_BYTES) continue
      const text = await readFile(full, 'utf8')
      const doc = parseDocument(text, { logLevel: 'silent' })
      const obj = doc.toJSON()
      if (!obj || typeof obj !== 'object') continue

      const rawDirs = Array.isArray(obj?.worktree?.sharedDirectories) ? obj.worktree.sharedDirectories : []
      const sharedDirectories = []
      const seen = new Set()
      for (const entry of rawDirs.slice(0, MAX_SHARED_DIRS)) {
        if (typeof entry !== 'string') continue
        const norm = entry.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
        const segs = norm.split('/')
        if (
          !norm ||
          isAbsolute(norm) ||
          /^[a-zA-Z]:/.test(norm) ||
          segs.includes('..') ||
          segs.includes('.') ||
          segs.includes('') ||
          segs.includes('.git') ||
          seen.has(norm)
        ) {
          continue
        }
        seen.add(norm)
        sharedDirectories.push(norm)
      }

      const setupScript = typeof obj?.scripts?.setup === 'string' ? obj.scripts.setup.trim() : ''
      const archiveScript = typeof obj?.scripts?.archive === 'string' ? obj.scripts.archive.trim() : ''

      return {
        sourceFile: fileName,
        sharedDirectories,
        setupScript,
        archiveScript,
      }
    } catch {
      // Try next file
    }
  }
  return {
    sourceFile: null,
    sharedDirectories: [],
    setupScript: '',
    archiveScript: '',
  }
}

/**
 * Return only the subset of candidate repo-relative paths that Git considers ignored.
 */
export async function filterGitIgnoredPaths(repoRoot, relativePaths = []) {
  if (!relativePaths.length) return []
  try {
    const { stdout } = await runGit(['check-ignore', '--', ...relativePaths], { cwd: repoRoot })
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  } catch (err) {
    // `git check-ignore` exits with code 1 when none of the paths are ignored,
    // and may still print matched paths on stdout in some edge cases.
    if (err?.stdout) {
      return String(err.stdout)
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    }
    return []
  }
}

export async function resolveWorktreeIncludePaths(repoRoot) {
  try {
    const includePath = join(repoRoot, WORKTREE_INCLUDE_FILE)
    const st = await lstat(includePath)
    if (!st.isFile() || st.size > MAX_INCLUDE_BYTES) return []
    const content = await readFile(includePath, 'utf8')
    const candidates = parseWorktreeIncludeFile(content)
    if (!candidates.length) return []

    const existing = []
    for (const rel of candidates) {
      try {
        await lstat(join(repoRoot, rel))
        existing.push(rel)
      } catch {
        // Missing in primary checkout
      }
    }
    if (!existing.length) return []
    const ignored = new Set(await filterGitIgnoredPaths(repoRoot, existing))
    return existing.filter((p) => ignored.has(p)).sort()
  } catch {
    return []
  }
}

export async function resolveWorktreeSharedDirectories(repoRoot, configured = null) {
  try {
    const dirs = Array.isArray(configured) ? configured : (await loadWorkspaceSetupConfig(repoRoot)).sharedDirectories
    if (!dirs.length) return []

    const existingDirs = []
    for (const rel of dirs) {
      try {
        const st = await stat(join(repoRoot, rel))
        if (st.isDirectory()) existingDirs.push(rel)
      } catch {
        // Skip missing or non-directory entries
      }
    }
    if (!existingDirs.length) return []
    const ignored = new Set(await filterGitIgnoredPaths(repoRoot, existingDirs))
    return existingDirs.filter((p) => ignored.has(p))
  } catch {
    return []
  }
}

/**
 * Lightweight worktree listing for session-load reconciliation.
 * Runs ONLY `git worktree list --porcelain` (skipping branch refs, `.worktreeinclude`,
 * `git check-ignore`, and per-worktree config reads).
 */
export async function listRepoWorktreesLight(cwd) {
  const primaryRoot = await resolvePrimaryRepoRoot(cwd)
  const wtRes = await runGit(['worktree', 'list', '--porcelain'], { cwd: primaryRoot })
  const rawWorktrees = []
  let cur = null
  for (const line of wtRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur?.path) rawWorktrees.push(cur)
      cur = null
      continue
    }
    if (line.startsWith('worktree ')) {
      if (cur?.path) rawWorktrees.push(cur)
      cur = { path: normalizePosix(line.slice(9).trim()), branch: '' }
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '')
    }
  }
  if (cur?.path) rawWorktrees.push(cur)
  return {
    repoRoot: primaryRoot,
    worktrees: rawWorktrees.map((wt, index) => ({
      ...wt,
      repoRoot: primaryRoot,
      isPrimary: wt.path === primaryRoot || index === 0,
    })),
  }
}

/**
 * Inspect all worktrees, branches, setup config, and `.worktreeinclude` for a Git repository.
 */
export async function listRepoWorktrees(cwd, worktreeMetaMap = {}) {
  const primaryRoot = await resolvePrimaryRepoRoot(cwd)
  const normCwd = normalizePosix(resolve(cwd))

  const [wtRes, branchRes, remoteRes, setupConfig, includePaths] = await Promise.all([
    runGit(['worktree', 'list', '--porcelain'], { cwd: primaryRoot }),
    runGit(
      ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(HEAD)%09%(objectname:short)', 'refs/heads'],
      { cwd: primaryRoot },
    ).catch(() => ({ stdout: '' })),
    runGit(
      ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(objectname:short)', 'refs/remotes'],
      { cwd: primaryRoot },
    ).catch(() => ({ stdout: '' })),
    loadWorkspaceSetupConfig(primaryRoot),
    resolveWorktreeIncludePaths(primaryRoot),
  ])

  const sharedDirs = await resolveWorktreeSharedDirectories(primaryRoot, setupConfig.sharedDirectories)

  const rawWorktrees = []
  let cur = null
  for (const line of wtRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur?.path) rawWorktrees.push(cur)
      cur = null
      continue
    }
    if (line.startsWith('worktree ')) {
      if (cur?.path) rawWorktrees.push(cur)
      const wtPath = normalizePosix(line.slice(9).trim())
      cur = {
        path: wtPath,
        head: '',
        branch: '',
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
      }
    } else if (cur) {
      if (line.startsWith('HEAD ')) cur.head = line.slice(5).trim().slice(0, 10)
      else if (line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '')
      else if (line === 'bare') cur.bare = true
      else if (line === 'detached') cur.detached = true
      else if (line.startsWith('locked')) cur.locked = true
      else if (line.startsWith('prunable')) cur.prunable = true
    }
  }
  if (cur?.path) rawWorktrees.push(cur)

  // Read `branch.<name>.base` for linked worktrees in parallel (fast local git config reads)
  const enriched = await Promise.all(
    rawWorktrees.map(async (wt, index) => {
      const isPrimary = wt.path === primaryRoot || index === 0
      const meta = worktreeMetaMap[wt.path] || {}
      let gitBase = meta.baseRef || ''
      if (!gitBase && wt.branch && !isPrimary) {
        try {
          const r = await runGit(['config', '--local', '--get', `branch.${wt.branch}.base`], { cwd: primaryRoot })
          gitBase = r.stdout.trim()
        } catch {
          // Unset
        }
      }
      return {
        ...wt,
        repoRoot: primaryRoot,
        isPrimary,
        isCurrent: normCwd === wt.path || normCwd.startsWith(`${wt.path}/`),
        displayName: meta.displayName || (isPrimary ? basename(wt.path) : wt.branch || basename(wt.path)),
        status: WORKTREE_STATUSES.includes(meta.status) ? meta.status : 'in-progress',
        comment: meta.comment || '',
        baseRef: gitBase,
        parentWorktreePath: meta.parentWorktreePath || '',
        preserveBranchOnDelete: Boolean(meta.preserveBranchOnDelete),
        createdAt: meta.createdAt || null,
        createdByBotId: meta.createdByBotId || null,
      }
    }),
  )

  const localBranches = branchRes.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, headMark, sha] = line.split('\t')
      return { name: (name || '').trim(), current: headMark === '*', sha: (sha || '').trim() }
    })
    .filter((b) => b.name)

  const remoteBranches = remoteRes.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, sha] = line.split('\t')
      return { name: (name || '').trim(), sha: (sha || '').trim() }
    })
    .filter((b) => b.name && !b.name.endsWith('/HEAD'))

  const defaultBase =
    localBranches.find((b) => b.name === 'main')?.name ||
    localBranches.find((b) => b.name === 'master')?.name ||
    localBranches.find((b) => b.current)?.name ||
    localBranches[0]?.name ||
    'HEAD'

  return {
    repoRoot: primaryRoot,
    repoName: basename(primaryRoot),
    defaultBase,
    worktrees: enriched,
    localBranches,
    remoteBranches: remoteBranches.slice(0, 60),
    setup: {
      sourceFile: setupConfig.sourceFile,
      sharedDirectories: sharedDirs,
      includePaths,
      hasSetupScript: Boolean(setupConfig.setupScript),
    },
  }
}

async function pathExists(p) {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

async function allocateWorktreePath(repoRoot, desiredSlug) {
  const baseDir = join(repoRoot, '.worktrees')
  await mkdir(baseDir, { recursive: true })
  let slug = slugifyWorktreeName(desiredSlug)
  let candidate = join(baseDir, slug)
  let counter = 2
  while (await pathExists(candidate)) {
    candidate = join(baseDir, `${slug}-${counter}`)
    counter += 1
    if (counter > 50) {
      candidate = join(baseDir, `${slug}-${Date.now().toString(36).slice(-5)}`)
      break
    }
  }
  return normalizePosix(candidate)
}

/**
 * Create a new Git Worktree with Orca's safe branch & environment-carry conventions.
 */
export async function createGitWorktree({
  repoPath,
  name = '',
  branch = '',
  baseRef = '',
  checkoutExistingBranch = false,
  customPath = '',
  parentWorktreePath = '',
  displayName = '',
  comment = '',
  status = 'in-progress',
  runSetup = false,
} = {}) {
  const primaryRoot = await resolvePrimaryRepoRoot(repoPath)
  const targetBranch = String(branch || '').trim() || `feat/${slugifyWorktreeName(name || displayName)}`
  if (!isValidBranchName(targetBranch)) {
    throw new Error(`无效的 Git 分支名: ${targetBranch}`)
  }

  let effectiveBase = String(baseRef || '').trim()
  if (!checkoutExistingBranch && !effectiveBase) {
    const info = await listRepoWorktrees(primaryRoot)
    effectiveBase = info.defaultBase || 'HEAD'
  }

  // Verify base ref resolves before mutating worktrees
  if (!checkoutExistingBranch && effectiveBase) {
    try {
      await runGit(['rev-parse', '--verify', `${effectiveBase}^{commit}`], { cwd: primaryRoot })
    } catch {
      throw new Error(`基准引用不存在或无法解析: ${effectiveBase}`)
    }
  }

  const worktreePath = customPath
    ? normalizePosix(resolve(customPath))
    : await allocateWorktreePath(primaryRoot, name || targetBranch)

  if (await pathExists(worktreePath)) {
    throw new Error(`目标路径已存在: ${worktreePath}`)
  }

  const addArgs = ['worktree', 'add']
  if (checkoutExistingBranch) {
    addArgs.push(worktreePath, targetBranch)
  } else {
    // Never inherit the base branch's upstream (Orca `worktree-add.ts` rule)
    addArgs.push('--no-track', '-b', targetBranch, worktreePath, effectiveBase)
  }

  try {
    await runGit(addArgs, { cwd: primaryRoot, timeout: 60_000 })
  } catch (err) {
    const detail = err?.stderr?.trim() || err?.message || String(err)
    throw new Error(`创建 Git Worktree 失败: ${detail}`)
  }

  // Record base lineage & auto-setup remote for clean future pushes
  if (!checkoutExistingBranch && effectiveBase) {
    await runGit(['config', '--local', '--replace-all', `branch.${targetBranch}.base`, effectiveBase], {
      cwd: worktreePath,
    }).catch(() => {})
    const hasAutoSetup = await runGit(['config', '--get', 'push.autoSetupRemote'], { cwd: worktreePath })
      .then(() => true)
      .catch(() => false)
    if (!hasAutoSetup) {
      await runGit(['config', '--local', 'push.autoSetupRemote', 'true'], { cwd: worktreePath }).catch(() => {})
    }
  }

  // Carry over `.worktreeinclude` gitignored files (copy) and `sharedDirectories` (symlink)
  const setupConfig = await loadWorkspaceSetupConfig(primaryRoot)
  const [includePaths, sharedDirs] = await Promise.all([
    resolveWorktreeIncludePaths(primaryRoot),
    resolveWorktreeSharedDirectories(primaryRoot, setupConfig.sharedDirectories),
  ])

  const copiedPaths = []
  const linkedPaths = []
  const warnings = []

  for (const rel of includePaths) {
    const src = join(primaryRoot, rel)
    const dst = join(worktreePath, rel)
    try {
      if (await pathExists(dst)) continue
      await mkdir(dirname(dst), { recursive: true })
      await cp(src, dst, { recursive: true, force: false, errorOnExist: false })
      copiedPaths.push(rel)
    } catch (err) {
      warnings.push(`复制 ${rel} 失败: ${err?.message || err}`)
    }
  }

  for (const rel of sharedDirs) {
    const src = join(primaryRoot, rel)
    const dst = join(worktreePath, rel)
    try {
      if (await pathExists(dst)) continue
      await mkdir(dirname(dst), { recursive: true })
      await symlink(src, dst, 'dir')
      linkedPaths.push(rel)
      // If `.gitignore` listed `<dir>/` with a trailing slash, Git won't ignore a symlink;
      // record a local-only entry in `<commonGitDir>/info/exclude` so `git status` stays clean.
      const stillIgnored = await filterGitIgnoredPaths(worktreePath, [rel])
      if (!stillIgnored.includes(rel)) {
        try {
          const { stdout: commonDirRaw } = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
            cwd: primaryRoot,
          })
          const excludeFile = join(commonDirRaw.trim(), 'info', 'exclude')
          await mkdir(dirname(excludeFile), { recursive: true })
          const curExclude = await readFile(excludeFile, 'utf8').catch(() => '')
          const excludeLines = curExclude.split(/\r?\n/).map((l) => l.trim())
          if (!excludeLines.includes(rel) && !excludeLines.includes(`/${rel}`)) {
            const prefix = curExclude.endsWith('\n') || !curExclude ? '' : '\n'
            await writeFile(excludeFile, `${curExclude}${prefix}/${rel}\n`, 'utf8')
          }
        } catch {
          // Non-fatal: preflight also ignores symlinks pointing to primary checkout
        }
      }
    } catch (err) {
      warnings.push(`软链 ${rel} 失败: ${err?.message || err}`)
    }
  }

  let setupResult = null
  if (runSetup && setupConfig.setupScript) {
    try {
      const { stdout, stderr } = await execFileAsync('/bin/sh', ['-lc', setupConfig.setupScript], {
        cwd: worktreePath,
        env: enrichedEnv(),
        timeout: 120_000,
        maxBuffer: 2 * 1024 * 1024,
      })
      setupResult = { ok: true, output: (stdout + stderr).slice(0, 4000) }
    } catch (err) {
      setupResult = {
        ok: false,
        output: `${err?.stdout || ''}${err?.stderr || ''}${err?.message || ''}`.slice(0, 4000),
      }
      warnings.push('setup 脚本执行失败（Worktree 本身已创建成功）')
    }
  }

  let head = ''
  try {
    const r = await runGit(['rev-parse', '--short=10', 'HEAD'], { cwd: worktreePath })
    head = r.stdout.trim()
  } catch {
    // ignore
  }

  return {
    worktree: {
      path: worktreePath,
      repoRoot: primaryRoot,
      head,
      branch: targetBranch,
      isPrimary: false,
      isCurrent: false,
      displayName: String(displayName || name || targetBranch).trim(),
      status: WORKTREE_STATUSES.includes(status) ? status : 'in-progress',
      comment: String(comment || '').trim(),
      baseRef: effectiveBase,
      parentWorktreePath: parentWorktreePath ? normalizePosix(parentWorktreePath) : '',
      preserveBranchOnDelete: Boolean(checkoutExistingBranch),
      createdAt: new Date().toISOString(),
    },
    copiedPaths,
    linkedPaths,
    setupResult,
    warnings,
  }
}

function isRegenerableRelPath(relPath = '') {
  const segs = String(relPath || '').replace(/\\/g, '/').split('/').filter(Boolean)
  return segs.some((seg) => REGENERABLE_SEGMENTS.has(seg))
}

async function hashFileBounded(filePath) {
  const st = await lstat(filePath)
  if (!st.isFile() || st.size > MAX_AT_RISK_SINGLE_FILE_BYTES) return null
  const buf = await readFile(filePath)
  return { size: st.size, sha: createHash('sha256').update(buf).digest('hex') }
}

/**
 * Scan ignored local files inside `worktreePath` that have NO identical copy in `primaryRoot`
 * (ported from Orca's `worktree-at-risk-local-files.ts`).
 */
async function scanAtRiskIgnoredFiles(worktreePath, primaryRoot) {
  const atRisk = []
  let truncated = false
  let comparedBytes = 0
  try {
    const { stdout } = await runGit(
      ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory'],
      { cwd: worktreePath, timeout: 8000 },
    )
    const entries = stdout.split('\0').filter(Boolean).slice(0, MAX_AT_RISK_SCAN_FILES)
    if (entries.length >= MAX_AT_RISK_SCAN_FILES) truncated = true

    for (const rawRel of entries) {
      const rel = rawRel.replace(/\/+$/, '')
      if (!rel || isRegenerableRelPath(rel)) continue
      const fullWt = join(worktreePath, rel)
      let stWt
      try {
        stWt = await lstat(fullWt)
      } catch {
        continue
      }
      // Symlinks (like sharedDirectories) point to primary checkout and are never at risk
      if (stWt.isSymbolicLink()) continue

      const fullMain = join(primaryRoot, rel)
      if (stWt.isDirectory()) {
        // Check if main has same directory; if not, report directory as at-risk
        try {
          const stMain = await lstat(fullMain)
          if (!stMain.isDirectory()) {
            atRisk.push({ path: rel, kind: 'dir', reason: '主仓库不存在对应目录' })
          }
        } catch {
          atRisk.push({ path: rel, kind: 'dir', reason: '仅存在于当前工作树' })
        }
        continue
      }

      if (stWt.isFile()) {
        if (stWt.size > MAX_AT_RISK_SINGLE_FILE_BYTES || comparedBytes + stWt.size > MAX_AT_RISK_COMPARE_BYTES) {
          atRisk.push({ path: rel, kind: 'file', size: stWt.size, reason: '大文件未比对，删除将丢失' })
          continue
        }
        try {
          const wtHash = await hashFileBounded(fullWt)
          const mainHash = await hashFileBounded(fullMain).catch(() => null)
          comparedBytes += stWt.size
          if (!mainHash || !wtHash || wtHash.sha !== mainHash.sha) {
            atRisk.push({
              path: rel,
              kind: 'file',
              size: stWt.size,
              reason: mainHash ? '内容与主仓库不同' : '仅存在于当前工作树',
            })
          }
        } catch {
          atRisk.push({ path: rel, kind: 'file', size: stWt.size, reason: '无法校验主仓库副本' })
        }
      }
      if (atRisk.length >= 40) {
        truncated = true
        break
      }
    }
  } catch {
    // Non-fatal
  }
  return { files: atRisk, truncated }
}

/**
 * Two-layer preflight check before deleting a Git Worktree.
 */
export async function preflightRemoveWorktree({ repoPath, worktreePath, worktreeMeta = {} } = {}) {
  const primaryRoot = await resolvePrimaryRepoRoot(repoPath || worktreePath)
  const normTarget = normalizePosix(resolve(worktreePath))

  let realPrimary = primaryRoot
  let realTarget = normTarget
  try {
    realPrimary = normalizePosix(await realpath(primaryRoot))
    realTarget = normalizePosix(await realpath(normTarget))
  } catch {
    // Path may already be missing
  }

  const isPrimary = normTarget === primaryRoot || realTarget === realPrimary
  if (isPrimary) {
    return {
      canRemove: false,
      blockedReason: '不能删除主仓库工作区，只能删除由 git worktree 创建的并行工作树。',
      isPrimary: true,
      worktreePath: normTarget,
      repoRoot: primaryRoot,
      branch: '',
      dirtyFiles: [],
      atRiskIgnoredFiles: [],
      unpushedCount: 0,
      canDeleteBranch: false,
      preserveBranchReason: '主仓库受保护',
    }
  }

  const listed = await listRepoWorktrees(primaryRoot, { [normTarget]: worktreeMeta })
  const entry = listed.worktrees.find((w) => w.path === normTarget)
  const branch = entry?.branch || ''
  const exists = await pathExists(normTarget)

  const dirtyFiles = []
  let unpushedCount = 0
  let atRisk = { files: [], truncated: false }

  if (exists) {
    try {
      const { stdout } = await runGit(
        ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'],
        { cwd: normTarget, timeout: 10_000 },
      )
      for (const line of stdout.split(/\r?\n/)) {
        if (line.length < 4) continue
        dirtyFiles.push({
          status: line.slice(0, 2).trim() || 'M',
          path: line.slice(3).trim(),
        })
      }
    } catch {
      // ignore
    }

    if (branch) {
      const compareRef = entry?.baseRef || listed.defaultBase || 'main'
      try {
        const { stdout } = await runGit(['rev-list', '--count', `${compareRef}..HEAD`], { cwd: normTarget })
        unpushedCount = Number.parseInt(stdout.trim(), 10) || 0
      } catch {
        unpushedCount = 0
      }
    }

    atRisk = await scanAtRiskIgnoredFiles(normTarget, primaryRoot)
  }

  const isProtectedBranch = PROTECTED_BRANCHES.has(branch)
  const preserveBranch = Boolean(worktreeMeta.preserveBranchOnDelete || entry?.preserveBranchOnDelete)
  const canDeleteBranch = Boolean(branch && !isProtectedBranch && !preserveBranch)
  const preserveBranchReason = !branch
    ? '处于 detached HEAD 状态'
    : isProtectedBranch
      ? `分支 ${branch} 属于受保护分支`
      : preserveBranch
        ? '该工作树基于已有本地分支检出，默认保留分支'
        : ''

  return {
    canRemove: true,
    isPrimary: false,
    exists,
    worktreePath: normTarget,
    repoRoot: primaryRoot,
    branch,
    baseRef: entry?.baseRef || '',
    dirtyCount: dirtyFiles.length,
    dirtyFiles: dirtyFiles.slice(0, 60),
    atRiskIgnoredFiles: atRisk.files,
    atRiskTruncated: atRisk.truncated,
    unpushedCount,
    canDeleteBranch,
    preserveBranchReason,
    requiresForce: dirtyFiles.length > 0,
  }
}

/**
 * Safely remove a Git Worktree and optionally delete its local branch.
 */
export async function removeGitWorktree({
  repoPath,
  worktreePath,
  deleteBranch = false,
  force = false,
  worktreeMeta = {},
} = {}) {
  const pre = await preflightRemoveWorktree({ repoPath, worktreePath, worktreeMeta })
  if (!pre.canRemove) {
    throw new Error(pre.blockedReason || '无法删除该工作树')
  }
  if (pre.requiresForce && !force) {
    throw new Error(`工作树存在 ${pre.dirtyCount} 个未提交改动，请先提交/清理，或勾选强制删除。`)
  }

  const args = ['worktree', 'remove']
  if (force) args.push('--force')
  args.push(pre.worktreePath)

  try {
    await runGit(args, { cwd: pre.repoRoot, timeout: 30_000 })
  } catch (err) {
    // If folder is already gone on disk, prune registration cleanly
    if (!(await pathExists(pre.worktreePath))) {
      await runGit(['worktree', 'prune'], { cwd: pre.repoRoot }).catch(() => {})
    } else {
      const detail = err?.stderr?.trim() || err?.message || String(err)
      throw new Error(`删除 Worktree 失败: ${detail}`)
    }
  }
  await runGit(['worktree', 'prune'], { cwd: pre.repoRoot }).catch(() => {})

  let branchDeleted = false
  let branchWarning = ''
  if (deleteBranch && pre.branch && pre.canDeleteBranch) {
    try {
      await runGit(['branch', force ? '-D' : '-d', pre.branch], { cwd: pre.repoRoot })
      branchDeleted = true
    } catch (err) {
      branchWarning = err?.stderr?.trim() || `分支 ${pre.branch} 尚未合并，已保留本地分支`
    }
  }

  return {
    ok: true,
    worktreePath: pre.worktreePath,
    repoRoot: pre.repoRoot,
    branch: pre.branch,
    branchDeleted,
    branchWarning,
  }
}

/* ============================================================================
 * Dynamic Session-to-Worktree Activity Detection (for in-session `git worktree add` & edits)
 * ========================================================================== */

const SHELL_TOOL_NAME_RE = /(?:^|[._/-])(run_command|shell|bash|zsh|sh|exec_command|terminal|command_execution)$/i
const WRITE_TOOL_NAME_RE =
  /(?:^|[._/-])(edit|edit_file|write|write_file|write_to_file|create_file|patch|apply_patch|replace|replace_file_content|multi_replace_file_content|update_file|notebook_edit)$/i
const READ_ONLY_TOOL_NAME_RE =
  /(?:^|[._/-])(read|read_file|view_file|view_file_outline|view_code_item|grep|grep_search|find|find_by_name|list_dir|ls|glob|search)$/i

const WORKTREE_ADD_VALUE_FLAGS = new Set(['-b', '-B', '--reason'])

function tokenizeShellSegment(seg = '') {
  const tokens = []
  let cur = ''
  let quote = ''
  let escaped = false
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]
    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur) tokens.push(cur)
  return tokens
}

function resolveCandidatePath(raw = '', baseCwd = '') {
  const cleaned = String(raw || '').trim()
  if (!cleaned) return ''
  // Ignore URLs, flags, or shell variable expressions we can't safely resolve
  if (/^[a-z]+:\/\//i.test(cleaned) || cleaned.startsWith('-') || cleaned.includes('$')) return ''
  if (isAbsolute(cleaned)) return normalizePosix(cleaned)
  if (!baseCwd) return ''
  return normalizePosix(resolve(baseCwd, cleaned))
}

/**
 * Parse shell command text for `git worktree add <path>`, `cd <dir>`, `pushd <dir>`, and `git -C <dir>`.
 * Handles compound commands (`&&`, `||`, `;`, newlines).
 */
export function parseShellWorktreePaths(command = '', baseCwd = '') {
  const text = String(command || '')
  const createdPaths = []
  const commandPaths = []
  if (!text) return { createdPaths, commandPaths }

  let activeCwd = baseCwd ? normalizePosix(baseCwd) : ''
  const segments = text.split(/(?:&&|\|\||;|\r?\n)+/)
  const pushUnique = (list, p) => {
    if (p && !list.includes(p)) list.push(p)
  }

  for (const rawSeg of segments) {
    const seg = rawSeg.trim()
    if (!seg) continue
    const tokens = tokenizeShellSegment(seg)
    if (tokens.length === 0) continue

    // Track `cd <dir>` / `pushd <dir>` within compound commands
    if ((tokens[0] === 'cd' || tokens[0] === 'pushd') && tokens[1] && !tokens[1].startsWith('-')) {
      const nextDir = resolveCandidatePath(tokens[1], activeCwd)
      if (nextDir) {
        activeCwd = nextDir
        pushUnique(commandPaths, nextDir)
      }
      continue
    }

    // Skip leading env assignments (FOO=bar git ...)
    let idx = 0
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1
    if (idx >= tokens.length) continue
    const bin = basename(tokens[idx])
    if (bin !== 'git') continue

    // Parse git global options before subcommand (`-C <dir>`, `-c k=v`, etc.)
    let gitCwd = activeCwd
    let sawExplicitGitDir = false
    idx += 1
    while (idx < tokens.length) {
      const tok = tokens[idx]
      if (tok === '-C' && tokens[idx + 1]) {
        const nextDir = resolveCandidatePath(tokens[idx + 1], gitCwd)
        if (nextDir) {
          gitCwd = nextDir
          sawExplicitGitDir = true
        }
        idx += 2
        continue
      }
      if (tok.startsWith('-C') && tok.length > 2) {
        const nextDir = resolveCandidatePath(tok.slice(2), gitCwd)
        if (nextDir) {
          gitCwd = nextDir
          sawExplicitGitDir = true
        }
        idx += 1
        continue
      }
      if ((tok === '-c' || tok === '--git-dir' || tok === '--work-tree') && tokens[idx + 1]) {
        idx += 2
        continue
      }
      if (tok.startsWith('-')) {
        idx += 1
        continue
      }
      break
    }

    if (sawExplicitGitDir) pushUnique(commandPaths, gitCwd)

    if (tokens[idx] !== 'worktree' || tokens[idx + 1] !== 'add') continue

    // Parse `git worktree add [options] <path> [commit-ish]`
    idx += 2
    let afterDoubleDash = false
    let targetToken = ''
    while (idx < tokens.length) {
      const tok = tokens[idx]
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true
        idx += 1
        continue
      }
      if (!afterDoubleDash && WORKTREE_ADD_VALUE_FLAGS.has(tok)) {
        idx += 2
        continue
      }
      if (!afterDoubleDash && tok.startsWith('-')) {
        idx += 1
        continue
      }
      targetToken = tok
      break
    }

    if (targetToken) {
      const resolved = resolveCandidatePath(targetToken, gitCwd)
      pushUnique(createdPaths, resolved)
    }
  }

  return { createdPaths, commandPaths }
}

/**
 * Parse shell command text for `git [...flags] worktree add [...flags] <path>` targets.
 * Handles compound commands (`cd ... && git worktree add ...`, `;`, newlines) and `-C <dir>`.
 */
export function parseGitWorktreeAddPaths(command = '', baseCwd = '') {
  if (!command || !/worktree\s+add\b/i.test(String(command))) return []
  return parseShellWorktreePaths(command, baseCwd).createdPaths
}

function extractPathsFromToolArguments(args, baseCwd = '') {
  if (!args) return []
  let obj = args
  if (typeof args === 'string') {
    try {
      obj = JSON.parse(args)
    } catch {
      return []
    }
  }
  if (!obj || typeof obj !== 'object') return []

  const rawPaths = []
  for (const key of ['Path', 'path', 'TargetFile', 'file_path', 'AbsolutePath', 'filepath', 'file', 'target_file']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) rawPaths.push(obj[key].trim())
  }
  if (Array.isArray(obj.files)) {
    for (const f of obj.files) {
      if (typeof f === 'string') rawPaths.push(f)
      else if (f && typeof f.path === 'string') rawPaths.push(f.path)
    }
  }
  const out = []
  for (const raw of rawPaths) {
    const resolved = resolveCandidatePath(raw, baseCwd)
    if (resolved && !out.includes(resolved)) out.push(resolved)
  }
  return out
}

/**
 * Extract worktree creation (`git worktree add`), file-edit, shell-cwd/command, and read-only
 * browsing signals from a single normalized UAW timeline item.
 * Note: callers performing auto-bind only act on `createdPaths` / `editedPaths`.
 */
export function extractWorktreeSignalsFromItem(item, baseCwd = '') {
  const createdPaths = []
  const editedPaths = []
  const commandPaths = []
  const readPaths = []
  if (!item || typeof item !== 'object') return { createdPaths, editedPaths, commandPaths, readPaths }

  const pushUnique = (list, p) => {
    if (p && !list.includes(p)) list.push(p)
  }

  const failed =
    item.status === 'failed' ||
    item.status === 'error' ||
    (typeof item.exitCode === 'number' && item.exitCode !== 0)

  if (item.type === 'command_execution') {
    if (!failed) {
      const cmdCwd = resolveCandidatePath(item.cwd || '', baseCwd)
      if (cmdCwd) pushUnique(commandPaths, cmdCwd)
      if (item.command) {
        const parsed = parseShellWorktreePaths(item.command, item.cwd || baseCwd)
        for (const p of parsed.createdPaths) pushUnique(createdPaths, p)
        for (const p of parsed.commandPaths) pushUnique(commandPaths, p)
      }
    }
    return { createdPaths, editedPaths, commandPaths, readPaths }
  }

  if (item.type === 'file_change') {
    if (!failed && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        pushUnique(editedPaths, resolveCandidatePath(ch?.path || '', baseCwd))
      }
    }
    return { createdPaths, editedPaths, commandPaths, readPaths }
  }

  if (item.type === 'tool_call') {
    if (failed) return { createdPaths, editedPaths, commandPaths, readPaths }
    const name = String(item.name || item.title || '').trim()
    const kind = String(item.kind || '').toLowerCase()

    // Shell tool call running `git worktree add`, `cd <wt>`, or `git -C <wt>`
    if (SHELL_TOOL_NAME_RE.test(name) || kind === 'execute' || kind === 'command') {
      let cmd = ''
      let cmdCwd = item.cwd || baseCwd
      let argsObj = item.arguments
      if (typeof argsObj === 'string') {
        try {
          argsObj = JSON.parse(argsObj)
        } catch {
          cmd = argsObj
        }
      }
      if (argsObj && typeof argsObj === 'object') {
        cmd = String(argsObj.CommandLine || argsObj.command || argsObj.cmd || argsObj.script || '')
        if (typeof argsObj.Cwd === 'string' && argsObj.Cwd.trim()) cmdCwd = argsObj.Cwd.trim()
        else if (typeof argsObj.cwd === 'string' && argsObj.cwd.trim()) cmdCwd = argsObj.cwd.trim()
      }
      const resolvedCmdCwd = resolveCandidatePath(cmdCwd || '', baseCwd)
      if (resolvedCmdCwd) pushUnique(commandPaths, resolvedCmdCwd)
      if (cmd) {
        const parsed = parseShellWorktreePaths(cmd, cmdCwd)
        for (const p of parsed.createdPaths) pushUnique(createdPaths, p)
        for (const p of parsed.commandPaths) pushUnique(commandPaths, p)
      }
      return { createdPaths, editedPaths, commandPaths, readPaths }
    }

    // Write/edit tool calls vs read-only browsing tool calls
    if (READ_ONLY_TOOL_NAME_RE.test(name) && kind !== 'edit') {
      if (Array.isArray(item.locations)) {
        for (const loc of item.locations) {
          pushUnique(readPaths, resolveCandidatePath(loc?.path || loc?.filePath || '', baseCwd))
        }
      }
      for (const p of extractPathsFromToolArguments(item.arguments, baseCwd)) {
        pushUnique(readPaths, p)
      }
      return { createdPaths, editedPaths, commandPaths, readPaths }
    }
    if (kind === 'edit' || WRITE_TOOL_NAME_RE.test(name)) {
      if (Array.isArray(item.locations)) {
        for (const loc of item.locations) {
          pushUnique(editedPaths, resolveCandidatePath(loc?.path || loc?.filePath || '', baseCwd))
        }
      }
      for (const p of extractPathsFromToolArguments(item.arguments, baseCwd)) {
        pushUnique(editedPaths, p)
      }
    }
  }

  return { createdPaths, editedPaths, commandPaths, readPaths }
}

function canonicalExistingPath(rawPath = '') {
  const norm = normalizePosix(rawPath)
  if (!norm) return ''
  try {
    return normalizePosix(realpathSync(norm))
  } catch {
    // Walk up to nearest existing parent (e.g. newly edited/deleted file under a symlinked root like /var -> /private/var)
    let cur = norm
    const suffix = []
    for (let i = 0; i < 6; i++) {
      const parent = normalizePosix(dirname(cur))
      if (!parent || parent === cur) break
      suffix.unshift(basename(cur))
      cur = parent
      try {
        const realParent = normalizePosix(realpathSync(cur))
        return normalizePosix(join(realParent, ...suffix))
      } catch {
        // keep walking up
      }
    }
    return norm
  }
}

/**
 * Match extracted creation/edit signals against real non-primary linked Git worktrees.
 * Prefers `worktree_add` over `file_edit` and most-specific (longest) worktree paths.
 */
export function matchSignalsToLinkedWorktrees(signals = {}, linkedWorktrees = [], { dismissedPaths = [] } = {}) {
  const dismissed = new Set(
    (dismissedPaths || [])
      .flatMap((p) => [normalizePosix(p), canonicalExistingPath(p)])
      .filter(Boolean),
  )
  const candidates = (linkedWorktrees || [])
    .filter((w) => w && !w.isPrimary && w.path)
    .map((w) => {
      const norm = normalizePosix(w.path)
      const real = canonicalExistingPath(norm)
      return { ...w, path: norm, _realPath: real }
    })
    .filter((w) => !dismissed.has(w.path) && !dismissed.has(w._realPath))
    .sort((a, b) => b.path.length - a.path.length)

  if (candidates.length === 0) return null

  const findMatch = (rawPath) => {
    const norm = normalizePosix(rawPath)
    if (!norm) return null
    const real = canonicalExistingPath(norm)
    return (
      candidates.find(
        (wt) =>
          norm === wt.path ||
          norm.startsWith(`${wt.path}/`) ||
          real === wt._realPath ||
          real.startsWith(`${wt._realPath}/`),
      ) || null
    )
  }

  const created = Array.isArray(signals.createdPaths) ? signals.createdPaths : []
  for (let i = created.length - 1; i >= 0; i--) {
    const wt = findMatch(created[i])
    if (wt) return { worktree: wt, reason: 'worktree_add' }
  }

  const edited = Array.isArray(signals.editedPaths) ? signals.editedPaths : []
  for (let i = edited.length - 1; i >= 0; i--) {
    const wt = findMatch(edited[i])
    if (wt) return { worktree: wt, reason: 'file_edit' }
  }

  return null
}

/**
 * Scan session turns from newest to oldest to detect the active linked Git worktree
 * created or edited within a primary-repo session.
 */
export function detectWorktreeFromTurns(
  turns = [],
  baseCwd = '',
  linkedWorktrees = [],
  { dismissedPaths = [] } = {},
) {
  if (!Array.isArray(turns) || turns.length === 0 || !Array.isArray(linkedWorktrees) || linkedWorktrees.length === 0) {
    return null
  }
  for (let ti = turns.length - 1; ti >= 0; ti--) {
    const items = Array.isArray(turns[ti]?.items) ? turns[ti].items : []
    for (let ii = items.length - 1; ii >= 0; ii--) {
      const signals = extractWorktreeSignalsFromItem(items[ii], baseCwd)
      if (signals.createdPaths.length === 0 && signals.editedPaths.length === 0) continue
      const match = matchSignalsToLinkedWorktrees(signals, linkedWorktrees, { dismissedPaths })
      if (match) return match
    }
  }
  return null
}
