/**
 * Safe Workspace File Preview, @-reference Search, Attachment Staging,
 * and Git Branch / Worktree Inspector (local + SSH remote).
 */

import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { buildSshControlArgs, enrichedEnv, shellQuote } from './jsonrpc.mjs'

const execFileAsync = promisify(execFile)

const MAX_PREVIEW_BYTES = 256 * 1024
const MAX_DIFF_BYTES = 180 * 1024
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024
export const MAX_REMOTE_ASSET_BYTES = 25 * 1024 * 1024
const BINARY_PROBE_BYTES = 4096
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  '.worktrees',
  'target',
])

const EXT_LANG = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.sh': 'bash',
  '.zsh': 'bash',
  '.json': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.md': 'markdown',
  '.css': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.svg': 'html',
  '.xml': 'html',
  '.sql': 'sql',
  '.c': 'c',
  '.cpp': 'cpp',
  '.h': 'c',
  '.swift': 'swift',
}

async function runCmd(cmd, args, { cwd, timeoutMs = 8000, maxBuffer = 2 * 1024 * 1024 } = {}) {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    cwd,
    env: enrichedEnv(),
    timeout: timeoutMs,
    maxBuffer,
  })
  return { stdout, stderr }
}

async function runRemoteShell(target, script, timeoutMs = 10_000, maxBuffer = 2 * 1024 * 1024) {
  const sshArgs = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    ...buildSshControlArgs(),
  ]
  if (target.port) sshArgs.push('-p', String(target.port))
  if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
  const dest = target.user ? `${target.user}@${target.host}` : target.host
  sshArgs.push(dest, script)
  return runCmd('ssh', sshArgs, { timeoutMs, maxBuffer })
}

async function runRemoteShellBuffer(target, script, timeoutMs = 20_000, maxBuffer = MAX_REMOTE_ASSET_BYTES + 1024 * 1024) {
  const sshArgs = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    ...buildSshControlArgs(),
  ]
  if (target.port) sshArgs.push('-p', String(target.port))
  if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
  const dest = target.user ? `${target.user}@${target.host}` : target.host
  sshArgs.push(dest, script)
  const { stdout, stderr } = await execFileAsync('ssh', sshArgs, {
    env: enrichedEnv(),
    encoding: 'buffer',
    timeout: timeoutMs,
    maxBuffer,
  })
  return { stdout, stderr }
}

const GIT_LOG_FORMAT = '%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%aI%x1f%ar%x1f%s%x1e'
const GIT_BRANCH_FORMAT = '%(HEAD)%1f%(refname:short)%1f%(upstream:short)%1f%(objectname:short)'
const GIT_SHOW_META_FORMAT = '%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%b'
const GIT_HASH_RE = /^[0-9a-f]{4,40}$/i

function emptyGitWorkspace(cwd = '') {
  return {
    isGitRepo: false,
    cwd,
    repoRoot: '',
    branch: '',
    upstream: '',
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    dirtyFiles: [],
    stagedFiles: [],
    unstagedFiles: [],
    untrackedFiles: [],
    commits: [],
    branches: [],
    worktrees: [],
  }
}

function unquoteGitPath(raw = '') {
  let s = String(raw || '').trim()
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return s
}

function normalizeNumstatPath(raw = '') {
  let s = unquoteGitPath(raw)
  s = s.replace(/\{([^{}]*?) => ([^{}]*?)\}/g, (_, _from, to) => to).replace(/\/{2,}/g, '/')
  if (s.includes(' => ')) {
    s = s.split(' => ').pop().trim()
  }
  return s.replace(/^\/+/, '')
}

function parseNumstatMap(raw = '') {
  const map = new Map()
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const [addRaw, delRaw, ...pathParts] = parts
    const path = normalizeNumstatPath(pathParts.join('\t'))
    if (!path) continue
    const additions = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10) || 0
    const deletions = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10) || 0
    map.set(path, { additions, deletions })
  }
  return map
}

function parseCommitsOutput(raw = '') {
  const commits = []
  for (const chunk of String(raw || '').split('\x1e')) {
    const cleaned = chunk.replace(/^\r?\n+|\r?\n+$/g, '')
    if (!cleaned) continue
    const [
      hash = '',
      shortHash = '',
      parentsRaw = '',
      refsRaw = '',
      author = '',
      date = '',
      relativeDate = '',
      subject = '',
    ] = cleaned.split('\x1f')
    if (!hash) continue
    commits.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [],
      refs: refsRaw.trim() ? refsRaw.split(',').map((r) => r.trim()).filter(Boolean) : [],
      author,
      date,
      relativeDate,
      subject,
    })
  }
  return commits
}

function parseBranchesOutput(raw = '') {
  const branches = []
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const [headMark = '', name = '', upstream = '', head = ''] = line.split('\x1f')
    if (!name) continue
    branches.push({
      name,
      current: headMark.trim() === '*',
      upstream: upstream.trim(),
      head: head.trim(),
    })
  }
  return branches
}

function countUnifiedDiffLines(diffText = '') {
  let additions = 0
  let deletions = 0
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('@@') ||
      line.startsWith('diff --git ')
    ) {
      continue
    }
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

function truncateUtf8(str = '', maxBytes = MAX_DIFF_BYTES) {
  const buf = Buffer.from(String(str || ''), 'utf8')
  if (buf.length <= maxBytes) return { text: String(str || ''), truncated: false }
  return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true }
}

function buildSyntheticUntrackedDiff(relPath, contentBuf, truncatedFlag = false) {
  const sample = contentBuf.subarray(0, Math.min(4096, contentBuf.length))
  if (sample.includes(0)) {
    return {
      diff: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`,
      additions: 0,
      deletions: 0,
      truncated: truncatedFlag,
    }
  }
  const text = contentBuf.toString('utf8')
  const rawLines = text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${rawLines.length} @@`,
  ]
  const body = rawLines.map((l) => `+${l}`)
  const full = [...header, ...body].join('\n') + (rawLines.length ? '\n' : '')
  const cut = truncateUtf8(full, MAX_DIFF_BYTES)
  return {
    diff: cut.text,
    additions: rawLines.length,
    deletions: 0,
    truncated: truncatedFlag || cut.truncated,
  }
}

/**
 * Inspect Git status, branch, ahead/behind, staged/unstaged/untracked files,
 * commit graph history, local branches, and all worktrees for a directory.
 */
export async function inspectGitWorkspace(cwd, target = null, { commitLimit = 45 } = {}) {
  if (!cwd) return emptyGitWorkspace('')
  const limit = Math.max(1, Math.min(200, Number(commitLimit) || 45))
  try {
    if (target && target.kind === 'ssh') {
      const sep = '---UAW_SEP---'
      const cmd = [
        `cd ${shellQuote(cwd)}`,
        'git -c core.quotepath=false rev-parse --show-toplevel',
        `echo ${shellQuote(sep)}`,
        'git -c core.quotepath=false status --porcelain=v1 --branch --untracked-files=all',
        `echo ${shellQuote(sep)}`,
        'git -c core.quotepath=false worktree list --porcelain',
        `echo ${shellQuote(sep)}`,
        '(git -c core.quotepath=false diff --cached --numstat 2>/dev/null || true)',
        `echo ${shellQuote(sep)}`,
        '(git -c core.quotepath=false diff --numstat 2>/dev/null || true)',
        `echo ${shellQuote(sep)}`,
        `(git -c core.quotepath=false log --all --topo-order -n ${limit} --format=${shellQuote(GIT_LOG_FORMAT)} 2>/dev/null || true)`,
        `echo ${shellQuote(sep)}`,
        `(git -c core.quotepath=false for-each-ref --format=${shellQuote(GIT_BRANCH_FORMAT)} refs/heads 2>/dev/null || true)`,
      ].join(' && ')
      const { stdout } = await runRemoteShell(target, cmd)
      return parseGitBundle(cwd, stdout)
    }
    const gitBase = ['-c', 'core.quotepath=false']
    const [top, status, wt, stagedNumstat, unstagedNumstat, logRes, branchesRes] = await Promise.all([
      runCmd('git', [...gitBase, 'rev-parse', '--show-toplevel'], { cwd }),
      runCmd('git', [...gitBase, 'status', '--porcelain=v1', '--branch', '--untracked-files=all'], { cwd }),
      runCmd('git', [...gitBase, 'worktree', 'list', '--porcelain'], { cwd }),
      runCmd('git', [...gitBase, 'diff', '--cached', '--numstat'], { cwd }).catch(() => ({ stdout: '' })),
      runCmd('git', [...gitBase, 'diff', '--numstat'], { cwd }).catch(() => ({ stdout: '' })),
      runCmd('git', [...gitBase, 'log', '--all', '--topo-order', '-n', String(limit), `--format=${GIT_LOG_FORMAT}`], {
        cwd,
      }).catch(() => ({ stdout: '' })),
      runCmd('git', [...gitBase, 'for-each-ref', `--format=${GIT_BRANCH_FORMAT}`, 'refs/heads'], { cwd }).catch(
        () => ({ stdout: '' }),
      ),
    ])
    const bundle = parseGitBundle(
      cwd,
      [
        top.stdout,
        status.stdout,
        wt.stdout,
        stagedNumstat.stdout,
        unstagedNumstat.stdout,
        logRes.stdout,
        branchesRes.stdout,
      ].join('\n---UAW_SEP---\n'),
    )
    if (bundle.isGitRepo && Array.isArray(bundle.worktrees) && bundle.worktrees.length > 0) {
      bundle.worktrees = await enrichLocalWorktreeSummaries(bundle.worktrees, {
        repoRoot: bundle.repoRoot,
        ahead: bundle.ahead,
        behind: bundle.behind,
        stagedCount: bundle.stagedFiles.length,
        unstagedCount: bundle.unstagedFiles.length,
        untrackedCount: bundle.untrackedFiles.length,
        dirtyCount: bundle.dirtyCount,
      })
    }
    return bundle
  } catch {
    return emptyGitWorkspace(cwd)
  }
}

function parsePorcelainSummary(raw = '') {
  const lines = String(raw || '').split(/\r?\n/).filter((l) => l.length > 0)
  const header = lines[0] || ''
  let ahead = 0
  let behind = 0
  if (header.startsWith('## ')) {
    const bracketMatch = /\[([^\]]+)\]/.exec(header)
    if (bracketMatch) {
      const aheadMatch = /ahead\s+(\d+)/.exec(bracketMatch[1])
      const behindMatch = /behind\s+(\d+)/.exec(bracketMatch[1])
      if (aheadMatch) ahead = Number.parseInt(aheadMatch[1], 10) || 0
      if (behindMatch) behind = Number.parseInt(behindMatch[1], 10) || 0
    }
  }
  let dirtyCount = 0
  let stagedCount = 0
  let unstagedCount = 0
  let untrackedCount = 0
  for (const line of lines.slice(1)) {
    if (line.length < 4) continue
    const x = line[0]
    const y = line[1]
    dirtyCount++
    if (x === '?' && y === '?') {
      untrackedCount++
      continue
    }
    if (x !== ' ' && x !== '?') stagedCount++
    if (y !== ' ' && y !== '?') unstagedCount++
  }
  return { ahead, behind, dirtyCount, stagedCount, unstagedCount, untrackedCount }
}

async function readLocalBranchBase(branch, cwd) {
  if (!branch || !cwd) return ''
  try {
    const { stdout } = await runCmd('git', ['config', '--get', `branch.${branch}.base`], { cwd, timeoutMs: 2000 })
    return stdout.trim()
  } catch {
    return ''
  }
}

async function enrichLocalWorktreeSummaries(worktrees = [], currentSummary = {}) {
  const maxProbe = 12
  return Promise.all(
    worktrees.map(async (wt, idx) => {
      const base = {
        ...wt,
        isPrimary: Boolean(wt.isPrimary) || idx === 0,
      }
      if (wt.bare || !wt.path) return base
      const baseBranch = !base.isPrimary && wt.branch ? await readLocalBranchBase(wt.branch, wt.path) : ''
      if (baseBranch) base.baseBranch = baseBranch
      if (wt.isCurrent) {
        return {
          ...base,
          ahead: currentSummary.ahead || 0,
          behind: currentSummary.behind || 0,
          dirtyCount: currentSummary.dirtyCount || 0,
          stagedCount: currentSummary.stagedCount || 0,
          unstagedCount: currentSummary.unstagedCount || 0,
          untrackedCount: currentSummary.untrackedCount || 0,
        }
      }
      if (idx >= maxProbe) return base
      try {
        const { stdout } = await runCmd(
          'git',
          ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--branch', '--untracked-files=all'],
          { cwd: wt.path, timeoutMs: 3000, maxBuffer: 1024 * 1024 },
        )
        return {
          ...base,
          ...parsePorcelainSummary(stdout),
        }
      } catch {
        return base
      }
    }),
  )
}

