/**
 * Pure data-extraction and prompt-formatting helpers for the Right Inspector Drawer.
 * Kept JSX-free so Node's native test runner (`node --test`) can verify them directly.
 */

const DOC_EXTS = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.html', '.htm', '.pdf'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])
const DATA_EXTS = new Set(['.json', '.yaml', '.yml', '.toml', '.csv', '.tsv'])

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
  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti]
    for (const item of turn?.items || []) {
      if (item?.type !== 'command_execution') continue
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null
      const status = String(item.status || (exitCode === 0 ? 'completed' : exitCode !== null ? 'failed' : 'running'))
      const failed = status === 'failed' || status === 'error' || (exitCode !== null && exitCode !== 0)
      const running = status === 'running' || status === 'in_progress' || status === 'pending'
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
