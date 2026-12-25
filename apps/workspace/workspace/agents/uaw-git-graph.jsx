/**
 * VS Code-Class Source Control, Branches/Worktrees & Git Graph Panel
 * for Unified Agent Workspace Right Inspector & Full-Canvas Code Reader.
 *
 * Wide Split Layout (>= 640px or Focus Mode):
 * - Left Sidebar:
 *   1) Worktrees & Branches (click any worktree to inspect its Staged + Uncommitted changes;
 *      local branches with checkout / create-worktree actions)
 *   2) Changes (compact commit box + Staged Changes & Uncommitted Changes in a clean
 *      single-line-per-file hierarchical file tree with VS Code compact folder collapsing)
 * - Right Main Canvas:
 *   - Multi-tab bar (`Git Graph` + open file Diff tabs)
 *   - Full-featured Diff Viewer (Unified & Side-by-Side Split modes, syntax highlighting,
 *     inline review comment -> Composer, stage/unstage, open full source at line)
 *   - Full-width VS Code SVG Git Graph with commit metadata + changed-file tree
 *
 * Narrow Layout (< 640px):
 * - Preserves compact 3-tab drawer (`更改` / `提交图` / `Worktrees`) with the same
 *   single-line hierarchical file tree, inline expandable diffs, and 1-click switch to split view.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createImeCompositionTracker, isImeComposingEvent } from '../shared/ime-guard.mjs'
import { formatRelativeTime, uawRpc } from './uaw-api.mjs'
import {
  buildChangedFilesTree,
  buildSplitDiffRows,
  compileSearchMatcher,
  findLineMatchRanges,
  formatReviewCommentPrompt,
  highlightCodeLine,
  inferLanguageFromPath,
  renderHighlightedMatchLine,
  resolveCodeFileBadge,
} from './uaw-inspector-helpers.mjs'
import { UawCodeFindBar } from './uaw-code-find-bar.jsx'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ColumnsIcon,
  CopyIcon,
  EditIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  FileIcon,
  FlatListIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitCommitIcon,
  MessageSquareIcon,
  PlusIcon,
  RefreshIcon,
  RotateCcwIcon,
  SearchIcon,
  TerminalIcon,
  TrashIcon,
  WorkspaceTreeIcon,
} from './uaw-icons.jsx'
import { WORKTREE_STATUS_META, WORKTREE_STATUS_ORDER } from './uaw-worktree-modals.jsx'

export const LANE_COLORS = ['#e02424', '#f0883e', '#3fb950', '#c084fc', '#f43f5e', '#2dd4bf']

const GIT_SIDEBAR_WIDTH_KEY = 'uaw.git.sidebarWidth.v1'
const DEFAULT_GIT_SIDEBAR_WIDTH = 286
const MIN_GIT_SIDEBAR_WIDTH = 220
const MAX_GIT_SIDEBAR_WIDTH = 460

const ROW_HEIGHT = 44
const ROW_HEIGHT_REFS = 62
const ROW_MID_Y = 22
const ROW_MID_Y_REFS = 34
const LANE_STEP = 14
const LANE_PAD_X = 11

function laneX(col) {
  return LANE_PAD_X + col * LANE_STEP
}

function readStoredWidth(key, fallback, min, max) {
  try {
    const val = Number(localStorage.getItem(key))
    if (Number.isFinite(val) && val >= min && val <= max) return val
  } catch {
    // ignore
  }
  return fallback
}

function normalizePathSlashes(p = '') {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * Cleanly convert raw absolute or relative file paths into `{ fileName, dirPath, relPath, fullPath }`
 * so long prefixes like `/Users/dev/Documents/...` NEVER swallow the filename.
 */
export function formatDisplayPath(rawPath = '', repoRoot = '', cwd = '') {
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
  } else if (norm.startsWith('/')) {
    const wtIdx = norm.indexOf('/.worktrees/')
    if (wtIdx >= 0) {
      const afterWt = norm.slice(wtIdx + '/.worktrees/'.length)
      const slashIdx = afterWt.indexOf('/')
      rel = slashIdx >= 0 ? afterWt.slice(slashIdx + 1) : afterWt
    } else {
      const parts = norm.split('/').filter(Boolean)
      rel = parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : norm
    }
  }

  const slash = rel.lastIndexOf('/')
  const fileName = slash >= 0 ? rel.slice(slash + 1) : rel
  const dirPath = slash >= 0 ? rel.slice(0, slash) : ''
  return {
    fileName: fileName || rel,
    dirPath,
    relPath: rel,
    fullPath: cleaned,
  }
}

export function shortenWorktreePath(p = '') {
  const s = String(p || '').replace(/\/+$/, '')
  if (!s) return ''
  const wtIdx = s.indexOf('/.worktrees/')
  if (wtIdx >= 0) {
    const parts = s.slice(0, wtIdx).split('/').filter(Boolean)
    const repo = parts[parts.length - 1] || ''
    return `${repo ? `…/${repo}` : '…'}${s.slice(wtIdx)}`
  }
  const parts = s.split('/').filter(Boolean)
  if (parts.length <= 3) return s
  return `…/${parts.slice(-3).join('/')}`
}

export function normalizeStatusPill(raw = 'M') {
  const s = String(raw || 'M').trim().toUpperCase()
  if (s === '??' || s === '?' || s === 'UNTRACKED' || s === 'U_UNTRACKED') {
    return { letter: 'U', tone: 'untracked', label: '未跟踪' }
  }
  if (s === 'A' || s === 'ADD' || s === 'ADDED' || s === 'CREATE' || s === 'CREATED') {
    return { letter: 'A', tone: 'add', label: '新增' }
  }
  if (s === 'D' || s === 'DEL' || s === 'DELETE' || s === 'DELETED') {
    return { letter: 'D', tone: 'del', label: '删除' }
  }
  if (s.startsWith('R') || s === 'RENAME' || s === 'RENAMED') {
    return { letter: 'R', tone: 'rename', label: '重命名' }
  }
  if (s === 'U' || s === 'UU' || s === 'AA' || s === 'DD') {
    return { letter: '!', tone: 'conflict', label: '冲突' }
  }
  return { letter: 'M', tone: 'mod', label: '修改' }
}

/**
 * Aggregate unique file changes emitted across all turns of the active session.
 */
export function extractSessionFileChanges(session, repoRoot = '', cwd = '') {
  const map = new Map()
  for (const turn of session?.turns || []) {
    for (const item of turn.items || []) {
      if (item.type === 'file_change' && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          if (!ch?.path) continue
          const display = formatDisplayPath(ch.path, repoRoot, cwd)
          const key = display.relPath || ch.path
          const prev = map.get(key)
          map.set(key, {
            key,
            path: ch.path,
            relPath: display.relPath,
            fileName: display.fileName,
            dirPath: display.dirPath,
            kind: ch.kind || prev?.kind || 'modify',
            additions: typeof ch.additions === 'number' ? ch.additions : prev?.additions || 0,
            deletions: typeof ch.deletions === 'number' ? ch.deletions : prev?.deletions || 0,
            diff: ch.diff || prev?.diff || '',
          })
        }
      }
    }
  }
  return [...map.values()]
}

function GitFileBadge({ fileName = '' }) {
  const badge = resolveCodeFileBadge(fileName)
  if (!badge.tag) {
    return <FileIcon size={13} className="uaw-files-file-ic" />
  }
  return (
    <span className={'uaw-file-ext-ic is-' + badge.tone} aria-hidden="true">
      {badge.tag}
    </span>
  )
}

/**
 * Parse git `--format=%D` ref decorations into structured badges.
 */
function parseCommitRefs(rawRefs, localBranchSet = null) {
  const list = Array.isArray(rawRefs)
    ? rawRefs
    : typeof rawRefs === 'string'
      ? rawRefs.split(',').map((s) => s.trim())
      : []

  const rawBadges = []
  const localNames = new Set()
  let isHead = false

  for (const entry of list) {
    const clean = String(entry || '').trim()
    if (!clean) continue
    if (clean === 'HEAD') {
      isHead = true
      rawBadges.push({ kind: 'head', label: 'HEAD', priority: 0 })
    } else if (clean.startsWith('HEAD -> ')) {
      isHead = true
      const branch = clean.slice('HEAD -> '.length).trim()
      if (branch) localNames.add(branch)
      rawBadges.push({ kind: 'head-branch', label: branch, priority: 0 })
    } else if (clean.startsWith('tag: ')) {
      rawBadges.push({ kind: 'tag', label: clean.slice('tag: '.length).trim(), priority: 2 })
    } else if (clean.includes('/HEAD')) {
      continue
    } else if (localBranchSet?.has(clean)) {
      localNames.add(clean)
      rawBadges.push({ kind: 'branch', label: clean, priority: 1 })
    } else if (/^(origin|upstream|remotes?)\//.test(clean)) {
      rawBadges.push({ kind: 'remote', label: clean, priority: 3 })
    } else {
      localNames.add(clean)
      rawBadges.push({ kind: 'branch', label: clean, priority: 1 })
    }
  }

  const syncedRemotesByLocal = new Map()
  const deduped = []
  for (const b of rawBadges) {
    if (b.kind === 'remote') {
      const stripped = b.label.replace(/^(?:origin|upstream|remotes?\/[^/]+|remotes?)\//, '')
      if (localNames.has(stripped)) {
        const arr = syncedRemotesByLocal.get(stripped) || []
        arr.push(b.label)
        syncedRemotesByLocal.set(stripped, arr)
        continue
      }
    }
    deduped.push(b)
  }

  deduped.sort((a, b) => a.priority - b.priority)

  const annotated = deduped.map((b) => {
    const synced = syncedRemotesByLocal.get(b.label)
    const displayText = b.kind === 'head-branch' ? `HEAD → ${b.label}` : b.label
    return {
      kind: b.kind,
      label: b.label,
      displayText,
      title: synced?.length ? `${displayText}（同步 ${synced.join(', ')}）` : displayText,
    }
  })

  const visible = []
  const hidden = []
  for (const b of annotated) {
    if (visible.length === 0) {
      visible.push(b)
    } else if (visible.length === 1 && visible[0].displayText.length <= 18) {
      visible.push(b)
    } else {
      hidden.push(b)
    }
  }

  if (hidden.length > 0) {
    visible.push({
      kind: 'more',
      label: `+${hidden.length}`,
      displayText: `+${hidden.length}`,
      title: `更多引用：${hidden.map((h) => h.title).join('、')}`,
    })
  }

  return { badges: visible, isHead }
}

/**
 * Deterministic VS Code Git Graph style lane allocator.
 */
export function computeGitGraphLayout(commits = [], localBranchSet = null) {
  const activeLanes = []
  const laneColors = []
  let nextColor = 0
  let maxCols = 1
  const rows = []

  for (let rowIdx = 0; rowIdx < commits.length; rowIdx++) {
    const commit = commits[rowIdx]
    const hash = commit.hash || commit.shortHash || `row-${rowIdx}`
    const parents = Array.isArray(commit.parents)
      ? commit.parents.filter(Boolean)
      : typeof commit.parents === 'string'
        ? commit.parents.split(/\s+/).filter(Boolean)
        : []

    const incomingSnapshot = activeLanes.map((h, col) =>
      h ? { col, hash: h, color: laneColors[col] ?? 0 } : null,
    )

    const matchingCols = []
    for (let col = 0; col < activeLanes.length; col++) {
      if (activeLanes[col] === hash) matchingCols.push(col)
    }

    let commitCol
    let commitColorIdx
    if (matchingCols.length > 0) {
      commitCol = matchingCols[0]
      commitColorIdx = laneColors[commitCol] ?? 0
      for (const mc of matchingCols) {
        activeLanes[mc] = null
      }
    } else {
      const freeCol = activeLanes.indexOf(null)
      commitCol = freeCol >= 0 ? freeCol : activeLanes.length
      commitColorIdx = rowIdx === 0 && commitCol === 0 ? 0 : nextColor++ % LANE_COLORS.length
      if (rowIdx === 0 && commitCol === 0 && nextColor === 0) nextColor = 1
      activeLanes[commitCol] = null
      laneColors[commitCol] = commitColorIdx
    }

    const passThrough = []
    const incomingEdges = []
    for (let col = 0; col < incomingSnapshot.length; col++) {
      const slot = incomingSnapshot[col]
      if (!slot) continue
      if (slot.hash === hash) {
        incomingEdges.push({
          fromCol: col,
          toCol: commitCol,
          color: LANE_COLORS[slot.color % LANE_COLORS.length],
        })
      } else {
        passThrough.push({
          col,
          color: LANE_COLORS[slot.color % LANE_COLORS.length],
        })
      }
    }

    const outgoingEdges = []
    for (let pIdx = 0; pIdx < parents.length; pIdx++) {
      const pHash = parents[pIdx]
      const existingCol = activeLanes.indexOf(pHash)
      if (existingCol >= 0) {
        const edgeColorIdx = pIdx === 0 ? commitColorIdx : laneColors[existingCol] ?? commitColorIdx
        outgoingEdges.push({
          fromCol: commitCol,
          toCol: existingCol,
          color: LANE_COLORS[edgeColorIdx % LANE_COLORS.length],
          isMerge: pIdx > 0,
        })
      } else if (pIdx === 0) {
        activeLanes[commitCol] = pHash
        laneColors[commitCol] = commitColorIdx
        outgoingEdges.push({
          fromCol: commitCol,
          toCol: commitCol,
          color: LANE_COLORS[commitColorIdx % LANE_COLORS.length],
          isMerge: false,
        })
      } else {
        let mCol = activeLanes.indexOf(null)
        if (mCol < 0) mCol = activeLanes.length
        const mColorIdx = nextColor++ % LANE_COLORS.length
        activeLanes[mCol] = pHash
        laneColors[mCol] = mColorIdx
        outgoingEdges.push({
          fromCol: commitCol,
          toCol: mCol,
          color: LANE_COLORS[mColorIdx % LANE_COLORS.length],
          isMerge: true,
        })
      }
    }

    while (activeLanes.length > 0 && activeLanes[activeLanes.length - 1] === null) {
      activeLanes.pop()
    }

    const rowMaxCol = Math.max(
      commitCol,
      incomingSnapshot.length - 1,
      activeLanes.length - 1,
      ...outgoingEdges.map((e) => Math.max(e.fromCol, e.toCol)),
      0,
    )
    if (rowMaxCol + 1 > maxCols) maxCols = rowMaxCol + 1

    const { badges, isHead } = parseCommitRefs(commit.refs, localBranchSet)
    rows.push({
      commit,
      hash,
      commitCol,
      color: LANE_COLORS[commitColorIdx % LANE_COLORS.length],
      isMerge: parents.length > 1,
      isHead,
      badges,
      passThrough,
      incomingEdges,
      outgoingEdges,
    })
  }

  return { rows, maxCols: Math.min(maxCols, 8) }
}

function splitUnifiedPatchByFile(patch = '') {
  const map = new Map()
  if (!patch) return map
  const chunks = String(patch).split(/(?=^diff --git )/m)
  for (const chunk of chunks) {
    const trimmed = chunk.trim()
    if (!trimmed) continue
    const firstLine = trimmed.split(/\r?\n/, 1)[0] || ''
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine)
    if (m) {
      map.set(m[2], trimmed)
      map.set(m[1], trimmed)
    }
  }
  return map
}