function parseGitBundle(cwd, raw) {
  const [
    topPart = '',
    statusPart = '',
    wtPart = '',
    stagedNumstatPart = '',
    unstagedNumstatPart = '',
    logPart = '',
    branchesPart = '',
  ] = raw.split('---UAW_SEP---')

  const repoRoot = topPart.trim()
  const normRepoRoot = repoRoot.replace(/\/+$/, '')
  const statusLines = statusPart.split(/\r?\n/).filter((l) => l.length > 0)
  const branchHeader = statusLines[0] || ''
  let branch = ''
  let upstream = ''
  let ahead = 0
  let behind = 0
  if (branchHeader.startsWith('## ')) {
    const body = branchHeader.slice(3)
    const [localPart, rest] = body.split('...')
    branch = localPart.replace(/^No commits yet on /, '').trim()
    if (rest) {
      const bracketMatch = /\[([^\]]+)\]/.exec(rest)
      upstream = rest.replace(/\s*\[[^\]]+\]\s*$/, '').trim()
      if (bracketMatch) {
        const aheadMatch = /ahead\s+(\d+)/.exec(bracketMatch[1])
        const behindMatch = /behind\s+(\d+)/.exec(bracketMatch[1])
        if (aheadMatch) ahead = Number.parseInt(aheadMatch[1], 10) || 0
        if (behindMatch) behind = Number.parseInt(behindMatch[1], 10) || 0
      }
    }
  }

  const stagedStats = parseNumstatMap(stagedNumstatPart)
  const unstagedStats = parseNumstatMap(unstagedNumstatPart)

  const dirtyFiles = []
  const stagedFiles = []
  const unstagedFiles = []
  const untrackedFiles = []

  for (const line of statusLines.slice(1)) {
    if (line.length < 4) continue
    const x = line[0]
    const y = line[1]
    const rawPathPart = line.slice(3)
    const cleanPath = rawPathPart.includes(' -> ')
      ? unquoteGitPath(rawPathPart.split(' -> ').pop())
      : unquoteGitPath(rawPathPart)
    if (!cleanPath) continue

    if (x === '?' && y === '?') {
      dirtyFiles.push({ status: '??', path: cleanPath })
      untrackedFiles.push({ path: cleanPath, status: 'untracked' })
      continue
    }

    dirtyFiles.push({
      status: `${x}${y}`.trim() || 'M',
      path: cleanPath,
    })

    if (x !== ' ' && x !== '?') {
      const st = stagedStats.get(cleanPath) || { additions: 0, deletions: 0 }
      stagedFiles.push({
        path: cleanPath,
        status: x,
        additions: st.additions,
        deletions: st.deletions,
      })
    }
    if (y !== ' ' && y !== '?') {
      const st = unstagedStats.get(cleanPath) || { additions: 0, deletions: 0 }
      unstagedFiles.push({
        path: cleanPath,
        status: y,
        additions: st.additions,
        deletions: st.deletions,
      })
    }
  }

  const worktrees = []
  let current = null
  for (const line of wtPart.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current?.path) worktrees.push(current)
      current = null
      continue
    }
    if (line.startsWith('worktree ')) {
      if (current?.path) worktrees.push(current)
      const wtPath = line.slice(9).trim()
      current = {
        path: wtPath,
        head: '',
        branch: '',
        bare: false,
        detached: false,
        isCurrent: Boolean(normRepoRoot && wtPath.replace(/\/+$/, '') === normRepoRoot),
      }
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice(5).trim().slice(0, 10)
      else if (line.startsWith('branch ')) current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '')
      else if (line === 'bare') current.bare = true
      else if (line === 'detached') current.detached = true
    }
  }
  if (current?.path) worktrees.push(current)

  return {
    isGitRepo: Boolean(repoRoot),
    cwd,
    repoRoot,
    branch,
    upstream,
    ahead,
    behind,
    dirtyCount: dirtyFiles.length,
    dirtyFiles: dirtyFiles.slice(0, 120),
    stagedFiles: stagedFiles.slice(0, 300),
    unstagedFiles: unstagedFiles.slice(0, 300),
    untrackedFiles: untrackedFiles.slice(0, 300),
    commits: parseCommitsOutput(logPart),
    branches: parseBranchesOutput(branchesPart),
    worktrees: worktrees.map((w, idx) => ({ ...w, isPrimary: idx === 0 })),
  }
}

/**
 * Get unified diff for a single file (staged, unstaged, or untracked synthetic `+` diff).
 */
export async function getGitFileDiff({ cwd, filePath, staged = false, target = null }) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) {
    throw new Error('无效的文件路径')
  }
  const isStaged = Boolean(staged)

  if (target && target.kind === 'ssh') {
    const cleanRel = filePath.replace(/^\.\//, '')
    const diffFlag = isStaged ? '--cached ' : ''
    const { stdout } = await runRemoteShell(
      target,
      `cd ${shellQuote(cwd)} && git -c core.quotepath=false diff ${diffFlag}--no-color -- ${shellQuote(cleanRel)}`,
      12_000,
      4 * 1024 * 1024,
    )
    if (stdout) {
      const cut = truncateUtf8(stdout, MAX_DIFF_BYTES)
      const counts = countUnifiedDiffLines(cut.text)
      return {
        path: filePath,
        staged: isStaged,
        diff: cut.text,
        additions: counts.additions,
        deletions: counts.deletions,
        truncated: cut.truncated,
      }
    }
    if (!isStaged) {
      try {
        const { stdout: fileRaw } = await runRemoteShell(
          target,
          `cd ${shellQuote(cwd)} && test -f ${shellQuote(cleanRel)} && head -c ${MAX_DIFF_BYTES + 1} ${shellQuote(cleanRel)}`,
          10_000,
          2 * 1024 * 1024,
        )
        const buf = Buffer.from(fileRaw, 'utf8')
        const truncated = buf.length > MAX_DIFF_BYTES
        const synth = buildSyntheticUntrackedDiff(cleanRel, truncated ? buf.subarray(0, MAX_DIFF_BYTES) : buf, truncated)
        return { path: filePath, staged: false, ...synth }
      } catch {
        // Fall through to empty diff
      }
    }
    return { path: filePath, staged: isStaged, diff: '', additions: 0, deletions: 0, truncated: false }
  }

  let repoRoot = resolve(cwd)
  try {
    const { stdout } = await runCmd('git', ['-c', 'core.quotepath=false', 'rev-parse', '--show-toplevel'], { cwd })
    if (stdout.trim()) repoRoot = resolve(stdout.trim())
  } catch {
    // Keep resolved cwd
  }

  let relPath = filePath.replace(/^file:\/\//, '')
  if (isAbsolute(relPath)) {
    const rel = relative(repoRoot, resolve(relPath))
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      relPath = rel.replace(/\\/g, '/')
    }
  } else {
    relPath = relPath.replace(/^\.\//, '')
  }

  const diffArgs = ['-c', 'core.quotepath=false', 'diff']
  if (isStaged) diffArgs.push('--cached')
  diffArgs.push('--no-color', '--', relPath)

  const { stdout } = await runCmd('git', diffArgs, {
    cwd: repoRoot,
    timeoutMs: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  })

  if (stdout) {
    const cut = truncateUtf8(stdout, MAX_DIFF_BYTES)
    const counts = countUnifiedDiffLines(cut.text)
    return {
      path: filePath,
      staged: isStaged,
      diff: cut.text,
      additions: counts.additions,
      deletions: counts.deletions,
      truncated: cut.truncated,
    }
  }

  // Fallback for untracked files: synthesize a unified `+` diff safely inside repoRoot
  if (!isStaged) {
    const fullPath = resolve(repoRoot, relPath)
    const relCheck = relative(repoRoot, fullPath)
    if (relCheck && !relCheck.startsWith('..') && !isAbsolute(relCheck)) {
      try {
        const info = await stat(fullPath)
        if (info.isFile()) {
          const rawBuf = await readFile(fullPath)
          const truncated = rawBuf.length > MAX_DIFF_BYTES
          const slice = truncated ? rawBuf.subarray(0, MAX_DIFF_BYTES) : rawBuf
          const synth = buildSyntheticUntrackedDiff(relCheck.replace(/\\/g, '/'), slice, truncated)
          return {
            path: filePath,
            staged: false,
            ...synth,
          }
        }
      } catch {
        // Ignore missing/unreadable file
      }
    }
  }

  return {
    path: filePath,
    staged: isStaged,
    diff: '',
    additions: 0,
    deletions: 0,
    truncated: false,
  }
}

const COMPARE_MAX_FILES = 500

function validateCompareRef(rawRef = '') {
  const ref = String(rawRef || '').trim()
  if (!ref || ref.length > 200) throw new Error('无效的分支或提交引用')
  if (ref.startsWith('-') || /[\s\0~^:?*\[\\]/.test(ref) || ref.includes('..') || ref.includes('@{')) {
    throw new Error(`无效的 Git 引用: ${ref}`)
  }
  return ref
}

async function runGitWithEnv(args, { cwd, env, timeoutMs = 12_000, maxBuffer = 6 * 1024 * 1024 } = {}) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    env: { ...enrichedEnv(), ...(env || {}) },
    timeout: timeoutMs,
    maxBuffer,
  })
  return { stdout, stderr }
}

/**
 * Snapshot a local worktree's full state (staged + unstaged + untracked honoring .gitignore)
 * into a temporary Git tree object without modifying `.git/index` or working tree files.
 */
async function buildTempWorkingTreeHash(wtPath) {
  const tmpIdx = join(tmpdir(), `siling-git-idx-${process.pid}-${randomUUID()}`)
  const env = { GIT_INDEX_FILE: tmpIdx }
  const gitBase = ['-c', 'core.quotepath=false']
  try {
    try {
      await runGitWithEnv([...gitBase, 'read-tree', 'HEAD'], { cwd: wtPath, env })
    } catch {
      await runGitWithEnv([...gitBase, 'read-tree', '--empty'], { cwd: wtPath, env })
    }
    await runGitWithEnv([...gitBase, 'add', '-A', '--', '.'], { cwd: wtPath, env, timeoutMs: 15_000 })
    const { stdout } = await runGitWithEnv([...gitBase, 'write-tree'], { cwd: wtPath, env })
    const sha = stdout.trim()
    if (!GIT_HASH_RE.test(sha)) throw new Error('无法生成工作树快照')
    return sha
  } finally {
    await rm(tmpIdx, { force: true }).catch(() => {})
  }
}

function parseNullDelimitedNameStatus(raw = '') {
  const parts = String(raw || '').split('\0')
  const entries = []
  let i = 0
  while (i < parts.length) {
    const code = parts[i++]
    if (!code) continue
    const letter = code[0]
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[i++] || ''
      const newPath = parts[i++] || ''
      if (newPath) entries.push({ status: letter, oldPath, path: newPath })
    } else {
      const filePath = parts[i++] || ''
      if (filePath) entries.push({ status: letter, oldPath: '', path: filePath })
    }
  }
  return entries
}

function parseNullDelimitedNumstat(raw = '') {
  const parts = String(raw || '').split('\0')
  const stats = new Map()
  let i = 0
  while (i < parts.length) {
    const tok = parts[i++]
    if (!tok) continue
    const tab1 = tok.indexOf('\t')
    const tab2 = tab1 >= 0 ? tok.indexOf('\t', tab1 + 1) : -1
    if (tab1 < 0 || tab2 < 0) continue
    const addStr = tok.slice(0, tab1)
    const delStr = tok.slice(tab1 + 1, tab2)
    const rest = tok.slice(tab2 + 1)
    const additions = addStr === '-' ? 0 : Number.parseInt(addStr, 10) || 0
    const deletions = delStr === '-' ? 0 : Number.parseInt(delStr, 10) || 0
    let filePath = rest
    // With `-z` and `--find-renames`, empty rest precedes `oldPath\0newPath\0`.
    if (!rest) {
      i += 1 // skip oldPath
      filePath = parts[i++] || ''
    }
    if (filePath) stats.set(filePath, { additions, deletions, binary: addStr === '-' && delStr === '-' })
  }
  return stats
}

