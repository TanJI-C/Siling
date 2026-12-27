/**
 * Pure POSIX path & href helpers for clickable local file links and code-location chips.
 * Kept JSX-free so Node's native test runner (`node --test`) can verify every edge case directly.
 */

function stripTrailingSlashes(p) {
  const s = String(p || '')
  if (s === '/') return '/'
  return s.replace(/\/+$/, '') || '/'
}

function normalizePosixSegments(rawPath) {
  const isAbs = rawPath.startsWith('/')
  const parts = rawPath.split('/')
  const stack = []
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!isAbs) {
        stack.push('..')
      }
      continue
    }
    stack.push(seg)
  }
  const joined = stack.join('/')
  if (isAbs) return '/' + joined
  return joined || '.'
}

export function getParentPosixDir(filePath = '') {
  const clean = String(filePath || '').trim()
  if (!clean) return ''
  const norm = normalizePosixSegments(clean)
  const slash = norm.lastIndexOf('/')
  if (slash < 0) return ''
  if (slash === 0) return '/'
  return norm.slice(0, slash)
}

/**
 * Resolve a local file link against an optional document `baseDir` or workspace `cwd`.
 * Leaves absolute paths and `~/...` home-relative paths intact so we never fabricate fake prefixes.
 */
export function resolveFileLinkPath({ filePath = '', cwd = '', baseDir = '' } = {}) {
  const raw = String(filePath || '').trim()
  if (!raw) return ''
  if (raw.startsWith('/') || raw.startsWith('~/') || raw === '~') {
    return raw.startsWith('/') ? normalizePosixSegments(raw) : raw
  }
  const anchor = String(baseDir || cwd || '').trim()
  if (!anchor) return raw
  if (anchor.startsWith('~/') || anchor === '~') {
    const joined = `${anchor.replace(/\/+$/, '')}/${raw.replace(/^\.\/+/, '')}`
    return joined
  }
  return normalizePosixSegments(`${stripTrailingSlashes(anchor)}/${raw}`)
}

export function formatLineSuffix(line = null, endLine = null) {
  const start = Number(line)
  if (!Number.isFinite(start) || start <= 0) return ''
  const end = Number(endLine)
  if (Number.isFinite(end) && end > start) return `:${start}-${end}`
  return `:${start}`
}

export function formatFilePathWithLine(filePath = '', line = null, endLine = null) {
  const clean = String(filePath || '').trim()
  if (!clean) return ''
  return `${clean}${formatLineSuffix(line, endLine)}`
}

/**
 * Compute a `cwd`-relative path when `resolvedPath` is strictly inside `cwd`.
 * Returns `''` if outside `cwd` or when either input is missing/home-relative.
 */
export function computeRelativeFilePath(resolvedPath = '', cwd = '') {
  const target = String(resolvedPath || '').trim()
  const base = String(cwd || '').trim()
  if (!target || !base) return ''
  if (!target.startsWith('/') || !base.startsWith('/')) return ''
  const normTarget = normalizePosixSegments(target)
  const normBase = stripTrailingSlashes(normalizePosixSegments(base))
  if (normBase === '/') return normTarget.slice(1)
  if (normTarget.startsWith(normBase + '/')) {
    return normTarget.slice(normBase.length + 1)
  }
  return ''
}

export function getFileBaseName(filePath = '') {
  const clean = stripTrailingSlashes(String(filePath || '').trim())
  const slash = clean.lastIndexOf('/')
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

export function formatFileMentionRef(meta = {}) {
  const base = meta.relativeCopyPath || meta.copyPath || meta.rawPath || ''
  if (!base) return ''
  const linePart = meta.line ? `:${meta.line}` : ''
  return `@${base}${linePart} `
}

/**
 * Build a standards-compliant `file://` URL for absolute local paths so native link
 * inspection/drag never shows a bogus `http://localhost:.../#file` URL.
 * Returns `''` for relative paths where the DOM renderer lacks workspace `cwd`.
 */
export function formatFileHref({ filePath = '', line = null, endLine = null } = {}) {
  const raw = String(filePath || '').trim()
  if (!raw.startsWith('/')) return ''
  const norm = normalizePosixSegments(raw)
  const encodedPath = norm
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
  const start = Number(line)
  const end = Number(endLine)
  const lineHash =
    Number.isFinite(start) && start > 0
      ? Number.isFinite(end) && end > start
        ? `#L${start}-L${end}`
        : `#L${start}`
      : ''
  return `file://${encodedPath}${lineHash}`
}

export function buildFileLinkMeta({
  filePath = '',
  line = null,
  endLine = null,
  cwd = '',
  baseDir = '',
  targetId = 'local',
} = {}) {
  const rawPath = String(filePath || '').trim()
  const parsedLine = line != null && Number.isFinite(Number(line)) && Number(line) > 0 ? Number(line) : null
  const parsedEnd =
    parsedLine != null && endLine != null && Number.isFinite(Number(endLine)) && Number(endLine) > parsedLine
      ? Number(endLine)
      : null
  const resolvedPath = resolveFileLinkPath({ filePath: rawPath, cwd, baseDir })
  const copyPath = resolvedPath || rawPath
  const lineSuffix = formatLineSuffix(parsedLine, parsedEnd)
  const copyPathWithLine = copyPath && lineSuffix ? `${copyPath}${lineSuffix}` : ''
  const relPath = computeRelativeFilePath(resolvedPath, cwd)
  const relativeCopyPath = relPath && relPath !== copyPath ? relPath : ''
  const isLocal = !targetId || targetId === 'local'
  const baseName = getFileBaseName(rawPath) || rawPath

  return {
    rawPath,
    resolvedPath,
    copyPath,
    copyPathWithLine,
    relativeCopyPath,
    line: parsedLine,
    endLine: parsedEnd,
    lineSuffix,
    baseName,
    headerLabel: `${baseName}${lineSuffix}`,
    cwd: String(cwd || '').trim(),
    baseDir: String(baseDir || '').trim(),
    targetId: targetId || 'local',
    isLocal,
    revealPath: resolvedPath || rawPath,
    revealCwd: baseDir || cwd || '',
  }
}

export function extractFileTriggerPayload(el) {
  if (!el || typeof el.getAttribute !== 'function') return null
  const filePath = el.getAttribute('data-uaw-file') || ''
  if (!filePath.trim()) return null
  const lineStr = el.getAttribute('data-uaw-line')
  const endStr = el.getAttribute('data-uaw-end-line')
  return {
    filePath,
    line: lineStr ? Number(lineStr) : null,
    endLine: endStr ? Number(endStr) : null,
  }
}