function parseDiffLines(diffText = '') {
  const rawLines = String(diffText || '').split(/\r?\n/)
  const parsed = []
  let oldLine = 0
  let newLine = 0

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      continue
    }

    if (line.startsWith('@@')) {
      const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
      if (hm) {
        oldLine = Number(hm[1])
        newLine = Number(hm[2])
      }
      parsed.push({ kind: 'hunk', text: line, oldNo: '', newNo: '' })
      continue
    }

    if (line.startsWith('+')) {
      parsed.push({ kind: 'add', sign: '+', text: line.slice(1), oldNo: '', newNo: newLine ? String(newLine++) : '' })
    } else if (line.startsWith('-')) {
      parsed.push({ kind: 'del', sign: '-', text: line.slice(1), oldNo: oldLine ? String(oldLine++) : '', newNo: '' })
    } else if (line.startsWith('\\')) {
      parsed.push({ kind: 'meta', sign: ' ', text: line, oldNo: '', newNo: '' })
    } else {
      const content = line.startsWith(' ') ? line.slice(1) : line
      if (i === rawLines.length - 1 && content === '') continue
      parsed.push({
        kind: 'ctx',
        sign: ' ',
        text: content,
        oldNo: oldLine ? String(oldLine++) : '',
        newNo: newLine ? String(newLine++) : '',
      })
    }
  }
  return parsed
}

function resolveRepoFilePath(filePath = '', repoRoot = '') {
  const fp = String(filePath || '').trim()
  if (!fp) return ''
  if (fp.startsWith('/') || fp.startsWith('file://') || !repoRoot) return fp
  return `${String(repoRoot).replace(/\/+$/, '')}/${fp}`
}

/**
 * Full-Featured Diff Viewer used both in the Wide Main Canvas (with Unified / Split toggle)
 * and inside compact inline drawers when the inspector is narrow.
 */