/**
 * Compare two branches or two local worktrees without mutating working trees or real index.
 * Supports `mode: 'merge-base' | 'two-dot'` and optional `includeUncommitted` snapshot diffing.
 */
export async function compareGitRefs({
  cwd = '',
  baseRef = '',
  targetRef = '',
  baseWorktreePath = '',
  targetWorktreePath = '',
  mode = 'merge-base',
  includeUncommitted = false,
  target = null,
} = {}) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  const isRemote = Boolean(target && target.kind === 'ssh')
  const useUncommitted = Boolean(includeUncommitted)
  if (useUncommitted && isRemote) {
    throw new Error('暂不支持远程含未提交工作区对比，请关闭「含未提交」以对比分支')
  }
  const effectiveMode = mode === 'two-dot' ? 'two-dot' : 'merge-base'
  const gitBase = ['-c', 'core.quotepath=false']

  let leftRef = ''
  let rightRef = ''
  let mergeBase = ''
  let baseLabel = ''
  let targetLabel = ''

  if (useUncommitted && !isRemote) {
    const cleanBaseWt = baseWorktreePath ? resolve(baseWorktreePath) : ''
    const cleanTargetWt = targetWorktreePath ? resolve(targetWorktreePath) : ''
    if (!cleanBaseWt && !cleanTargetWt) {
      throw new Error('含未提交对比至少需要选择一个本地 Worktree')
    }
    const resolveSide = async (wtPath, refName) => {
      if (wtPath) {
        const treeSha = await buildTempWorkingTreeHash(wtPath)
        const label = refName || basename(wtPath)
        return { sha: treeSha, label: `${label} (含未提交)` }
      }
      const ref = validateCompareRef(refName)
      const { stdout } = await runCmd('git', [...gitBase, 'rev-parse', '--verify', '--end-of-options', `${ref}^{tree}`], { cwd })
      const sha = stdout.trim()
      if (!GIT_HASH_RE.test(sha)) throw new Error(`无法解析分支树: ${ref}`)
      return { sha, label: ref }
    }
    const [leftRes, rightRes] = await Promise.all([
      resolveSide(cleanBaseWt, baseRef),
      resolveSide(cleanTargetWt, targetRef),
    ])
    leftRef = leftRes.sha
    rightRef = rightRes.sha
    baseLabel = leftRes.label
    targetLabel = rightRes.label
  } else {
    const safeBase = validateCompareRef(baseRef)
    const safeTarget = validateCompareRef(targetRef)
    baseLabel = safeBase
    targetLabel = safeTarget
    if (isRemote) {
      const cmd = [
        `cd ${shellQuote(cwd)}`,
        `BASE=$(git -c core.quotepath=false rev-parse --verify --end-of-options ${shellQuote(`${safeBase}^{commit}`)})`,
        `TARGET=$(git -c core.quotepath=false rev-parse --verify --end-of-options ${shellQuote(`${safeTarget}^{commit}`)})`,
        effectiveMode === 'merge-base'
          ? 'MB=$(git merge-base "$BASE" "$TARGET" 2>/dev/null || echo "$BASE")'
          : 'MB="$BASE"',
        'echo "$MB"',
        'echo "$TARGET"',
      ].join(' && ')
      const { stdout } = await runRemoteShell(target, cmd, 12_000)
      const lines = stdout.trim().split(/\r?\n/)
      leftRef = (lines[0] || '').trim()
      rightRef = (lines[1] || '').trim()
      if (effectiveMode === 'merge-base') mergeBase = leftRef
    } else {
      const [baseRes, targetRes] = await Promise.all([
        runCmd('git', [...gitBase, 'rev-parse', '--verify', '--end-of-options', `${safeBase}^{commit}`], { cwd }),
        runCmd('git', [...gitBase, 'rev-parse', '--verify', '--end-of-options', `${safeTarget}^{commit}`], { cwd }),
      ])
      const baseSha = baseRes.stdout.trim()
      const targetSha = targetRes.stdout.trim()
      if (effectiveMode === 'merge-base') {
        try {
          const mb = await runCmd('git', [...gitBase, 'merge-base', baseSha, targetSha], { cwd })
          mergeBase = mb.stdout.trim()
          leftRef = mergeBase || baseSha
        } catch {
          leftRef = baseSha
        }
      } else {
        leftRef = baseSha
      }
      rightRef = targetSha
    }
  }

  if (!GIT_HASH_RE.test(leftRef) || !GIT_HASH_RE.test(rightRef)) {
    throw new Error('无法解析比较对象的 Git SHA')
  }

  if (leftRef === rightRef) {
    return {
      ok: true,
      mode: effectiveMode,
      includeUncommitted: useUncommitted,
      leftRef,
      rightRef,
      mergeBase,
      baseLabel,
      targetLabel,
      files: [],
      totalFiles: 0,
      truncated: false,
      additions: 0,
      deletions: 0,
    }
  }

  let statusRaw = ''
  let numstatRaw = ''
  if (isRemote) {
    const sep = '---UAW_CMP_SEP---'
    const cmd = [
      `cd ${shellQuote(cwd)}`,
      `git -c core.quotepath=false diff --no-color --find-renames --name-status -z ${leftRef} ${rightRef}`,
      `printf ${shellQuote(sep)}`,
      `git -c core.quotepath=false diff --no-color --find-renames --numstat -z ${leftRef} ${rightRef}`,
    ].join(' && ')
    const { stdout } = await runRemoteShell(target, cmd, 15_000, 6 * 1024 * 1024)
    const parts = stdout.split(sep)
    statusRaw = parts[0] || ''
    numstatRaw = parts[1] || ''
  } else {
    const [stRes, nsRes] = await Promise.all([
      runCmd('git', [...gitBase, 'diff', '--no-color', '--find-renames', '--name-status', '-z', leftRef, rightRef], {
        cwd,
        timeoutMs: 12_000,
        maxBuffer: 6 * 1024 * 1024,
      }),
      runCmd('git', [...gitBase, 'diff', '--no-color', '--find-renames', '--numstat', '-z', leftRef, rightRef], {
        cwd,
        timeoutMs: 12_000,
        maxBuffer: 6 * 1024 * 1024,
      }),
    ])
    statusRaw = stRes.stdout
    numstatRaw = nsRes.stdout
  }

  const parsed = parseNullDelimitedNameStatus(statusRaw)
  const statMap = parseNullDelimitedNumstat(numstatRaw)
  let additions = 0
  let deletions = 0
  const allFiles = parsed.map((entry) => {
    const st = statMap.get(entry.path) || { additions: 0, deletions: 0, binary: false }
    additions += st.additions
    deletions += st.deletions
    return {
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      status: entry.status,
      additions: st.additions,
      deletions: st.deletions,
      binary: st.binary,
    }
  })

  return {
    ok: true,
    mode: effectiveMode,
    includeUncommitted: useUncommitted,
    leftRef,
    rightRef,
    mergeBase,
    baseLabel,
    targetLabel,
    files: allFiles.slice(0, COMPARE_MAX_FILES),
    totalFiles: allFiles.length,
    truncated: allFiles.length > COMPARE_MAX_FILES,
    additions,
    deletions,
  }
}

/**
 * Get unified diff for one file between two validated Git commit/tree SHAs.
 */
export async function getGitCompareFileDiff({ cwd = '', leftRef = '', rightRef = '', filePath = '', oldPath = '', target = null } = {}) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  const cleanLeft = String(leftRef || '').trim()
  const cleanRight = String(rightRef || '').trim()
  if (!GIT_HASH_RE.test(cleanLeft) || !GIT_HASH_RE.test(cleanRight)) {
    throw new Error('无效的比较 SHA')
  }
  if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) {
    throw new Error('无效的文件路径')
  }
  const paths = oldPath && typeof oldPath === 'string' && !oldPath.includes('\0') && oldPath !== filePath
    ? [oldPath, filePath]
    : [filePath]

  let diffOut = ''
  if (target && target.kind === 'ssh') {
    const quoted = paths.map((p) => shellQuote(p)).join(' ')
    const { stdout } = await runRemoteShell(
      target,
      `cd ${shellQuote(cwd)} && git -c core.quotepath=false diff --no-color --find-renames ${cleanLeft} ${cleanRight} -- ${quoted}`,
      12_000,
      4 * 1024 * 1024,
    )
    diffOut = stdout
  } else {
    const { stdout } = await runCmd(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--no-color', '--find-renames', cleanLeft, cleanRight, '--', ...paths],
      { cwd, timeoutMs: 12_000, maxBuffer: 6 * 1024 * 1024 },
    )
    diffOut = stdout
  }

  const cut = truncateUtf8(diffOut, MAX_DIFF_BYTES)
  const counts = countUnifiedDiffLines(cut.text)
  return {
    path: filePath,
    leftRef: cleanLeft,
    rightRef: cleanRight,
    diff: cut.text,
    additions: counts.additions,
    deletions: counts.deletions,
    truncated: cut.truncated,
  }
}

/**
 * Get commit metadata, changed files with stats, and bounded unified patch for a commit hash.
 */
export async function getGitCommitDetail({ cwd, hash, target = null }) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  const cleanHash = String(hash || '').trim()
  if (!GIT_HASH_RE.test(cleanHash)) {
    throw new Error(`无效的 Git commit hash: ${String(hash || '')}`)
  }

  let metaRaw = ''
  let numstatRaw = ''
  let nameStatusRaw = ''
  let patchRaw = ''

  if (target && target.kind === 'ssh') {
    const sep = '---UAW_COMMIT_SEP---'
    const cmd = [
      `cd ${shellQuote(cwd)}`,
      `git -c core.quotepath=false show --no-patch --format=${shellQuote(GIT_SHOW_META_FORMAT)} ${cleanHash}`,
      `echo ${shellQuote(sep)}`,
      `git -c core.quotepath=false show --first-parent --format= --numstat ${cleanHash}`,
      `echo ${shellQuote(sep)}`,
      `git -c core.quotepath=false show --first-parent --format= --name-status ${cleanHash}`,
      `echo ${shellQuote(sep)}`,
      `git -c core.quotepath=false show --first-parent --patch --no-color --format= ${cleanHash} | head -c ${MAX_DIFF_BYTES + 1}`,
    ].join(' && ')
    const { stdout } = await runRemoteShell(target, cmd, 15_000, 4 * 1024 * 1024)
    const parts = stdout.split(sep)
    metaRaw = parts[0] || ''
    numstatRaw = parts[1] || ''
    nameStatusRaw = parts[2] || ''
    patchRaw = parts[3] || ''
  } else {
    const gitBase = ['-c', 'core.quotepath=false']
    const [metaRes, numRes, statusRes, patchRes] = await Promise.all([
      runCmd('git', [...gitBase, 'show', '--no-patch', `--format=${GIT_SHOW_META_FORMAT}`, cleanHash], { cwd }),
      runCmd('git', [...gitBase, 'show', '--first-parent', '--format=', '--numstat', cleanHash], { cwd }),
      runCmd('git', [...gitBase, 'show', '--first-parent', '--format=', '--name-status', cleanHash], { cwd }),
      runCmd('git', [...gitBase, 'show', '--first-parent', '--patch', '--no-color', '--format=', cleanHash], {
        cwd,
        timeoutMs: 12_000,
        maxBuffer: 6 * 1024 * 1024,
      }),
    ])
    metaRaw = metaRes.stdout
    numstatRaw = numRes.stdout
    nameStatusRaw = statusRes.stdout
    patchRaw = patchRes.stdout
  }

  const [fullHash = cleanHash, shortHash = cleanHash.slice(0, 7), author = '', date = '', subject = '', bodyRaw = ''] =
    metaRaw.replace(/^\r?\n+/, '').split('\x1f')

  const numMap = parseNumstatMap(numstatRaw)
  const files = []
  const seen = new Set()

  for (const line of String(nameStatusRaw || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const rawStatus = parts[0].trim()
    const status = rawStatus[0] || 'M'
    const filePath = unquoteGitPath(parts.length >= 3 ? parts[2] : parts[1])
    if (!filePath || seen.has(filePath)) continue
    seen.add(filePath)
    const stats = numMap.get(filePath) || { additions: 0, deletions: 0 }
    files.push({
      path: filePath,
      status,
      additions: stats.additions,
      deletions: stats.deletions,
    })
  }

  // Include any numstat entries not already listed by name-status
  for (const [filePath, stats] of numMap.entries()) {
    if (seen.has(filePath)) continue
    seen.add(filePath)
    files.push({
      path: filePath,
      status: 'M',
      additions: stats.additions,
      deletions: stats.deletions,
    })
  }

  const cut = truncateUtf8(patchRaw.replace(/^\r?\n/, ''), MAX_DIFF_BYTES)
  return {
    hash: fullHash.trim(),
    shortHash: shortHash.trim() || fullHash.trim().slice(0, 7),
    author: author.trim(),
    date: date.trim(),
    subject: subject.trim(),
    body: bodyRaw.trim(),
    files,
    diff: cut.text,
    truncated: cut.truncated,
  }
}

