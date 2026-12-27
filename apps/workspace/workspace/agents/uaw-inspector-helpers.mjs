/**
 * Pure data-extraction and prompt-formatting helpers for the Right Inspector Drawer.
 * Kept JSX-free so Node's native test runner (`node --test`) can verify them directly.
 */

import { isItemEffectivelyRunning } from './uaw-timeline-groups.mjs'

const DOC_EXTS = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.html', '.htm', '.pdf'])
const IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico', '.svg',
  '.heic', '.heif', '.tif', '.tiff',
])
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac'])
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv'])
const ARCHIVE_EXTS = new Set(['.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar'])
const SAFE_DEFAULT_OPEN_EXTS = new Set([
  ...IMAGE_EXTS,
  '.pdf',
  ...AUDIO_EXTS,
  ...VIDEO_EXTS,
  '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt', '.rtf', '.csv', '.tsv',
  ...ARCHIVE_EXTS,
])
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
  '.htm': 'html',
  '.svg': 'html',
  '.xml': 'html',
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
  if (ext === '.html' || ext === '.htm') return { tag: '<>', tone: 'html' }
  if (ext === '.pdf') return { tag: 'pdf', tone: 'pdf' }
  if (AUDIO_EXTS.has(ext)) return { tag: 'aud', tone: 'audio' }
  if (VIDEO_EXTS.has(ext)) return { tag: 'vid', tone: 'video' }
  if (ARCHIVE_EXTS.has(ext)) return { tag: 'zip', tone: 'archive' }
  if (ext === '.doc' || ext === '.docx') return { tag: 'doc', tone: 'md' }
  if (ext === '.xls' || ext === '.xlsx') return { tag: 'xls', tone: 'sh' }
  if (ext === '.ppt' || ext === '.pptx') return { tag: 'ppt', tone: 'html' }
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
 * Resolve the preview renderer kind for a `files.preview` payload, falling back
 * to extension/binary heuristics for cached or legacy preview objects.
 */
export function resolvePreviewKind(preview = null) {
  if (!preview || typeof preview !== 'object') return 'none'
  const explicit = String(preview.previewKind || '').toLowerCase()
  if (['image', 'pdf', 'audio', 'video', 'binary', 'text'].includes(explicit)) {
    return explicit
  }
  const ext = extOf(preview.name || preview.path || '')
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (ext === '.pdf') return 'pdf'
  if (AUDIO_EXTS.has(ext)) return 'audio'
  if (VIDEO_EXTS.has(ext)) return 'video'
  return preview.binary ? 'binary' : 'text'
}

export function isSvgPreview(preview = null) {
  if (!preview || typeof preview !== 'object') return false
  return Boolean(preview.isSvg || extOf(preview.name || preview.path || '') === '.svg')
}

