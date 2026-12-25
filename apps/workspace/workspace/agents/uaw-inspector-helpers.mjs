/**
 * Pure data-extraction and prompt-formatting helpers for the Right Inspector Drawer.
 * Kept JSX-free so Node's native test runner (`node --test`) can verify them directly.
 */

import { isItemEffectivelyRunning } from './uaw-timeline-groups.mjs'

const DOC_EXTS = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.html', '.htm', '.pdf'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])
const DATA_EXTS = new Set(['.json', '.yaml', '.yml', '.toml', '.csv', '.tsv'])

const CODE_KEYWORDS =
  /\b(async|await|break|case|catch|class|const|continue|def|default|delete|do|elif|else|enum|export|extends|false|finally|fn|for|from|func|function|if|impl|import|in|interface|let|match|mod|mut|new|nil|None|null|package|pass|private|pub|public|raise|readonly|return|self|static|struct|super|switch|this|throw|trait|true|True|False|try|type|typeof|undefined|use|var|void|while|with|yield)\b/g

const EXT_TO_LANG = {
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
  '.markdown': 'markdown',
  '.mdx': 'markdown',
  '.css': 'css',
  '.scss': 'css',
  '.html': 'html',
  '.sql': 'sql',
  '.c': 'c',
  '.cpp': 'cpp',
  '.h': 'c',
  '.swift': 'swift',
}