function buildRemoteCdExpr(rawPath = '') {
  const s = String(rawPath || '').trim()
  if (!s || s === '~') return '"$HOME"'
  if (s.startsWith('~/')) {
    const rest = s.slice(2).replace(/^\/+/, '')
    return rest ? `"$HOME"/${shellQuote(rest)}` : '"$HOME"'
  }
  return shellQuote(s)
}

/**
 * Pure parser for OpenSSH `~/.ssh/config` content.
 * Returns concrete (non-wildcard) Host aliases with optional HostName/User/Port/IdentityFile.
 */
export function parseSshConfigText(rawText = '') {
  const hosts = []
  const byAlias = new Map()
  let activeEntries = []

  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const noComment = rawLine.replace(/^\s*#.*$/, '').trim()
    if (!noComment) continue
    // Split `Key Value` or `Key=Value`
    const m = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s*=\s*|\s+)(.+)$/.exec(noComment)
    if (!m) continue
    const key = m[1].toLowerCase()
    const val = m[2].replace(/\s+#.*$/, '').trim().replace(/^"(.*)"$/, '$1')
    if (!val) continue

    if (key === 'match') {
      activeEntries = []
      continue
    }
    if (key === 'host') {
      activeEntries = []
      const tokens = val.split(/\s+/).filter(Boolean)
      for (const alias of tokens) {
        if (/[*?!/\s]/.test(alias)) continue
        let entry = byAlias.get(alias)
        if (!entry) {
          entry = {
            alias,
            hostName: '',
            user: '',
            port: '',
            identityFile: '',
          }
          byAlias.set(alias, entry)
          hosts.push(entry)
        }
        activeEntries.push(entry)
      }
      continue
    }

    if (!activeEntries.length) continue
    for (const entry of activeEntries) {
      if (key === 'hostname' && !entry.hostName) entry.hostName = val
      else if (key === 'user' && !entry.user) entry.user = val
      else if (key === 'port' && !entry.port) entry.port = val
      else if (key === 'identityfile' && !entry.identityFile) entry.identityFile = val
    }
  }

  return hosts
}

/**
 * Read local `~/.ssh/config` host aliases safely (read-only; never reads key files).
 */
export async function listSshConfigHosts(configPath = '') {
  const filePath = configPath || join(homedir(), '.ssh', 'config')
  try {
    const raw = await readFile(filePath, 'utf8')
    return parseSshConfigText(raw)
  } catch {
    return []
  }
}

/**
 * Validate and resolve a remote directory path over SSH, expanding `~` on the remote host.
 */
export async function resolveRemoteWorkspaceDir(target, dirPath = '') {
  if (!target || target.kind !== 'ssh') {
    throw new Error('仅支持验证 SSH 远程服务器的目录')
  }
  const cdExpr = buildRemoteCdExpr(dirPath)
  try {
    const { stdout } = await runRemoteShell(target, `cd ${cdExpr} && pwd`, 10_000)
    const resolved = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop()
    if (!resolved) {
      throw new Error(`远端目录不存在或无法访问: ${dirPath || '~'}`)
    }
    return resolved === '/' ? '/' : resolved.replace(/\/+$/, '')
  } catch (err) {
    const detail = (err?.stderr || err?.message || '').trim()
    throw new Error(detail ? `远端目录无法访问 (${dirPath || '~'}): ${detail}` : `远端目录无法访问: ${dirPath || '~'}`)
  }
}

/**
 * List direct subdirectories of `dirPath` (defaulting to user's home directory)
 * for the Add Workspace directory picker (supports both local and SSH targets).
 */
export async function listWorkspaceDirs(dirPath = '', { target = null } = {}) {
  if (target && target.kind === 'ssh') {
    const sepHome = '---UAW_DIR_HOME_SEP---'
    const sepList = '---UAW_DIR_LIST_SEP---'
    const cdExpr = buildRemoteCdExpr(dirPath)
    const script = [
      `cd ${cdExpr}`,
      'pwd',
      `echo ${shellQuote(sepHome)}`,
      'printf "%s\\n" "$HOME"',
      `echo ${shellQuote(sepList)}`,
      'for d in */; do [ -d "$d" ] || continue; name="${d%/}"; [ "$name" = "node_modules" ] && continue; if [ -e "$name/.git" ]; then printf "1\\t%s\\n" "$name"; else printf "0\\t%s\\n" "$name"; fi; done',
    ].join(' && ')
    let stdout
    try {
      ;({ stdout } = await runRemoteShell(target, script, 12_000))
    } catch (err) {
      const detail = (err?.stderr || err?.message || '').trim()
      throw new Error(detail ? `无法读取远端目录: ${detail}` : '无法读取远端目录，请检查 SSH 连接与路径')
    }
    const [headPart = '', restPart = ''] = stdout.split(sepHome)
    const [homePart = '', listPart = ''] = restPart.split(sepList)
    const rawCur = headPart.trim().split(/\r?\n/).pop()?.trim() || ''
    const currentPath = rawCur === '/' ? '/' : rawCur.replace(/\/+$/, '')
    const remoteHomeRaw = homePart.trim().split(/\r?\n/).pop()?.trim() || ''
    const remoteHome = remoteHomeRaw === '/' ? '/' : remoteHomeRaw.replace(/\/+$/, '')
    const basePrefix = currentPath === '/' ? '' : currentPath
    const dirs = listPart
      .split(/\r?\n/)
      .map((line) => line.replace(/\r$/, ''))
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t')
        const isGitRepo = tab > 0 ? line.slice(0, tab) === '1' : false
        const name = tab > 0 ? line.slice(tab + 1) : line
        if (!name || name === '.' || name === '..') return null
        return {
          name,
          path: `${basePrefix}/${name}`,
          isGitRepo,
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    const slashIdx = currentPath.lastIndexOf('/')
    const parentPath = !currentPath || currentPath === '/' ? '' : slashIdx <= 0 ? '/' : currentPath.slice(0, slashIdx)
    return {
      currentPath,
      parentPath,
      homeDir: remoteHome,
      dirs,
    }
  }

  let targetPath = String(dirPath || '').trim()
  if (!targetPath) targetPath = homedir()
  else if (targetPath === '~') targetPath = homedir()
  else if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    targetPath = join(homedir(), targetPath.slice(2))
  }

  const currentPath = resolve(targetPath)
  const info = await stat(currentPath)
  if (!info.isDirectory()) {
    throw new Error(`路径不是目录: ${currentPath}`)
  }

  const entries = await readdir(currentPath, { withFileTypes: true })
  const candidates = []
  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const fullPath = join(currentPath, entry.name)
    if (entry.isDirectory()) {
      candidates.push({ name: entry.name, path: fullPath })
    } else if (entry.isSymbolicLink()) {
      candidates.push({ name: entry.name, path: fullPath, checkDir: true })
    }
  }

  const checked = await Promise.all(
    candidates.map(async (item) => {
      if (item.checkDir) {
        try {
          const st = await stat(item.path)
          if (!st.isDirectory()) return null
        } catch {
          return null
        }
      }
      let isGitRepo = false
      try {
        await access(join(item.path, '.git'))
        isGitRepo = true
      } catch {
        isGitRepo = false
      }
      return { name: item.name, path: item.path, isGitRepo }
    }),
  )

  const dirs = checked
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))

  const parent = dirname(currentPath)
  const parentPath = parent === currentPath ? '' : parent

  return {
    currentPath,
    parentPath,
    homeDir: homedir(),
    dirs,
  }
}

/**
 * Search files inside `cwd` for `@` context autocomplete.
 */
export async function searchWorkspaceFiles(cwd, query = '', { limit = 40, target = null } = {}) {
  if (!cwd) return []
  const q = String(query || '').trim().toLowerCase()

  if (target && target.kind === 'ssh') {
    try {
      const cmd = `cd ${shellQuote(cwd)} && (git ls-files 2>/dev/null || find . -maxdepth 4 -not -path '*/.*' -not -path './node_modules/*' | sed 's|^\\./||') | head -n 800`
      const { stdout } = await runRemoteShell(target, cmd)
      return rankFiles(stdout.split(/\r?\n/).filter(Boolean), q, limit, cwd)
    } catch {
      return []
    }
  }

  // Prefer fast `git ls-files` when inside a git repo
  try {
    const { stdout } = await runCmd('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd, timeoutMs: 4000 })
    const files = stdout.split(/\r?\n/).filter(Boolean)
    if (files.length) return rankFiles(files, q, limit, cwd)
  } catch {
    // Fall back to bounded directory walk
  }

  const collected = []
  async function walk(dir, depth) {
    if (depth > 5 || collected.length >= 1000) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (collected.length >= 1000) break
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        await walk(join(dir, entry.name), depth + 1)
      } else if (entry.isFile()) {
        collected.push(relative(cwd, join(dir, entry.name)))
      }
    }
  }
  await walk(cwd, 0)
  return rankFiles(collected, q, limit, cwd)
}

function rankFiles(files, q, limit, cwd) {
  const scored = []
  for (const rel of files) {
    const lower = rel.toLowerCase()
    const base = basename(rel).toLowerCase()
    let score = 0
    if (!q) score = 1
    else if (base === q) score = 100
    else if (base.startsWith(q)) score = 60
    else if (base.includes(q)) score = 40
    else if (lower.includes(q)) score = 20
    else {
      // Subsequence match
      let qi = 0
      for (let i = 0; i < lower.length && qi < q.length; i++) {
        if (lower[i] === q[qi]) qi++
      }
      if (qi === q.length) score = 10
    }
    if (score > 0) {
      scored.push({
        path: rel,
        absolutePath: isAbsolute(rel) ? rel : join(cwd, rel),
        name: basename(rel),
        score,
      })
    }
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
  return scored.slice(0, limit).map(({ path, absolutePath, name }) => ({ path, absolutePath, name }))
}

function normalizeLocalFilePath(rawInput = '') {
  let cleaned = String(rawInput || '').trim()
  if (!cleaned) return ''
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\/(?:localhost)?/i, '').split('#')[0]
    try {
      cleaned = decodeURIComponent(cleaned)
    } catch {
      // Keep undecoded path if percent-encoding is malformed
    }
  }
  if (cleaned === '~') return homedir()
  if (cleaned.startsWith('~/')) return join(homedir(), cleaned.slice(2))
  return cleaned
}

const PREVIEW_IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico', '.svg',
  '.heic', '.heif', '.tif', '.tiff',
])
const PREVIEW_PDF_EXTS = new Set(['.pdf'])
const PREVIEW_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac'])
const PREVIEW_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv'])
const PREVIEW_KNOWN_BINARY_EXTS = new Set([
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt',
  '.wasm', '.so', '.dylib', '.dll', '.exe', '.dmg', '.pkg', '.mpkg',
  '.pt', '.pth', '.ckpt', '.safetensors', '.onnx', '.bin', '.npy', '.npz',
  '.parquet', '.sqlite', '.sqlite3', '.db', '.pyc',
  '.ttf', '.otf', '.woff', '.woff2',
])
const SAFE_DEFAULT_OPEN_EXTS = new Set([
  ...PREVIEW_IMAGE_EXTS,
  ...PREVIEW_PDF_EXTS,
  ...PREVIEW_AUDIO_EXTS,
  ...PREVIEW_VIDEO_EXTS,
  '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt', '.rtf', '.csv', '.tsv',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
])

/**
 * Classify a file path into a preview renderer kind (`image | pdf | audio | video | binary`),
 * or return `null` when content probing is required to distinguish text from binary.
 */