export function isSafeDefaultOpenPath(filePath = '') {
  return SAFE_DEFAULT_OPEN_EXTS.has(extOf(filePath))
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
export const INSPECTOR_MIN_WIDTH = 340

/**
 * Compute the minimum width reserved for the primary column (left sidebar + chat + topbar)
 * so opening or resizing the full-height right sidebar never clips topbar controls or crushes
 * the chat stage, accounting for macOS traffic-light insets and an open left sidebar.
 */
export function computeMinPrimaryColumnWidth({
  sidebarOpen = false,
  sidebarWidth = 272,
  isNativeMac = false,
} = {}) {
  const minTopbarFloor = isNativeMac ? 420 : 340
  if (sidebarOpen) {
    return Math.max(minTopbarFloor, sidebarWidth + 6 + INSPECTOR_HIDE_CHAT_THRESHOLD)
  }
  return minTopbarFloor
}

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

/**
 * Normalize a local/POSIX path for worktree prefix matching and equality checks.
 */
export function normalizeWorktreePath(rawPath = '') {
  const cleaned = String(rawPath || '').replace(/^file:\/\//, '').trim()
  if (!cleaned) return ''
  const norm = cleaned.replace(/\\/g, '/').replace(/\/+$/, '')
  return norm || (cleaned.startsWith('/') ? '/' : '')
}

function pathMatchKey(rawPath = '') {
  const norm = normalizeWorktreePath(rawPath)
  // Align macOS firmlink/symlink aliases (/private/var <-> /var, /private/tmp <-> /tmp, /private/etc <-> /etc)
  // so git worktree roots match tool-reported file_change paths.
  return norm.replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1')
}

/**
 * Compact display label for a worktree path (e.g. `.worktrees/feat-x` or `parent/name`).
 */
export function shortenWorktreePathLabel(wtPath = '', repoRoot = '') {
  const norm = normalizeWorktreePath(wtPath)
  if (!norm) return ''
  const wtIdx = norm.indexOf('/.worktrees/')
  if (wtIdx >= 0) {
    return `.worktrees/${norm.slice(wtIdx + '/.worktrees/'.length)}`
  }
  const normRoot = normalizeWorktreePath(repoRoot)
  if (normRoot && norm === normRoot) {
    const segs = norm.split('/').filter(Boolean)
    return segs[segs.length - 1] || norm
  }
  if (normRoot && norm.startsWith(normRoot + '/')) {
    return norm.slice(normRoot.length + 1)
  }
  const segs = norm.split('/').filter(Boolean)
  if (segs.length >= 2) return `${segs[segs.length - 2]}/${segs[segs.length - 1]}`
  return segs[0] || norm
}

function resolveSessionFilePath(rawPath = '', baseCwd = '') {
  const cleaned = String(rawPath || '').replace(/^file:\/\//, '').trim()
  if (!cleaned) return ''
  const norm = cleaned.replace(/\\/g, '/')
  if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)) {
    return normalizeWorktreePath(norm)
  }
  const base = normalizeWorktreePath(baseCwd)
  if (!base) return norm
  const joined = `${base}/${norm}`.replace(/\/+/g, '/')
  const parts = []
  for (const seg of joined.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0) parts.pop()
      continue
    }
    parts.push(seg)
  }
  return `${joined.startsWith('/') ? '/' : ''}${parts.join('/')}`
}

const WT_SHELL_TOOL_RE = /(?:^|[._/-])(run_command|shell|bash|zsh|sh|exec_command|terminal|command_execution)$/i
const WT_WRITE_TOOL_RE =
  /(?:^|[._/-])(edit|edit_file|write|write_file|write_to_file|create_file|patch|apply_patch|replace|replace_file_content|multi_replace_file_content|update_file|notebook_edit)$/i
const WT_READ_TOOL_RE =
  /(?:^|[._/-])(read|read_file|view_file|view_file_outline|view_code_item|grep|grep_search|find|find_by_name|list_dir|ls|glob|search)$/i