export function inferLanguageFromPath(filePath = '') {
  const clean = String(filePath || '').split(/[?#]/)[0].toLowerCase()
  const dot = clean.lastIndexOf('.')
  if (dot < 0) return ''
  return EXT_TO_LANG[clean.slice(dot)] || ''
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function highlightCodeLine(line, lang = '') {
  const l = String(lang || '').toLowerCase()
  if (!line || line.length > 600 || l === 'text' || l === 'txt' || l === 'binary') {
    return escapeHtml(line || ' ')
  }
  const tokenRe =
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g
  let out = ''
  let last = 0
  let m
  while ((m = tokenRe.exec(line)) !== null) {
    const before = escapeHtml(line.slice(last, m.index))
    out += before
      .replace(CODE_KEYWORDS, '<span class="uaw-tok-kw">$1</span>')
      .replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="uaw-tok-num">$1</span>')
    const tok = m[0]
    const isComment =
      tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && !['css', 'html'].includes(l))
    out += `<span class="${isComment ? 'uaw-tok-comment' : 'uaw-tok-str'}">${escapeHtml(tok)}</span>`
    last = m.index + tok.length
  }
  const tail = escapeHtml(line.slice(last))
  out += tail
    .replace(CODE_KEYWORDS, '<span class="uaw-tok-kw">$1</span>')
    .replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="uaw-tok-num">$1</span>')
  return out || ' '
}

function extOf(p = '') {
  const clean = String(p || '').split(/[?#]/)[0]
  const slash = clean.lastIndexOf('/')
  const name = slash >= 0 ? clean.slice(slash + 1) : clean
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

function normalizeRelPath(rawPath = '', repoRoot = '', cwd = '') {
  const cleaned = String(rawPath || '').replace(/^file:\/\//, '').trim()
  if (!cleaned) return { fileName: '', dirPath: '', relPath: '', fullPath: '' }
  const norm = cleaned.replace(/\\/g, '/').replace(/\/+$/, '')
  const normRoot = String(repoRoot || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const normCwd = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '')

  let rel = norm
  if (normRoot && (norm === normRoot || norm.startsWith(normRoot + '/'))) {
    rel = norm.slice(normRoot.length + 1)
  } else if (normCwd && (norm === normCwd || norm.startsWith(normCwd + '/'))) {
    rel = norm.slice(normCwd.length + 1)
  }
  const slash = rel.lastIndexOf('/')
  return {
    fileName: slash >= 0 ? rel.slice(slash + 1) : rel,
    dirPath: slash >= 0 ? rel.slice(0, slash) : '',
    relPath: rel,
    fullPath: cleaned,
  }
}

/**
 * Extract all `command_execution` items from a session's turns.
 */
export function extractSessionCommands(session = null) {
  const list = []
  const turns = Array.isArray(session?.turns) ? session.turns : []
  const sessionExplicitlyIdle = session?.status === 'idle' || session?.status === 'error'
  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti]
    const turnItems = Array.isArray(turn?.items) ? turn.items : []
    const isTurnRunning = !sessionExplicitlyIdle && ti === turns.length - 1 && turn?.status === 'running'
    for (let ii = 0; ii < turnItems.length; ii++) {
      const item = turnItems[ii]
      if (item?.type !== 'command_execution') continue
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null
      const rawStatus = String(
        item.status || (exitCode === 0 ? 'completed' : exitCode !== null ? 'failed' : isTurnRunning ? 'running' : 'completed'),
      )
      const effectiveItems =
        !item.status && rawStatus === 'running'
          ? turnItems.map((it, idx) => (idx === ii ? { ...it, status: rawStatus } : it))
          : turnItems
      const running = isItemEffectivelyRunning(effectiveItems, ii, isTurnRunning)
      const status =
        !running && (rawStatus === 'running' || rawStatus === 'in_progress' || rawStatus === 'pending')
          ? turn?.status === 'interrupted'
            ? 'interrupted'
            : 'completed'
          : rawStatus
      const failed = status === 'failed' || status === 'error' || (exitCode !== null && exitCode !== 0)
      list.push({
        id: item.id || `cmd-${ti}-${list.length}`,
        turnIndex: ti,
        command: String(item.command || '').trim(),
        cwd: String(item.cwd || '').trim(),
        status,
        exitCode,
        failed,
        running,
        output: String(item.output || ''),
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : null,
      })
    }
  }
  return list
}

function parsePlanStepsFromText(text = '') {
  const steps = []
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const checkMatch = /^[-*+]\s+\[([ xX~/-])\]\s+(.+)$/.exec(line)
    if (checkMatch) {
      const mark = checkMatch[1]
      const status =
        mark === 'x' || mark === 'X'
          ? 'completed'
          : mark === '~' || mark === '/' || mark === '-'
            ? 'in_progress'
            : 'pending'
      steps.push({ title: checkMatch[2].trim(), status })
      continue
    }
    const numMatch = /^\d+\.\s+(.+)$/.exec(line)
    if (numMatch) {
      steps.push({ title: numMatch[1].trim(), status: 'pending' })
    }
  }
  return steps
}

function normalizeStepStatus(raw = '') {
  const s = String(raw || '').toLowerCase().trim()
  if (s === 'completed' || s === 'done' || s === 'finished' || s === 'passed') return 'completed'
  if (s === 'in_progress' || s === 'in-progress' || s === 'running' || s === 'active') return 'in_progress'
  if (s === 'failed' || s === 'error') return 'failed'
  if (s === 'skipped' || s === 'cancelled') return 'skipped'
  return 'pending'
}

/**
 * Extract the latest structured Plan & Steps checklist from `session.turns`.
 */
export function extractSessionPlan(session = null) {
  const turns = Array.isArray(session?.turns) ? session.turns : []
  let latest = null

  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti]
    for (const item of turn?.items || []) {
      if (item?.type !== 'plan') continue
      let steps = []
      if (Array.isArray(item.steps) && item.steps.length > 0) {
        steps = item.steps
          .map((st) => {
            if (typeof st === 'string') return { title: st.trim(), status: 'pending' }
            const title = String(st?.title || st?.step || st?.text || st?.content || '').trim()
            if (!title) return null
            return { title, status: normalizeStepStatus(st?.status) }
          })
          .filter(Boolean)
      } else if (item.text) {
        steps = parsePlanStepsFromText(item.text)
      }
      const completed = steps.filter((s) => s.status === 'completed').length
      const inProgress = steps.filter((s) => s.status === 'in_progress').length
      latest = {
        id: item.id || `plan-${ti}`,
        turnIndex: ti,
        title: String(item.title || item.explanation || '').trim(),
        text: String(item.text || '').trim(),
        steps,
        completed,
        inProgress,
        total: steps.length,
      }
    }
  }

  return latest
}

/**
 * Collect deliverables / artifacts produced or modified during the active session:
 * - Markdown/HTML/PDF documents
 * - Generated images (`image_output` + image files)
 * - Structured data files & modified code files
 */
export function extractSessionArtifacts(session = null, repoRoot = '', cwd = '') {
  const map = new Map()
  const turns = Array.isArray(session?.turns) ? session.turns : []

  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti]
    for (const item of turn?.items || []) {
      if (item?.type === 'image_output' && (item.path || item.url)) {
        const rawPath = item.path || item.url
        const disp = normalizeRelPath(rawPath, repoRoot, cwd)
        const key = `img:${disp.relPath || rawPath}`
        map.set(key, {
          key,
          category: 'image',
          categoryLabel: '图像',
          priority: 0,
          path: rawPath,
          relPath: disp.relPath || rawPath,
          fileName: disp.fileName || item.caption || '图像输出',
          dirPath: disp.dirPath,
          caption: String(item.caption || '').trim(),
          kind: 'add',
          turnIndex: ti,
        })
      } else if (item?.type === 'file_change' && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          if (!ch?.path) continue
          const disp = normalizeRelPath(ch.path, repoRoot, cwd)
          const ext = extOf(disp.fileName || ch.path)
          let category = 'code'
          let categoryLabel = '代码'
          let priority = 3
          if (DOC_EXTS.has(ext)) {
            category = 'doc'
            categoryLabel = ext === '.html' || ext === '.htm' ? 'HTML' : '文档'
            priority = 1
          } else if (IMAGE_EXTS.has(ext)) {
            category = 'image'
            categoryLabel = '图像'
            priority = 0
          } else if (DATA_EXTS.has(ext)) {
            category = 'data'
            categoryLabel = '数据'
            priority = 2
          }

          const key = `file:${disp.relPath || ch.path}`
          const prev = map.get(key)
          map.set(key, {
            key,
            category,
            categoryLabel,
            priority,
            path: ch.path,
            relPath: disp.relPath || ch.path,
            fileName: disp.fileName || ch.path,
            dirPath: disp.dirPath,
            kind: ch.kind || prev?.kind || 'modify',
            additions: typeof ch.additions === 'number' ? ch.additions : prev?.additions || 0,
            deletions: typeof ch.deletions === 'number' ? ch.deletions : prev?.deletions || 0,
            turnIndex: ti,
            isMarkdown: ext === '.md' || ext === '.markdown' || ext === '.mdx',
          })
        }
      }
    }
  }

  return [...map.values()].sort(
    (a, b) => a.priority - b.priority || b.turnIndex - a.turnIndex || a.relPath.localeCompare(b.relPath),
  )
}