export function classifyPreviewKind(filePath = '') {
  const ext = extname(String(filePath || '').split(/[?#]/)[0]).toLowerCase()
  if (PREVIEW_IMAGE_EXTS.has(ext)) return 'image'
  if (PREVIEW_PDF_EXTS.has(ext)) return 'pdf'
  if (PREVIEW_AUDIO_EXTS.has(ext)) return 'audio'
  if (PREVIEW_VIDEO_EXTS.has(ext)) return 'video'
  if (PREVIEW_KNOWN_BINARY_EXTS.has(ext)) return 'binary'
  return null
}

/**
 * Parse a single HTTP `Range: bytes=start-end` header against `total` byte length.
 */
export function parseByteRange(header, total) {
  if (!header || total <= 0) return null
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim())
  if (!m || (!m[1] && !m[2])) return 'invalid'
  let start
  let end
  if (!m[1]) {
    const suffix = Number(m[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid'
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(m[1])
    end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= total || start > end) {
    return 'invalid'
  }
  return { start, end }
}

/**
 * Fetch a remote SSH file as a bounded Buffer (refusing files larger than `maxBytes`).
 */
export async function readRemoteFileBuffer(target, resolvedPath, maxBytes = MAX_REMOTE_ASSET_BYTES) {
  if (!target || target.kind !== 'ssh') {
    throw new Error('仅支持读取 SSH 远程文件')
  }
  if (!resolvedPath || typeof resolvedPath !== 'string' || resolvedPath.includes('\0')) {
    throw new Error('无效的远程文件路径')
  }
  const { stdout: sizeRaw } = await runRemoteShell(
    target,
    `test -f ${shellQuote(resolvedPath)} && wc -c < ${shellQuote(resolvedPath)}`,
    8000,
  )
  const size = Number.parseInt(String(sizeRaw || '').trim(), 10)
  if (!Number.isFinite(size) || size < 0) {
    throw new Error('无法获取远程文件大小')
  }
  if (size > maxBytes) {
    throw new Error(`远程文件超过预览上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`)
  }
  const { stdout: buffer } = await runRemoteShellBuffer(
    target,
    `cat -- ${shellQuote(resolvedPath)}`,
    25_000,
    Math.max(2 * 1024 * 1024, size + 65_536),
  )
  return buffer
}

async function readBoundedLocalPreview(resolvedPath, totalSize) {
  const toRead = Math.min(totalSize, MAX_PREVIEW_BYTES)
  const handle = await open(resolvedPath, 'r')
  try {
    const probeLen = Math.min(toRead, BINARY_PROBE_BYTES)
    if (probeLen === 0) {
      return { binary: false, buffer: Buffer.alloc(0), truncated: totalSize > MAX_PREVIEW_BYTES }
    }
    const probeBuf = Buffer.allocUnsafe(probeLen)
    const { bytesRead: probeRead } = await handle.read(probeBuf, 0, probeLen, 0)
    const probeSlice = probeBuf.subarray(0, probeRead)
    if (probeSlice.includes(0)) {
      return { binary: true, buffer: Buffer.alloc(0), truncated: false }
    }
    if (toRead <= probeRead) {
      return { binary: false, buffer: probeSlice, truncated: totalSize > MAX_PREVIEW_BYTES }
    }
    const fullBuf = Buffer.allocUnsafe(toRead)
    probeSlice.copy(fullBuf, 0)
    let offset = probeRead
    while (offset < toRead) {
      const { bytesRead } = await handle.read(fullBuf, offset, toRead - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return {
      binary: false,
      buffer: fullBuf.subarray(0, offset),
      truncated: totalSize > MAX_PREVIEW_BYTES,
    }
  } finally {
    await handle.close()
  }
}

/**
 * Safely read a file preview (supports absolute or cwd-relative path, line highlight,
 * images/SVG, PDF, audio/video, and structured binary metadata).
 */
export async function readFilePreview({ filePath, cwd = '', line = null, endLine = null, target = null }) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('缺少文件路径')
  }
  const isRemoteSsh = Boolean(target && target.kind === 'ssh')
  const cleaned = isRemoteSsh ? filePath.replace(/^file:\/\//, '') : normalizeLocalFilePath(filePath)
  const resolvedPath = isAbsolute(cleaned) ? cleaned : cwd ? resolve(cwd, cleaned) : resolve(cleaned)
  const ext = extname(resolvedPath).toLowerCase()
  const knownKind = classifyPreviewKind(resolvedPath)
  const isSvg = ext === '.svg'
  const mimeType = inferMimeTypeFromExt(resolvedPath).split(';')[0].trim().toLowerCase()
  const relativePath = cwd && resolvedPath.startsWith(cwd + '/') ? resolvedPath.slice(cwd.length + 1) : resolvedPath
  const name = basename(resolvedPath)

  if (isRemoteSsh) {
    const queryRemoteSize = async () => {
      const { stdout } = await runRemoteShell(
        target,
        `test -f ${shellQuote(resolvedPath)} && wc -c < ${shellQuote(resolvedPath)}`,
        8000,
      )
      const parsed = Number.parseInt(String(stdout || '').trim(), 10)
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
    }
    if (knownKind && !isSvg) {
      const size = await queryRemoteSize()
      return {
        path: resolvedPath,
        relativePath,
        name,
        language: knownKind,
        previewKind: knownKind,
        mimeType,
        binary: true,
        size,
        content: '',
        lineCount: 0,
        truncated: false,
        highlightLine: null,
        highlightEndLine: null,
      }
    }
    const [size, { stdout: rawBuf }] = await Promise.all([
      queryRemoteSize().catch(() => 0),
      runRemoteShellBuffer(
        target,
        `head -c ${MAX_PREVIEW_BYTES} -- ${shellQuote(resolvedPath)}`,
        10_000,
        MAX_PREVIEW_BYTES + 65_536,
      ),
    ])
    const sample = rawBuf.subarray(0, Math.min(BINARY_PROBE_BYTES, rawBuf.length))
    if (sample.includes(0)) {
      return {
        path: resolvedPath,
        relativePath,
        name,
        language: isSvg ? 'image' : 'binary',
        previewKind: isSvg ? 'image' : 'binary',
        ...(isSvg ? { isSvg: true } : {}),
        mimeType,
        binary: true,
        size: size || rawBuf.length,
        content: '',
        lineCount: 0,
        truncated: false,
        highlightLine: null,
        highlightEndLine: null,
      }
    }
    const content = rawBuf.toString('utf8')
    const lines = content.split(/\r?\n/)
    return {
      path: resolvedPath,
      relativePath,
      name,
      language: EXT_LANG[ext] || 'text',
      previewKind: isSvg ? 'image' : 'text',
      ...(isSvg ? { isSvg: true } : {}),
      mimeType,
      binary: false,
      size: size || rawBuf.length,
      content,
      lineCount: lines.length,
      truncated: (size || rawBuf.length) > MAX_PREVIEW_BYTES || rawBuf.length >= MAX_PREVIEW_BYTES,
      highlightLine: line ? Number(line) : null,
      highlightEndLine: endLine ? Number(endLine) : null,
    }
  }

  const info = await stat(resolvedPath)
  if (!info.isFile()) throw new Error('目标不是普通文件')

  if (knownKind && !isSvg) {
    return {
      path: resolvedPath,
      relativePath,
      name,
      language: knownKind,
      previewKind: knownKind,
      mimeType,
      binary: true,
      size: info.size,
      content: '',
      lineCount: 0,
      truncated: false,
      highlightLine: null,
      highlightEndLine: null,
    }
  }

  const probed = await readBoundedLocalPreview(resolvedPath, info.size)
  if (probed.binary) {
    return {
      path: resolvedPath,
      relativePath,
      name,
      language: isSvg ? 'image' : 'binary',
      previewKind: isSvg ? 'image' : 'binary',
      ...(isSvg ? { isSvg: true } : {}),
      mimeType,
      binary: true,
      size: info.size,
      content: '',
      lineCount: 0,
      truncated: false,
      highlightLine: null,
      highlightEndLine: null,
    }
  }

  const content = probed.buffer.toString('utf8')
  const lines = content.split(/\r?\n/)
  return {
    path: resolvedPath,
    relativePath,
    name,
    language: EXT_LANG[ext] || 'text',
    previewKind: isSvg ? 'image' : 'text',
    ...(isSvg ? { isSvg: true } : {}),
    mimeType,
    binary: false,
    size: info.size,
    content,
    lineCount: lines.length,
    truncated: probed.truncated,
    highlightLine: line ? Number(line) : null,
    highlightEndLine: endLine ? Number(endLine) : null,
  }
}

const ASSET_EXT_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'application/yaml; charset=utf-8',
  '.yml': 'application/yaml; charset=utf-8',
  '.toml': 'application/toml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.sql': 'application/sql; charset=utf-8',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.bz2': 'application/x-bzip2',
  '.xz': 'application/x-xz',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
})

const MIME_DEFAULT_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
})

export function inferMimeTypeFromExt(fileName = '') {
  const ext = extname(String(fileName || '')).toLowerCase()
  return ASSET_EXT_MIME[ext] || 'application/octet-stream'
}

function normalizeUploadMimeType(rawMime = '', fileName = '') {
  let mime = String(rawMime || '').split(';')[0].trim().toLowerCase()
  if (mime === 'image/jpg') mime = 'image/jpeg'
  if (!mime || mime === 'application/octet-stream') {
    const inferred = inferMimeTypeFromExt(fileName).split(';')[0].trim().toLowerCase()
    if (inferred && inferred !== 'application/octet-stream') mime = inferred
  }
  return mime || 'application/octet-stream'
}

/**
 * Save a browser-uploaded file/image into `$DSH_HOME/uaw/uploads/`.
 */
export async function saveUploadedAttachment(uploadRoot, { name, mimeType, dataBase64 }) {
  if (typeof dataBase64 !== 'string' || !dataBase64) {
    throw new Error('附件数据为空')
  }
  const cleanB64 = dataBase64.startsWith('data:')
    ? (dataBase64.includes(',') ? dataBase64.slice(dataBase64.indexOf(',') + 1) : '')
    : dataBase64
  const buffer = Buffer.from(cleanB64, 'base64')
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error(`附件超过最大限制 (${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB)`)
  }
  let safeBase = basename(String(name || 'attachment')).replace(/[^A-Za-z0-9._\u4e00-\u9fa5-]/g, '_')
  if (!safeBase || safeBase === '.' || safeBase === '..') safeBase = 'attachment'
  const normMime = normalizeUploadMimeType(mimeType, safeBase)
  if (!extname(safeBase)) {
    const inferredExt = MIME_DEFAULT_EXT[normMime] || ''
    if (inferredExt) safeBase = `${safeBase}${inferredExt}`
  }
  const id = randomUUID()
  const dir = join(uploadRoot, id)
  await mkdir(dir, { recursive: true })
  const fullPath = join(dir, safeBase)
  await writeFile(fullPath, buffer)
  const isImage = /^image\//i.test(normMime)
  return {
    id,
    kind: isImage ? 'image' : 'file',
    name: safeBase,
    mimeType: normMime,
    size: buffer.length,
    path: fullPath,
    isImage,
    assetUrl: `api/uaw.asset?id=${encodeURIComponent(id)}&name=${encodeURIComponent(safeBase)}`,
  }
}

/**
 * Derive a durable `/api/uaw.asset` descriptor when `filePath` already lives
 * inside `uploadRoot/<uuid>/<name>`. Returns `null` for any outside path.
 */
