/**
 * High-Craft Git & VS Code Git Graph Panel for Unified Agent Workspace Right Inspector.
 *
 * Sub-views:
 * 1. `changes`   — Combines Working Tree changes (Staged / Unstaged / Untracked) AND
 *                  Current Session file changes (`session.turns` `file_change` items),
 *                  with clean relative filename-first display, tabular +add/-del stats,
 *                  inline syntax-colored unified diff drawers, and 1-click file preview.
 * 2. `graph`     — Deterministic multi-lane SVG Git Graph with cubic Bézier branch/merge
 *                  connectors, HEAD/branch/tag badges, and expandable Commit Detail Drawer
 *                  (metadata, changed files, per-file inline diffs via `git.commitDetail`).
 * 3. `worktrees` — Clean single-line horizontal Worktree rows (`.uaw-wt-row`) with
 *                  non-wrapping "在此新建" action button and ellipsized path tooltips.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { formatRelativeTime, uawRpc } from './uaw-api.mjs'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  EditIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  GitBranchIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
} from './uaw-icons.jsx'
import { WORKTREE_STATUS_META, WORKTREE_STATUS_ORDER } from './uaw-worktree-modals.jsx'

export const LANE_COLORS = ['#5b8def', '#3fb950', '#a371f7', '#f0883e', '#e85d75', '#2dd4bf']

const ROW_HEIGHT = 46
const ROW_HEIGHT_REFS = 66
const ROW_MID_Y = 23
const ROW_MID_Y_REFS = 36
const LANE_STEP = 14
const LANE_PAD_X = 11

function laneX(col) {
  return LANE_PAD_X + col * LANE_STEP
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
  if (s === '??' || s === '?' || s === 'UNTRACKED') {
    return { letter: '?', tone: 'untracked', label: '未跟踪' }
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

  // Deduplicate redundant remote tracking refs when the exact local branch is on the same commit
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

  // Fit badges cleanly within narrow (300–380px) inspector widths without crushing labels
  const visible = []
  const hidden = []
  for (const b of annotated) {
    if (visible.length === 0) {
      visible.push(b)
    } else if (visible.length === 1 && visible[0].displayText.length <= 16) {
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
 * Returns `{ rows, maxCols }` where each row carries its exact incoming, pass-through,
 * and outgoing SVG geometry + lane color.
 */