/**
 * Format an inline code review comment for direct insertion into the Agent Composer.
 */
export function formatReviewCommentPrompt({ filePath = '', line = null, comment = '' } = {}) {
  const cleanPath = String(filePath || '').trim()
  const cleanComment = String(comment || '').trim()
  const loc = line ? `${cleanPath}:${line}` : cleanPath
  if (!cleanComment) return loc ? `@${loc} ` : ''
  return `针对 \`${loc}\` 的审阅批注：\n${cleanComment}`
}

/**
 * Standard monospace font stack for `@xterm/xterm`.
 * Must remain a plain CSS font-family list without `var(...)` because xterm's
 * Canvas `measureText` cell-size calculation ignores CSS custom properties and
 * falls back to default `10px sans-serif`, producing broken character spacing.
 */
export const DEFAULT_TERMINAL_FONT_FAMILY =
  "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Monaco, Consolas, 'Liberation Mono', monospace"

export const DEFAULT_TERMINAL_FONT_SIZE = 13

/**
 * Resolve a Canvas-safe font-family string for xterm.js, optionally prepending
 * a user-configured terminal font list (e.g. from `--dsh-font-family-terminal`).
 */
export function resolveTerminalFontFamily(customList = '') {
  const cleaned = String(customList || '').trim()
  if (!cleaned || /\bvar\s*\(/i.test(cleaned)) {
    return DEFAULT_TERMINAL_FONT_FAMILY
  }
  return `${cleaned}, ${DEFAULT_TERMINAL_FONT_FAMILY}`
}

/**
 * Resolve a valid integer terminal font size (10..20px), e.g. from
 * `--dsh-terminal-font-size`, falling back to `DEFAULT_TERMINAL_FONT_SIZE`.
 */
export function resolveTerminalFontSize(raw = '') {
  const parsed = Number.parseInt(String(raw ?? '').trim(), 10)
  if (!Number.isFinite(parsed) || parsed < 10 || parsed > 20) {
    return DEFAULT_TERMINAL_FONT_SIZE
  }
  return parsed
}

/**
 * Format a terminal execution output snippet (`@terminal`) for direct insertion into Composer.
 */
export function formatTerminalQuotePrompt({ command = '', cwd = '', exitCode = null, output = '' } = {}) {
  const cmd = String(command || '').trim()
  const trimmedOut = String(output || '').trim()
  const maxChars = 1800
  const clipped = trimmedOut.length > maxChars ? `${trimmedOut.slice(0, maxChars)}\n… (已截断)` : trimmedOut
  const statusLine = exitCode === null || exitCode === undefined ? '' : ` (exit ${exitCode})`
  const header = `[终端输出] \`$ ${cmd}\`${statusLine}${cwd ? ` · ${cwd}` : ''}`
  if (!clipped) return header
  return `${header}\n\`\`\`text\n${clipped}\n\`\`\``
}

/**
 * Resolve a concise file extension badge & semantic tone for VS Code-style code trees.
 */
export function resolveCodeFileBadge(fileName = '') {
  const clean = String(fileName || '').trim()
  const lower = clean.toLowerCase()
  const ext = extOf(lower)
  if (ext === '.py') return { tag: 'py', tone: 'py' }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return { tag: 'js', tone: 'js' }
  if (ext === '.jsx') return { tag: 'jsx', tone: 'jsx' }
  if (ext === '.ts') return { tag: 'ts', tone: 'ts' }
  if (ext === '.tsx') return { tag: 'tsx', tone: 'tsx' }
  if (ext === '.json') return { tag: '{}', tone: 'json' }
  if (ext === '.md' || ext === '.markdown' || ext === '.mdx') return { tag: 'md', tone: 'md' }
  if (ext === '.css' || ext === '.scss' || ext === '.less') return { tag: '#', tone: 'css' }
  if (ext === '.html' || ext === '.htm' || ext === '.svg') return { tag: '<>', tone: 'html' }
  if (ext === '.yml' || ext === '.yaml' || ext === '.toml') return { tag: 'cfg', tone: 'cfg' }
  if (ext === '.sh' || ext === '.zsh' || ext === '.bash') return { tag: '$_', tone: 'sh' }
  if (ext === '.swift') return { tag: 'sw', tone: 'swift' }
  if (ext === '.rs') return { tag: 'rs', tone: 'rs' }
  if (ext === '.go') return { tag: 'go', tone: 'go' }
  if (ext === '.c' || ext === '.cpp' || ext === '.cc' || ext === '.h' || ext === '.hpp') {
    return { tag: 'c', tone: 'c' }
  }
  if (ext === '.sql') return { tag: 'sql', tone: 'data' }
  if (IMAGE_EXTS.has(ext)) return { tag: 'img', tone: 'img' }
  return { tag: '', tone: 'default' }
}

/**
 * Build a VS Code-style hierarchical tree containing ONLY the supplied changed files,
 * with single-child folder compaction (e.g. `common/robot_harness`, `expert_replay/assets`).
 *
 * Each input entry must have `{ relPath }` (or `{ path }`).
 * Returns an array of root nodes (`dir` sorted before `file`, alphabetically):
 * - dir:  `{ kind: 'dir', key, name, segments, path, children, fileCount, filePaths }`
 * - file: `{ kind: 'file', key, name, path, item }`
 */
export function buildChangedFilesTree(files = [], { compactFolders = true } = {}) {
  const root = { dirs: new Map(), files: [] }

  for (const item of Array.isArray(files) ? files : []) {
    if (!item) continue
    const raw = String(item.relPath || item.path || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
    if (!raw) continue
    const parts = raw.split('/').filter(Boolean)
    if (parts.length === 0) continue

    let cursor = root
    let acc = ''
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      acc = acc ? `${acc}/${seg}` : seg
      let childDir = cursor.dirs.get(seg)
      if (!childDir) {
        childDir = { name: seg, path: acc, dirs: new Map(), files: [] }
        cursor.dirs.set(seg, childDir)
      }
      cursor = childDir
    }
    const fileName = parts[parts.length - 1]
    cursor.files.push({
      kind: 'file',
      key: item.key || `file:${raw}`,
      name: fileName,
      path: raw,
      item,
    })
  }

  function finalizeDir(dirNode) {
    let curr = dirNode
    const segments = [curr.name]
    while (compactFolders && curr.files.length === 0 && curr.dirs.size === 1) {
      const onlyChild = curr.dirs.values().next().value
      segments.push(onlyChild.name)
      curr = onlyChild
    }

    const childDirs = [...curr.dirs.values()]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      .map(finalizeDir)

    const childFiles = [...curr.files].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    )

    const filePaths = []
    for (const d of childDirs) filePaths.push(...d.filePaths)
    for (const f of childFiles) filePaths.push(f.item?.path || f.path)

    return {
      kind: 'dir',
      key: `dir:${curr.path}`,
      name: segments.join('/'),
      segments,
      path: curr.path,
      children: [...childDirs, ...childFiles],
      fileCount: filePaths.length,
      filePaths,
    }
  }

  const rootDirs = [...root.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    .map(finalizeDir)

  const rootFiles = [...root.files].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  )

  return [...rootDirs, ...rootFiles]
}