export function resolveUploadedAssetMeta(uploadRoot, filePath) {
  if (!uploadRoot || !filePath || typeof filePath !== 'string') return null
  const rootAbs = resolve(String(uploadRoot))
  const fileAbs = resolve(String(filePath))
  const rel = relative(rootAbs, fileAbs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  const parts = rel.split(/[\\/]+/).filter(Boolean)
  if (parts.length !== 2) return null
  const [id, fileName] = parts
  if (!/^[a-f0-9-]{36}$/.test(id)) return null
  const safeBase = basename(fileName)
  if (!safeBase || safeBase !== fileName) return null
  const mimeType = inferMimeTypeFromExt(safeBase).split(';')[0].trim().toLowerCase()
  const isImage = /^image\//i.test(mimeType)
  return {
    id,
    kind: isImage ? 'image' : 'file',
    name: safeBase,
    mimeType,
    path: fileAbs,
    isImage,
    assetUrl: `api/uaw.asset?id=${encodeURIComponent(id)}&name=${encodeURIComponent(safeBase)}`,
  }
}

/**
 * Resolve a previously uploaded asset safely within `uploadRoot`.
 */
export async function readUploadedAsset(uploadRoot, id, name) {
  if (!/^[a-f0-9-]{36}$/.test(String(id || ''))) {
    throw new Error('无效的附件 ID')
  }
  const safeBase = basename(String(name || ''))
  if (!safeBase || safeBase !== name) throw new Error('无效的附件名称')
  const fullPath = join(uploadRoot, id, safeBase)
  const buf = await readFile(fullPath)
  const mime = inferMimeTypeFromExt(safeBase)
  return { buffer: buf, mimeType: mime, path: fullPath }
}

/**
 * Test SSH connectivity to a remote target and check whether codex / agy exist remotely.
 */
export async function probeRemoteTarget(target) {
  if (!target || target.kind === 'local') {
    return { reachable: true, kind: 'local' }
  }
  if (target.kind === 'ssh') {
    const start = Date.now()
    const checkCodex = target.codexBin ? shellQuote(target.codexBin) : 'codex'
    const checkAgy = target.agyBin ? shellQuote(target.agyBin) : 'agy'
    const script = [
      'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
      'echo "HOST=$(hostname)"',
      'echo "UNAME=$(uname -sm)"',
      `echo "CODEX=$(command -v ${checkCodex} 2>/dev/null || true)"`,
      `echo "AGY=$(command -v ${checkAgy} 2>/dev/null || true)"`,
      '([ -d "$HOME/.gemini/antigravity/conversations" ] || [ -d "$HOME/.gemini/antigravity/brain" ]) && echo "AGY_SHARED_EXISTS=1" || echo "AGY_SHARED_EXISTS=0"',
      '[ -s "$HOME/.gemini/antigravity/antigravity-oauth-token" ] && echo "AGY_SHARED_AUTH=1" || echo "AGY_SHARED_AUTH=0"',
      '[ -s "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ] && echo "AGY_CLI_AUTH=1" || echo "AGY_CLI_AUTH=0"',
      target.remoteCwd ? `test -d ${shellQuote(target.remoteCwd)} && echo "CWD_OK=1" || echo "CWD_OK=0"` : 'echo "CWD_OK=1"',
    ].join('; ')
    try {
      const { stdout } = await runRemoteShell(target, script, 12_000)
      const map = {}
      for (const line of stdout.split(/\r?\n/)) {
        const idx = line.indexOf('=')
        if (idx > 0) map[line.slice(0, idx)] = line.slice(idx + 1).trim()
      }
      const isDarwin = /^Darwin\b/i.test(map.UNAME || '')
      const agySharedDirExists = map.AGY_SHARED_EXISTS === '1'
      const agySharedAuth = isDarwin || map.AGY_SHARED_AUTH === '1'
      const agyCliAuth = isDarwin || map.AGY_CLI_AUTH === '1'
      return {
        reachable: true,
        kind: 'ssh',
        latencyMs: Date.now() - start,
        hostname: map.HOST || target.host,
        platform: map.UNAME || '',
        codexPath: map.CODEX || '',
        agyPath: map.AGY || '',
        agySharedDirExists,
        agySharedAuth,
        agyCliAuth,
        agyRecommendedAppDataDir: agySharedDirExists ? 'antigravity' : 'antigravity-cli',
        cwdExists: map.CWD_OK === '1',
      }
    } catch (err) {
      return {
        reachable: false,
        kind: 'ssh',
        latencyMs: Date.now() - start,
        error: err.stderr?.trim() || err.message,
      }
    }
  }
  if (target.kind === 'ws') {
    const start = Date.now()
    try {
      const WS = globalThis.WebSocket
      const headers = {}
      if (target.wsTokenEnv && process.env[target.wsTokenEnv]) {
        headers.Authorization = `Bearer ${process.env[target.wsTokenEnv]}`
      }
      const ws = Object.keys(headers).length ? new WS(target.wsUrl, { headers }) : new WS(target.wsUrl)
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          try { ws.close() } catch {}
          reject(new Error('WebSocket 连接超时'))
        }, 6000)
        ws.addEventListener('open', () => {
          clearTimeout(t)
          ws.close()
          resolve()
        }, { once: true })
        ws.addEventListener('error', () => {
          clearTimeout(t)
          reject(new Error('WebSocket 无法连接'))
        }, { once: true })
      })
      return { reachable: true, kind: 'ws', latencyMs: Date.now() - start }
    } catch (err) {
      return { reachable: false, kind: 'ws', latencyMs: Date.now() - start, error: err.message }
    }
  }
  return { reachable: false, error: '未知目标类型' }
}

const MAX_TERM_OUTPUT_BYTES = 128 * 1024
const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/@-]{0,199}$/

function normalizeGitActionPaths(paths = []) {
  const list = Array.isArray(paths) ? paths : paths ? [paths] : []
  const cleaned = []
  for (const raw of list) {
    const s = String(raw || '').replace(/^file:\/\//, '').trim()
    if (!s || s.includes('\0')) continue
    cleaned.push(s)
  }
  return cleaned
}

async function resolveLocalGitRoot(cwd) {
  const { stdout } = await runCmd('git', ['rev-parse', '--show-toplevel'], { cwd, timeoutMs: 5000 })
  const root = stdout.trim()
  if (!root) throw new Error('当前目录不是有效的 Git 仓库')
  return resolve(root)
}

function toSafeRepoRelPath(repoRoot, rawPath) {
  const cleaned = String(rawPath || '').replace(/^file:\/\//, '').trim()
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error('无效的文件路径')
  }
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(repoRoot, cleaned)
  const rel = relative(repoRoot, abs)
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`路径超出仓库范围: ${cleaned}`)
  }
  return { abs, rel: rel.replace(/\\/g, '/') }
}

/**
 * Stage specific files or all working tree changes (`git add`).
 */
export async function gitStageFiles({ cwd, paths = [], all = false, target = null }) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  const cleanPaths = normalizeGitActionPaths(paths)
  if (!all && cleanPaths.length === 0) {
    throw new Error('请指定需要暂存的文件')
  }

  if (target && target.kind === 'ssh') {
    const cmd = all
      ? `cd ${shellQuote(cwd)} && git add -A`
      : `cd ${shellQuote(cwd)} && git add -- ${cleanPaths.map(shellQuote).join(' ')}`
    await runRemoteShell(target, cmd, 12_000)
    return { ok: true, all: Boolean(all), paths: cleanPaths }
  }

  const repoRoot = await resolveLocalGitRoot(cwd)
  if (all) {
    await runCmd('git', ['add', '-A'], { cwd: repoRoot, timeoutMs: 12_000 })
    return { ok: true, all: true, paths: [] }
  }
  const relPaths = cleanPaths.map((p) => toSafeRepoRelPath(repoRoot, p).rel)
  await runCmd('git', ['add', '--', ...relPaths], { cwd: repoRoot, timeoutMs: 12_000 })
  return { ok: true, all: false, paths: relPaths }
}

/**
 * Unstage specific files or all staged changes (`git restore --staged` with `git reset` fallback).
 */
export async function gitUnstageFiles({ cwd, paths = [], all = false, target = null }) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  const cleanPaths = normalizeGitActionPaths(paths)
  if (!all && cleanPaths.length === 0) {
    throw new Error('请指定需要取消暂存的文件')
  }

  if (target && target.kind === 'ssh') {
    const quoted = cleanPaths.map(shellQuote).join(' ')
    const cmd = all
      ? `cd ${shellQuote(cwd)} && (git restore --staged -- . 2>/dev/null || git reset HEAD -- . 2>/dev/null || git rm --cached -r .)`
      : `cd ${shellQuote(cwd)} && (git restore --staged -- ${quoted} 2>/dev/null || git reset HEAD -- ${quoted} 2>/dev/null || git rm --cached -- ${quoted})`
    await runRemoteShell(target, cmd, 12_000)
    return { ok: true, all: Boolean(all), paths: cleanPaths }
  }

  const repoRoot = await resolveLocalGitRoot(cwd)
  const relPaths = all ? ['.'] : cleanPaths.map((p) => toSafeRepoRelPath(repoRoot, p).rel)
  try {
    await runCmd('git', ['restore', '--staged', '--', ...relPaths], { cwd: repoRoot, timeoutMs: 12_000 })
  } catch {
    try {
      await runCmd('git', ['reset', 'HEAD', '--', ...relPaths], { cwd: repoRoot, timeoutMs: 12_000 })
    } catch {
      await runCmd('git', ['rm', '--cached', ...(all ? ['-r'] : []), '--', ...relPaths], {
        cwd: repoRoot,
        timeoutMs: 12_000,
      })
    }
  }
  return { ok: true, all: Boolean(all), paths: all ? [] : relPaths }
}

/**
 * Safely discard working tree edits for tracked files, or delete explicitly confirmed untracked files
 * strictly inside the repository root.
 */
export async function gitDiscardFiles({ cwd, paths = [], untracked = false, target = null }) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  const cleanPaths = normalizeGitActionPaths(paths)
  if (cleanPaths.length === 0) {
    throw new Error('请指定需要撤销的文件')
  }

  if (target && target.kind === 'ssh') {
    const quoted = cleanPaths.map(shellQuote).join(' ')
    const cmd = untracked
      ? `cd ${shellQuote(cwd)} && git clean -fd -- ${quoted}`
      : `cd ${shellQuote(cwd)} && git checkout -- ${quoted}`
    await runRemoteShell(target, cmd, 12_000)
    return { ok: true, untracked: Boolean(untracked), paths: cleanPaths }
  }

  const repoRoot = await resolveLocalGitRoot(cwd)
  const targets = cleanPaths.map((p) => toSafeRepoRelPath(repoRoot, p))
  if (untracked) {
    for (const item of targets) {
      const { stdout } = await runCmd(
        'git',
        ['ls-files', '--others', '--exclude-standard', '--', item.rel],
        { cwd: repoRoot, timeoutMs: 5000 },
      )
      if (!stdout.trim()) {
        throw new Error(`文件不是未跟踪文件，已拒绝删除: ${item.rel}`)
      }
      await rm(item.abs, { recursive: true, force: false })
    }
    return { ok: true, untracked: true, paths: targets.map((t) => t.rel) }
  }

  await runCmd('git', ['checkout', '--', ...targets.map((t) => t.rel)], {
    cwd: repoRoot,
    timeoutMs: 12_000,
  })
  return { ok: true, untracked: false, paths: targets.map((t) => t.rel) }
}

/**
 * Commit staged changes with a non-empty commit message (`git commit -m`).
 */
export async function gitCommitStaged({ cwd, message = '', target = null }) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  const msg = String(message || '').trim()
  if (!msg) throw new Error('请输入提交说明 (Commit Message)')

  if (target && target.kind === 'ssh') {
    const cmd = `cd ${shellQuote(cwd)} && git commit -m ${shellQuote(msg)} && git rev-parse HEAD`
    const { stdout } = await runRemoteShell(target, cmd, 15_000)
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean)
    const hash = lines[lines.length - 1] || ''
    return { ok: true, hash, shortHash: hash.slice(0, 7), subject: msg.split(/\r?\n/)[0] }
  }

  const repoRoot = await resolveLocalGitRoot(cwd)
  try {
    const { stdout } = await runCmd('git', ['commit', '-m', msg], { cwd: repoRoot, timeoutMs: 15_000 })
    const headRes = await runCmd('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeoutMs: 5000 })
    const hash = headRes.stdout.trim()
    return {
      ok: true,
      hash,
      shortHash: hash.slice(0, 7),
      subject: msg.split(/\r?\n/)[0],
      summary: stdout.trim(),
    }
  } catch (err) {
    const detail = (err?.stderr || err?.stdout || err?.message || '').trim()
    throw new Error(detail || 'Git 提交失败')
  }
}

/**
 * Safely checkout an existing local branch (`git checkout <branch>`).
 */
export async function gitCheckoutBranch({ cwd, branch = '', target = null }) {
  if (!cwd) throw new Error('缺少工作区路径 (cwd)')
  const cleanBranch = String(branch || '').trim()
  if (!cleanBranch || !SAFE_BRANCH_RE.test(cleanBranch) || cleanBranch.includes('..')) {
    throw new Error(`无效的分支名称: ${cleanBranch}`)
  }

  if (target && target.kind === 'ssh') {
    await runRemoteShell(target, `cd ${shellQuote(cwd)} && git checkout ${shellQuote(cleanBranch)}`, 12_000)
    return { ok: true, branch: cleanBranch }
  }

  const repoRoot = await resolveLocalGitRoot(cwd)
  try {
    await runCmd('git', ['checkout', cleanBranch], { cwd: repoRoot, timeoutMs: 12_000 })
    return { ok: true, branch: cleanBranch }
  } catch (err) {
    const detail = (err?.stderr || err?.stdout || err?.message || '').trim()
    throw new Error(detail || `切换分支失败: ${cleanBranch}`)
  }
}

/**
 * List immediate subdirectories and files of `dirPath` for the lazy expandable File Tree.
 */