export function computeGitGraphLayout(commits = [], localBranchSet = null) {
  const activeLanes = [] // array of (hash | null)
  const laneColors = [] // color index per column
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

    // Snapshot active lanes entering the top of this row
    const incomingSnapshot = activeLanes.map((h, col) =>
      h ? { col, hash: h, color: laneColors[col] ?? 0 } : null,
    )

    // Find all lanes pointing to this commit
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

    // Build incoming segments into commit node & pass-through vertical segments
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

    // Wire outgoing parent edges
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

    // Trim trailing free slots so subsequent branches stay compact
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

/**
 * Split a multi-file `git show --patch` string into per-file diff snippets.
 */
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

/**
 * Parse unified diff text into renderable lines with old/new line numbers.
 */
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
      // Avoid trailing phantom blank line after final newline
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

function UnifiedDiffDrawer({ diff = '', loading = false, error = '', truncated = false, onOpenFile, filePath = '' }) {
  const [copied, setCopied] = useState(false)
  const lines = useMemo(() => parseDiffLines(diff), [diff])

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

  return (
    <div className="uaw-git-diff-drawer">
      <div className="uaw-git-diff-bar">
        <span className="uaw-git-diff-label">Unified Diff</span>
        <div className="uaw-git-diff-bar-acts">
          {diff && (
            <button type="button" className="uaw-tiny-btn" onClick={handleCopy}>
              {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          )}
          {onOpenFile && filePath && (
            <button type="button" className="uaw-tiny-btn" onClick={() => onOpenFile({ filePath })}>
              <ExternalLinkIcon size={11} />
              <span>打开文件</span>
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="uaw-git-diff-state">
          <span className="uaw-spin-xs" />
          <span>加载 Diff 中…</span>
        </div>
      ) : error ? (
        <div className="uaw-git-diff-state is-error">{error}</div>
      ) : lines.length === 0 ? (
        <div className="uaw-git-diff-state">无文本内容差异（可能为二进制文件或仅权限变更）。</div>
      ) : (
        <>
          {truncated && <div className="uaw-git-diff-trunc">Diff 较大，已自动截断显示前部内容。</div>}
          <div className="uaw-git-diff-scroll" role="region" aria-label="代码差异">
            {lines.map((ln, idx) =>
              ln.kind === 'hunk' ? (
                <div key={idx} className="uaw-git-diff-line is-hunk">
                  <span className="uaw-git-diff-gutter" />
                  <span className="uaw-git-diff-code">{ln.text}</span>
                </div>
              ) : (
                <div key={idx} className={'uaw-git-diff-line is-' + ln.kind}>
                  <span className="uaw-git-diff-ln">{ln.oldNo}</span>
                  <span className="uaw-git-diff-ln">{ln.newNo}</span>
                  <span className="uaw-git-diff-sign">{ln.sign}</span>
                  <span className="uaw-git-diff-code">{ln.text || ' '}</span>
                </div>
              ),
            )}
          </div>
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
      {/* Pass-through background lanes */}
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

      {/* Incoming edges from top into commit node */}
      {row.incomingEdges.map((edge, idx) =>
        renderCurve(laneX(edge.fromCol), 0, cx, cy, edge.color, `in-${idx}`),
      )}

      {/* Outgoing edges from commit node down to parents */}
      {row.outgoingEdges.map((edge, idx) =>
        renderCurve(cx, cy, laneX(edge.toCol), rowHeight, edge.color, `out-${idx}`),
      )}

      {/* HEAD outer halo ring */}
      {row.isHead && (
        <circle cx={cx} cy={cy} r={6.4} fill="none" stroke={row.color} strokeWidth={1.5} opacity={0.42} />
      )}

      {/* Commit Node */}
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

function ChangeSection({
  title,
  count,
  totalAdd = 0,
  totalDel = 0,
  defaultOpen = true,
  accent = '',
  children,
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="uaw-git-section">
      <button
        type="button"
        className="uaw-git-sec-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="uaw-git-sec-chev">
          {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
        </span>
        <span className={'uaw-git-sec-title' + (accent ? ` is-${accent}` : '')}>{title}</span>
        <span className="uaw-git-sec-count">{count}</span>
        {(totalAdd > 0 || totalDel > 0) && (
          <span className="uaw-git-sec-stats">
            {totalAdd > 0 && <span className="uaw-stat-add">+{totalAdd}</span>}
            {totalDel > 0 && <span className="uaw-stat-del">-{totalDel}</span>}
          </span>
        )}
      </button>
      {open && <div className="uaw-git-sec-body">{children}</div>}
    </section>
  )
}

function resolveRepoFilePath(filePath = '', repoRoot = '') {
  const fp = String(filePath || '').trim()
  if (!fp) return ''
  if (fp.startsWith('/') || fp.startsWith('file://') || !repoRoot) return fp
  return `${String(repoRoot).replace(/\/+$/, '')}/${fp}`
}

function ChangeFileRow({
  fileName,
  dirPath,
  fullPath,
  statusRaw,
  additions = 0,
  deletions = 0,
  expanded = false,
  onToggle,
  onOpenFile,
  children,
}) {
  const pill = normalizeStatusPill(statusRaw)
  return (
    <div className={'uaw-git-file-wrap' + (expanded ? ' is-expanded' : '')}>
      <div className="uaw-git-file-row">
        <button
          type="button"
          className="uaw-git-file-main"
          title={fullPath}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <span className={'uaw-git-status-pill is-' + pill.tone} title={pill.label}>
            {pill.letter}
          </span>
          <span className="uaw-git-file-copy">
            <span className="uaw-git-fname">{fileName}</span>
            {dirPath && <span className="uaw-git-fdir">{dirPath}</span>}
          </span>
          {(additions > 0 || deletions > 0) && (
            <span className="uaw-git-file-stats uaw-tabular">
              {additions > 0 && <span className="uaw-stat-add">+{additions}</span>}
              {deletions > 0 && <span className="uaw-stat-del">-{deletions}</span>}
            </span>
          )}
        </button>
        {onOpenFile && (
          <button
            type="button"
            className="uaw-ghost-icon is-sm uaw-git-open-btn"
            title="在文件视图中打开预览"
            aria-label={`打开文件 ${fileName}`}
            onClick={(e) => {
              e.stopPropagation()
              onOpenFile({ filePath: fullPath })
            }}
          >
            <ExternalLinkIcon size={12} />
          </button>
        )}
      </div>
      {expanded && children}
    </div>
  )
}

export function UawGitPanel({
  gitInfo = null,
  gitLoading = false,
  session = null,
  cwd = '',
  targetId = 'local',
  onRefreshGit,
  onOpenFile,
  onNewSessionInCwd,
  onCreateWorktree,
  onDeleteWorktree,
  onUpdateWorktreeMeta,
}) {
  const [subTab, setSubTab] = useState('changes') // 'changes' | 'graph' | 'worktrees'
  const [expandedFileKey, setExpandedFileKey] = useState('')
  const [diffCache, setDiffCache] = useState({}) // key -> { loading, diff, truncated, error }
  const [editingWtPath, setEditingWtPath] = useState('')
  const [wtCommentDraft, setWtCommentDraft] = useState('')

  const [selectedCommitHash, setSelectedCommitHash] = useState('')
  const [commitDetails, setCommitDetails] = useState({}) // hash -> { loading, data, error }
  const [expandedCommitFile, setExpandedCommitFile] = useState('')
  const [showFullCommitPatch, setShowFullCommitPatch] = useState(false)
  const [copiedHash, setCopiedHash] = useState('')

  const effectiveCwd = cwd || session?.cwd || gitInfo?.cwd || ''
  const repoRoot = gitInfo?.repoRoot || effectiveCwd

  // Reset diff/commit caches when repository root changes
  useEffect(() => {
    setExpandedFileKey('')
    setDiffCache({})
    setSelectedCommitHash('')
    setCommitDetails({})
    setExpandedCommitFile('')
    setShowFullCommitPatch(false)
  }, [repoRoot, targetId])

  const sessionChanges = useMemo(
    () => extractSessionFileChanges(session, repoRoot, effectiveCwd),
    [session, repoRoot, effectiveCwd],
  )

  // Structured working tree groups (gracefully fall back to legacy `dirtyFiles` if needed)
  const { stagedFiles, unstagedFiles, untrackedFiles } = useMemo(() => {
    const hasSplit =
      Array.isArray(gitInfo?.stagedFiles) ||
      Array.isArray(gitInfo?.unstagedFiles) ||
      Array.isArray(gitInfo?.untrackedFiles)

    if (hasSplit) {
      return {
        stagedFiles: gitInfo.stagedFiles || [],
        unstagedFiles: gitInfo.unstagedFiles || [],
        untrackedFiles: gitInfo.untrackedFiles || [],
      }
    }
    const staged = []
    const unstaged = []
    const untracked = []
    for (const f of gitInfo?.dirtyFiles || []) {
      const st = String(f.status || '').trim()
      if (st === '??' || st === '?') untracked.push({ ...f, status: 'untracked' })
      else if (st === 'A') staged.push(f)
      else unstaged.push(f)
    }
    return { stagedFiles: staged, unstagedFiles: unstaged, untrackedFiles: untracked }
  }, [gitInfo])

  const workingTreeCount = stagedFiles.length + unstagedFiles.length + untrackedFiles.length
  const totalChangesCount = useMemo(() => {
    const unique = new Set()
    for (const f of stagedFiles) unique.add(f.path)
    for (const f of unstagedFiles) unique.add(f.path)
    for (const f of untrackedFiles) unique.add(f.path)
    for (const ch of sessionChanges) unique.add(ch.relPath || ch.path)
    return unique.size
  }, [stagedFiles, unstagedFiles, untrackedFiles, sessionChanges])

  const commits = useMemo(() => (Array.isArray(gitInfo?.commits) ? gitInfo.commits : []), [gitInfo?.commits])
  const localBranchSet = useMemo(
    () => new Set((gitInfo?.branches || []).map((b) => b?.name).filter(Boolean)),
    [gitInfo?.branches],
  )
  const graphLayout = useMemo(() => computeGitGraphLayout(commits, localBranchSet), [commits, localBranchSet])
  const worktrees = useMemo(() => (Array.isArray(gitInfo?.worktrees) ? gitInfo.worktrees : []), [gitInfo?.worktrees])

  const toggleWorkingFileDiff = useCallback(
    async (key, filePath, staged = false, inlineDiff = '') => {
      if (expandedFileKey === key) {
        setExpandedFileKey('')
        return
      }
      setExpandedFileKey(key)
      if (inlineDiff) {
        setDiffCache((prev) => ({
          ...prev,
          [key]: { loading: false, diff: inlineDiff, truncated: false, error: '' },
        }))
        return
      }
      if (diffCache[key] && !diffCache[key].error) return
      if (!effectiveCwd || !gitInfo?.isGitRepo) {
        setDiffCache((prev) => ({
          ...prev,
          [key]: { loading: false, diff: '', truncated: false, error: '' },
        }))
        return
      }
      setDiffCache((prev) => ({ ...prev, [key]: { loading: true, diff: '', truncated: false, error: '' } }))
      try {
        const res = await uawRpc('git.fileDiff', {
          cwd: repoRoot || effectiveCwd,
          filePath,
          staged,
          targetId,
        })
        setDiffCache((prev) => ({
          ...prev,
          [key]: {
            loading: false,
            diff: res?.diff || '',
            truncated: Boolean(res?.truncated),
            error: '',
          },
        }))
      } catch (err) {
        setDiffCache((prev) => ({
          ...prev,
          [key]: { loading: false, diff: '', truncated: false, error: err?.message || '无法加载文件 Diff' },
        }))
      }
    },
    [expandedFileKey, diffCache, repoRoot, effectiveCwd, gitInfo?.isGitRepo, targetId],
  )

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
      if (!effectiveCwd) return
      setCommitDetails((prev) => ({ ...prev, [hash]: { loading: true, data: null, error: '' } }))
      try {
        const detail = await uawRpc('git.commitDetail', {
          cwd: repoRoot || effectiveCwd,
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
    [selectedCommitHash, commitDetails, repoRoot, effectiveCwd, targetId],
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

  const ahead = typeof gitInfo?.ahead === 'number' ? gitInfo.ahead : 0
  const behind = typeof gitInfo?.behind === 'number' ? gitInfo.behind : 0
  const svgWidth = Math.max(26, graphLayout.maxCols * LANE_STEP + LANE_PAD_X * 2 - 4)

  if (!effectiveCwd && sessionChanges.length === 0) {
    return (
      <div className="uaw-git-empty-panel">
        <GitBranchIcon size={22} className="uaw-git-empty-ic" />
        <strong>未绑定本地工作目录</strong>
        <p>选择一个本地项目目录或 Git 仓库后，即可在此查看更改、提交图与 Worktrees。</p>
      </div>
    )
  }

  return (
    <div className="uaw-git-panel" data-uaw-git-panel>
      {/* Compact Repo Status Strip */}
      <div className="uaw-git-status-strip">
        <div className="uaw-git-status-left">
          {gitInfo?.isGitRepo ? (
            <>
              <span className="uaw-git-branch-chip" title={gitInfo.upstream ? `${gitInfo.branch} → ${gitInfo.upstream}` : gitInfo.branch || 'detached'}>
                <GitBranchIcon size={12} />
                <span>{gitInfo.branch || 'detached'}</span>
              </span>
              {(ahead > 0 || behind > 0) && (
                <span
                  className="uaw-git-sync-chip uaw-tabular"
                  title={`领先上游 ${ahead} 个提交，落后 ${behind} 个提交`}
                >
                  ↑{ahead} ↓{behind}
                </span>
              )}
              <span
                className={'uaw-git-state-pill' + (workingTreeCount > 0 ? ' is-dirty' : ' is-clean')}
                title={workingTreeCount > 0 ? `${workingTreeCount} 项未提交更改` : '工作区干净'}
              >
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

        {onRefreshGit && (
          <button
            type="button"
            className={'uaw-ghost-icon is-sm' + (gitLoading ? ' is-spinning' : '')}
            title="刷新 Git 状态与提交图"
            aria-label="刷新 Git 状态"
            onClick={() => onRefreshGit()}
          >
            <RefreshIcon size={13} />
          </button>
        )}
      </div>

      {/* Sub-view Segmented Bar */}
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

      {/* Sub-view Body */}
      <div className="uaw-git-body">
        {/* SUB-VIEW 1: CHANGES (Session + Working Tree) */}
        {subTab === 'changes' && (
          <div className="uaw-git-changes-stack">
            {totalChangesCount === 0 ? (
              <div className="uaw-git-empty-card">
                <span className="uaw-git-clean-check">
                  <CheckIcon size={16} />
                </span>
                <strong>工作区干净</strong>
                <p>当前没有未提交的工作区更改或会话代码修改。</p>
              </div>
            ) : (
              <>
                {/* Session File Changes (User Feedback #7) */}
                {sessionChanges.length > 0 && (
                  <ChangeSection
                    title="本会话变更"
                    count={sessionChanges.length}
                    totalAdd={sessionChanges.reduce((acc, c) => acc + (c.additions || 0), 0)}
                    totalDel={sessionChanges.reduce((acc, c) => acc + (c.deletions || 0), 0)}
                    accent="session"
                  >
                    {sessionChanges.map((ch) => {
                      const key = `session:${ch.key}`
                      const isExpanded = expandedFileKey === key
                      const cache = diffCache[key]
                      return (
                        <ChangeFileRow
                          key={key}
                          fileName={ch.fileName}
                          dirPath={ch.dirPath}
                          fullPath={ch.path}
                          statusRaw={ch.kind}
                          additions={ch.additions}
                          deletions={ch.deletions}
                          expanded={isExpanded}
                          onToggle={() => void toggleWorkingFileDiff(key, ch.relPath || ch.path, false, ch.diff)}
                          onOpenFile={onOpenFile}
                        >
                          <UnifiedDiffDrawer
                            diff={cache?.diff || ch.diff || ''}
                            loading={Boolean(cache?.loading)}
                            error={cache?.error || ''}
                            truncated={Boolean(cache?.truncated)}
                            filePath={ch.path}
                            onOpenFile={onOpenFile}
                          />
                        </ChangeFileRow>
                      )
                    })}
                  </ChangeSection>
                )}

                {/* Staged Working Tree Changes */}
                {stagedFiles.length > 0 && (
                  <ChangeSection
                    title="已暂存更改"
                    count={stagedFiles.length}
                    totalAdd={stagedFiles.reduce((acc, f) => acc + (f.additions || 0), 0)}
                    totalDel={stagedFiles.reduce((acc, f) => acc + (f.deletions || 0), 0)}
                    accent="staged"
                  >
                    {stagedFiles.map((f) => {
                      const disp = formatDisplayPath(f.path, repoRoot, effectiveCwd)
                      const key = `staged:${f.path}`
                      const isExpanded = expandedFileKey === key
                      const cache = diffCache[key]
                      const absPath = resolveRepoFilePath(f.path, repoRoot)
                      return (
                        <ChangeFileRow
                          key={key}
                          fileName={disp.fileName}
                          dirPath={disp.dirPath}
                          fullPath={absPath}
                          statusRaw={f.status}
                          additions={f.additions || 0}
                          deletions={f.deletions || 0}
                          expanded={isExpanded}
                          onToggle={() => void toggleWorkingFileDiff(key, f.path, true)}
                          onOpenFile={onOpenFile}
                        >
                          <UnifiedDiffDrawer
                            diff={cache?.diff || ''}
                            loading={Boolean(cache?.loading)}
                            error={cache?.error || ''}
                            truncated={Boolean(cache?.truncated)}
                            filePath={absPath}
                            onOpenFile={onOpenFile}
                          />
                        </ChangeFileRow>
                      )
                    })}
                  </ChangeSection>
                )}

                {/* Unstaged Working Tree Changes */}
                {unstagedFiles.length > 0 && (
                  <ChangeSection
                    title="未暂存更改"
                    count={unstagedFiles.length}
                    totalAdd={unstagedFiles.reduce((acc, f) => acc + (f.additions || 0), 0)}
                    totalDel={unstagedFiles.reduce((acc, f) => acc + (f.deletions || 0), 0)}
                  >
                    {unstagedFiles.map((f) => {
                      const disp = formatDisplayPath(f.path, repoRoot, effectiveCwd)
                      const key = `unstaged:${f.path}`
                      const isExpanded = expandedFileKey === key
                      const cache = diffCache[key]
                      const absPath = resolveRepoFilePath(f.path, repoRoot)
                      return (
                        <ChangeFileRow
                          key={key}
                          fileName={disp.fileName}
                          dirPath={disp.dirPath}
                          fullPath={absPath}
                          statusRaw={f.status}
                          additions={f.additions || 0}
                          deletions={f.deletions || 0}
                          expanded={isExpanded}
                          onToggle={() => void toggleWorkingFileDiff(key, f.path, false)}
                          onOpenFile={onOpenFile}
                        >
                          <UnifiedDiffDrawer
                            diff={cache?.diff || ''}
                            loading={Boolean(cache?.loading)}
                            error={cache?.error || ''}
                            truncated={Boolean(cache?.truncated)}
                            filePath={absPath}
                            onOpenFile={onOpenFile}
                          />
                        </ChangeFileRow>
                      )
                    })}
                  </ChangeSection>
                )}

                {/* Untracked Files */}
                {untrackedFiles.length > 0 && (
                  <ChangeSection title="未跟踪文件" count={untrackedFiles.length}>
                    {untrackedFiles.map((f) => {
                      const disp = formatDisplayPath(f.path, repoRoot, effectiveCwd)
                      const key = `untracked:${f.path}`
                      const isExpanded = expandedFileKey === key
                      const cache = diffCache[key]
                      const absPath = resolveRepoFilePath(f.path, repoRoot)
                      return (
                        <ChangeFileRow
                          key={key}
                          fileName={disp.fileName}
                          dirPath={disp.dirPath}
                          fullPath={absPath}
                          statusRaw="?"
                          expanded={isExpanded}
                          onToggle={() => void toggleWorkingFileDiff(key, f.path, false)}
                          onOpenFile={onOpenFile}
                        >
                          <UnifiedDiffDrawer
                            diff={cache?.diff || ''}
                            loading={Boolean(cache?.loading)}
                            error={cache?.error || ''}
                            truncated={Boolean(cache?.truncated)}
                            filePath={absPath}
                            onOpenFile={onOpenFile}
                          />
                        </ChangeFileRow>
                      )
                    })}
                  </ChangeSection>
                )}
              </>
            )}
          </div>
        )}

        {/* SUB-VIEW 2: GIT GRAPH */}
        {subTab === 'graph' && (
          <div className="uaw-gg-wrap" data-uaw-git-graph>
            {!gitInfo?.isGitRepo ? (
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
                                  className={
                                    'uaw-gg-ref is-' +
                                    b.kind +
                                    (row.badges.length === 1 ? ' is-solo' : '')
                                  }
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
                            <span className="uaw-gg-time">
                              {c.relativeDate || formatRelativeTime(c.date) || ''}
                            </span>
                          </div>
                        </div>
                      </button>

                      {/* Expandable Commit Detail Drawer */}
                      {isSelected && (
                        <div
                          className="uaw-gg-detail"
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

                              {/* Changed files inside this commit */}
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
                                    {showFullCommitPatch ? '收起完整 Patch' : '查看完整 Patch'}
                                  </button>
                                )}
                              </div>

                              {(detail.files || []).length > 0 && (
                                <div className="uaw-gg-detail-files">
                                  {detail.files.map((f) => {
                                    const disp = formatDisplayPath(f.path, repoRoot, effectiveCwd)
                                    const fKey = `${row.hash}:${f.path}`
                                    const isFileOpen = expandedCommitFile === fKey
                                    const filePatch = perFilePatches?.get(f.path) || ''
                                    const absPath = resolveRepoFilePath(f.path, repoRoot)
                                    return (
                                      <ChangeFileRow
                                        key={fKey}
                                        fileName={disp.fileName}
                                        dirPath={disp.dirPath}
                                        fullPath={absPath}
                                        statusRaw={f.status || 'M'}
                                        additions={f.additions || 0}
                                        deletions={f.deletions || 0}
                                        expanded={isFileOpen}
                                        onToggle={() => setExpandedCommitFile(isFileOpen ? '' : fKey)}
                                        onOpenFile={onOpenFile}
                                      >
                                        <UnifiedDiffDrawer
                                          diff={filePatch || detail.diff || ''}
                                          truncated={Boolean(detail.truncated)}
                                          filePath={absPath}
                                          onOpenFile={onOpenFile}
                                        />
                                      </ChangeFileRow>
                                    )
                                  })}
                                </div>
                              )}

                              {showFullCommitPatch && detail.diff && (
                                <UnifiedDiffDrawer diff={detail.diff} truncated={Boolean(detail.truncated)} />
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
        )}

        {/* SUB-VIEW 3: WORKTREES */}
        {subTab === 'worktrees' && (
          <div className="uaw-git-wt-wrap">
            {gitInfo?.isGitRepo && targetId === 'local' && onCreateWorktree && (
              <div className="uaw-wt-toolbar">
                <span className="uaw-wt-toolbar-hint">并行分支隔离工作树</span>
                <button
                  type="button"
                  className="uaw-mini-btn is-primary"
                  data-uaw-create-worktree-btn=""
                  onClick={() => onCreateWorktree(repoRoot || effectiveCwd)}
                >
                  <PlusIcon size={12} />
                  <span>新建 Worktree</span>
                </button>
              </div>
            )}

            {!gitInfo?.isGitRepo || worktrees.length === 0 ? (
              <div className="uaw-git-empty-card">
                <GitBranchIcon size={18} />
                <strong>暂无 Git Worktree 列表</strong>
                <p>点击上方「新建 Worktree」创建并行分支工作树，多个 Agent 可互不干扰地并行工作。</p>
              </div>
            ) : (
              <div className="uaw-wt-list">
                {worktrees.map((wt, idx) => {
                  const normWt = String(wt.path || '').replace(/\/+$/, '')
                  const normCur = String(effectiveCwd || '').replace(/\/+$/, '')
                  const isCurrent = Boolean(wt.isCurrent) || (Boolean(normCur) && normWt === normCur)
                  const isPrimary = Boolean(wt.isPrimary) || idx === 0
                  const branchLabel = wt.branch || (wt.detached ? 'detached HEAD' : 'bare')
                  const stId = wt.status || 'in-progress'
                  const stMeta = WORKTREE_STATUS_META[stId] || WORKTREE_STATUS_META['in-progress']
                  const isEditingComment = editingWtPath === wt.path

                  const cycleStatus = () => {
                    if (!onUpdateWorktreeMeta) return
                    const curIdx = WORKTREE_STATUS_ORDER.indexOf(stId)
                    const nextSt = WORKTREE_STATUS_ORDER[(curIdx + 1) % WORKTREE_STATUS_ORDER.length]
                    void onUpdateWorktreeMeta(wt.path, { status: nextSt })
                  }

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
                      className={'uaw-wt-card' + (isCurrent ? ' is-current' : '') + (isPrimary ? ' is-primary' : '')}
                    >
                      {/* Row 1: Full-width readable branch identity + badges + short SHA */}
                      <div className="uaw-wt-card-head">
                        <div className="uaw-wt-title-line">
                          <GitBranchIcon size={13} className="uaw-wt-branch-ic" />
                          <strong title={branchLabel}>{branchLabel}</strong>
                          {isPrimary && <span className="uaw-wt-primary-badge">主仓库</span>}
                          {isCurrent && <span className="uaw-wt-current-badge">当前</span>}
                        </div>
                        {wt.head && <code className="uaw-wt-head">{wt.head.slice(0, 7)}</code>}
                      </div>

                      {/* Row 2: Compact path + base ref on left; status pill + actions on right */}
                      <div className="uaw-wt-card-meta-row">
                        <div className="uaw-wt-sub-line">
                          <small title={wt.path}>{shortenWorktreePath(wt.path)}</small>
                          {wt.baseRef && !isPrimary && (
                            <span className="uaw-wt-base-tag" title={`切出基准: ${wt.baseRef}`}>
                              ← {wt.baseRef}
                            </span>
                          )}
                        </div>

                        <div className="uaw-wt-card-actions">
                          {!isPrimary && targetId === 'local' && onUpdateWorktreeMeta && (
                            <button
                              type="button"
                              className={'uaw-wt-status-pill is-' + stMeta.tone}
                              title="点击切换工作树状态"
                              onClick={cycleStatus}
                            >
                              <span className="uaw-wt-status-dot" />
                              <span>{stMeta.label}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="uaw-mini-btn uaw-wt-action"
                            title="在此工作树新建会话"
                            onClick={() => onNewSessionInCwd?.(wt.path)}
                          >
                            <PlusIcon size={12} />
                            <span>新会话</span>
                          </button>
                          {!isPrimary && targetId === 'local' && onDeleteWorktree && (
                            <button
                              type="button"
                              className="uaw-ghost-icon is-sm uaw-wt-del-btn"
                              title="安全删除 Worktree（含脏文件与本地忽略文件体检）"
                              aria-label={`安全删除 Worktree ${branchLabel}`}
                              onClick={() => onDeleteWorktree({ ...wt, repoRoot: repoRoot || effectiveCwd })}
                            >
                              <TrashIcon size={12} />
                            </button>
                          )}
                        </div>
                      </div>

                      {!isPrimary && targetId === 'local' && onUpdateWorktreeMeta && (
                        <div className="uaw-wt-checkpoint-row">
                          {isEditingComment ? (
                            <input
                              className="uaw-wt-comment-input"
                              autoFocus
                              placeholder="写一句当前进度 Checkpoint 备注…"
                              value={wtCommentDraft}
                              onChange={(e) => setWtCommentDraft(e.target.value)}
                              onBlur={() => void saveComment()}
                              onKeyDown={(e) => {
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
                              className={'uaw-wt-comment-trigger' + (wt.comment ? ' has-comment' : '')}
                              onClick={() => {
                                setEditingWtPath(wt.path)
                                setWtCommentDraft(wt.comment || '')
                              }}
                            >
                              <EditIcon size={11} />
                              <span>{wt.comment || '添加 Checkpoint 进度备注…'}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