/**
 * Convert parsed unified diff lines into paired Side-by-Side Split Diff rows
 * (`{ kind: 'hunk' | 'meta' | 'pair', left, right, text }`).
 */
export function buildSplitDiffRows(parsedLines = []) {
  const rows = []
  const list = Array.isArray(parsedLines) ? parsedLines : []
  let i = 0
  while (i < list.length) {
    const ln = list[i]
    if (!ln) {
      i++
      continue
    }
    if (ln.kind === 'hunk') {
      rows.push({ kind: 'hunk', text: ln.text })
      i++
      continue
    }
    if (ln.kind === 'meta') {
      rows.push({ kind: 'meta', text: ln.text })
      i++
      continue
    }
    if (ln.kind === 'ctx') {
      rows.push({
        kind: 'pair',
        left: { kind: 'ctx', lineNo: ln.oldNo, text: ln.text },
        right: { kind: 'ctx', lineNo: ln.newNo, text: ln.text },
      })
      i++
      continue
    }
    // Pair consecutive deletion + addition runs side by side
    const dels = []
    const adds = []
    while (i < list.length && list[i]?.kind === 'del') {
      dels.push(list[i])
      i++
    }
    while (i < list.length && list[i]?.kind === 'add') {
      adds.push(list[i])
      i++
    }
    const maxLen = Math.max(dels.length, adds.length)
    for (let k = 0; k < maxLen; k++) {
      const d = dels[k] || null
      const a = adds[k] || null
      rows.push({
        kind: 'pair',
        left: d ? { kind: 'del', lineNo: d.oldNo, text: d.text } : { kind: 'empty', lineNo: '', text: '' },
        right: a ? { kind: 'add', lineNo: a.newNo, text: a.text } : { kind: 'empty', lineNo: '', text: '' },
      })
    }
  }
  return rows
}