export async function listWorkspaceEntries(dirPath = '', { showHidden = false, target = null } = {}) {
  let targetPath = String(dirPath || '').trim()
  if (!targetPath) targetPath = homedir()
  else if (targetPath === '~') targetPath = homedir()
  else if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    targetPath = join(homedir(), targetPath.slice(2))
  }

  if (target && target.kind === 'ssh') {
    const sep = '---UAW_TREE_SEP---'
    const hiddenFlag = showHidden ? '-A' : ''
    const cmd = [
      `cd ${shellQuote(targetPath)}`,
      'pwd',
      `echo ${shellQuote(sep)}`,
      `find . -mindepth 1 -maxdepth 1 -type d ${showHidden ? '' : "-not -name '.*'"} -not -name node_modules | sed 's|^\\./||' | sort`,
      `echo ${shellQuote(sep)}`,
      `find . -mindepth 1 -maxdepth 1 -type f ${showHidden ? '' : "-not -name '.*'"} | sed 's|^\\./||' | sort`,
    ].join(' && ')
    const { stdout } = await runRemoteShell(target, cmd, 10_000)
    const parts = stdout.split(sep)
    const currentPath = (parts[0] || targetPath).trim()
    const dirs = (parts[1] || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((name) => ({ name, path: `${currentPath.replace(/\/+$/, '')}/${name}`, isGitRepo: false }))
    const files = (parts[2] || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((name) => ({
        name,
        path: `${currentPath.replace(/\/+$/, '')}/${name}`,
        size: 0,
        language: EXT_LANG[extname(name).toLowerCase()] || 'text',
      }))
    const parent = dirname(currentPath)
    return {
      currentPath,
      parentPath: parent === currentPath ? '' : parent,
      dirs,
      files,
      hiddenFlag: Boolean(hiddenFlag),
    }
  }

  const currentPath = resolve(targetPath)
  const info = await stat(currentPath)
  if (!info.isDirectory()) {
    throw new Error(`路径不是目录: ${currentPath}`)
  }

  const entries = await readdir(currentPath, { withFileTypes: true })
  const dirCandidates = []
  const fileCandidates = []

  for (const entry of entries) {
    if (!entry.name) continue
    if (!showHidden && entry.name.startsWith('.') && entry.name !== '.env.example') continue
    if (IGNORED_DIRS.has(entry.name) && entry.isDirectory()) continue
    const fullPath = join(currentPath, entry.name)
    if (entry.isDirectory()) {
      dirCandidates.push({ name: entry.name, path: fullPath })
    } else if (entry.isFile()) {
      fileCandidates.push({ name: entry.name, path: fullPath })
    } else if (entry.isSymbolicLink()) {
      try {
        const st = await stat(fullPath)
        if (st.isDirectory()) dirCandidates.push({ name: entry.name, path: fullPath })
        else if (st.isFile()) fileCandidates.push({ name: entry.name, path: fullPath, size: st.size })
      } catch {
        // Ignore broken symlinks
      }
    }
  }

  const dirs = (
    await Promise.all(
      dirCandidates.map(async (item) => {
        let isGitRepo = false
        try {
          await access(join(item.path, '.git'))
          isGitRepo = true
        } catch {
          isGitRepo = false
        }
        return { name: item.name, path: item.path, isGitRepo }
      }),
    )
  ).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))

  const files = (
    await Promise.all(
      fileCandidates.map(async (item) => {
        let size = typeof item.size === 'number' ? item.size : 0
        if (!size) {
          try {
            const st = await stat(item.path)
            size = st.size
          } catch {
            size = 0
          }
        }
        return {
          name: item.name,
          path: item.path,
          size,
          language: EXT_LANG[extname(item.name).toLowerCase()] || 'text',
        }
      }),
    )
  ).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))

  const parent = dirname(currentPath)
  return {
    currentPath,
    parentPath: parent === currentPath ? '' : parent,
    dirs,
    files,
  }
}

function escapeRegexLiteralForGrep(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeRegexForPosixEre(pattern = '') {
  // Translate common JS/PCRE shorthand classes (`\s`, `\d`, `\w`) for BSD/POSIX `git grep -E`
  let out = ''
  let inBracket = false
  const s = String(pattern || '')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\' && i + 1 < s.length) {
      const next = s[i + 1]
      if (next === 's') {
        out += inBracket ? '[:space:]' : '[[:space:]]'
        i++
        continue
      }
      if (next === 'd') {
        out += inBracket ? '[:digit:]' : '[[:digit:]]'
        i++
        continue
      }
      if (next === 'w') {
        out += inBracket ? '[:alnum:]_' : '[[:alnum:]_]'
        i++
        continue
      }
      if (!inBracket && next === 'S') {
        out += '[^[:space:]]'
        i++
        continue
      }
      if (!inBracket && next === 'D') {
        out += '[^[:digit:]]'
        i++
        continue
      }
      if (!inBracket && next === 'W') {
        out += '[^[:alnum:]_]'
        i++
        continue
      }
      out += ch + next
      i++
      continue
    }
    if (ch === '[' && !inBracket) inBracket = true
    else if (ch === ']' && inBracket) inBracket = false
    out += ch
  }
  return out
}

function buildGrepMatcher(query = '', { caseSensitive = false, wholeWord = false, regex = false } = {}) {
  let source = regex ? String(query) : escapeRegexLiteralForGrep(String(query))
  if (wholeWord) source = `\\b(?:${source})\\b`
  const flags = caseSensitive ? 'g' : 'gi'
  try {
    return new RegExp(source, flags)
  } catch (err) {
    throw new Error(`正则表达式无效: ${err?.message || query}`)
  }
}

function findMatchRangesInSnippet(text = '', rx = null) {
  if (!rx || !text) return []
  rx.lastIndex = 0
  const ranges = []
  let m
  while ((m = rx.exec(text)) !== null) {
    if (m[0].length === 0) {
      rx.lastIndex = m.index + 1
      if (rx.lastIndex > text.length) break
      continue
    }
    ranges.push({ start: m.index, end: m.index + m[0].length })
    if (ranges.length >= 24) break
  }
  return ranges
}

function compileGlobListForGrep(raw = '') {
  return String(raw || '')
    .split(/[,;\n]/)
    .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''))
    .filter(Boolean)
    .map((p) => {
      const hasSlash = p.includes('/')
      const hasWildcard = /[*?]/.test(p)
      if (!hasWildcard) {
        const trimmed = p.replace(/\/+$/, '')
        const esc = escapeRegexLiteralForGrep(trimmed)
        return hasSlash
          ? new RegExp(`^(?:.*/)?${esc}(?:/.*)?$`, 'i')
          : new RegExp(`(?:^|/)${esc}(?:/|$)`, 'i')
      }
      const pat = !hasSlash && !p.startsWith('**/') ? `**/${p}` : p
      let out = ''
      for (let i = 0; i < pat.length; i++) {
        const ch = pat[i]
        if (ch === '*') {
          if (pat[i + 1] === '*') {
            if (pat[i + 2] === '/') {
              out += '(?:.*/)?'
              i += 2
            } else {
              out += '.*'
              i += 1
            }
          } else {
            out += '[^/]*'
          }
        } else if (ch === '?') {
          out += '[^/]'
        } else {
          out += escapeRegexLiteralForGrep(ch)
        }
      }
      return new RegExp(`^${out}$`, 'i')
    })
}

/**
 * Search text content across workspace files (supports literal, regex, whole-word,
 * case sensitivity, and comma-separated include/exclude file globs).
 * Uses fast `git grep --untracked` inside Git repos and falls back to bounded JS scan otherwise.
 */
export async function grepWorkspaceFiles({
  cwd = '',
  query = '',
  caseSensitive = false,
  wholeWord = false,
  regex = false,
  include = '',
  exclude = '',
  limit = 400,
  target = null,
} = {}) {
  const q = String(query || '').trim()
  const maxMatches = Math.max(1, Math.min(1000, Number(limit) || 400))
  const minLen = regex ? 1 : 2
  if (!cwd || q.length < minLen) {
    return { query: q, matches: [], totalMatches: 0, fileCount: 0, truncated: false }
  }

  const matcher = buildGrepMatcher(q, { caseSensitive, wholeWord, regex })
  const includeRxs = compileGlobListForGrep(include)
  const excludeRxs = compileGlobListForGrep(exclude)
  const pathAllowed = (relPath = '') => {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (includeRxs.length > 0 && !includeRxs.some((rx) => rx.test(norm))) return false
    if (excludeRxs.length > 0 && excludeRxs.some((rx) => rx.test(norm))) return false
    return true
  }

  const parseGrepLines = (raw = '', baseDir = cwd) => {
    const matches = []
    const fileSet = new Set()
    let truncated = false
    for (const line of String(raw || '').split(/\r?\n/)) {
      if (!line) continue
      const firstColon = line.indexOf(':')
      if (firstColon <= 0) continue
      const secondColon = line.indexOf(':', firstColon + 1)
      if (secondColon <= firstColon + 1) continue
      const relPath = line.slice(0, firstColon)
      if (!pathAllowed(relPath)) continue
      const lineNo = Number.parseInt(line.slice(firstColon + 1, secondColon), 10)
      if (!Number.isFinite(lineNo)) continue
      const rawText = line.slice(secondColon + 1)
      const text = rawText.slice(0, 320)
      if (matches.length >= maxMatches) {
        truncated = true
        break
      }
      fileSet.add(relPath)
      matches.push({
        path: relPath,
        absolutePath: isAbsolute(relPath) ? relPath : join(baseDir, relPath),
        line: lineNo,
        text,
        ranges: findMatchRangesInSnippet(text, matcher),
      })
    }
    return { query: q, matches, totalMatches: matches.length, fileCount: fileSet.size, truncated }
  }

  const gitQuery = regex ? normalizeRegexForPosixEre(q) : q

  if (target && target.kind === 'ssh') {
    const flags = [
      '-n',
      '-I',
      regex ? '-E' : '-F',
      ...(caseSensitive ? [] : ['-i']),
      ...(wholeWord ? ['-w'] : []),
    ].join(' ')
    const rawLimit = includeRxs.length > 0 || excludeRxs.length > 0 ? maxMatches * 8 : maxMatches + 1
    const cmd = `cd ${shellQuote(cwd)} && (git -c core.quotepath=false grep ${flags} --untracked --max-count=50 -e ${shellQuote(gitQuery)} 2>/dev/null || grep -rn ${regex ? '-E' : '-F'} ${caseSensitive ? '' : '-i'} ${wholeWord ? '-w' : ''} -I --exclude-dir=.git --exclude-dir=node_modules -m 50 -e ${shellQuote(gitQuery)} . 2>/dev/null | sed 's|^\\./||') | head -n ${rawLimit}`
    try {
      const { stdout } = await runRemoteShell(target, cmd, 12_000, 6 * 1024 * 1024)
      return parseGrepLines(stdout, cwd)
    } catch {
      return { query: q, matches: [], totalMatches: 0, fileCount: 0, truncated: false }
    }
  }

  // Fast path: `git grep` (includes untracked non-ignored files)
  try {
    const args = ['-c', 'core.quotepath=false', 'grep', '-n', '-I', '--untracked', '--max-count=50']
    args.push(regex ? '-E' : '-F')
    if (!caseSensitive) args.push('-i')
    if (wholeWord) args.push('-w')
    args.push('-e', gitQuery)
    const { stdout } = await runCmd('git', args, { cwd, timeoutMs: 8000, maxBuffer: 8 * 1024 * 1024 })
    return parseGrepLines(stdout, cwd)
  } catch (err) {
    // Exit code 1 from git grep means zero matches inside a valid git repo
    if (err?.code === 1 && !/not a git repository/i.test(String(err?.stderr || ''))) {
      return { query: q, matches: [], totalMatches: 0, fileCount: 0, truncated: false }
    }
  }

  // Fallback bounded scan for non-Git workspaces
  const matches = []
  const fileSet = new Set()
  let truncated = false
  let filesScanned = 0

  async function scanDir(dir, depth) {
    if (depth > 6 || truncated || filesScanned >= 800) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (truncated || filesScanned >= 800) break
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        await scanDir(fullPath, depth + 1)
      } else if (entry.isFile()) {
        const relPath = relative(cwd, fullPath).replace(/\\/g, '/')
        if (!pathAllowed(relPath)) continue
        filesScanned++
        try {
          const st = await stat(fullPath)
          if (st.size > MAX_PREVIEW_BYTES) continue
          const buf = await readFile(fullPath)
          if (buf.subarray(0, Math.min(2048, buf.length)).includes(0)) continue
          const lines = buf.toString('utf8').split(/\r?\n/)
          let perFile = 0
          for (let i = 0; i < lines.length; i++) {
            const text = lines[i].slice(0, 320)
            const ranges = findMatchRangesInSnippet(text, matcher)
            if (ranges.length > 0) {
              if (matches.length >= maxMatches) {
                truncated = true
                break
              }
              fileSet.add(relPath)
              matches.push({
                path: relPath,
                absolutePath: fullPath,
                line: i + 1,
                text,
                ranges,
              })
              perFile++
              if (perFile >= 50) break
            }
          }
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  await scanDir(resolve(cwd), 0)
  return { query: q, matches, totalMatches: matches.length, fileCount: fileSet.size, truncated }
}

/**
 * Reveal a local file or folder in Finder (macOS) / file manager.
 */
export async function revealInFileManager({ filePath = '', cwd = '' } = {}) {
  const cleaned = normalizeLocalFilePath(filePath)
  if (!cleaned) throw new Error('缺少文件路径')
  const baseDir = normalizeLocalFilePath(cwd)
  const resolvedPath = isAbsolute(cleaned) ? resolve(cleaned) : baseDir ? resolve(baseDir, cleaned) : resolve(cleaned)
  try {
    await stat(resolvedPath)
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new Error(`文件或目录不存在：${resolvedPath}`)
    }
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw new Error(`无权限访问路径：${resolvedPath}`)
    }
    throw err
  }

  if (process.platform === 'darwin') {
    await runCmd('open', ['-R', resolvedPath], { timeoutMs: 5000 })
    return { ok: true, path: resolvedPath }
  }
  if (process.platform === 'linux') {
    await runCmd('xdg-open', [dirname(resolvedPath)], { timeoutMs: 5000 })
    return { ok: true, path: resolvedPath }
  }
  throw new Error(`当前平台暂不支持在文件管理器中定位: ${process.platform}`)
}

