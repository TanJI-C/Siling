/**
 * Safe Workspace File Preview, @-reference Search, Attachment Staging,
 * and Git Branch / Worktree Inspector (local + SSH remote).
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { enrichedEnv, shellQuote } from './jsonrpc.mjs'

const execFileAsync = promisify(execFile)

const MAX_PREVIEW_BYTES = 256 * 1024
const MAX_DIFF_BYTES = 180 * 1024
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024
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
  ]
  if (target.port) sshArgs.push('-p', String(target.port))
  if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
  const dest = target.user ? `${target.user}@${target.host}` : target.host
  sshArgs.push(dest, script)
  return runCmd('ssh', sshArgs, { timeoutMs, maxBuffer })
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
    return parseGitBundle(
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
  } catch {
    return emptyGitWorkspace(cwd)
  }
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
    dirtyFiles: dirtyFiles.slice(0, 60),
    stagedFiles: stagedFiles.slice(0, 120),
    unstagedFiles: unstagedFiles.slice(0, 120),
    untrackedFiles: untrackedFiles.slice(0, 120),
    commits: parseCommitsOutput(logPart),
    branches: parseBranchesOutput(branchesPart),
    worktrees,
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

/**
 * List direct subdirectories of `dirPath` (defaulting to user's home directory)
 * for the Add Workspace directory picker.
 */
export async function listWorkspaceDirs(dirPath = '') {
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

/**
 * Safely read a file preview (supports absolute or cwd-relative path, line highlight).
 */
export async function readFilePreview({ filePath, cwd = '', line = null, endLine = null, target = null }) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('缺少文件路径')
  }
  const cleaned = filePath.replace(/^file:\/\//, '')
  const resolvedPath = isAbsolute(cleaned) ? cleaned : cwd ? resolve(cwd, cleaned) : resolve(cleaned)

  if (target && target.kind === 'ssh') {
    const { stdout } = await runRemoteShell(
      target,
      `head -c ${MAX_PREVIEW_BYTES} ${shellQuote(resolvedPath)}`,
      8000,
    )
    const lines = stdout.split(/\r?\n/)
    return {
      path: resolvedPath,
      relativePath: cwd && resolvedPath.startsWith(cwd + '/') ? resolvedPath.slice(cwd.length + 1) : resolvedPath,
      name: basename(resolvedPath),
      language: EXT_LANG[extname(resolvedPath).toLowerCase()] || 'text',
      content: stdout,
      lineCount: lines.length,
      truncated: Buffer.byteLength(stdout, 'utf8') >= MAX_PREVIEW_BYTES,
      highlightLine: line ? Number(line) : null,
      highlightEndLine: endLine ? Number(endLine) : null,
    }
  }

  const info = await stat(resolvedPath)
  if (!info.isFile()) throw new Error('目标不是普通文件')
  const rawBuf = await readFile(resolvedPath)
  const truncated = rawBuf.length > MAX_PREVIEW_BYTES
  const slice = truncated ? rawBuf.subarray(0, MAX_PREVIEW_BYTES) : rawBuf
  // Detect binary
  const sample = slice.subarray(0, Math.min(4096, slice.length))
  if (sample.includes(0)) {
    return {
      path: resolvedPath,
      relativePath: cwd && resolvedPath.startsWith(cwd + '/') ? resolvedPath.slice(cwd.length + 1) : resolvedPath,
      name: basename(resolvedPath),
      language: 'binary',
      binary: true,
      size: info.size,
      content: '',
      lineCount: 0,
      truncated: false,
      highlightLine: null,
      highlightEndLine: null,
    }
  }
  const content = slice.toString('utf8')
  const lines = content.split(/\r?\n/)
  return {
    path: resolvedPath,
    relativePath: cwd && resolvedPath.startsWith(cwd + '/') ? resolvedPath.slice(cwd.length + 1) : resolvedPath,
    name: basename(resolvedPath),
    language: EXT_LANG[extname(resolvedPath).toLowerCase()] || 'text',
    size: info.size,
    content,
    lineCount: lines.length,
    truncated,
    highlightLine: line ? Number(line) : null,
    highlightEndLine: endLine ? Number(endLine) : null,
  }
}

/**
 * Save a browser-uploaded file/image into `$DSH_HOME/uaw/uploads/`.
 */
export async function saveUploadedAttachment(uploadRoot, { name, mimeType, dataBase64 }) {
  if (typeof dataBase64 !== 'string' || !dataBase64) {
    throw new Error('附件数据为空')
  }
  const cleanB64 = dataBase64.replace(/^data:[^;]+;base64,/, '')
  const buffer = Buffer.from(cleanB64, 'base64')
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error(`附件超过最大限制 (${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB)`)
  }
  const safeBase = basename(String(name || 'attachment.bin')).replace(/[^A-Za-z0-9._\u4e00-\u9fa5-]/g, '_')
  const id = randomUUID()
  const dir = join(uploadRoot, id)
  await mkdir(dir, { recursive: true })
  const fullPath = join(dir, safeBase)
  await writeFile(fullPath, buffer)
  return {
    id,
    name: safeBase,
    mimeType: String(mimeType || 'application/octet-stream'),
    size: buffer.length,
    path: fullPath,
    isImage: /^image\//i.test(String(mimeType || '')),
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
  const ext = extname(safeBase).toLowerCase()
  const mime =
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.pdf': 'application/pdf',
      '.txt': 'text/plain; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
    }[ext] || 'application/octet-stream'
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
      target.remoteCwd ? `test -d ${shellQuote(target.remoteCwd)} && echo "CWD_OK=1" || echo "CWD_OK=0"` : 'echo "CWD_OK=1"',
    ].join('; ')
    try {
      const { stdout } = await runRemoteShell(target, script, 12_000)
      const map = {}
      for (const line of stdout.split(/\r?\n/)) {
        const idx = line.indexOf('=')
        if (idx > 0) map[line.slice(0, idx)] = line.slice(idx + 1).trim()
      }
      return {
        reachable: true,
        kind: 'ssh',
        latencyMs: Date.now() - start,
        hostname: map.HOST || target.host,
        platform: map.UNAME || '',
        codexPath: map.CODEX || '',
        agyPath: map.AGY || '',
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