export const INSPECTOR_WIDE_THRESHOLD = 640
export const INSPECTOR_HIDE_CHAT_THRESHOLD = 240
export const INSPECTOR_MIN_WIDTH = 320

/**
 * Pure helper computing responsive inspector geometry during drag/resize:
 * - Allows expanding across the workspace body without an arbitrary 720px ceiling.
 * - Snaps into `focusMode` (temporarily hiding chat stage) when remaining chat width
 *   drops below `INSPECTOR_HIDE_CHAT_THRESHOLD`.
 */
export function computeInspectorResizeOutcome({
  desiredWidth,
  availableBodyWidth,
  minWidth = INSPECTOR_MIN_WIDTH,
  minChatWidth = INSPECTOR_HIDE_CHAT_THRESHOLD,
} = {}) {
  const avail = Math.max(minWidth + 100, Number(availableBodyWidth) || 1200)
  const raw = Math.round(Number(desiredWidth) || minWidth)
  const maxSplitWidth = Math.max(minWidth, avail - minChatWidth)
  if (raw > maxSplitWidth) {
    return {
      width: maxSplitWidth,
      focusMode: true,
      isWide: true,
    }
  }
  const clamped = Math.max(minWidth, Math.min(maxSplitWidth, raw))
  return {
    width: clamped,
    focusMode: false,
    isWide: clamped >= INSPECTOR_WIDE_THRESHOLD,
  }
}