// Allowlisted macOS Git GUI clients (preferred in `auto` mode) followed by editors.
const EXTERNAL_WORKTREE_APPS = Object.freeze([
  { id: 'fork', name: 'Fork', appName: 'Fork', kind: 'git' },
  { id: 'tower', name: 'Tower', appName: 'Tower', kind: 'git' },
  { id: 'sourcetree', name: 'Sourcetree', appName: 'Sourcetree', kind: 'git' },
  { id: 'gitkraken', name: 'GitKraken', appName: 'GitKraken', kind: 'git' },
  { id: 'github-desktop', name: 'GitHub Desktop', appName: 'GitHub Desktop', kind: 'git' },
  { id: 'sublime-merge', name: 'Sublime Merge', appName: 'Sublime Merge', kind: 'git' },
  { id: 'vscode', name: 'Visual Studio Code', appName: 'Visual Studio Code', kind: 'editor' },
  { id: 'cursor', name: 'Cursor', appName: 'Cursor', kind: 'editor' },
])

async function isMacAppInstalled(appName) {
  const candidates = [
    `/Applications/${appName}.app`,
    join(homedir(), 'Applications', `${appName}.app`),
  ]
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return true
    } catch {
      // try next path
    }
  }
  return false
}

/**
 * Open a local worktree or directory in Finder, an installed Git GUI client, or a code editor.
 * App names are strictly allowlisted so user/RPC input is never passed arbitrarily to `open -a`.
 */
export async function openInExternalApp({ filePath = '', cwd = '', app = 'auto' } = {}) {
  const cleaned = String(filePath || cwd || '').replace(/^file:\/\//, '').trim()
  if (!cleaned) throw new Error('缺少工作区路径')
  const resolvedPath = isAbsolute(cleaned) ? resolve(cleaned) : cwd ? resolve(cwd, cleaned) : resolve(cleaned)
  const st = await stat(resolvedPath)
  const targetDir = st.isDirectory() ? resolvedPath : dirname(resolvedPath)
  const requested = String(app || 'auto').trim().toLowerCase()

  if (process.platform === 'linux') {
    if (requested === 'default') {
      const ext = extname(resolvedPath).toLowerCase()
      if (!st.isFile() || !SAFE_DEFAULT_OPEN_EXTS.has(ext)) {
        throw new Error(`出于安全考虑，不支持直接用系统默认应用打开此文件类型: ${ext || basename(resolvedPath)}`)
      }
      await runCmd('xdg-open', [resolvedPath], { timeoutMs: 5000 })
      return { ok: true, path: resolvedPath, appId: 'default', appName: '系统默认应用', kind: 'default' }
    }
    if (requested !== 'auto' && requested !== 'finder') {
      throw new Error(`当前平台暂不支持打开指定应用: ${requested}`)
    }
    await runCmd('xdg-open', [targetDir], { timeoutMs: 5000 })
    return { ok: true, path: targetDir, appId: 'file-manager', appName: '文件管理器', kind: 'finder' }
  }
  if (process.platform !== 'darwin') {
    throw new Error(`当前平台暂不支持打开外部工具: ${process.platform}`)
  }

  if (requested === 'default') {
    const ext = extname(resolvedPath).toLowerCase()
    if (!st.isFile() || !SAFE_DEFAULT_OPEN_EXTS.has(ext)) {
      throw new Error(`出于安全考虑，不支持直接用系统默认应用打开此文件类型: ${ext || basename(resolvedPath)}`)
    }
    await runCmd('open', [resolvedPath], { timeoutMs: 5000 })
    return { ok: true, path: resolvedPath, appId: 'default', appName: '系统默认应用', kind: 'default' }
  }

  if (requested === 'finder') {
    if (st.isDirectory()) {
      await runCmd('open', [resolvedPath], { timeoutMs: 5000 })
    } else {
      await runCmd('open', ['-R', resolvedPath], { timeoutMs: 5000 })
    }
    return { ok: true, path: resolvedPath, appId: 'finder', appName: 'Finder', kind: 'finder' }
  }

  let chosen = null
  if (requested === 'auto') {
    for (const spec of EXTERNAL_WORKTREE_APPS) {
      if (await isMacAppInstalled(spec.appName)) {
        chosen = spec
        break
      }
    }
    if (!chosen) {
      await runCmd('open', [targetDir], { timeoutMs: 5000 })
      return { ok: true, path: targetDir, appId: 'finder', appName: 'Finder', kind: 'finder' }
    }
  } else {
    chosen = EXTERNAL_WORKTREE_APPS.find((s) => s.id === requested)
    if (!chosen) throw new Error(`不支持的外部工具: ${requested}`)
    if (!(await isMacAppInstalled(chosen.appName))) {
      throw new Error(`未检测到已安装的 ${chosen.name}`)
    }
  }

  await runCmd('open', ['-a', chosen.appName, targetDir], { timeoutMs: 5000 })
  return { ok: true, path: targetDir, appId: chosen.id, appName: chosen.name, kind: chosen.kind }
}

/**
 * Execute a user-initiated command in the workspace terminal (local or SSH target),
 * capturing bounded stdout/stderr with timeout protection and simple `cd` tracking.
 */
export async function execWorkspaceCommand({ command = '', cwd = '', timeoutMs = 30_000, target = null } = {}) {
  const cmdText = String(command || '').trim()
  if (!cmdText) throw new Error('命令不能为空')
  const workDir = String(cwd || '').trim() || process.cwd()
  const boundedTimeout = Math.max(1000, Math.min(60_000, Number(timeoutMs) || 30_000))
  const startedAt = Date.now()

  // Handle pure `cd <dir>` commands locally so the interactive shell preserves working directory
  const cdMatch = /^cd(?:\s+(.+))?$/.exec(cmdText)
  if (cdMatch && !/[;&|`$<>]/.test(cmdText) && (!target || target.kind !== 'ssh')) {
    let rawDest = (cdMatch[1] || '~').trim()
    if (
      (rawDest.startsWith('"') && rawDest.endsWith('"')) ||
      (rawDest.startsWith("'") && rawDest.endsWith("'"))
    ) {
      rawDest = rawDest.slice(1, -1)
    }
    if (!rawDest || rawDest === '~') rawDest = homedir()
    else if (rawDest.startsWith('~/')) rawDest = join(homedir(), rawDest.slice(2))
    const nextDir = isAbsolute(rawDest) ? resolve(rawDest) : resolve(workDir, rawDest)
    try {
      const st = await stat(nextDir)
      if (!st.isDirectory()) {
        return {
          command: cmdText,
          cwd: workDir,
          nextCwd: workDir,
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: `cd: not a directory: ${rawDest}\n`,
          durationMs: Date.now() - startedAt,
          truncated: false,
          timedOut: false,
        }
      }
      return {
        command: cmdText,
        cwd: workDir,
        nextCwd: nextDir,
        exitCode: 0,
        signal: null,
        stdout: `${nextDir}\n`,
        stderr: '',
        durationMs: Date.now() - startedAt,
        truncated: false,
        timedOut: false,
      }
    } catch {
      return {
        command: cmdText,
        cwd: workDir,
        nextCwd: workDir,
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: `cd: no such file or directory: ${rawDest}\n`,
        durationMs: Date.now() - startedAt,
        truncated: false,
        timedOut: false,
      }
    }
  }

  if (target && target.kind === 'ssh') {
    try {
      const { stdout, stderr } = await runRemoteShell(
        target,
        `cd ${shellQuote(workDir)} && ${cmdText}`,
        boundedTimeout,
        MAX_TERM_OUTPUT_BYTES * 2,
      )
      const outCut = truncateUtf8(stdout, MAX_TERM_OUTPUT_BYTES)
      const errCut = truncateUtf8(stderr, MAX_TERM_OUTPUT_BYTES)
      return {
        command: cmdText,
        cwd: workDir,
        nextCwd: workDir,
        exitCode: 0,
        signal: null,
        stdout: outCut.text,
        stderr: errCut.text,
        durationMs: Date.now() - startedAt,
        truncated: outCut.truncated || errCut.truncated,
        timedOut: false,
      }
    } catch (err) {
      const outCut = truncateUtf8(err?.stdout || '', MAX_TERM_OUTPUT_BYTES)
      const errCut = truncateUtf8(err?.stderr || err?.message || '', MAX_TERM_OUTPUT_BYTES)
      return {
        command: cmdText,
        cwd: workDir,
        nextCwd: workDir,
        exitCode: typeof err?.code === 'number' ? err.code : 1,
        signal: err?.signal || null,
        stdout: outCut.text,
        stderr: errCut.text,
        durationMs: Date.now() - startedAt,
        truncated: outCut.truncated || errCut.truncated,
        timedOut: Boolean(err?.killed),
      }
    }
  }

  const shellBin = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh')
  return new Promise((resolvePromise) => {
    const child = spawn(shellBin, ['-lc', cmdText], {
      cwd: workDir,
      env: enrichedEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    let truncated = false
    let timedOut = false
    let finished = false

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {}
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
      }, 1500).unref?.()
    }, boundedTimeout)
    timer.unref?.()

    child.stdout?.on('data', (buf) => {
      if (outBytes >= MAX_TERM_OUTPUT_BYTES) {
        truncated = true
        return
      }
      const remaining = MAX_TERM_OUTPUT_BYTES - outBytes
      if (buf.length > remaining) {
        outChunks.push(buf.subarray(0, remaining))
        outBytes += remaining
        truncated = true
      } else {
        outChunks.push(buf)
        outBytes += buf.length
      }
    })

    child.stderr?.on('data', (buf) => {
      if (errBytes >= MAX_TERM_OUTPUT_BYTES) {
        truncated = true
        return
      }
      const remaining = MAX_TERM_OUTPUT_BYTES - errBytes
      if (buf.length > remaining) {
        errChunks.push(buf.subarray(0, remaining))
        errBytes += remaining
        truncated = true
      } else {
        errChunks.push(buf)
        errBytes += buf.length
      }
    })

    const done = (exitCode, signal, extraErr = '') => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr = Buffer.concat(errChunks).toString('utf8') + (extraErr ? `\n${extraErr}` : '')
      resolvePromise({
        command: cmdText,
        cwd: workDir,
        nextCwd: workDir,
        exitCode: typeof exitCode === 'number' ? exitCode : timedOut ? 124 : 1,
        signal: signal || null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        truncated,
        timedOut,
      })
    }

    child.on('error', (err) => done(1, null, err?.message || String(err)))
    child.on('close', (code, signal) => done(code, signal))
  })
}