function DiffViewer({
  diff = '',
  loading = false,
  error = '',
  truncated = false,
  filePath = '',
  relPath = '',
  cwd = '',
  scopeLabel = '',
  statusRaw = '',
  additions = 0,
  deletions = 0,
  variant = 'inline', // 'inline' | 'canvas'
  findTrigger = null,
  headerActions = null,
  onOpenFile,
  onInsertToComposer,
  onToggleExpandWidth,
}) {
  const [copied, setCopied] = useState(false)
  const [commentOpen, setCommentOpen] = useState(false)
  const [commentText, setCommentText] = useState('')
  const [splitView, setSplitView] = useState(variant === 'canvas')
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findCase, setFindCase] = useState(false)
  const [findWord, setFindWord] = useState(false)
  const [findRegex, setFindRegex] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const [findActiveIdx, setFindActiveIdx] = useState(0)
  const lastFindTriggerNonceRef = useRef(0)
  const activeMatchRowRef = useRef(null)

  const lang = useMemo(() => inferLanguageFromPath(relPath || filePath), [relPath, filePath])
  const lines = useMemo(() => parseDiffLines(diff), [diff])
  const canHighlight = diff.length <= 160_000 && lines.length <= 3000

  const splitRows = useMemo(
    () => (variant === 'canvas' && splitView ? buildSplitDiffRows(lines) : []),
    [variant, splitView, lines],
  )

  useEffect(() => {
    if (!findTrigger?.nonce || findTrigger.nonce === lastFindTriggerNonceRef.current) return
    lastFindTriggerNonceRef.current = findTrigger.nonce
    if (findTrigger.initialQuery) setFindQuery(findTrigger.initialQuery)
    setFindOpen(true)
    setFindFocusNonce((n) => n + 1)
  }, [findTrigger])

  const compiledFind = useMemo(
    () => (findOpen && findQuery ? compileSearchMatcher(findQuery, { caseSensitive: findCase, wholeWord: findWord, regex: findRegex }) : { ok: true, regex: null, error: '' }),
    [findOpen, findQuery, findCase, findWord, findRegex],
  )

  const diffMatchIndex = useMemo(() => {
    const map = new Map() // key -> { ranges, baseGlobalIdx }
    const flat = []
    if (!compiledFind.ok || !compiledFind.regex) {
      return { map, total: 0, flat }
    }
    if (variant === 'canvas' && splitView) {
      for (let i = 0; i < splitRows.length; i++) {
        const row = splitRows[i]
        if (row.kind !== 'pair') continue
        for (const side of ['left', 'right']) {
          const cell = row[side]
          if (!cell || cell.kind === 'empty' || !cell.text) continue
          const ranges = findLineMatchRanges(cell.text, compiledFind.regex)
          if (ranges.length > 0) {
            const k = `split:${i}:${side}`
            map.set(k, { ranges, baseGlobalIdx: flat.length })
            for (let r = 0; r < ranges.length; r++) flat.push({ rowKey: `split:${i}` })
          }
        }
      }
    } else {
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i]
        if (!ln || ln.kind === 'hunk' || !ln.text) continue
        const ranges = findLineMatchRanges(ln.text, compiledFind.regex)
        if (ranges.length > 0) {
          const k = `uni:${i}`
          map.set(k, { ranges, baseGlobalIdx: flat.length })
          for (let r = 0; r < ranges.length; r++) flat.push({ rowKey: `uni:${i}` })
        }
      }
    }
    return { map, total: flat.length, flat }
  }, [compiledFind, variant, splitView, splitRows, lines])

  const clampedActiveIdx =
    diffMatchIndex.total > 0 ? ((findActiveIdx % diffMatchIndex.total) + diffMatchIndex.total) % diffMatchIndex.total : -1
  const activeMatchRowKey = clampedActiveIdx >= 0 ? diffMatchIndex.flat[clampedActiveIdx]?.rowKey || '' : ''

  useEffect(() => {
    setFindActiveIdx(0)
  }, [findQuery, findCase, findWord, findRegex, diff])

  useEffect(() => {
    if (activeMatchRowKey) {
      requestAnimationFrame(() => {
        activeMatchRowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    }
  }, [activeMatchRowKey, clampedActiveIdx])

  const stepDiffMatch = useCallback(
    (delta) => {
      if (diffMatchIndex.total <= 0) return
      setFindActiveIdx((cur) => (((cur + delta) % diffMatchIndex.total) + diffMatchIndex.total) % diffMatchIndex.total)
    },
    [diffMatchIndex.total],
  )

  const handleCopy = () => {
    if (!diff) return
    navigator.clipboard
      ?.writeText(diff)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => {})
  }

  const handleSubmitComment = (e) => {
    e?.preventDefault?.()
    if (!commentText.trim() || !onInsertToComposer) return
    onInsertToComposer(
      formatReviewCommentPrompt({
        filePath: relPath || filePath,
        comment: commentText.trim(),
      }),
    )
    setCommentText('')
    setCommentOpen(false)
  }

  const pill = statusRaw ? normalizeStatusPill(statusRaw) : null
  const isCanvas = variant === 'canvas'

  return (
    <div className={isCanvas ? 'uaw-git-diff-canvas' : 'uaw-git-diff-drawer'} data-uaw-diff-viewer>
      <div className="uaw-git-diff-bar">
        <div className="uaw-git-diff-bar-left">
          {isCanvas && relPath ? (
            <>
              <GitFileBadge fileName={relPath.split('/').pop() || relPath} />
              <span className="uaw-git-diff-crumb" title={filePath || relPath}>
                {relPath}
              </span>
              {scopeLabel && <span className="uaw-git-diff-scope-tag">{scopeLabel}</span>}
              {pill && <span className={'uaw-vsc-status-letter is-' + pill.tone}>{pill.letter}</span>}
              {(additions > 0 || deletions > 0) && (
                <span className="uaw-git-file-stats uaw-tabular">
                  {additions > 0 && <span className="uaw-stat-add">+{additions}</span>}
                  {deletions > 0 && <span className="uaw-stat-del">-{deletions}</span>}
                </span>
              )}
            </>
          ) : (
            <span className="uaw-git-diff-label">Unified Diff</span>
          )}
        </div>

        <div className="uaw-git-diff-bar-acts">
          {headerActions}
          <button
            type="button"
            className={'uaw-ghost-icon is-sm' + (findOpen ? ' is-active' : '')}
            title="在当前差异中查找关键词 (⌘F)"
            aria-label="在当前差异中查找"
            onClick={() => {
              setFindOpen((v) => !v)
              setFindFocusNonce((n) => n + 1)
            }}
          >
            <SearchIcon size={12} />
          </button>
          {isCanvas && (
            <button
              type="button"
              className={'uaw-tiny-btn' + (splitView ? ' is-accent' : '')}
              data-uaw-diff-split-toggle=""
              title={splitView ? '切换为单栏 Unified Diff' : '切换为左右并排对比 Diff'}
              onClick={() => setSplitView((v) => !v)}
            >
              <ColumnsIcon size={11} />
              <span>{splitView ? '并排' : '单栏'}</span>
            </button>
          )}
          {!isCanvas && onToggleExpandWidth && (
            <button
              type="button"
              className="uaw-tiny-btn"
              title="展开为宽屏左右分栏审阅"
              onClick={onToggleExpandWidth}
            >
              <ColumnsIcon size={11} />
              <span>分栏</span>
            </button>
          )}
          {onInsertToComposer && (relPath || filePath) && (
            <button
              type="button"
              className={'uaw-tiny-btn' + (commentOpen ? ' is-accent' : '')}
              title="针对此文件差异写审阅批注并插入对话输入框"
              onClick={() => setCommentOpen((v) => !v)}
            >
              <MessageSquareIcon size={11} />
              <span>批注</span>
            </button>
          )}
          {diff && (
            <button type="button" className="uaw-tiny-btn" onClick={handleCopy}>
              {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          )}
          {onOpenFile && filePath && (
            <button
              type="button"
              className="uaw-tiny-btn"
              onClick={() => onOpenFile({ filePath, cwd })}
            >
              <ExternalLinkIcon size={11} />
              <span>源码</span>
            </button>
          )}
        </div>
      </div>

      <UawCodeFindBar
        open={findOpen}
        query={findQuery}
        caseSensitive={findCase}
        wholeWord={findWord}
        regex={findRegex}
        error={compiledFind.error}
        activeIndex={clampedActiveIdx}
        totalCount={diffMatchIndex.total}
        focusNonce={findFocusNonce}
        placeholder="在当前 Diff 中查找…"
        onQueryChange={setFindQuery}
        onToggleCaseSensitive={() => setFindCase((v) => !v)}
        onToggleWholeWord={() => setFindWord((v) => !v)}
        onToggleRegex={() => setFindRegex((v) => !v)}
        onPrev={() => stepDiffMatch(-1)}
        onNext={() => stepDiffMatch(1)}
        onClose={() => setFindOpen(false)}
      />

      {commentOpen && (
        <form className="uaw-git-review-box" onSubmit={handleSubmitComment}>
          <textarea
            className="uaw-git-review-input"
            rows={2}
            autoFocus
            placeholder={`对 ${relPath || filePath} 写审阅意见，发送后会填入对话输入框…`}
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                handleSubmitComment()
              } else if (e.key === 'Escape') {
                setCommentOpen(false)
              }
            }}
          />
          <div className="uaw-git-review-acts">
            <button type="button" className="uaw-tiny-btn" onClick={() => setCommentOpen(false)}>
              取消
            </button>
            <button type="submit" className="uaw-tiny-btn is-accent" disabled={!commentText.trim()}>
              插入到对话 (⌘↵)
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="uaw-git-diff-state">
          <span className="uaw-spin-xs" />
          <span>加载 Diff 中…</span>
        </div>
      ) : error ? (
        <div className="uaw-git-diff-state is-error">{error}</div>
      ) : lines.length === 0 ? (
        <div className="uaw-git-diff-state">无文本内容差异（可能为二进制文件、空文件或仅权限变更）。</div>
      ) : (
        <>
          {truncated && <div className="uaw-git-diff-trunc">Diff 较大，已自动截断显示前部内容。</div>}
          {isCanvas && splitView ? (
            <div className="uaw-git-diff-scroll is-canvas is-split" role="region" aria-label="并排代码差异">
              {splitRows.map((row, idx) => {
                if (row.kind === 'hunk') {
                  return (
                    <div key={idx} className="uaw-split-diff-hunk">
                      <span>{row.text}</span>
                    </div>
                  )
                }
                if (row.kind === 'meta') {
                  return (
                    <div key={idx} className="uaw-split-diff-meta">
                      <span>{row.text}</span>
                    </div>
                  )
                }
                const l = row.left
                const r = row.right
                const lMatch = diffMatchIndex.map.get(`split:${idx}:left`)
                const rMatch = diffMatchIndex.map.get(`split:${idx}:right`)
                const lActiveLocal =
                  lMatch && clampedActiveIdx >= lMatch.baseGlobalIdx && clampedActiveIdx < lMatch.baseGlobalIdx + lMatch.ranges.length
                    ? clampedActiveIdx - lMatch.baseGlobalIdx
                    : -1
                const rActiveLocal =
                  rMatch && clampedActiveIdx >= rMatch.baseGlobalIdx && clampedActiveIdx < rMatch.baseGlobalIdx + rMatch.ranges.length
                    ? clampedActiveIdx - rMatch.baseGlobalIdx
                    : -1
                const lHtml = lMatch
                  ? renderHighlightedMatchLine(l.text, lMatch.ranges, lActiveLocal)
                  : canHighlight && l.text
                    ? highlightCodeLine(l.text, lang)
                    : null
                const rHtml = rMatch
                  ? renderHighlightedMatchLine(r.text, rMatch.ranges, rActiveLocal)
                  : canHighlight && r.text
                    ? highlightCodeLine(r.text, lang)
                    : null
                const isRowActive = activeMatchRowKey === `split:${idx}`
                return (
                  <div
                    key={idx}
                    ref={isRowActive ? activeMatchRowRef : undefined}
                    className={'uaw-split-diff-row' + (isRowActive ? ' is-find-active' : '')}
                  >
                    <div className={'uaw-split-diff-cell is-left is-' + l.kind}>
                      <span className="uaw-git-diff-ln">{l.lineNo}</span>
                      <span className="uaw-git-diff-sign">{l.kind === 'del' ? '−' : ' '}</span>
                      {lHtml != null ? (
                        <span className="uaw-git-diff-code" dangerouslySetInnerHTML={{ __html: lHtml }} />
                      ) : (
                        <span className="uaw-git-diff-code">{l.text || ' '}</span>
                      )}
                    </div>
                    <div className={'uaw-split-diff-cell is-right is-' + r.kind}>
                      {r.lineNo && onOpenFile && filePath ? (
                        <button
                          type="button"
                          className="uaw-git-diff-ln is-jump"
                          title={`跳转到第 ${r.lineNo} 行`}
                          onClick={() => onOpenFile({ filePath, cwd, line: Number(r.lineNo) })}
                        >
                          {r.lineNo}
                        </button>
                      ) : (
                        <span className="uaw-git-diff-ln">{r.lineNo}</span>
                      )}
                      <span className="uaw-git-diff-sign">{r.kind === 'add' ? '+' : ' '}</span>
                      {rHtml != null ? (
                        <span className="uaw-git-diff-code" dangerouslySetInnerHTML={{ __html: rHtml }} />
                      ) : (
                        <span className="uaw-git-diff-code">{r.text || ' '}</span>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div
              className={'uaw-git-diff-scroll' + (isCanvas ? ' is-canvas' : '')}
              role="region"
              aria-label="代码差异"
            >
              {lines.map((ln, idx) => {
                if (ln.kind === 'hunk') {
                  return (
                    <div key={idx} className="uaw-git-diff-line is-hunk">
                      <span className="uaw-git-diff-gutter" />
                      <span className="uaw-git-diff-code">{ln.text}</span>
                    </div>
                  )
                }
                const uMatch = diffMatchIndex.map.get(`uni:${idx}`)
                const uActiveLocal =
                  uMatch && clampedActiveIdx >= uMatch.baseGlobalIdx && clampedActiveIdx < uMatch.baseGlobalIdx + uMatch.ranges.length
                    ? clampedActiveIdx - uMatch.baseGlobalIdx
                    : -1
                const html = uMatch
                  ? renderHighlightedMatchLine(ln.text, uMatch.ranges, uActiveLocal)
                  : canHighlight && ln.kind !== 'meta' && ln.text
                    ? highlightCodeLine(ln.text, lang)
                    : null
                const isRowActive = activeMatchRowKey === `uni:${idx}`
                return (
                  <div
                    key={idx}
                    ref={isRowActive ? activeMatchRowRef : undefined}
                    className={'uaw-git-diff-line is-' + ln.kind + (isRowActive ? ' is-find-active' : '')}
                  >
                    <span className="uaw-git-diff-ln">{ln.oldNo}</span>
                    {ln.newNo && onOpenFile && filePath ? (
                      <button
                        type="button"
                        className="uaw-git-diff-ln is-jump"
                        title={`跳转到第 ${ln.newNo} 行`}
                        onClick={() => onOpenFile({ filePath, cwd, line: Number(ln.newNo) })}
                      >
                        {ln.newNo}
                      </button>
                    ) : (
                      <span className="uaw-git-diff-ln">{ln.newNo}</span>
                    )}
                    <span className="uaw-git-diff-sign">{ln.sign}</span>
                    {html != null ? (
                      <span className="uaw-git-diff-code" dangerouslySetInnerHTML={{ __html: html }} />
                    ) : (
                      <span className="uaw-git-diff-code">{ln.text || ' '}</span>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function CommitRailSvg({ row, svgWidth, rowHeight = ROW_HEIGHT, nodeY = ROW_MID_Y }) {
  const cx = laneX(row.commitCol)
  const cy = nodeY

  const renderCurve = (x1, y1, x2, y2, color, key) => {
    if (x1 === x2) {
      return <line key={key} x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeWidth={1.8} />
    }
    const dy = y2 - y1
    const c1y = y1 + dy * 0.55
    const c2y = y1 + dy * 0.45
    return (
      <path
        key={key}
        d={`M ${x1} ${y1} C ${x1} ${c1y}, ${x2} ${c2y}, ${x2} ${y2}`}
        fill="none"
        stroke={color}
        strokeWidth={1.8}
        strokeLinecap="round"
      />
    )
  }

  return (
    <svg
      className="uaw-gg-svg"
      width={svgWidth}
      height={rowHeight}
      viewBox={`0 0 ${svgWidth} ${rowHeight}`}
      aria-hidden="true"
    >
      {row.passThrough.map((pt) => (
        <line
          key={`pt-${pt.col}`}
          x1={laneX(pt.col)}
          y1={0}
          x2={laneX(pt.col)}
          y2={rowHeight}
          stroke={pt.color}
          strokeWidth={1.8}
          opacity={0.85}
        />
      ))}
      {row.incomingEdges.map((edge, idx) =>
        renderCurve(laneX(edge.fromCol), 0, cx, cy, edge.color, `in-${idx}`),
      )}
      {row.outgoingEdges.map((edge, idx) =>
        renderCurve(cx, cy, laneX(edge.toCol), rowHeight, edge.color, `out-${idx}`),
      )}
      {row.isHead && (
        <circle cx={cx} cy={cy} r={6.4} fill="none" stroke={row.color} strokeWidth={1.5} opacity={0.42} />
      )}
      {row.isMerge ? (
        <circle
          cx={cx}
          cy={cy}
          r={4.2}
          fill="var(--uaw-gg-node-bg, var(--dsw-specific-sidebar-fill, #f9fafb))"
          stroke={row.color}
          strokeWidth={2.2}
        />
      ) : (
        <circle
          cx={cx}
          cy={cy}
          r={4}
          fill={row.color}
          stroke="var(--uaw-gg-node-bg, var(--dsw-specific-sidebar-fill, #f9fafb))"
          strokeWidth={1.5}
        />
      )}
    </svg>
  )
}

/**
 * VS Code-style single-line hierarchical tree rendering ONLY the changed files,
 * with compacted single-child directory segments (`common / robot_harness`),
 * vertical indent guides, hover-only batch actions, and right-aligned status letters.
 */
function ChangedFileTreeNodes({
  nodes,
  depth = 0,
  collapsedDirs,
  onToggleDir,
  selectedKey = '',
  onSelectFile,
  renderFileActions,
  renderDirActions,
  renderInlineDiff,
}) {
  return (
    <>
      {nodes.map((node) => {
        if (node.kind === 'dir') {
          const isCollapsed = Boolean(collapsedDirs[node.key])
          const isOpen = !isCollapsed
          const dirActions = renderDirActions ? renderDirActions(node) : null
          return (
            <React.Fragment key={node.key}>
              <div
                className="uaw-vsc-tree-row is-dir"
                style={{ '--uaw-tree-depth': depth }}
                data-uaw-change-dir={node.path}
              >
                <button
                  type="button"
                  className="uaw-vsc-tree-btn"
                  aria-expanded={isOpen}
                  title={node.path}
                  onClick={() => onToggleDir(node.key)}
                >
                  <span className="uaw-vsc-tree-chev">
                    {isOpen ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
                  </span>
                  {isOpen ? (
                    <FolderOpenIcon size={13} className="uaw-vsc-dir-ic" />
                  ) : (
                    <FolderIcon size={13} className="uaw-vsc-dir-ic" />
                  )}
                  <span className="uaw-vsc-dir-label">
                    {node.segments.map((seg, i) => (
                      <React.Fragment key={`${seg}-${i}`}>
                        {i > 0 && <span className="uaw-vsc-dir-sep">/</span>}
                        <span>{seg}</span>
                      </React.Fragment>
                    ))}
                  </span>
                </button>
                {dirActions && <div className="uaw-vsc-row-acts">{dirActions}</div>}
                <span className="uaw-vsc-dir-dot" title={`${node.fileCount} 个更改文件`} />
              </div>
              {isOpen && (
                <ChangedFileTreeNodes
                  nodes={node.children}
                  depth={depth + 1}
                  collapsedDirs={collapsedDirs}
                  onToggleDir={onToggleDir}
                  selectedKey={selectedKey}
                  onSelectFile={onSelectFile}
                  renderFileActions={renderFileActions}
                  renderDirActions={renderDirActions}
                  renderInlineDiff={renderInlineDiff}
                />
              )}
            </React.Fragment>
          )
        }

        const item = node.item
        const isSelected = selectedKey === item.key
        const pill = normalizeStatusPill(item.statusRaw)
        const fileActions = renderFileActions ? renderFileActions(item) : null
        return (
          <React.Fragment key={item.key}>
            <div
              className={'uaw-vsc-tree-row is-file' + (isSelected ? ' is-selected' : '')}
              style={{ '--uaw-tree-depth': depth }}
              data-uaw-change-file={item.relPath}
            >
              <button
                type="button"
                className="uaw-vsc-tree-btn"
                title={item.relPath || item.fullPath}
                onClick={() => onSelectFile(item)}
              >
                <span className="uaw-vsc-tree-chev" />
                <GitFileBadge fileName={node.name} />
                <span className={'uaw-vsc-file-name is-git-' + pill.tone}>{node.name}</span>
              </button>
              {fileActions && <div className="uaw-vsc-row-acts">{fileActions}</div>}
              <span className={'uaw-vsc-status-letter is-' + pill.tone} title={pill.label}>
                {pill.letter}
              </span>
            </div>
            {isSelected && renderInlineDiff ? renderInlineDiff(item) : null}
          </React.Fragment>
        )
      })}
    </>
  )
}

function CollapsibleScmGroup({
  title,
  count,
  defaultOpen = true,
  accent = '',
  actions = null,
  children,
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="uaw-vsc-group">
      <div className="uaw-vsc-group-head">
        <button
          type="button"
          className="uaw-vsc-group-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="uaw-vsc-tree-chev">
            {open ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
          </span>
          <span className={'uaw-vsc-group-title' + (accent ? ` is-${accent}` : '')}>{title}</span>
        </button>
        {actions && <div className="uaw-vsc-group-acts">{actions}</div>}
        <span className="uaw-vsc-group-count uaw-tabular">{count}</span>
      </div>
      {open && <div className="uaw-vsc-group-body">{children}</div>}
    </section>
  )
}

export function UawGitPanel({
  gitInfo = null,
  gitLoading = false,
  isWide = false,
  findTrigger = null,
  tabCommand = null,
  onToggleExpandWidth,
  session = null,
  cwd = '',
  targetId = 'local',
  onRefreshGit,
  onOpenFile,
  onInsertToComposer,
  onOpenTerminalInCwd,
  onNewSessionInCwd,
  onCreateWorktree,
  onDeleteWorktree,
  onUpdateWorktreeMeta,
}) {
  // Narrow-mode subtab (`changes` | `graph` | `worktrees`), also synced with wide canvas tabs
  const [subTab, setSubTab] = useState('changes')
  const [changeViewMode, setChangeViewMode] = useState('tree') // 'tree' (default) | 'flat'
  const [changeScope, setChangeScope] = useState('working') // 'working' | 'session'
  const [changeFilter, setChangeFilter] = useState('')
  const [collapsedDirs, setCollapsedDirs] = useState({})

  // Left sidebar resizable width in wide split mode
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredWidth(
      GIT_SIDEBAR_WIDTH_KEY,
      DEFAULT_GIT_SIDEBAR_WIDTH,
      MIN_GIT_SIDEBAR_WIDTH,
      MAX_GIT_SIDEBAR_WIDTH,
    ),
  )
  const [resizingSplit, setResizingSplit] = useState(false)

  // Left sidebar collapsible sections: Worktrees + Branches
  const [worktreesOpen, setWorktreesOpen] = useState(true)
  const [branchesOpen, setBranchesOpen] = useState(false)

  // Multi-worktree inspection: clicking ANY worktree inspects its live staged/unstaged changes
  const [selectedWorktreePath, setSelectedWorktreePath] = useState('')
  const [worktreeInspectCache, setWorktreeInspectCache] = useState({}) // path -> { loading, data, error }

  // Diff & Main Canvas Tab state
  const [openCanvasTabs, setOpenCanvasTabs] = useState([]) // Array<DiffDescriptor>
  const [activeCanvasTabKey, setActiveCanvasTabKey] = useState('') // '' | 'graph' | diffKey
  const [narrowExpandedKey, setNarrowExpandedKey] = useState('')
  const [diffCache, setDiffCache] = useState({}) // key -> { loading, diff, additions, deletions, truncated, error }

  // Worktree inline comment edit state (wired with IME guard)
  const [editingWtPath, setEditingWtPath] = useState('')
  const [wtCommentDraft, setWtCommentDraft] = useState('')
  const wtCommentImeRef = useRef(null)
  if (!wtCommentImeRef.current) wtCommentImeRef.current = createImeCompositionTracker()
  const wtCommentIme = wtCommentImeRef.current

  // Commit box IME guard
  const commitImeRef = useRef(null)
  if (!commitImeRef.current) commitImeRef.current = createImeCompositionTracker()
  const commitIme = commitImeRef.current

  // Interactive Git lifecycle state
  const [gitBusyKey, setGitBusyKey] = useState('')
  const [gitActionNotice, setGitActionNotice] = useState(null)
  const [confirmDiscardKey, setConfirmDiscardKey] = useState('')
  const [commitMessage, setCommitMessage] = useState('')

  // Git Graph commit inspection state
  const [selectedCommitHash, setSelectedCommitHash] = useState('')
  const [commitDetails, setCommitDetails] = useState({})
  const [expandedCommitFile, setExpandedCommitFile] = useState('')
  const [showFullCommitPatch, setShowFullCommitPatch] = useState(false)
  const [copiedHash, setCopiedHash] = useState('')

  const effectiveCwd = cwd || session?.cwd || gitInfo?.cwd || ''
  const defaultRepoRoot = normalizePathSlashes(gitInfo?.repoRoot || effectiveCwd)

  // Reset per-repo caches when session root or target changes
  useEffect(() => {
    setSelectedWorktreePath('')
    setWorktreeInspectCache({})
    setOpenCanvasTabs([])
    setActiveCanvasTabKey('')
    setNarrowExpandedKey('')
    setDiffCache({})
    setSelectedCommitHash('')
    setCommitDetails({})
    setExpandedCommitFile('')
    setShowFullCommitPatch(false)
    setConfirmDiscardKey('')
    setCollapsedDirs({})
  }, [defaultRepoRoot, targetId])

  const normSelectedWt = normalizePathSlashes(selectedWorktreePath)
  const isInspectingOtherWt = Boolean(normSelectedWt && normSelectedWt !== defaultRepoRoot)

  const inspectWorktree = useCallback(
    async (wtPath, { force = false } = {}) => {
      const norm = normalizePathSlashes(wtPath)
      if (!norm || norm === defaultRepoRoot) return
      setWorktreeInspectCache((prev) => {
        if (!force && prev[norm]?.data && !prev[norm]?.error) return prev
        return { ...prev, [norm]: { ...(prev[norm] || {}), loading: true, error: '' } }
      })
      try {
        const data = await uawRpc('git.inspect', { cwd: wtPath, targetId })
        setWorktreeInspectCache((prev) => ({
          ...prev,
          [norm]: { loading: false, data: data || null, error: '' },
        }))
      } catch (err) {
        setWorktreeInspectCache((prev) => ({
          ...prev,
          [norm]: { loading: false, data: null, error: err?.message || '无法读取工作树 Git 状态' },
        }))
      }
    },
    [defaultRepoRoot, targetId],
  )

  const handleSelectWorktree = useCallback(
    (wtPath) => {
      const norm = normalizePathSlashes(wtPath)
      if (!norm) return
      setConfirmDiscardKey('')
      setCollapsedDirs({})
      setNarrowExpandedKey('')
      if (norm === defaultRepoRoot) {
        setSelectedWorktreePath('')
      } else {
        setSelectedWorktreePath(wtPath)
        void inspectWorktree(wtPath, { force: true })
      }
      if (!isWide && subTab === 'worktrees') {
        setSubTab('changes')
      }
    },
    [defaultRepoRoot, inspectWorktree, isWide, subTab],
  )

  const otherWtState = isInspectingOtherWt ? worktreeInspectCache[normSelectedWt] : null
  const activeGitInfo = isInspectingOtherWt ? otherWtState?.data || gitInfo : gitInfo
  const activeGitLoading = isInspectingOtherWt ? Boolean(otherWtState?.loading) : gitLoading
  const activeRepoRoot = normalizePathSlashes(
    isInspectingOtherWt ? selectedWorktreePath : activeGitInfo?.repoRoot || effectiveCwd,
  )

  // Always show all worktrees from primary gitInfo, overlaid with live inspected counts
  const worktrees = useMemo(() => {
    const raw = Array.isArray(gitInfo?.worktrees) && gitInfo.worktrees.length > 0
      ? gitInfo.worktrees
      : Array.isArray(activeGitInfo?.worktrees)
        ? activeGitInfo.worktrees
        : []
    return raw.map((wt, idx) => {
      const norm = normalizePathSlashes(wt.path)
      const cached = worktreeInspectCache[norm]?.data
      if (cached) {
        return {
          ...wt,
          isPrimary: Boolean(wt.isPrimary) || idx === 0,
          branch: cached.branch || wt.branch,
          ahead: typeof cached.ahead === 'number' ? cached.ahead : wt.ahead,
          behind: typeof cached.behind === 'number' ? cached.behind : wt.behind,
          dirtyCount: cached.dirtyCount ?? wt.dirtyCount,
          stagedCount: (cached.stagedFiles || []).length,
          unstagedCount: (cached.unstagedFiles || []).length,
          untrackedCount: (cached.untrackedFiles || []).length,
        }
      }
      return {
        ...wt,
        isPrimary: Boolean(wt.isPrimary) || idx === 0,
      }
    })
  }, [gitInfo?.worktrees, activeGitInfo?.worktrees, worktreeInspectCache])

  const worktreeByBranch = useMemo(() => {
    const map = new Map()
    for (const wt of worktrees) {
      if (wt.branch) map.set(wt.branch, wt)
    }
    return map
  }, [worktrees])

  const sessionChanges = useMemo(
    () => (isInspectingOtherWt ? [] : extractSessionFileChanges(session, activeRepoRoot, effectiveCwd)),
    [isInspectingOtherWt, session, activeRepoRoot, effectiveCwd],
  )

  const { stagedFiles, unstagedFiles, untrackedFiles } = useMemo(() => {
    const hasSplit =
      Array.isArray(activeGitInfo?.stagedFiles) ||
      Array.isArray(activeGitInfo?.unstagedFiles) ||
      Array.isArray(activeGitInfo?.untrackedFiles)
    if (hasSplit) {
      return {
        stagedFiles: activeGitInfo.stagedFiles || [],
        unstagedFiles: activeGitInfo.unstagedFiles || [],
        untrackedFiles: activeGitInfo.untrackedFiles || [],
      }
    }
    const staged = []
    const unstaged = []
    const untracked = []
    for (const f of activeGitInfo?.dirtyFiles || []) {
      const st = String(f.status || '').trim()
      if (st === '??' || st === '?') untracked.push({ ...f, status: 'untracked' })
      else if (st === 'A') staged.push(f)
      else unstaged.push(f)
    }
    return { stagedFiles: staged, unstagedFiles: unstaged, untrackedFiles: untracked }
  }, [activeGitInfo])

  const workingTreeCount = stagedFiles.length + unstagedFiles.length + untrackedFiles.length
  const totalChangesCount = useMemo(() => {
    const unique = new Set()
    for (const f of stagedFiles) unique.add(f.path)
    for (const f of unstagedFiles) unique.add(f.path)
    for (const f of untrackedFiles) unique.add(f.path)
    for (const ch of sessionChanges) unique.add(ch.relPath || ch.path)
    return unique.size
  }, [stagedFiles, unstagedFiles, untrackedFiles, sessionChanges])

  const commits = useMemo(() => (Array.isArray(activeGitInfo?.commits) ? activeGitInfo.commits : []), [activeGitInfo?.commits])
  const branches = useMemo(() => (Array.isArray(activeGitInfo?.branches) ? activeGitInfo.branches : []), [activeGitInfo?.branches])
  const localBranchSet = useMemo(() => new Set(branches.map((b) => b?.name).filter(Boolean)), [branches])
  const graphLayout = useMemo(() => computeGitGraphLayout(commits, localBranchSet), [commits, localBranchSet])

  const normalizedFilter = changeFilter.trim().toLowerCase()
  const matchesFilter = useCallback(
    (p = '') => !normalizedFilter || String(p).toLowerCase().includes(normalizedFilter),
    [normalizedFilter],
  )

  // Normalize file entries for tree building
  const stagedEntries = useMemo(
    () =>
      stagedFiles
        .filter((f) => matchesFilter(f.path))
        .map((f) => {
          const disp = formatDisplayPath(f.path, activeRepoRoot, activeRepoRoot)
          return {
            key: `${activeRepoRoot}::staged::${f.path}`,
            scope: 'staged',
            scopeLabel: '已暂存',
            staged: true,
            untracked: false,
            path: f.path,
            relPath: disp.relPath || f.path,
            fileName: disp.fileName || f.path,
            dirPath: disp.dirPath,
            fullPath: resolveRepoFilePath(f.path, activeRepoRoot),
            cwd: activeRepoRoot,
            statusRaw: f.status || 'M',
            additions: f.additions || 0,
            deletions: f.deletions || 0,
          }
        }),
    [stagedFiles, activeRepoRoot, matchesFilter],
  )

  // VS Code combines Unstaged + Untracked into one clean "更改" tree!
  const uncommittedEntries = useMemo(() => {
    const list = []
    for (const f of unstagedFiles) {
      if (!matchesFilter(f.path)) continue
      const disp = formatDisplayPath(f.path, activeRepoRoot, activeRepoRoot)
      list.push({
        key: `${activeRepoRoot}::unstaged::${f.path}`,
        scope: 'unstaged',
        scopeLabel: '未暂存',
        staged: false,
        untracked: false,
        path: f.path,
        relPath: disp.relPath || f.path,
        fileName: disp.fileName || f.path,
        dirPath: disp.dirPath,
        fullPath: resolveRepoFilePath(f.path, activeRepoRoot),
        cwd: activeRepoRoot,
        statusRaw: f.status || 'M',
        additions: f.additions || 0,
        deletions: f.deletions || 0,
      })
    }
    for (const f of untrackedFiles) {
      if (!matchesFilter(f.path)) continue
      const disp = formatDisplayPath(f.path, activeRepoRoot, activeRepoRoot)
      list.push({
        key: `${activeRepoRoot}::untracked::${f.path}`,
        scope: 'untracked',
        scopeLabel: '未跟踪',
        staged: false,
        untracked: true,
        path: f.path,
        relPath: disp.relPath || f.path,
        fileName: disp.fileName || f.path,
        dirPath: disp.dirPath,
        fullPath: resolveRepoFilePath(f.path, activeRepoRoot),
        cwd: activeRepoRoot,
        statusRaw: '??',
        additions: 0,
        deletions: 0,
      })
    }
    return list
  }, [unstagedFiles, untrackedFiles, activeRepoRoot, matchesFilter])

  const sessionEntries = useMemo(
    () =>
      sessionChanges
        .filter((ch) => matchesFilter(ch.relPath || ch.path))
        .map((ch) => ({
          key: `${activeRepoRoot}::session::${ch.key}`,
          scope: 'session',
          scopeLabel: '本会话',
          staged: false,
          untracked: false,
          path: ch.relPath || ch.path,
          relPath: ch.relPath || ch.path,
          fileName: ch.fileName,
          dirPath: ch.dirPath,
          fullPath: resolveRepoFilePath(ch.path, activeRepoRoot),
          cwd: activeRepoRoot,
          statusRaw: ch.kind || 'M',
          additions: ch.additions || 0,
          deletions: ch.deletions || 0,
          inlineDiff: ch.diff || '',
        })),
    [sessionChanges, activeRepoRoot, matchesFilter],
  )

  const stagedTree = useMemo(() => buildChangedFilesTree(stagedEntries, { compactFolders: true }), [stagedEntries])
  const uncommittedTree = useMemo(
    () => buildChangedFilesTree(uncommittedEntries, { compactFolders: true }),
    [uncommittedEntries],
  )
  const sessionTree = useMemo(() => buildChangedFilesTree(sessionEntries, { compactFolders: true }), [sessionEntries])

  const loadFileDiff = useCallback(
    async (entry, { force = false } = {}) => {
      if (!entry?.key) return
      if (entry.inlineDiff) {
        setDiffCache((prev) => ({
          ...prev,
          [entry.key]: {
            loading: false,
            diff: entry.inlineDiff,
            additions: entry.additions || 0,
            deletions: entry.deletions || 0,
            truncated: false,
            error: '',
          },
        }))
        return
      }
      if (!force && diffCache[entry.key] && !diffCache[entry.key].error && !diffCache[entry.key].loading) {
        return
      }
      if (!entry.cwd || !activeGitInfo?.isGitRepo) {
        setDiffCache((prev) => ({
          ...prev,
          [entry.key]: { loading: false, diff: '', additions: 0, deletions: 0, truncated: false, error: '' },
        }))
        return
      }
      setDiffCache((prev) => ({
        ...prev,
        [entry.key]: { loading: true, diff: '', additions: 0, deletions: 0, truncated: false, error: '' },
      }))
      try {
        const res = await uawRpc('git.fileDiff', {
          cwd: entry.cwd,
          filePath: entry.path,
          staged: Boolean(entry.staged),
          targetId,
        })
        setDiffCache((prev) => ({
          ...prev,
          [entry.key]: {
            loading: false,
            diff: res?.diff || '',
            additions: res?.additions ?? entry.additions ?? 0,
            deletions: res?.deletions ?? entry.deletions ?? 0,
            truncated: Boolean(res?.truncated),
            error: '',
          },
        }))
      } catch (err) {
        setDiffCache((prev) => ({
          ...prev,
          [entry.key]: {
            loading: false,
            diff: '',
            additions: 0,
            deletions: 0,
            truncated: false,
            error: err?.message || '无法加载文件 Diff',
          },
        }))
      }
    },
    [diffCache, activeGitInfo?.isGitRepo, targetId],
  )

  const handleSelectChangeFile = useCallback(
    (entry) => {
      if (!entry) return
      if (isWide) {
        setOpenCanvasTabs((prev) => {
          const exists = prev.some((t) => t.key === entry.key)
          if (exists) return prev.map((t) => (t.key === entry.key ? entry : t))
          return [...prev.slice(-9), entry]
        })
        setActiveCanvasTabKey(entry.key)
        setSubTab('changes')
        void loadFileDiff(entry)
      } else {
        if (narrowExpandedKey === entry.key) {
          setNarrowExpandedKey('')
          return
        }
        setNarrowExpandedKey(entry.key)
        void loadFileDiff(entry)
      }
    },
    [isWide, narrowExpandedKey, loadFileDiff],
  )

  // Auto-open the first changed file in wide mode when switching worktree or opening Git panel with nothing selected
  useEffect(() => {
    if (!isWide) return
    if (activeCanvasTabKey === 'graph') return
    if (activeCanvasTabKey && openCanvasTabs.some((t) => t.key === activeCanvasTabKey)) return
    const first =
      uncommittedEntries[0] ||
      stagedEntries[0] ||
      (changeScope === 'session' ? sessionEntries[0] : null)
    if (first) {
      setOpenCanvasTabs((prev) => {
        if (prev.some((t) => t.key === first.key)) return prev
        return [...prev.slice(-9), first]
      })
      setActiveCanvasTabKey(first.key)
      void loadFileDiff(first)
    } else if (activeGitInfo?.isGitRepo && commits.length > 0 && !activeCanvasTabKey) {
      setActiveCanvasTabKey('graph')
    }
  }, [isWide, activeCanvasTabKey, openCanvasTabs, uncommittedEntries, stagedEntries, sessionEntries, changeScope, activeGitInfo?.isGitRepo, commits.length, loadFileDiff])

  const handleCloseCanvasTab = useCallback((tabKey, e) => {
    e?.stopPropagation?.()
    setOpenCanvasTabs((prev) => {
      const idx = prev.findIndex((t) => t.key === tabKey)
      const next = prev.filter((t) => t.key !== tabKey)
      if (activeCanvasTabKey === tabKey) {
        const fallback = next[Math.min(idx, next.length - 1)]
        setActiveCanvasTabKey(fallback ? fallback.key : 'graph')
      }
      return next
    })
  }, [activeCanvasTabKey])

  // Keyboard tab navigation (`⌥[` / `⌥]` / `⌥W`) for Git Main Canvas
  const lastGitTabCmdNonceRef = useRef(0)
  useEffect(() => {
    if (!tabCommand?.nonce || tabCommand.nonce === lastGitTabCmdNonceRef.current) return
    lastGitTabCmdNonceRef.current = tabCommand.nonce
    if (!isWide) return
    const allKeys = ['graph', ...openCanvasTabs.map((t) => t.key)]
    if (tabCommand.action === 'closeTab') {
      if (activeCanvasTabKey && activeCanvasTabKey !== 'graph') {
        handleCloseCanvasTab(activeCanvasTabKey)
      }
      return
    }
    if (allKeys.length <= 1) return
    const curIdx = Math.max(0, allKeys.indexOf(activeCanvasTabKey))
    const delta = tabCommand.action === 'prevTab' ? -1 : 1
    const nextKey = allKeys[(curIdx + delta + allKeys.length) % allKeys.length]
    setActiveCanvasTabKey(nextKey)
    setSubTab(nextKey === 'graph' ? 'graph' : 'changes')
  }, [tabCommand, isWide, openCanvasTabs, activeCanvasTabKey, handleCloseCanvasTab])

  const toggleCommitSelect = useCallback(
    async (hash) => {
      if (selectedCommitHash === hash) {
        setSelectedCommitHash('')
        return
      }
      setSelectedCommitHash(hash)
      setExpandedCommitFile('')
      setShowFullCommitPatch(false)
      if (commitDetails[hash]?.data) return
      if (!activeRepoRoot) return
      setCommitDetails((prev) => ({ ...prev, [hash]: { loading: true, data: null, error: '' } }))
      try {
        const detail = await uawRpc('git.commitDetail', {
          cwd: activeRepoRoot,
          hash,
          targetId,
        })
        setCommitDetails((prev) => ({ ...prev, [hash]: { loading: false, data: detail, error: '' } }))
      } catch (err) {
        setCommitDetails((prev) => ({
          ...prev,
          [hash]: { loading: false, data: null, error: err?.message || '无法加载提交详情' },
        }))
      }
    },
    [selectedCommitHash, commitDetails, activeRepoRoot, targetId],
  )

  const handleOpenCommitFileInCanvas = useCallback(
    (commitDetail, f, filePatch) => {
      const disp = formatDisplayPath(f.path, activeRepoRoot, activeRepoRoot)
      const entry = {
        key: `${activeRepoRoot}::commit::${commitDetail.hash}::${f.path}`,
        scope: 'commit',
        scopeLabel: `提交 ${commitDetail.shortHash || commitDetail.hash.slice(0, 7)}`,
        staged: false,
        untracked: false,
        path: f.path,
        relPath: disp.relPath || f.path,
        fileName: disp.fileName || f.path,
        dirPath: disp.dirPath,
        fullPath: resolveRepoFilePath(f.path, activeRepoRoot),
        cwd: activeRepoRoot,
        statusRaw: f.status || 'M',
        additions: f.additions || 0,
        deletions: f.deletions || 0,
        inlineDiff: filePatch || commitDetail.diff || '',
      }
      if (isWide) {
        setOpenCanvasTabs((prev) => {
          const exists = prev.some((t) => t.key === entry.key)
          if (exists) return prev.map((t) => (t.key === entry.key ? entry : t))
          return [...prev.slice(-9), entry]
        })
        setActiveCanvasTabKey(entry.key)
        void loadFileDiff(entry)
      } else {
        setExpandedCommitFile((prev) => (prev === entry.key ? '' : entry.key))
      }
    },
    [activeRepoRoot, isWide, loadFileDiff],
  )

  const copyCommitHash = (hash) => {
    navigator.clipboard
      ?.writeText(hash)
      .then(() => {
        setCopiedHash(hash)
        setTimeout(() => setCopiedHash(''), 1400)
      })
      .catch(() => {})
  }

  const refreshActiveWorktree = useCallback(() => {
    if (isInspectingOtherWt) {
      void inspectWorktree(selectedWorktreePath, { force: true })
    }
    onRefreshGit?.()
  }, [isInspectingOtherWt, inspectWorktree, selectedWorktreePath, onRefreshGit])

  const runGitMutation = useCallback(
    async (busyKey, op, payload, okMessage = '') => {
      if (!activeRepoRoot || gitBusyKey) return null
      setGitBusyKey(busyKey)
      setGitActionNotice(null)
      try {
        const res = await uawRpc(op, {
          cwd: activeRepoRoot,
          targetId,
          ...payload,
        })
        setDiffCache({})
        setConfirmDiscardKey('')
        if (okMessage) {
          setGitActionNotice({ tone: 'ok', text: okMessage })
          setTimeout(() => setGitActionNotice((prev) => (prev?.text === okMessage ? null : prev)), 2600)
        }
        refreshActiveWorktree()
        return res
      } catch (err) {
        setGitActionNotice({ tone: 'err', text: err?.message || 'Git 操作失败' })
        return null
      } finally {
        setGitBusyKey('')
      }
    },
    [activeRepoRoot, targetId, gitBusyKey, refreshActiveWorktree],
  )

  const handleCommit = async (e) => {
    e?.preventDefault?.()
    const msg = commitMessage.trim()
    if (!msg) return
    const res = await runGitMutation('commit', 'git.commit', { message: msg }, '已提交暂存更改')
    if (res?.ok) {
      setCommitMessage('')
    }
  }

  const startSplitResize = useCallback(
    (event) => {
      event.preventDefault()
      const startX = event.clientX
      const startWidth = sidebarWidth
      setResizingSplit(true)
      let latest = startWidth

      const onMove = (e) => {
        latest = Math.round(
          Math.min(MAX_GIT_SIDEBAR_WIDTH, Math.max(MIN_GIT_SIDEBAR_WIDTH, startWidth + (e.clientX - startX))),
        )
        setSidebarWidth(latest)
      }
      const onUp = () => {
        setResizingSplit(false)
        try {
          localStorage.setItem(GIT_SIDEBAR_WIDTH_KEY, String(latest))
        } catch {
          // ignore
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [sidebarWidth],
  )

  const toggleDirCollapse = useCallback((dirKey) => {
    setCollapsedDirs((prev) => ({ ...prev, [dirKey]: !prev[dirKey] }))
  }, [])

  const ahead = typeof activeGitInfo?.ahead === 'number' ? activeGitInfo.ahead : 0
  const behind = typeof activeGitInfo?.behind === 'number' ? activeGitInfo.behind : 0
  const svgWidth = Math.max(26, graphLayout.maxCols * LANE_STEP + LANE_PAD_X * 2 - 4)

  const activeCanvasTab = useMemo(
    () => openCanvasTabs.find((t) => t.key === activeCanvasTabKey) || null,
    [openCanvasTabs, activeCanvasTabKey],
  )

  // Keep active canvas tab diff refreshed if diffCache was cleared after a mutation
  useEffect(() => {
    if (!isWide || !activeCanvasTab || activeCanvasTab.inlineDiff) return
    if (!diffCache[activeCanvasTab.key]) {
      void loadFileDiff(activeCanvasTab)
    }
  }, [isWide, activeCanvasTab, diffCache, loadFileDiff])

  if (!effectiveCwd && sessionChanges.length === 0) {
    return (
      <div className="uaw-git-empty-panel">
        <GitBranchIcon size={22} className="uaw-git-empty-ic" />
        <strong>未绑定本地工作目录</strong>
        <p>选择一个本地项目目录或 Git 仓库后，即可在此查看工作树、分支、更改与提交图。</p>
      </div>
    )
  }

  // Render helper: File row quick actions (hover-only for clean single-line layout)
  const renderStagedFileActions = (entry) => (
    <button
      type="button"
      className="uaw-vsc-act-btn"
      disabled={Boolean(gitBusyKey)}
      title="取消暂存此文件 (git restore --staged)"
      aria-label={`取消暂存 ${entry.fileName}`}
      onClick={(e) => {
        e.stopPropagation()
        void runGitMutation(`unstage:${entry.path}`, 'git.unstage', { paths: [entry.path] })
      }}
    >
      <span>−</span>
    </button>
  )

  const renderUncommittedFileActions = (entry) => {
    const confirmingDiscard = confirmDiscardKey === entry.key
    return (
      <>
        {confirmingDiscard ? (
          <button
            type="button"
            className="uaw-tiny-btn is-danger"
            disabled={Boolean(gitBusyKey)}
            onClick={(e) => {
              e.stopPropagation()
              void runGitMutation(
                `discard:${entry.path}`,
                'git.discard',
                { paths: [entry.path], untracked: Boolean(entry.untracked) },
                entry.untracked ? `已删除未跟踪文件 ${entry.fileName}` : `已撤销 ${entry.fileName} 的更改`,
              )
            }}
          >
            确认
          </button>
        ) : (
          <button
            type="button"
            className="uaw-vsc-act-btn"
            disabled={Boolean(gitBusyKey)}
            title={entry.untracked ? '删除未跟踪文件 (二次点击确认)' : '撤销此文件更改 (二次点击确认)'}
            aria-label={`撤销 ${entry.fileName}`}
            onClick={(e) => {
              e.stopPropagation()
              setConfirmDiscardKey(entry.key)
            }}
          >
            {entry.untracked ? <TrashIcon size={11} /> : <RotateCcwIcon size={11} />}
          </button>
        )}
        <button
          type="button"
          className="uaw-vsc-act-btn"
          disabled={Boolean(gitBusyKey)}
          title="暂存此文件 (git add)"
          aria-label={`暂存 ${entry.fileName}`}
          onClick={(e) => {
            e.stopPropagation()
            void runGitMutation(`stage:${entry.path}`, 'git.stage', { paths: [entry.path] })
          }}
        >
          <PlusIcon size={11} />
        </button>
      </>
    )
  }

  const renderStagedDirActions = (dirNode) => (
    <button
      type="button"
      className="uaw-vsc-act-btn"
      disabled={Boolean(gitBusyKey)}
      title={`取消暂存 ${dirNode.name} 下全部 ${dirNode.fileCount} 个文件`}
      aria-label={`取消暂存目录 ${dirNode.name}`}
      onClick={(e) => {
        e.stopPropagation()
        void runGitMutation(`unstage-dir:${dirNode.path}`, 'git.unstage', { paths: dirNode.filePaths })
      }}
    >
      <span>−</span>
    </button>
  )

  const renderUncommittedDirActions = (dirNode) => (
    <button
      type="button"
      className="uaw-vsc-act-btn"
      disabled={Boolean(gitBusyKey)}
      title={`暂存 ${dirNode.name} 下全部 ${dirNode.fileCount} 个文件`}
      aria-label={`暂存目录 ${dirNode.name}`}
      onClick={(e) => {
        e.stopPropagation()
        void runGitMutation(`stage-dir:${dirNode.path}`, 'git.stage', { paths: dirNode.filePaths })
      }}
    >
      <PlusIcon size={11} />
    </button>
  )

  const renderNarrowInlineDiff = (entry) => {
    if (isWide) return null
    const cache = diffCache[entry.key]
    return (
      <DiffViewer
        variant="inline"
        findTrigger={findTrigger}
        diff={cache?.diff || entry.inlineDiff || ''}
        loading={Boolean(cache?.loading)}
        error={cache?.error || ''}
        truncated={Boolean(cache?.truncated)}
        filePath={entry.fullPath}
        relPath={entry.relPath}
        cwd={entry.cwd}
        onOpenFile={onOpenFile}
        onInsertToComposer={onInsertToComposer}
        onToggleExpandWidth={onToggleExpandWidth}
      />
    )
  }

  // Render helper: Compact Flat List for optional flat toggle
  const renderFlatEntries = (entries, renderActions) =>
    entries.map((entry) => {
      const pill = normalizeStatusPill(entry.statusRaw)
      const isSelected = isWide ? activeCanvasTabKey === entry.key : narrowExpandedKey === entry.key
      return (
        <React.Fragment key={entry.key}>
          <div
            className={'uaw-vsc-tree-row is-file is-flat' + (isSelected ? ' is-selected' : '')}
            style={{ '--uaw-tree-depth': 0 }}
            data-uaw-change-file={entry.relPath}
          >
            <button
              type="button"
              className="uaw-vsc-tree-btn"
              title={entry.relPath || entry.fullPath}
              onClick={() => handleSelectChangeFile(entry)}
            >
              <GitFileBadge fileName={entry.fileName} />
              <span className={'uaw-vsc-file-name is-git-' + pill.tone}>{entry.fileName}</span>
              {entry.dirPath && <span className="uaw-vsc-flat-dir">{entry.dirPath}</span>}
            </button>
            {renderActions && <div className="uaw-vsc-row-acts">{renderActions(entry)}</div>}
            <span className={'uaw-vsc-status-letter is-' + pill.tone} title={pill.label}>
              {pill.letter}
            </span>
          </div>
          {isSelected && renderNarrowInlineDiff(entry)}
        </React.Fragment>
      )
    })

  // Render helper: Worktrees & Local Branches Navigator (VS Code Source Control Repositories)
  const renderWorktreesAndBranches = ({ compact = false } = {}) => (
    <div className={'uaw-vsc-repos' + (compact ? ' is-compact' : '')} data-uaw-git-repos>
      {/* Worktrees Section */}
      <div className="uaw-vsc-sec-head">
        <button
          type="button"
          className="uaw-vsc-sec-toggle"
          aria-expanded={worktreesOpen}
          onClick={() => setWorktreesOpen((v) => !v)}
        >
          <span className="uaw-vsc-tree-chev">
            {worktreesOpen ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
          </span>
          <span>Worktrees</span>
          <span className="uaw-vsc-group-count uaw-tabular">{worktrees.length}</span>
        </button>
        <div className="uaw-vsc-sec-acts">
          {gitInfo?.isGitRepo && targetId === 'local' && onCreateWorktree && (
            <button
              type="button"
              className="uaw-vsc-act-btn is-always"
              data-uaw-create-worktree-btn=""
              title="新建并行 Git Worktree"
              aria-label="新建 Worktree"
              onClick={() => onCreateWorktree(defaultRepoRoot || effectiveCwd)}
            >
              <PlusIcon size={12} />
            </button>
          )}
        </div>
      </div>

      {worktreesOpen && (
        <div className="uaw-vsc-wt-list">
          {worktrees.length === 0 ? (
            <div className="uaw-vsc-empty-hint">暂无 Worktree</div>
          ) : (
            worktrees.map((wt, idx) => {
              const normWt = normalizePathSlashes(wt.path)
              const isSelected = normWt === activeRepoRoot
              const isSessionCurrent = Boolean(wt.isCurrent) || normWt === defaultRepoRoot
              const isPrimary = Boolean(wt.isPrimary) || idx === 0
              const branchLabel = wt.branch || (wt.detached ? 'detached HEAD' : 'bare')
              const wtDirty = typeof wt.dirtyCount === 'number' ? wt.dirtyCount : 0
              const wtAhead = typeof wt.ahead === 'number' ? wt.ahead : 0
              const wtBehind = typeof wt.behind === 'number' ? wt.behind : 0
              const stId = wt.status || 'in-progress'
              const stMeta = WORKTREE_STATUS_META[stId] || WORKTREE_STATUS_META['in-progress']
              const isEditingComment = editingWtPath === wt.path

              const saveComment = async () => {
                const nextText = wtCommentDraft.trim()
                setEditingWtPath('')
                if (onUpdateWorktreeMeta && nextText !== (wt.comment || '')) {
                  await onUpdateWorktreeMeta(wt.path, { comment: nextText })
                }
              }

              return (
                <div
                  key={wt.path}
                  className={
                    'uaw-wt-card uaw-vsc-wt-item' +
                    (isSelected ? ' is-selected' : '') +
                    (isSessionCurrent ? ' is-current' : '') +
                    (isPrimary ? ' is-primary' : '')
                  }
                  data-uaw-worktree-row={wt.path}
                >
                  <div className="uaw-vsc-wt-row">
                    <button
                      type="button"
                      className="uaw-vsc-wt-main"
                      title={`${branchLabel} · ${wt.path}\n点击查看此 Worktree 的暂存与未提交更改`}
                      aria-pressed={isSelected}
                      onClick={() => handleSelectWorktree(wt.path)}
                    >
                      <GitBranchIcon size={12} className="uaw-vsc-wt-ic" />
                      <span className="uaw-vsc-wt-branch">{branchLabel}</span>
                      {wtDirty > 0 && <span className="uaw-vsc-wt-dirty-star">*</span>}
                      {isPrimary && <span className="uaw-vsc-wt-tag">主</span>}
                      {wt.head && <code className="uaw-vsc-wt-sha">{wt.head.slice(0, 7)}</code>}
                      {(wtAhead > 0 || wtBehind > 0) && (
                        <span className="uaw-vsc-wt-sync uaw-tabular">
                          {wtBehind > 0 ? `${wtBehind}↓` : ''}
                          {wtAhead > 0 ? `${wtAhead}↑` : ''}
                        </span>
                      )}
                    </button>

                    <div className="uaw-vsc-wt-acts">
                      {onOpenTerminalInCwd && (
                        <button
                          type="button"
                          className="uaw-vsc-act-btn"
                          title="在终端打开此 Worktree"
                          onClick={(e) => {
                            e.stopPropagation()
                            onOpenTerminalInCwd(wt.path)
                          }}
                        >
                          <TerminalIcon size={11} />
                        </button>
                      )}
                      {onNewSessionInCwd && (
                        <button
                          type="button"
                          className="uaw-vsc-act-btn"
                          title="在此 Worktree 新建 Agent 会话"
                          onClick={(e) => {
                            e.stopPropagation()
                            onNewSessionInCwd(wt.path)
                          }}
                        >
                          <PlusIcon size={11} />
                        </button>
                      )}
                      {!isPrimary && targetId === 'local' && onDeleteWorktree && (
                        <button
                          type="button"
                          className="uaw-vsc-act-btn is-danger"
                          title="安全删除 Worktree"
                          onClick={(e) => {
                            e.stopPropagation()
                            onDeleteWorktree({ ...wt, repoRoot: defaultRepoRoot || effectiveCwd })
                          }}
                        >
                          <TrashIcon size={11} />
                        </button>
                      )}
                    </div>

                    {wtDirty > 0 && (
                      <span
                        className="uaw-vsc-wt-count uaw-tabular"
                        title={`${wtDirty} 项未提交修改`}
                      >
                        {wtDirty}
                      </span>
                    )}
                  </div>

                  {/* Expanded worktree details in narrow Worktrees tab */}
                  {!compact && !isPrimary && targetId === 'local' && onUpdateWorktreeMeta && (
                    <div className="uaw-vsc-wt-extra">
                      <span className="uaw-vsc-wt-path" title={wt.path}>
                        {shortenWorktreePath(wt.path)}
                      </span>
                      <button
                        type="button"
                        className={'uaw-wt-status-pill is-' + stMeta.tone}
                        title="点击切换工作树状态"
                        onClick={() => {
                          const curIdx = WORKTREE_STATUS_ORDER.indexOf(stId)
                          const nextSt = WORKTREE_STATUS_ORDER[(curIdx + 1) % WORKTREE_STATUS_ORDER.length]
                          void onUpdateWorktreeMeta(wt.path, { status: nextSt })
                        }}
                      >
                        <span className="uaw-wt-status-dot" />
                        <span>{stMeta.label}</span>
                      </button>
                      {isEditingComment ? (
                        <input
                          className="uaw-wt-comment-input"
                          autoFocus
                          placeholder="进度备注…"
                          value={wtCommentDraft}
                          onChange={(e) => setWtCommentDraft(e.target.value)}
                          onCompositionStart={wtCommentIme.onCompositionStart}
                          onCompositionUpdate={wtCommentIme.onCompositionUpdate}
                          onCompositionEnd={wtCommentIme.onCompositionEnd}
                          onBlur={() => {
                            wtCommentIme.reset()
                            void saveComment()
                          }}
                          onKeyDown={(e) => {
                            if (wtCommentIme.shouldIgnoreKeyDown(e)) return
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void saveComment()
                            } else if (e.key === 'Escape') {
                              setEditingWtPath('')
                            }
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          className="uaw-vsc-act-btn is-always"
                          title={wt.comment || '添加 Checkpoint 备注'}
                          onClick={() => {
                            setEditingWtPath(wt.path)
                            setWtCommentDraft(wt.comment || '')
                          }}
                        >
                          <EditIcon size={11} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      )}

      {/* Local Branches Section */}
      {branches.length > 0 && (
        <>
          <div className="uaw-vsc-sec-head is-sub">
            <button
              type="button"
              className="uaw-vsc-sec-toggle"
              aria-expanded={branchesOpen}
              onClick={() => setBranchesOpen((v) => !v)}
            >
              <span className="uaw-vsc-tree-chev">
                {branchesOpen ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
              </span>
              <span>本地分支</span>
              <span className="uaw-vsc-group-count uaw-tabular">{branches.length}</span>
            </button>
          </div>
          {branchesOpen && (
            <div className="uaw-vsc-branch-list">
              {branches.map((b) => {
                const linkedWt = worktreeByBranch.get(b.name)
                const isActiveBranch = Boolean(b.current) || activeGitInfo?.branch === b.name
                return (
                  <div
                    key={b.name}
                    className={'uaw-vsc-branch-row' + (isActiveBranch ? ' is-current' : '')}
                  >
                    <button
                      type="button"
                      className="uaw-vsc-wt-main"
                      title={
                        linkedWt
                          ? `分支 ${b.name} 已在 Worktree (${linkedWt.path}) 检出，点击查看该工作树更改`
                          : `分支 ${b.name}${b.upstream ? ` → ${b.upstream}` : ''}`
                      }
                      onClick={() => {
                        if (linkedWt) {
                          handleSelectWorktree(linkedWt.path)
                        }
                      }}
                    >
                      <GitBranchIcon size={11} className="uaw-vsc-wt-ic" />
                      <span className="uaw-vsc-wt-branch">{b.name}</span>
                      {linkedWt && <span className="uaw-vsc-wt-tag">WT</span>}
                      {b.head && <code className="uaw-vsc-wt-sha">{b.head.slice(0, 7)}</code>}
                    </button>
                    <div className="uaw-vsc-wt-acts">
                      {!isActiveBranch && !linkedWt && (
                        <button
                          type="button"
                          className="uaw-vsc-checkout-btn"
                          disabled={Boolean(gitBusyKey)}
                          title={`在当前工作树切换到分支 ${b.name}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            void runGitMutation(
                              `checkout:${b.name}`,
                              'git.checkout',
                              { branch: b.name },
                              `已切换到分支 ${b.name}`,
                            )
                          }}
                        >
                          切换
                        </button>
                      )}
                    </div>
                    {isActiveBranch && <CheckIcon size={11} className="uaw-vsc-branch-check" />}
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )

  // Render helper: Changes Sidebar (Commit Box + Staged Tree + Uncommitted Tree)
  const renderChangesPane = () => (
    <div className="uaw-vsc-changes-wrap" data-uaw-git-changes>
      {/* Changes Header Bar */}
      <div className="uaw-vsc-sec-head is-changes-head">
        <div className="uaw-vsc-changes-title">
          <span>更改</span>
          {activeGitInfo?.branch && (
            <span className="uaw-vsc-active-wt-pill" title={activeRepoRoot}>
              {activeGitInfo.branch}
            </span>
          )}
          {activeGitLoading && <span className="uaw-spin-xs" />}
        </div>
        <div className="uaw-vsc-sec-acts">
          {sessionChanges.length > 0 && !isInspectingOtherWt && (
            <button
              type="button"
              className={'uaw-vsc-mini-pill' + (changeScope === 'session' ? ' is-active' : '')}
              title="切换查看本会话改过的文件 / 工作区 Git 更改"
              onClick={() => setChangeScope((v) => (v === 'session' ? 'working' : 'session'))}
            >
              会话({sessionChanges.length})
            </button>
          )}
          <button
            type="button"
            className="uaw-vsc-act-btn is-always"
            title={changeViewMode === 'tree' ? '切换为平铺列表' : '按文件目录树结构显示'}
            aria-label={changeViewMode === 'tree' ? '切换为平铺列表' : '按目录树显示'}
            onClick={() => setChangeViewMode((v) => (v === 'tree' ? 'flat' : 'tree'))}
          >
            {changeViewMode === 'tree' ? <FlatListIcon size={12} /> : <WorkspaceTreeIcon size={12} />}
          </button>
          <button
            type="button"
            className={'uaw-vsc-act-btn is-always' + (activeGitLoading ? ' is-spinning' : '')}
            disabled={activeGitLoading}
            title="刷新当前 Worktree 状态"
            aria-label="刷新 Git 状态"
            onClick={refreshActiveWorktree}
          >
            <RefreshIcon size={12} />
          </button>
        </div>
      </div>

      {/* Compact VS Code-style Commit Box */}
      {activeGitInfo?.isGitRepo && workingTreeCount > 0 && changeScope !== 'session' && (
        <form className="uaw-vsc-commit-box" onSubmit={handleCommit} data-uaw-git-commit-box>
          <textarea
            className="uaw-vsc-commit-input"
            rows={2}
            placeholder={
              stagedFiles.length > 0
                ? `消息 (⌘Enter 在 "${activeGitInfo.branch || 'HEAD'}" 提交 ${stagedFiles.length} 项)`
                : `消息 (先暂存文件再提交，或点击下方「暂存全部」)`
            }
            value={commitMessage}
            disabled={Boolean(gitBusyKey)}
            onChange={(e) => setCommitMessage(e.target.value)}
            onCompositionStart={commitIme.onCompositionStart}
            onCompositionUpdate={commitIme.onCompositionUpdate}
            onCompositionEnd={commitIme.onCompositionEnd}
            onBlur={commitIme.reset}
            onKeyDown={(e) => {
              if (commitIme.shouldIgnoreKeyDown(e)) return
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && stagedFiles.length > 0 && commitMessage.trim()) {
                e.preventDefault()
                void handleCommit()
              }
            }}
          />
          <div className="uaw-vsc-commit-actions">
            {stagedFiles.length === 0 ? (
              <button
                type="button"
                className="uaw-vsc-commit-btn is-secondary"
                disabled={Boolean(gitBusyKey)}
                onClick={() =>
                  void runGitMutation('stage-all', 'git.stage', { all: true }, '已暂存全部更改')
                }
              >
                <PlusIcon size={12} />
                <span>暂存全部 ({workingTreeCount})</span>
              </button>
            ) : (
              <button
                type="submit"
                className="uaw-vsc-commit-btn is-primary"
                disabled={Boolean(gitBusyKey) || !commitMessage.trim()}
              >
                <CheckIcon size={12} />
                <span>{gitBusyKey === 'commit' ? '提交中…' : `提交 (${stagedFiles.length})`}</span>
              </button>
            )}
          </div>
        </form>
      )}

      {/* Optional compact path filter when many files changed */}
      {totalChangesCount >= 8 && (
        <div className="uaw-vsc-filter-wrap">
          <div className="uaw-files-search-box uaw-vsc-filter-box">
            <SearchIcon size={11} className="uaw-files-search-ic" />
            <input
              type="text"
              className="uaw-files-search-input"
              placeholder="筛选修改路径…"
              aria-label="筛选更改文件"
              value={changeFilter}
              onChange={(e) => setChangeFilter(e.target.value)}
            />
            {changeFilter && (
              <button
                type="button"
                className="uaw-ghost-icon is-sm"
                aria-label="清除筛选"
                onClick={() => setChangeFilter('')}
              >
                <CloseIcon size={11} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Tree / Flat List of Staged & Uncommitted Changes */}
      <div className="uaw-vsc-changes-scroll">
        {otherWtState?.error ? (
          <div className="uaw-vsc-empty-card is-error">{otherWtState.error}</div>
        ) : changeScope === 'session' ? (
          sessionEntries.length === 0 ? (
            <div className="uaw-vsc-empty-card">本会话暂无文件修改记录。</div>
          ) : (
            <CollapsibleScmGroup title="本会话变更" count={sessionEntries.length} accent="session">
              {changeViewMode === 'tree' ? (
                <ChangedFileTreeNodes
                  nodes={sessionTree}
                  collapsedDirs={collapsedDirs}
                  onToggleDir={toggleDirCollapse}
                  selectedKey={isWide ? activeCanvasTabKey : narrowExpandedKey}
                  onSelectFile={handleSelectChangeFile}
                  renderInlineDiff={renderNarrowInlineDiff}
                />
              ) : (
                renderFlatEntries(sessionEntries, null)
              )}
            </CollapsibleScmGroup>
          )
        ) : workingTreeCount === 0 ? (
          <div className="uaw-vsc-empty-card">
            <span className="uaw-git-clean-check">
              <CheckIcon size={15} />
            </span>
            <strong>工作区干净</strong>
            <p>当前 Worktree 没有暂存或未提交的文件更改。</p>
          </div>
        ) : stagedEntries.length === 0 && uncommittedEntries.length === 0 ? (
          <div className="uaw-vsc-empty-card">没有路径匹配「{changeFilter.trim()}」的更改文件。</div>
        ) : (
          <>
            {stagedEntries.length > 0 && (
              <CollapsibleScmGroup
                title="暂存的更改"
                count={stagedEntries.length}
                accent="staged"
                actions={
                  <button
                    type="button"
                    className="uaw-vsc-act-btn"
                    disabled={Boolean(gitBusyKey)}
                    title="取消暂存全部文件"
                    aria-label="取消暂存全部"
                    onClick={() =>
                      void runGitMutation('unstage-all', 'git.unstage', { all: true }, '已取消全部暂存')
                    }
                  >
                    <span>−</span>
                  </button>
                }
              >
                {changeViewMode === 'tree' ? (
                  <ChangedFileTreeNodes
                    nodes={stagedTree}
                    collapsedDirs={collapsedDirs}
                    onToggleDir={toggleDirCollapse}
                    selectedKey={isWide ? activeCanvasTabKey : narrowExpandedKey}
                    onSelectFile={handleSelectChangeFile}
                    renderFileActions={renderStagedFileActions}
                    renderDirActions={renderStagedDirActions}
                    renderInlineDiff={renderNarrowInlineDiff}
                  />
                ) : (
                  renderFlatEntries(stagedEntries, renderStagedFileActions)
                )}
              </CollapsibleScmGroup>
            )}

            {uncommittedEntries.length > 0 && (
              <CollapsibleScmGroup
                title="更改"
                count={uncommittedEntries.length}
                actions={
                  <button
                    type="button"
                    className="uaw-vsc-act-btn"
                    disabled={Boolean(gitBusyKey)}
                    title="暂存全部未提交文件"
                    aria-label="暂存全部更改"
                    onClick={() =>
                      void runGitMutation(
                        'stage-uncommitted',
                        'git.stage',
                        { paths: uncommittedEntries.map((f) => f.path) },
                        `已暂存 ${uncommittedEntries.length} 个文件`,
                      )
                    }
                  >
                    <PlusIcon size={11} />
                  </button>
                }
              >
                {changeViewMode === 'tree' ? (
                  <ChangedFileTreeNodes
                    nodes={uncommittedTree}
                    collapsedDirs={collapsedDirs}
                    onToggleDir={toggleDirCollapse}
                    selectedKey={isWide ? activeCanvasTabKey : narrowExpandedKey}
                    onSelectFile={handleSelectChangeFile}
                    renderFileActions={renderUncommittedFileActions}
                    renderDirActions={renderUncommittedDirActions}
                    renderInlineDiff={renderNarrowInlineDiff}
                  />
                ) : (
                  renderFlatEntries(uncommittedEntries, renderUncommittedFileActions)
                )}
              </CollapsibleScmGroup>
            )}
          </>
        )}
      </div>
    </div>
  )

  // Render helper: Full-width VS Code Git Graph (with commit detail + changed-files tree)
  const renderGitGraphView = () => (
    <div className={'uaw-gg-wrap' + (isWide ? ' is-canvas' : '')} data-uaw-git-graph>
      {!activeGitInfo?.isGitRepo ? (
        <div className="uaw-git-empty-card">
          <GitBranchIcon size={18} />
          <strong>当前目录不是 Git 仓库</strong>
        </div>
      ) : graphLayout.rows.length === 0 ? (
        <div className="uaw-git-empty-card">
          <GitBranchIcon size={18} />
          <strong>暂无提交记录</strong>
          <p>仓库尚无历史提交，或等待 Git 信息刷新。</p>
        </div>
      ) : (
        <div className="uaw-gg-list" role="list" aria-label="Git 提交图">
          {graphLayout.rows.map((row) => {
            const c = row.commit
            const isSelected = selectedCommitHash === row.hash
            const detailState = commitDetails[row.hash]
            const detail = detailState?.data
            const perFilePatches = detail?.diff ? splitUnifiedPatchByFile(detail.diff) : null
            const commitFileEntries = detail
              ? (detail.files || []).map((f) => {
                  const disp = formatDisplayPath(f.path, activeRepoRoot, activeRepoRoot)
                  return {
                    key: `${activeRepoRoot}::commit::${detail.hash}::${f.path}`,
                    path: f.path,
                    relPath: disp.relPath || f.path,
                    fileName: disp.fileName || f.path,
                    dirPath: disp.dirPath,
                    fullPath: resolveRepoFilePath(f.path, activeRepoRoot),
                    statusRaw: f.status || 'M',
                    additions: f.additions || 0,
                    deletions: f.deletions || 0,
                    rawFile: f,
                  }
                })
              : []
            const commitFileTree = detail ? buildChangedFilesTree(commitFileEntries, { compactFolders: true }) : []

            const hasRefs = row.badges.length > 0
            const rowHeight = hasRefs ? ROW_HEIGHT_REFS : ROW_HEIGHT
            const nodeY = hasRefs ? ROW_MID_Y_REFS : ROW_MID_Y

            return (
              <div
                key={row.hash}
                role="listitem"
                className={'uaw-gg-item' + (isSelected ? ' is-selected' : '')}
              >
                <button
                  type="button"
                  className={'uaw-gg-row' + (hasRefs ? ' has-refs' : '') + (isSelected ? ' is-selected' : '')}
                  aria-expanded={isSelected}
                  onClick={() => void toggleCommitSelect(row.hash)}
                >
                  <CommitRailSvg row={row} svgWidth={svgWidth} rowHeight={rowHeight} nodeY={nodeY} />
                  <div className="uaw-gg-info">
                    {hasRefs && (
                      <div className="uaw-gg-refs-line">
                        {row.badges.map((b, i) => (
                          <span
                            key={`${b.kind}-${b.label}-${i}`}
                            className={'uaw-gg-ref is-' + b.kind + (row.badges.length === 1 ? ' is-solo' : '')}
                            style={
                              b.kind === 'head-branch' || b.kind === 'branch' || b.kind === 'head'
                                ? { '--uaw-lane-color': row.color }
                                : undefined
                            }
                            title={b.title || b.label}
                          >
                            {b.displayText || b.label}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="uaw-gg-top">
                      <span className="uaw-gg-subject" title={c.subject}>
                        {c.subject || '(无提交说明)'}
                      </span>
                    </div>
                    <div className="uaw-gg-meta">
                      <code className="uaw-gg-hash">{c.shortHash || row.hash.slice(0, 7)}</code>
                      {c.author && <span className="uaw-gg-author">{c.author}</span>}
                      <span className="uaw-gg-time">{c.relativeDate || formatRelativeTime(c.date) || ''}</span>
                    </div>
                  </div>
                </button>

                {isSelected && (
                  <div
                    className={'uaw-gg-detail' + (isWide ? ' is-split-detail' : '')}
                    style={{ '--uaw-lane-color': row.color }}
                    data-uaw-commit-detail
                  >
                    {detailState?.loading ? (
                      <div className="uaw-git-diff-state">
                        <span className="uaw-spin-xs" />
                        <span>正在读取提交详情与改动文件…</span>
                      </div>
                    ) : detailState?.error ? (
                      <div className="uaw-git-diff-state is-error">{detailState.error}</div>
                    ) : detail ? (
                      <>
                        <div className="uaw-gg-detail-grid">
                          <div className="uaw-gg-detail-head">
                            <div className="uaw-gg-detail-subject">{detail.subject || c.subject}</div>
                            {detail.body && <pre className="uaw-gg-detail-body">{detail.body}</pre>}
                            <div className="uaw-gg-detail-meta">
                              <button
                                type="button"
                                className="uaw-gg-hash-copy"
                                title="点击复制完整 Hash"
                                onClick={() => copyCommitHash(detail.hash || row.hash)}
                              >
                                <code>{detail.shortHash || row.hash.slice(0, 7)}</code>
                                {copiedHash === (detail.hash || row.hash) ? (
                                  <CheckIcon size={11} />
                                ) : (
                                  <CopyIcon size={11} />
                                )}
                              </button>
                              {detail.author && <span>{detail.author}</span>}
                              {detail.date && (
                                <span className="uaw-tabular">{detail.date.slice(0, 16).replace('T', ' ')}</span>
                              )}
                            </div>
                          </div>

                          <div className="uaw-gg-detail-files-col">
                            <div className="uaw-gg-detail-files-head">
                              <span>
                                <FileDiffIcon size={12} /> 变更文件 ({(detail.files || []).length})
                              </span>
                              {detail.diff && (
                                <button
                                  type="button"
                                  className="uaw-tiny-btn"
                                  onClick={() => setShowFullCommitPatch((v) => !v)}
                                >
                                  {showFullCommitPatch ? '收起完整 Patch' : '完整 Patch'}
                                </button>
                              )}
                            </div>
                            {commitFileTree.length > 0 && (
                              <div className="uaw-gg-detail-tree">
                                <ChangedFileTreeNodes
                                  nodes={commitFileTree}
                                  collapsedDirs={collapsedDirs}
                                  onToggleDir={toggleDirCollapse}
                                  selectedKey={isWide ? activeCanvasTabKey : expandedCommitFile}
                                  onSelectFile={(item) =>
                                    handleOpenCommitFileInCanvas(
                                      detail,
                                      item.rawFile,
                                      perFilePatches?.get(item.path) || '',
                                    )
                                  }
                                  renderInlineDiff={(item) =>
                                    !isWide ? (
                                      <DiffViewer
                                        variant="inline"
                                        diff={perFilePatches?.get(item.path) || detail.diff || ''}
                                        truncated={Boolean(detail.truncated)}
                                        filePath={item.fullPath}
                                        relPath={item.relPath}
                                        cwd={activeRepoRoot}
                                        onOpenFile={onOpenFile}
                                        onToggleExpandWidth={onToggleExpandWidth}
                                      />
                                    ) : null
                                  }
                                />
                              </div>
                            )}
                          </div>
                        </div>

                        {showFullCommitPatch && detail.diff && (
                          <DiffViewer variant="inline" diff={detail.diff} truncated={Boolean(detail.truncated)} />
                        )}
                      </>
                    ) : null}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )

  return (
    <div
      className={
        'uaw-git-panel' +
        (isWide ? ' is-split' : '') +
        (resizingSplit ? ' is-resizing-split' : '')
      }
      data-uaw-git-panel
      data-uaw-git-layout={isWide ? 'split' : 'stacked'}
    >
      {/* Toast Notice */}
      {gitActionNotice && (
        <div className={'uaw-git-action-toast is-' + gitActionNotice.tone} role="status">
          <span>{gitActionNotice.text}</span>
          <button type="button" className="uaw-ghost-icon is-sm" onClick={() => setGitActionNotice(null)}>
            <CloseIcon size={11} />
          </button>
        </div>
      )}

      {isWide ? (
        /* ==================== WIDE VS CODE HORIZONTAL SPLIT LAYOUT ==================== */
        <div className="uaw-git-split-shell">
          {/* Left Source Control Sidebar: Worktrees/Branches + Compact Changed-File Tree */}
          <aside className="uaw-git-left-rail" style={{ width: `${sidebarWidth}px` }}>
            {renderWorktreesAndBranches({ compact: true })}
            <div className="uaw-vsc-rail-divider" />
            {renderChangesPane()}
          </aside>

          {/* Resizable Internal Splitter */}
          <div
            className={'uaw-split-resizer' + (resizingSplit ? ' is-active' : '')}
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调整 Git 侧边栏与主画幅宽度"
            title="拖拽调整侧边栏宽度（双击恢复默认）"
            onPointerDown={startSplitResize}
            onDoubleClick={() => {
              setSidebarWidth(DEFAULT_GIT_SIDEBAR_WIDTH)
              try { localStorage.setItem(GIT_SIDEBAR_WIDTH_KEY, String(DEFAULT_GIT_SIDEBAR_WIDTH)) } catch {}
            }}
          />

          {/* Right Main Canvas: Editor Tab Bar + Diff Viewer / Git Graph */}
          <section className="uaw-git-main-canvas" data-uaw-git-canvas>
            <div className="uaw-editor-tabs" role="tablist" aria-label="Git 主画幅标签">
              <button
                type="button"
                role="tab"
                data-uaw-git-subtab="graph"
                aria-selected={activeCanvasTabKey === 'graph'}
                className={'uaw-editor-tab is-pinned' + (activeCanvasTabKey === 'graph' ? ' is-active' : '')}
                onClick={() => {
                  setSubTab('graph')
                  setActiveCanvasTabKey('graph')
                }}
              >
                <GitCommitIcon size={12} />
                <span>Git Graph</span>
                {commits.length > 0 && <span className="uaw-editor-tab-count uaw-tabular">{commits.length}</span>}
              </button>

              {openCanvasTabs.map((t) => {
                const isActive = activeCanvasTabKey === t.key
                const pill = normalizeStatusPill(t.statusRaw)
                return (
                  <div
                    key={t.key}
                    role="tab"
                    aria-selected={isActive}
                    className={'uaw-editor-tab' + (isActive ? ' is-active' : '')}
                    title={`${t.relPath}${t.scopeLabel ? ` (${t.scopeLabel})` : ''}`}
                    onClick={() => {
                      setSubTab('changes')
                      setActiveCanvasTabKey(t.key)
                    }}
                  >
                    <GitFileBadge fileName={t.fileName} />
                    <span className={'uaw-editor-tab-name is-git-' + pill.tone}>{t.fileName}</span>
                    {t.staged && <span className="uaw-editor-tab-staged">暂存</span>}
                    <span className={'uaw-vsc-status-letter is-tab is-' + pill.tone}>{pill.letter}</span>
                    <button
                      type="button"
                      className="uaw-editor-tab-close"
                      aria-label={`关闭 ${t.fileName}`}
                      onClick={(e) => handleCloseCanvasTab(t.key, e)}
                    >
                      <CloseIcon size={10} />
                    </button>
                  </div>
                )
              })}
            </div>

            <div className="uaw-git-canvas-body">
              {activeCanvasTabKey === 'graph' ? (
                renderGitGraphView()
              ) : activeCanvasTab ? (
                <DiffViewer
                  variant="canvas"
                  findTrigger={findTrigger}
                  diff={diffCache[activeCanvasTab.key]?.diff || activeCanvasTab.inlineDiff || ''}
                  loading={Boolean(diffCache[activeCanvasTab.key]?.loading)}
                  error={diffCache[activeCanvasTab.key]?.error || ''}
                  truncated={Boolean(diffCache[activeCanvasTab.key]?.truncated)}
                  filePath={activeCanvasTab.fullPath}
                  relPath={activeCanvasTab.relPath}
                  cwd={activeCanvasTab.cwd}
                  scopeLabel={activeCanvasTab.scopeLabel}
                  statusRaw={activeCanvasTab.statusRaw}
                  additions={diffCache[activeCanvasTab.key]?.additions ?? activeCanvasTab.additions ?? 0}
                  deletions={diffCache[activeCanvasTab.key]?.deletions ?? activeCanvasTab.deletions ?? 0}
                  onOpenFile={onOpenFile}
                  onInsertToComposer={onInsertToComposer}
                  headerActions={
                    activeCanvasTab.scope === 'staged' ? (
                      <button
                        type="button"
                        className="uaw-tiny-btn"
                        disabled={Boolean(gitBusyKey)}
                        onClick={() =>
                          void runGitMutation(
                            `unstage:${activeCanvasTab.path}`,
                            'git.unstage',
                            { paths: [activeCanvasTab.path] },
                            `已取消暂存 ${activeCanvasTab.fileName}`,
                          )
                        }
                      >
                        <span>取消暂存</span>
                      </button>
                    ) : activeCanvasTab.scope === 'unstaged' || activeCanvasTab.scope === 'untracked' ? (
                      <button
                        type="button"
                        className="uaw-tiny-btn is-accent"
                        disabled={Boolean(gitBusyKey)}
                        onClick={() =>
                          void runGitMutation(
                            `stage:${activeCanvasTab.path}`,
                            'git.stage',
                            { paths: [activeCanvasTab.path] },
                            `已暂存 ${activeCanvasTab.fileName}`,
                          )
                        }
                      >
                        <PlusIcon size={11} />
                        <span>暂存</span>
                      </button>
                    ) : null
                  }
                />
              ) : (
                <div className="uaw-git-canvas-empty">
                  <FileDiffIcon size={24} />
                  <strong>选择左侧修改的文件查看更改</strong>
                  <p>
                    点击左侧任意 Worktree 查看其暂存和未提交的文件结构，点击文件即可在此主画幅以单栏或并排方式审阅代码差异。
                  </p>
                </div>
              )}
            </div>
          </section>
        </div>
      ) : (
        /* ==================== NARROW COMPACT DRAWER LAYOUT ==================== */
        <>
          <div className="uaw-git-status-strip">
            <div className="uaw-git-status-left">
              {activeGitInfo?.isGitRepo ? (
                <>
                  <button
                    type="button"
                    className="uaw-git-branch-chip is-interactive"
                    title={`当前检视: ${activeGitInfo.branch || 'detached'} (${activeRepoRoot})`}
                    onClick={() => setSubTab('worktrees')}
                  >
                    <GitBranchIcon size={12} />
                    <span>{activeGitInfo.branch || 'detached'}</span>
                  </button>
                  {(ahead > 0 || behind > 0) && (
                    <span className="uaw-git-sync-chip uaw-tabular">
                      ↑{ahead} ↓{behind}
                    </span>
                  )}
                  <span className={'uaw-git-state-pill' + (workingTreeCount > 0 ? ' is-dirty' : ' is-clean')}>
                    <span className={'uaw-dot ' + (workingTreeCount > 0 ? 'is-auth_required' : 'is-ready')} />
                    <span>{workingTreeCount > 0 ? `${workingTreeCount} 更改` : '干净'}</span>
                  </span>
                </>
              ) : (
                <span className="uaw-git-nonrepo" title={effectiveCwd}>
                  非 Git 仓库
                </span>
              )}
            </div>
            <div className="uaw-git-status-right">
              {onToggleExpandWidth && (
                <button
                  type="button"
                  className="uaw-tiny-btn"
                  title="展开宽屏左右分栏（左侧 Worktrees + 文件树，右侧主画幅看 Diff）"
                  onClick={onToggleExpandWidth}
                >
                  <ColumnsIcon size={11} />
                  <span>分栏</span>
                </button>
              )}
              <button
                type="button"
                className={'uaw-ghost-icon is-sm' + (gitLoading ? ' is-spinning' : '')}
                disabled={gitLoading}
                title="刷新 Git 状态"
                aria-label="刷新 Git 状态"
                onClick={refreshActiveWorktree}
              >
                <RefreshIcon size={13} />
              </button>
            </div>
          </div>

          <div className="uaw-git-subtabs" role="tablist" aria-label="Git 视图切换">
            {[
              ['changes', '更改', totalChangesCount],
              ['graph', '提交图', commits.length],
              ['worktrees', 'Worktrees', worktrees.length],
            ].map(([id, label, count]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subTab === id}
                data-uaw-git-subtab={id}
                className={'uaw-git-subtab' + (subTab === id ? ' is-active' : '')}
                onClick={() => setSubTab(id)}
              >
                <span>{label}</span>
                {count > 0 && <span className="uaw-git-subtab-badge uaw-tabular">{count}</span>}
              </button>
            ))}
          </div>

          <div className="uaw-git-body is-narrow-vsc">
            {subTab === 'changes' && renderChangesPane()}
            {subTab === 'graph' && renderGitGraphView()}
            {subTab === 'worktrees' && renderWorktreesAndBranches({ compact: false })}
          </div>
        </>
      )}
    </div>
  )
}