function escapeRegExpLiteral(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Compile a search query into a reusable global RegExp supporting
 * Case Sensitive (`Aa`), Whole Word (`ab`), and Regex (`.*`) modes.
 */
export function compileSearchMatcher(
  query = '',
  { caseSensitive = false, wholeWord = false, regex = false } = {},
) {
  const raw = String(query ?? '')
  if (!raw) return { ok: true, regex: null, error: '' }
  let source = regex ? raw : escapeRegExpLiteral(raw)
  if (wholeWord) {
    source = `\\b(?:${source})\\b`
  }
  try {
    const flags = caseSensitive ? 'g' : 'gi'
    return { ok: true, regex: new RegExp(source, flags), error: '' }
  } catch (err) {
    return {
      ok: false,
      regex: null,
      error: err?.message ? `正则语法错误: ${err.message}` : '正则语法错误',
    }
  }
}

/**
 * Find all non-overlapping match character ranges `{ start, end }` within a single line.
 */
export function findLineMatchRanges(text = '', compiledRegex = null, { maxPerLine = 50 } = {}) {
  if (!compiledRegex || !text) return []
  const str = String(text)
  compiledRegex.lastIndex = 0
  const ranges = []
  let m
  while ((m = compiledRegex.exec(str)) !== null) {
    const start = m.index
    const len = m[0].length
    if (len === 0) {
      compiledRegex.lastIndex = start + 1
      if (compiledRegex.lastIndex > str.length) break
      continue
    }
    ranges.push({ start, end: start + len })
    if (ranges.length >= maxPerLine) break
  }
  return ranges
}

/**
 * Render a single line of text as safe HTML with `<mark class="uaw-code-find-hl">`
 * around matched ranges (highlighting `activeLocalIdx` with `.is-current`).
 */
export function renderHighlightedMatchLine(text = '', ranges = [], activeLocalIdx = -1) {
  const str = String(text || '')
  if (!ranges || ranges.length === 0) return escapeHtml(str || ' ')
  let out = ''
  let cursor = 0
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    const start = Math.max(cursor, Math.min(r.start, str.length))
    const end = Math.max(start, Math.min(r.end, str.length))
    if (start > cursor) out += escapeHtml(str.slice(cursor, start))
    const cls = i === activeLocalIdx ? 'uaw-code-find-hl is-current' : 'uaw-code-find-hl'
    out += `<mark class="${cls}">${escapeHtml(str.slice(start, end))}</mark>`
    cursor = end
  }
  if (cursor < str.length) out += escapeHtml(str.slice(cursor))
  return out || ' '
}