function tokenizeSimpleShell(seg = '') {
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

/**
 * Pure browser-safe extractor for directory targets referenced via `cd`, `pushd`, or `git -C`
 * in shell commands executed during a session.
 */
export function extractCommandWorktreeDirs(command = '', baseCwd = '') {
  const text = String(command || '')
  if (!text) return []
  const dirs = []
  const push = (raw, curBase) => {
    const clean = String(raw || '').trim()
    if (!clean || /^[a-z]+:\/\//i.test(clean) || clean.startsWith('-') || clean.includes('$')) return ''
    const resolved = resolveSessionFilePath(clean, curBase)
    if (resolved && !dirs.includes(resolved)) dirs.push(resolved)
    return resolved
  }

  let activeCwd = normalizeWorktreePath(baseCwd)
  for (const rawSeg of text.split(/(?:&&|\|\||;|\r?\n)+/)) {
    const tokens = tokenizeSimpleShell(rawSeg.trim())
    if (tokens.length === 0) continue
    if ((tokens[0] === 'cd' || tokens[0] === 'pushd') && tokens[1] && !tokens[1].startsWith('-')) {
      const next = push(tokens[1], activeCwd)
      if (next) activeCwd = next
      continue
    }
    let idx = 0
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1
    if (idx >= tokens.length) continue
    const bin = tokens[idx].split('/').pop()
    if (bin !== 'git') continue
    let gitCwd = activeCwd
    idx += 1
    while (idx < tokens.length) {
      const tok = tokens[idx]
      if (tok === '-C' && tokens[idx + 1]) {
        const next = push(tokens[idx + 1], gitCwd)
        if (next) gitCwd = next
        idx += 2
        continue
      }
      if (tok.startsWith('-C') && tok.length > 2) {
        const next = push(tok.slice(2), gitCwd)
        if (next) gitCwd = next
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
  }
  return dirs
}

function extractBrowserToolPaths(args, baseCwd = '') {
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
  const raw = []
  for (const key of ['Path', 'path', 'TargetFile', 'file_path', 'AbsolutePath', 'filepath', 'file', 'target_file', 'SearchPath']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) raw.push(obj[key].trim())
  }
  if (Array.isArray(obj.files)) {
    for (const f of obj.files) {
      if (typeof f === 'string') raw.push(f)
      else if (f && typeof f.path === 'string') raw.push(f.path)
    }
  }
  const out = []
  for (const r of raw) {
    if (/^[a-z]+:\/\//i.test(r) || r.includes('$')) continue
    const resolved = resolveSessionFilePath(r, baseCwd)
    if (resolved && !out.includes(resolved)) out.push(resolved)
  }
  return out
}

/**
 * Group a session's layered worktree activity signals (strong: `file_change`/write tools,
 * medium: shell `cwd`/`cd`/`git -C`, browse: read-only tools) by owning Git worktree
 * using longest-prefix matching with macOS `/private/{var,tmp,etc}` alias normalization.
 */
export function summarizeSessionWorktrees(session = null, worktrees = [], repoRoot = '', cwd = '') {
  const normRepoRoot = normalizeWorktreePath(repoRoot)
  const normCwd = normalizeWorktreePath(cwd || session?.cwd || '')
  const boundPath = normalizeWorktreePath(session?.worktreePath || '')

  // Build deduplicated worktree candidates ordered longest-prefix first for exact matching.
  const candMap = new Map()
  const rawList = Array.isArray(worktrees) ? worktrees : []
  for (let i = 0; i < rawList.length; i++) {
    const wt = rawList[i]
    const norm = normalizeWorktreePath(wt?.path)
    if (!norm || candMap.has(norm)) continue
    candMap.set(norm, {
      ...wt,
      path: wt.path,
      normPath: norm,
      isPrimary: Boolean(wt.isPrimary) || i === 0,
      origIndex: i,
    })
  }
  if (normRepoRoot && !candMap.has(normRepoRoot)) {
    candMap.set(normRepoRoot, {
      path: repoRoot,
      normPath: normRepoRoot,
      branch: '',
      isPrimary: candMap.size === 0,
      dirtyCount: 0,
      origIndex: candMap.size,
    })
  }

  const matchCandidates = [...candMap.values()]
    .map((c) => ({ ...c, matchKey: pathMatchKey(c.normPath) }))
    .sort((a, b) => b.matchKey.length - a.matchKey.length)
  const findOwner = (absPath) => {
    const key = pathMatchKey(absPath)
    return matchCandidates.find((c) => key === c.matchKey || key.startsWith(c.matchKey + '/')) || null
  }

  const boundKey = pathMatchKey(boundPath)
  const isBoundNorm = (normPath) => Boolean(boundKey && pathMatchKey(normPath) === boundKey)

  const byPath = new Map()
  const ensureBucket = (normPath) => {
    let bucket = byPath.get(normPath)
    if (!bucket) {
      bucket = {
        path: candMap.get(normPath)?.path || normPath,
        normPath,
        filesMap: new Map(),
        writeToolFiles: new Set(),
        commandCount: 0,
        readCount: 0,
        lastTurnIndex: -1,
        lastWriteTurn: -1,
        lastCommandTurn: -1,
        lastReadTurn: -1,
        isBound: isBoundNorm(normPath),
      }
      byPath.set(normPath, bucket)
    }
    return bucket
  }

  const boundOwner = boundKey ? matchCandidates.find((c) => c.matchKey === boundKey) : null
  if (boundOwner) {
    ensureBucket(boundOwner.normPath)
  }

  const allUniqueFiles = new Set()
  const turns = Array.isArray(session?.turns) ? session.turns : []
  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti]
    for (const item of turn?.items || []) {
      const failed =
        item?.status === 'failed' ||
        item?.status === 'error' ||
        (typeof item?.exitCode === 'number' && item.exitCode !== 0)
      if (item?.type === 'file_change' && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          if (!ch?.path) continue
          const resolved = resolveSessionFilePath(ch.path, normCwd || normRepoRoot)
          if (!resolved) continue
          allUniqueFiles.add(resolved)
          const owner = findOwner(resolved)
          if (!owner) continue
          const bucket = ensureBucket(owner.normPath)
          const disp = normalizeRelPath(pathMatchKey(resolved), owner.matchKey, owner.matchKey)
          const key = disp.relPath || resolved
          const prev = bucket.filesMap.get(key)
          bucket.filesMap.set(key, {
            key,
            path: resolved,
            relPath: disp.relPath || resolved,
            fileName: disp.fileName || resolved,
            dirPath: disp.dirPath,
            kind: ch.kind || prev?.kind || 'modify',
            additions: typeof ch.additions === 'number' ? ch.additions : prev?.additions || 0,
            deletions: typeof ch.deletions === 'number' ? ch.deletions : prev?.deletions || 0,
            diff: ch.diff || prev?.diff || '',
            lastTurnIndex: ti,
          })
          if (ti > bucket.lastTurnIndex) bucket.lastTurnIndex = ti
          if (ti > bucket.lastWriteTurn) bucket.lastWriteTurn = ti
        }
        continue
      }

      if (failed) continue

      if (item?.type === 'command_execution') {
        const targets = new Set()
        if (item.cwd) {
          const r = resolveSessionFilePath(item.cwd, normCwd || normRepoRoot)
          if (r) targets.add(r)
        }
        for (const d of extractCommandWorktreeDirs(item.command || '', item.cwd || normCwd || normRepoRoot)) {
          targets.add(d)
        }
        const hitOwners = new Set()
        for (const t of targets) {
          const owner = findOwner(t)
          if (owner) hitOwners.add(owner.normPath)
        }
        for (const normPath of hitOwners) {
          const bucket = ensureBucket(normPath)
          bucket.commandCount += 1
          if (ti > bucket.lastTurnIndex) bucket.lastTurnIndex = ti
          if (ti > bucket.lastCommandTurn) bucket.lastCommandTurn = ti
        }
        continue
      }

      if (item?.type === 'tool_call') {
        const name = String(item.name || item.title || '').trim()
        const kind = String(item.kind || '').toLowerCase()
        if (WT_SHELL_TOOL_RE.test(name) || kind === 'execute' || kind === 'command') {
          let cmd = ''
          let cmdCwd = item.cwd || normCwd || normRepoRoot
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
          const targets = new Set()
          if (cmdCwd && cmdCwd !== normCwd) targets.add(resolveSessionFilePath(cmdCwd, normCwd || normRepoRoot))
          for (const d of extractCommandWorktreeDirs(cmd, cmdCwd)) targets.add(d)
          const hitOwners = new Set()
          for (const t of targets) {
            const owner = findOwner(t)
            if (owner) hitOwners.add(owner.normPath)
          }
          for (const normPath of hitOwners) {
            const bucket = ensureBucket(normPath)
            bucket.commandCount += 1
            if (ti > bucket.lastTurnIndex) bucket.lastTurnIndex = ti
            if (ti > bucket.lastCommandTurn) bucket.lastCommandTurn = ti
          }
          continue
        }

        const isRead = WT_READ_TOOL_RE.test(name) && kind !== 'edit'
        const isWrite = !isRead && (kind === 'edit' || WT_WRITE_TOOL_RE.test(name))
        if (!isRead && !isWrite) continue
        const toolPaths = []
        if (Array.isArray(item.locations)) {
          for (const loc of item.locations) {
            const raw = loc?.path || loc?.filePath || ''
            if (raw) toolPaths.push(resolveSessionFilePath(raw, normCwd || normRepoRoot))
          }
        }
        for (const p of extractBrowserToolPaths(item.arguments, normCwd || normRepoRoot)) {
          if (!toolPaths.includes(p)) toolPaths.push(p)
        }
        for (const p of toolPaths) {
          const owner = findOwner(p)
          if (!owner) continue
          const bucket = ensureBucket(owner.normPath)
          if (isWrite) {
            bucket.writeToolFiles.add(pathMatchKey(p))
            if (ti > bucket.lastWriteTurn) bucket.lastWriteTurn = ti
          } else {
            bucket.readCount += 1
            if (ti > bucket.lastReadTurn) bucket.lastReadTurn = ti
          }
          if (ti > bucket.lastTurnIndex) bucket.lastTurnIndex = ti
        }
      }
    }
  }

  const finalizedByPath = new Map()
  for (const [normPath, bucket] of byPath.entries()) {
    const files = [...bucket.filesMap.values()]
    finalizedByPath.set(normPath, {
      path: bucket.path,
      normPath,
      files,
      count: files.length,
      writeToolCount: bucket.writeToolFiles.size,
      commandCount: bucket.commandCount,
      readCount: bucket.readCount,
      lastTurnIndex: bucket.lastTurnIndex,
      lastWriteTurn: bucket.lastWriteTurn,
      lastCommandTurn: bucket.lastCommandTurn,
      lastReadTurn: bucket.lastReadTurn,
      isBound: bucket.isBound,
    })
  }

  const confidenceRank = (wt) => {
    if (wt.sessionCount > 0 || wt.writeToolCount > 0) return 4
    if (wt.commandCount > 0) return 3
    if (wt.isBound) return 2
    if (wt.readCount >= 2) return 1
    return 0
  }

  const list = [...candMap.values()]
    .map((wt) => {
      const bucket = finalizedByPath.get(wt.normPath)
      const sessionCount = bucket?.count || 0
      const writeToolCount = bucket?.writeToolCount || 0
      const commandCount = bucket?.commandCount || 0
      const readCount = bucket?.readCount || 0
      const isBound = isBoundNorm(wt.normPath)
      let confidence = 'none'
      let signalLabel = ''
      if (sessionCount > 0) {
        confidence = 'write'
        signalLabel = `本会话 ${sessionCount}`
      } else if (writeToolCount > 0) {
        confidence = 'write'
        signalLabel = `改动 ${writeToolCount}`
      } else if (commandCount > 0) {
        confidence = 'command'
        signalLabel = `命令 ${commandCount}`
      } else if (isBound) {
        confidence = 'bound'
        signalLabel = '关联'
      } else if (readCount >= 2) {
        confidence = 'read'
        signalLabel = `浏览 ${readCount}`
      }
      return {
        ...wt,
        shortPath: shortenWorktreePathLabel(wt.path, normRepoRoot),
        sessionCount,
        writeToolCount,
        commandCount,
        readCount,
        confidence,
        signalLabel,
        lastTurnIndex: bucket?.lastTurnIndex ?? -1,
        lastWriteTurn: bucket?.lastWriteTurn ?? -1,
        lastCommandTurn: bucket?.lastCommandTurn ?? -1,
        lastReadTurn: bucket?.lastReadTurn ?? -1,
        isBound,
        isSessionTouched: sessionCount > 0 || writeToolCount > 0 || isBound,
      }
    })
    .sort((a, b) => {
      const ra = confidenceRank(a)
      const rb = confidenceRank(b)
      if (ra !== rb) return rb - ra
      if (ra === 4 && a.lastWriteTurn !== b.lastWriteTurn) return b.lastWriteTurn - a.lastWriteTurn
      if (ra === 3 && a.lastCommandTurn !== b.lastCommandTurn) return b.lastCommandTurn - a.lastCommandTurn
      if (ra === 1 && a.lastReadTurn !== b.lastReadTurn) return b.lastReadTurn - a.lastReadTurn
      if (a.isBound !== b.isBound) return a.isBound ? -1 : 1
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1
      return a.origIndex - b.origIndex
    })

  return {
    totalFiles: allUniqueFiles.size,
    touchedCount: list.filter((w) => w.sessionCount > 0 || w.writeToolCount > 0).length,
    activeCount: list.filter((w) => confidenceRank(w) > 0).length,
    byPath: finalizedByPath,
    list,
  }
}

export const PINNED_INSPECTOR_TABS = ['git', 'files']
export const OPTIONAL_INSPECTOR_TABS = ['terminal', 'artifacts', 'side-question']

const OPTIONAL_INSPECTOR_TAB_SET = new Set(OPTIONAL_INSPECTOR_TABS)

/**
 * Normalize persisted/requested optional Inspector tab IDs:
 * keeps only valid optional tab IDs, preserves first-seen order without duplicates,
 * and appends `activeTab` if it is an optional tab not yet present so the active view is never hidden.
 */
export function normalizeOpenOptionalTabs(raw, activeTab = '') {
  const result = []
  const seen = new Set()
  if (Array.isArray(raw)) {
    for (const id of raw) {
      if (OPTIONAL_INSPECTOR_TAB_SET.has(id) && !seen.has(id)) {
        seen.add(id)
        result.push(id)
      }
    }
  }
  if (OPTIONAL_INSPECTOR_TAB_SET.has(activeTab) && !seen.has(activeTab)) {
    result.push(activeTab)
  }
  return result
}

/**
 * Pick the next active Inspector tab after closing `closingTab`.
 * Leaves `activeTab` unchanged when closing an inactive tab; otherwise prefers the
 * immediately preceding visible tab, falling back to the first remaining tab or `'files'`.
 */
export function resolveNextTabAfterClose(visibleTabs = [], closingTab = '', activeTab = '') {
  if (activeTab !== closingTab) return activeTab || 'git'
  const list = Array.isArray(visibleTabs) ? visibleTabs : []
  const idx = list.indexOf(closingTab)
  const remaining = list.filter((id) => id !== closingTab)
  if (idx > 0 && list[idx - 1] && list[idx - 1] !== closingTab) {
    return list[idx - 1]
  }
  return remaining[0] || 'files'
}

export const DEFAULT_FILES_EXPLORER_HEIGHT = 220
export const MIN_FILES_EXPLORER_HEIGHT = 110
export const MIN_FILES_PREVIEW_HEIGHT = 160
export const MAX_FILES_EXPLORER_HEIGHT = 640

/**
 * Clamp the upper explorer height in the stacked Files view so both the tree and preview
 * keep usable vertical space across tall and compact pane heights.
 */
export function computeClampedExplorerHeight({
  desiredHeight,
  paneHeight,
  resizerSize = 8,
  minExplorer = MIN_FILES_EXPLORER_HEIGHT,
  minPreview = MIN_FILES_PREVIEW_HEIGHT,
  maxExplorer = MAX_FILES_EXPLORER_HEIGHT,
} = {}) {
  const desired = Number.isFinite(Number(desiredHeight)) ? Number(desiredHeight) : DEFAULT_FILES_EXPLORER_HEIGHT
  const ph = Number(paneHeight)
  const effectiveMax =
    Number.isFinite(ph) && ph > 0
      ? Math.max(88, Math.min(maxExplorer, Math.floor(ph - minPreview - resizerSize)))
      : maxExplorer
  const effectiveMin = Math.min(minExplorer, effectiveMax)
  return Math.round(Math.max(effectiveMin, Math.min(effectiveMax, desired)))
}