/**
 * Convert a user-entered VS Code glob pattern (e.g. `*.py`, `src/**`, `docs/`, `tests/*.mjs`)
 * into a RegExp matching normalized repo-relative paths.
 */
export function globPatternToRegExp(rawPattern = '') {
  const p = String(rawPattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  if (!p) return null
  const hasSlash = p.includes('/')
  const hasWildcard = /[*?]/.test(p)
  let pattern = p
  if (!hasWildcard) {
    // Bare segment like `src` or `apps/workspace` matches directory prefix or exact path
    const trimmed = p.replace(/\/+$/, '')
    const escaped = escapeRegExpLiteral(trimmed)
    return hasSlash
      ? new RegExp(`^(?:.*/)?${escaped}(?:/.*)?$`, 'i')
      : new RegExp(`(?:^|/)${escaped}(?:/|$)`, 'i')
  }
  if (!hasSlash && !pattern.startsWith('**/')) {
    pattern = `**/${pattern}`
  }
  let rx = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          rx += '(?:.*/)?'
          i += 2
        } else {
          rx += '.*'
          i += 1
        }
      } else {
        rx += '[^/]*'
      }
    } else if (ch === '?') {
      rx += '[^/]'
    } else {
      rx += escapeRegExpLiteral(ch)
    }
  }
  return new RegExp(`^${rx}$`, 'i')
}

export function parseGlobPatternList(raw = '') {
  return String(raw || '')
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(globPatternToRegExp)
    .filter(Boolean)
}

export function matchesFileGlobFilter(relPath = '', includeRaw = '', excludeRaw = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  const includes = parseGlobPatternList(includeRaw)
  if (includes.length > 0 && !includes.some((rx) => rx.test(norm))) {
    return false
  }
  const excludes = parseGlobPatternList(excludeRaw)
  if (excludes.length > 0 && excludes.some((rx) => rx.test(norm))) {
    return false
  }
  return true
}

/**
 * Group flat `files.grep` matches into VS Code-style per-file clusters.
 */
export function groupGrepMatchesByFile(matches = [], repoRoot = '', cwd = '') {
  const byFile = new Map()
  for (const m of Array.isArray(matches) ? matches : []) {
    if (!m?.path) continue
    const disp = normalizeRelPath(m.path, repoRoot, cwd)
    const key = disp.relPath || m.path
    let group = byFile.get(key)
    if (!group) {
      group = {
        key,
        path: m.path,
        absolutePath: m.absolutePath || m.path,
        relPath: disp.relPath || m.path,
        fileName: disp.fileName || m.path,
        dirPath: disp.dirPath,
        matches: [],
      }
      byFile.set(key, group)
    }
    group.matches.push(m)
  }
  return [...byFile.values()].sort((a, b) =>
    a.relPath.localeCompare(b.relPath, undefined, { sensitivity: 'base' }),
  )
}

/**
 * Parse Quick Open (`⌘P`) / Go-to-Line (`⌃G`) input such as `foo.py:42` or `:120`.
 */
export function parseQuickOpenQuery(raw = '') {
  const s = String(raw || '').trim()
  if (!s) return { fileQuery: '', line: null, isLineOnly: false }
  const lineOnly = /^:(\d+)$/.exec(s)
  if (lineOnly) {
    return { fileQuery: '', line: Math.max(1, Number.parseInt(lineOnly[1], 10)), isLineOnly: true }
  }
  if (s === ':') {
    return { fileQuery: '', line: null, isLineOnly: true }
  }
  const withLine = /^(.*?):(\d+)$/.exec(s)
  if (withLine) {
    return {
      fileQuery: withLine[1].trim(),
      line: Math.max(1, Number.parseInt(withLine[2], 10)),
      isLineOnly: false,
    }
  }
  return { fileQuery: s, line: null, isLineOnly: false }
}
