/**
 * Upgraded VS Code-Class Auxiliary Right Inspector, Global Search & Full-Canvas Code Reader
 * for Unified Agent Workspace.
 *
 * Responsive Layout:
 * - Narrow (< 640px): Compact stacked auxiliary drawer.
 * - Wide (>= 640px) or Focus Mode (Chat temporarily hidden): VS Code horizontal split
 *   with a resizable left navigation sidebar (File Explorer / Global Search / Git Worktrees & Changes)
 *   and a spacious right Main Canvas (Multi-Tab Code Reader / In-Tab Find / Unified & Split Diff / Git Graph).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { shortCwd, uawRpc } from './uaw-api.mjs'
import { formatFileSize } from './uaw-file-drop.mjs'
import { buildFileLinkMeta, getParentPosixDir, resolveFileLinkPath } from './uaw-file-link-helpers.mjs'
import { buildFileEntryMenuItems, copyTextToClipboard, useUawFileLinkContextMenu } from './uaw-file-link-menu.jsx'
import {
  UawAudioFilePreview,
  UawBinaryFileCard,
  UawImageFilePreview,
  UawVideoFilePreview,
} from './uaw-file-media-preview.jsx'
import { UawMarkdown } from './uaw-markdown.jsx'
import {
  DEFAULT_FILES_EXPLORER_HEIGHT,
  INSPECTOR_WIDE_THRESHOLD,
  MAX_FILES_EXPLORER_HEIGHT,
  MIN_FILES_EXPLORER_HEIGHT,
  OPTIONAL_INSPECTOR_TABS,
  PINNED_INSPECTOR_TABS,
  compileSearchMatcher,
  computeClampedExplorerHeight,
  extractSessionArtifacts,
  extractSessionCommands,
  extractSessionPlan,
  findLineMatchRanges,
  groupGrepMatchesByFile,
  highlightCodeLine,
  inferLanguageFromPath,
  isSafeDefaultOpenPath,
  isSvgPreview,
  normalizeOpenOptionalTabs,
  normalizeWorktreePath,
  renderHighlightedMatchLine,
  resolveCodeFileBadge,
  resolvePreviewKind,
  shortenWorktreePathLabel,
  summarizeSessionWorktrees,
} from './uaw-inspector-helpers.mjs'
import {
  applyCssHighlights,
  clearCssHighlights,
  computeNextMatchIndex,
  findTextRangesInContainer,
  scrollRangeIntoView,
} from './uaw-find.mjs'
import { UawCodeFindBar } from './uaw-code-find-bar.jsx'
import {
  AtSignIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ColumnsIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileIcon,
  FilterIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  LayersIcon,
  MaximizeIcon,
  MinimizeIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SideQuestionIcon,
  SwapIcon,
  TerminalIcon,
  WrapTextIcon,
} from './uaw-icons.jsx'
import {
  UawGitPanel,
  extractSessionFileChanges,
  formatDisplayPath,
  normalizeStatusPill,
} from './uaw-git-graph.jsx'
import { createLazyChunkComponent } from '../shared/lazy-chunk.mjs'

const UawTerminalPanel = createLazyChunkComponent('terminal', 'UawTerminalPanel', { label: '终端面板' })
const WorkspacePdfPreview = createLazyChunkComponent('pdf', 'WorkspacePdfPreview', { label: 'PDF 预览' })
import { UawArtifactsPanel } from './uaw-inspector-artifacts.jsx'
import { UawSideQuestionPanel } from './uaw-side-question.jsx'

const FILES_SIDEBAR_WIDTH_KEY = 'uaw.files.sidebarWidth.v1'
const FILES_EXPLORER_HEIGHT_KEY = 'uaw.files.explorerHeight.v1'
const GLOBAL_SEARCH_HISTORY_KEY = 'uaw.globalSearch.history.v1'
const DEFAULT_FILES_SIDEBAR_WIDTH = 264
const MIN_FILES_SIDEBAR_WIDTH = 190
const MAX_FILES_SIDEBAR_WIDTH = 460
const MAC_TITLEBAR_INTERACTIVE_SEL =
  'button, a, input, select, textarea, label, [role="tab"], [role="button"], [role="menuitem"], [contenteditable="true"], .uaw-menu-pop, .uaw-shortcuts-pop'

function CodeFileBadge({ fileName = '', className = '' }) {
  const badge = resolveCodeFileBadge(fileName)
  if (!badge.tag) {
    return <FileIcon size={13} className={'uaw-files-file-ic ' + className} />
  }
  return (
    <span className={'uaw-file-ext-ic is-' + badge.tone + (className ? ' ' + className : '')} aria-hidden="true">
      {badge.tag}
    </span>
  )
}

function isMarkdownPreview(preview) {
  if (!preview || preview.binary) return false
  const lang = String(preview.language || '').toLowerCase()
  if (lang === 'markdown') return true
  return /\.(md|markdown|mdx)$/i.test(String(preview.name || preview.path || ''))
}

function readStoredSidebarWidth(key, fallback, min, max) {
  try {
    const val = Number(localStorage.getItem(key))
    if (Number.isFinite(val) && val >= min && val <= max) return val
  } catch {
    // ignore
  }
  return fallback
}

function readSearchHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(GLOBAL_SEARCH_HISTORY_KEY) || '[]')
    return Array.isArray(raw) ? raw.filter((s) => typeof s === 'string' && s.trim()).slice(0, 8) : []
  } catch {
    return []
  }
}

function pushSearchHistory(term) {
  const clean = String(term || '').trim()
  if (clean.length < 2) return readSearchHistory()
  const next = [clean, ...readSearchHistory().filter((s) => s !== clean)].slice(0, 8)
  try {
    localStorage.setItem(GLOBAL_SEARCH_HISTORY_KEY, JSON.stringify(next))
  } catch {
    // ignore
  }
  return next
}

function renderGrepSnippetHtml(text = '', ranges = [], fallbackMatcher = null) {
  const raw = String(text || '')
  const trimmedStart = raw.length - raw.trimStart().length
  const trimmed = raw.trim()
  if (!trimmed) return '&nbsp;'
  let adjusted = []
  if (Array.isArray(ranges) && ranges.length > 0) {
    adjusted = ranges
      .map((r) => ({ start: r.start - trimmedStart, end: r.end - trimmedStart }))
      .filter((r) => r.end > 0 && r.start < trimmed.length)
      .map((r) => ({ start: Math.max(0, r.start), end: Math.min(trimmed.length, r.end) }))
  } else if (fallbackMatcher) {
    adjusted = findLineMatchRanges(trimmed, fallbackMatcher, { maxPerLine: 20 })
  }
  return renderHighlightedMatchLine(trimmed, adjusted, -1)
}

function FileTreeBranch({
  dirPath,
  depth = 0,
  entriesByDir,
  expandedDirs,
  loadingDirs,
  activePreviewPath,
  dirtyStatusMap,
  dirtyDirSet,
  repoRoot,
  cwd,
  ctxOpenKey = '',
  onToggleDir,
  onOpenFile,
  onInsertToComposer,
  onDirContextMenu,
  onFileContextMenu,
}) {
  const data = entriesByDir[dirPath]
  if (!data) return null
  const dirs = data.dirs || []
  const files = data.files || []

  return (
    <>
      {dirs.map((d) => {
        const isExpanded = Boolean(expandedDirs[d.path])
        const isLoading = Boolean(loadingDirs[d.path])
        const disp = formatDisplayPath(d.path, repoRoot, cwd)
        const dirDirty = dirtyDirSet.has(disp.relPath) || dirtyDirSet.has(d.path)
        const dirCtxKey = `tree-dir:${d.path}`
        return (
          <React.Fragment key={d.path}>
            <div
              className={'uaw-tree-row-wrap' + (ctxOpenKey === dirCtxKey ? ' is-ctx-open' : '')}
              style={{ '--uaw-tree-depth': depth }}
              onContextMenu={(e) => onDirContextMenu?.(e, d, isExpanded, dirCtxKey)}
            >
              <button
                type="button"
                className="uaw-tree-row is-dir"
                title={d.path}
                aria-expanded={isExpanded}
                onClick={() => onToggleDir(d.path)}
              >
                <span className="uaw-tree-chev">
                  {isLoading ? (
                    <span className="uaw-spin-xs" />
                  ) : isExpanded ? (
                    <ChevronDownIcon size={11} />
                  ) : (
                    <ChevronRightIcon size={11} />
                  )}
                </span>
                {isExpanded ? (
                  <FolderOpenIcon size={13} className="uaw-files-dir-ic" />
                ) : (
                  <FolderIcon size={13} className="uaw-files-dir-ic" />
                )}
                <span className="uaw-tree-name">{d.name}</span>
                {d.isGitRepo && (
                  <span className="uaw-files-git-tag" title="Git 仓库">
                    <GitBranchIcon size={10} />
                  </span>
                )}
                {dirDirty && <span className="uaw-tree-dirty-dot" title="包含未提交变更" />}
              </button>
            </div>
            {isExpanded && (
              <FileTreeBranch
                dirPath={d.path}
                depth={depth + 1}
                entriesByDir={entriesByDir}
                expandedDirs={expandedDirs}
                loadingDirs={loadingDirs}
                activePreviewPath={activePreviewPath}
                dirtyStatusMap={dirtyStatusMap}
                dirtyDirSet={dirtyDirSet}
                repoRoot={repoRoot}
                cwd={cwd}
                ctxOpenKey={ctxOpenKey}
                onToggleDir={onToggleDir}
                onOpenFile={onOpenFile}
                onInsertToComposer={onInsertToComposer}
                onDirContextMenu={onDirContextMenu}
                onFileContextMenu={onFileContextMenu}
              />
            )}
          </React.Fragment>
        )
      })}
      {files.map((f) => {
        const isActive = activePreviewPath === f.path
        const disp = formatDisplayPath(f.path, repoRoot, cwd)
        const statusRaw = dirtyStatusMap.get(disp.relPath) || dirtyStatusMap.get(f.path) || ''
        const statusPill = statusRaw ? normalizeStatusPill(statusRaw) : null
        const fileCtxKey = `tree-file:${f.path}`
        return (
          <div
            key={f.path}
            className={
              'uaw-tree-row-wrap' +
              (isActive ? ' is-active' : '') +
              (ctxOpenKey === fileCtxKey ? ' is-ctx-open' : '')
            }
            style={{ '--uaw-tree-depth': depth }}
            onContextMenu={(e) => onFileContextMenu?.(e, f, fileCtxKey)}
          >
            <button
              type="button"
              className={'uaw-tree-row is-file' + (isActive ? ' is-active' : '')}
              title={f.path}
              onClick={() => onOpenFile?.({ filePath: f.path, cwd })}
            >
              <span className="uaw-tree-chev" />
              <CodeFileBadge fileName={f.name} />
              <span className={'uaw-tree-name' + (statusPill ? ` is-git-${statusPill.tone}` : '')}>{f.name}</span>
              {statusPill && (
                <span className={'uaw-vsc-status-letter is-' + statusPill.tone} title={statusPill.label}>
                  {statusPill.letter === '?' ? 'U' : statusPill.letter}
                </span>
              )}
            </button>
            {onInsertToComposer && (
              <button
                type="button"
                className="uaw-ghost-icon is-sm uaw-tree-at-btn"
                title={`引用 @${disp.relPath || f.name} 到对话`}
                aria-label={`引用 ${f.name}`}
                onClick={(e) => {
                  e.stopPropagation()
                  onInsertToComposer(`@${disp.relPath || f.name} `)
                }}
              >
                <AtSignIcon size={11} />
              </button>
            )}
          </div>
        )
      })}
    </>
  )
}

function WorktreeQuickActions({
  path = '',
  targetId = 'local',
  copiedPath = '',
  onCopyPath,
  onOpenExternal,
  compact = false,
}) {
  if (!path) return null
  const isCopied = copiedPath === path
  const isLocal = !targetId || targetId === 'local'
  return (
    <span className={'uaw-wt-quick-acts' + (compact ? ' is-compact' : '')}>
      {onCopyPath && (
        <button
          type="button"
          className="uaw-vsc-act-btn is-always"
          data-uaw-wt-copy=""
          title={`复制路径：${path}`}
          aria-label="复制工作区路径"
          onClick={(e) => {
            e.stopPropagation()
            onCopyPath(path)
          }}
        >
          {isCopied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
        </button>
      )}
      {isLocal && onOpenExternal && (
        <>
          <button
            type="button"
            className="uaw-vsc-act-btn is-always"
            data-uaw-wt-finder=""
            title="在 Finder 打开此目录"
            aria-label="在 Finder 打开目录"
            onClick={(e) => {
              e.stopPropagation()
              void onOpenExternal(path, 'finder')
            }}
          >
            <FolderOpenIcon size={11} />
          </button>
          <button
            type="button"
            className="uaw-vsc-act-btn is-always"
            data-uaw-wt-open-ext=""
            title="用 Git 工具或编辑器打开（自动优先 Fork / Tower / Sourcetree / GitKraken / GitHub Desktop / Sublime Merge，回退 VS Code / Cursor）"
            aria-label="用外部 Git 工具或编辑器打开"
            onClick={(e) => {
              e.stopPropagation()
              void onOpenExternal(path, 'auto')
            }}
          >
            <ExternalLinkIcon size={11} />
          </button>
        </>
      )}
    </span>
  )
}

function FileExplorerPane({
  cwd: sessionCwd = '',
  repoRoot = '',
  targetId = 'local',
  gitInfo = null,
  selectedWorktreePath = '',
  onSelectWorktree,
  sessionWtSummary = null,
  onCopyWorktreePath,
  copiedWtPath = '',
  onOpenExternalWorktree,
  sessionChanges = [],
  filePreview = null,
  filePreviewLoading = false,
  filePreviewError = '',
  isWide = false,
  findTrigger = null,
  globalSearchTrigger = null,
  tabCommand = null,
  goToLineTrigger = null,
  onOpenTabsChange,
  onToggleExpandWidth,
  onOpenFile,
  onClearFilePreview,
  onInsertToComposer,
  onOpenTerminalInCwd,
}) {
  const [query, setQuery] = useState('')
  const [explorerMode, setExplorerMode] = useState('tree') // 'tree' | 'grep' | 'files' | 'session'
  const [explorerCollapsed, setExplorerCollapsed] = useState(false)
  const [searchItems, setSearchItems] = useState([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState('')

  // VS Code Multi-Tab Open Files state
  const [openTabs, setOpenTabs] = useState([]) // Array<{ path, name, language, relativePath, preview }>
  const [activeTabPath, setActiveTabPath] = useState('')
  const [dismissedPreviewPath, setDismissedPreviewPath] = useState('')
  const [wordWrap, setWordWrap] = useState(false)
  const [jumpHighlightLine, setJumpHighlightLine] = useState(null)

  // In-Tab Code Find Bar (`⌘F`) state
  const [codeFindOpen, setCodeFindOpen] = useState(false)
  const [codeFindQuery, setCodeFindQuery] = useState('')
  const [codeFindCase, setCodeFindCase] = useState(false)
  const [codeFindWord, setCodeFindWord] = useState(false)
  const [codeFindRegex, setCodeFindRegex] = useState(false)
  const [codeFindFocusNonce, setCodeFindFocusNonce] = useState(0)
  const [codeFindActiveIdx, setCodeFindActiveIdx] = useState(0)
  const [mdFindCount, setMdFindCount] = useState(0)
  const mdPreviewRef = useRef(null)
  const mdFindRangesRef = useRef([])
  const activeFindLineRef = useRef(null)

  // Resizable internal left explorer width in wide split mode & top/bottom height in stacked mode
  const paneRef = useRef(null)
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredSidebarWidth(
      FILES_SIDEBAR_WIDTH_KEY,
      DEFAULT_FILES_SIDEBAR_WIDTH,
      MIN_FILES_SIDEBAR_WIDTH,
      MAX_FILES_SIDEBAR_WIDTH,
    ),
  )
  const [resizingSplit, setResizingSplit] = useState(false)
  const [explorerHeight, setExplorerHeight] = useState(() =>
    readStoredSidebarWidth(
      FILES_EXPLORER_HEIGHT_KEY,
      DEFAULT_FILES_EXPLORER_HEIGHT,
      MIN_FILES_EXPLORER_HEIGHT,
      MAX_FILES_EXPLORER_HEIGHT,
    ),
  )
  const [paneHeight, setPaneHeight] = useState(0)
  const [resizingRow, setResizingRow] = useState(false)
  const rowResizeCleanupRef = useRef(null)

  useEffect(() => {
    const el = paneRef.current
    if (!el) return
    const sync = () => {
      const h = el.clientHeight || Math.round(el.getBoundingClientRect().height)
      if (h > 0) setPaneHeight(h)
    }
    sync()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    return () => {
      rowResizeCleanupRef.current?.()
    }
  }, [])

  // Lazy File Tree state (`files.listEntries`)
  const [entriesByDir, setEntriesByDir] = useState({})
  const [expandedDirs, setExpandedDirs] = useState({})
  const [loadingDirs, setLoadingDirs] = useState({})
  const [treeError, setTreeError] = useState('')

  // Mature Global Search (`files.grep`) state
  const [grepCaseSensitive, setGrepCaseSensitive] = useState(false)
  const [grepWholeWord, setGrepWholeWord] = useState(false)
  const [grepRegex, setGrepRegex] = useState(false)
  const [grepInclude, setGrepInclude] = useState('')
  const [grepExclude, setGrepExclude] = useState('')
  const [grepFiltersOpen, setGrepFiltersOpen] = useState(false)
  const [grepMatches, setGrepMatches] = useState([])
  const [grepFileCount, setGrepFileCount] = useState(0)
  const [grepTruncated, setGrepTruncated] = useState(false)
  const [grepLoading, setGrepLoading] = useState(false)
  const [grepError, setGrepError] = useState('')
  const [grepRefreshTick, setGrepRefreshTick] = useState(0)
  const [collapsedGrepFiles, setCollapsedGrepFiles] = useState({})
  const [selectedGrepFlatIdx, setSelectedGrepFlatIdx] = useState(-1)
  const [searchHistory, setSearchHistory] = useState(() => readSearchHistory())

  const searchInputRef = useRef(null)
  const searchImeRef = useRef(null)
  if (!searchImeRef.current) searchImeRef.current = createImeCompositionTracker()
  const searchIme = searchImeRef.current

  // Previewer Markdown / SVG render toggle, utility menu & feedback
  const [previewRenderMd, setPreviewRenderMd] = useState(false)
  const [svgSourceMode, setSvgSourceMode] = useState(false)
  const [pdfMeta, setPdfMeta] = useState(null)
  const [pdfFindTrigger, setPdfFindTrigger] = useState({ nonce: 0, initialQuery: '' })
  const [imageMeta, setImageMeta] = useState(null)
  const [previewMenuOpen, setPreviewMenuOpen] = useState(false)
  const previewMenuRef = useRef(null)
  const previewMenuBtnRef = useRef(null)
  const [copiedKey, setCopiedKey] = useState('')
  const highlightRef = useRef(null)

  useEffect(() => {
    setPreviewMenuOpen(false)
  }, [activeTabPath])

  useEffect(() => {
    if (!previewMenuOpen) return
    const onDown = (e) => {
      if (previewMenuRef.current && !previewMenuRef.current.contains(e.target)) {
        setPreviewMenuOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setPreviewMenuOpen(false)
        previewMenuBtnRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [previewMenuOpen])

  const worktrees = useMemo(() => {
    if (Array.isArray(sessionWtSummary?.list) && sessionWtSummary.list.length > 0) {
      return sessionWtSummary.list
    }
    return Array.isArray(gitInfo?.worktrees) ? gitInfo.worktrees : []
  }, [sessionWtSummary?.list, gitInfo?.worktrees])
  const cwd = selectedWorktreePath || sessionCwd
  const normBrowseCwd = normalizeWorktreePath(cwd)
  const normSessionCwd = normalizeWorktreePath(sessionCwd)
  const isViewingOtherWt = Boolean(normBrowseCwd && normSessionCwd && normBrowseCwd !== normSessionCwd)
  const currentWtMeta = useMemo(
    () => worktrees.find((wt) => normalizeWorktreePath(wt.path) === normBrowseCwd) || null,
    [worktrees, normBrowseCwd],
  )
  const otherTouchedWt = useMemo(() => {
    if ((currentWtMeta?.sessionCount || 0) > 0) return null
    return worktrees.find((wt) => (wt.sessionCount || 0) > 0 && normalizeWorktreePath(wt.path) !== normBrowseCwd) || null
  }, [worktrees, currentWtMeta, normBrowseCwd])
  const activeSelectValue = currentWtMeta ? normalizeWorktreePath(currentWtMeta.path) : normBrowseCwd
  const hasSelectOptionMatch = worktrees.some((wt) => normalizeWorktreePath(wt.path) === activeSelectValue)
  const activeRepoBase = selectedWorktreePath || repoRoot || cwd

  // Notify parent of open tabs (for Quick Open `⌘P` recent/open tabs list)
  useEffect(() => {
    onOpenTabsChange?.(openTabs.map((t) => ({ path: t.path, name: t.name, relativePath: t.relativePath })))
  }, [openTabs, onOpenTabsChange])

  // Sync incoming `filePreview` into VS Code open tabs only when a new preview arrives
  // (never resurrect a closed tab when `session`/`worktrees` refreshes during streaming).
  const lastSyncedPreviewRef = useRef(null)
  const tabOriginRef = useRef({ worktrees, cwd, repoRoot })
  tabOriginRef.current = { worktrees, cwd, repoRoot }

  useEffect(() => {
    if (filePreview === lastSyncedPreviewRef.current) return
    lastSyncedPreviewRef.current = filePreview
    setDismissedPreviewPath('')
    if (!filePreview?.path) return
    setJumpHighlightLine(null)
    setActiveTabPath(filePreview.path)
    const { worktrees: curWorktrees, cwd: curCwd, repoRoot: curRepoRoot } = tabOriginRef.current
    const normFp = normalizeWorktreePath(filePreview.path).replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1')
    const ownerWt = curWorktrees
      .map((wt) => ({
        wt,
        key: normalizeWorktreePath(wt.path).replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1'),
      }))
      .sort((a, b) => b.key.length - a.key.length)
      .find((item) => item.key && (normFp === item.key || normFp.startsWith(item.key + '/')))?.wt
    const wtPath = ownerWt?.path || curCwd || ''
    const wtLabel = ownerWt
      ? ownerWt.branch || shortenWorktreePathLabel(ownerWt.path, curRepoRoot)
      : shortenWorktreePathLabel(wtPath, curRepoRoot)
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.path === filePreview.path)
      const entry = {
        path: filePreview.path,
        name: filePreview.name || filePreview.path.split('/').pop() || 'file',
        language: filePreview.language || '',
        relativePath: filePreview.relativePath || '',
        worktreePath: wtPath,
        worktreeLabel: wtLabel,
        preview: filePreview,
      }
      if (idx >= 0) {
        const next = prev.slice()
        next[idx] = entry
        return next
      }
      return [...prev.slice(-11), entry]
    })
  }, [filePreview])

  const hasMultiWtTabs = useMemo(() => {
    const keys = new Set(
      openTabs
        .map((t) => normalizeWorktreePath(t.worktreePath).replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1'))
        .filter(Boolean),
    )
    if (keys.size > 1) return true
    if (keys.size === 1 && normBrowseCwd) {
      const activeKey = normBrowseCwd.replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1')
      return !keys.has(activeKey)
    }
    return false
  }, [openTabs, normBrowseCwd])

  const displayedPreview = useMemo(() => {
    if (activeTabPath) {
      if (filePreview?.path === activeTabPath) return filePreview
      const tab = openTabs.find((t) => t.path === activeTabPath)
      if (tab?.preview) return tab.preview
    }
    if (filePreview?.path && filePreview.path === dismissedPreviewPath) return null
    return filePreview
  }, [activeTabPath, filePreview, openTabs, dismissedPreviewPath])

  const previewKind = resolvePreviewKind(displayedPreview)
  const isSvgFile = isSvgPreview(displayedPreview)
  const hasSvgSource = Boolean(
    isSvgFile && displayedPreview && !displayedPreview.binary && typeof displayedPreview.content === 'string',
  )
  const isSvgRenderMode = Boolean(isSvgFile && previewKind === 'image' && !svgSourceMode && displayedPreview?.assetUrl)
  const isTextCodeView = Boolean(
    displayedPreview && (previewKind === 'text' || (hasSvgSource && !isSvgRenderMode)),
  )
  const isImageView = Boolean(displayedPreview && previewKind === 'image' && !isTextCodeView)
  const isPdfView = Boolean(displayedPreview && previewKind === 'pdf')
  const isAudioView = Boolean(displayedPreview && previewKind === 'audio')
  const isVideoView = Boolean(displayedPreview && previewKind === 'video')
  const isBinaryView = Boolean(displayedPreview && previewKind === 'binary')
  const canRenderMd = isTextCodeView && isMarkdownPreview(displayedPreview)
  const isRenderedMdMode = Boolean(previewRenderMd && canRenderMd)

  // Reset per-file preview state when active file changes
  useEffect(() => {
    setSvgSourceMode(false)
    setPdfMeta(null)
    setPdfFindTrigger({ nonce: 0, initialQuery: '' })
    setImageMeta(null)
  }, [displayedPreview?.path])

  // External triggers: In-Tab Find (`⌘F`), Global Search (`⇧⌘F`), Go-to-Line (`⌃G`), Tab Nav (`⌥[`/`⌥]`/`⌥W`)
  const lastFindNonceRef = useRef(0)
  useEffect(() => {
    if (!findTrigger?.nonce || findTrigger.nonce === lastFindNonceRef.current) return
    lastFindNonceRef.current = findTrigger.nonce
    if (isPdfView) {
      setPdfFindTrigger({ nonce: findTrigger.nonce, initialQuery: findTrigger.initialQuery || '' })
      return
    }
    if (hasSvgSource && !svgSourceMode) {
      setSvgSourceMode(true)
    }
    if (findTrigger.initialQuery) setCodeFindQuery(findTrigger.initialQuery)
    setCodeFindOpen(true)
    setCodeFindFocusNonce((n) => n + 1)
  }, [findTrigger, isPdfView, hasSvgSource, svgSourceMode])

  const lastGlobalSearchNonceRef = useRef(0)
  useEffect(() => {
    if (!globalSearchTrigger?.nonce || globalSearchTrigger.nonce === lastGlobalSearchNonceRef.current) return
    lastGlobalSearchNonceRef.current = globalSearchTrigger.nonce
    setExplorerCollapsed(false)
    setExplorerMode('grep')
    if (globalSearchTrigger.initialQuery) {
      setQuery(globalSearchTrigger.initialQuery)
    }
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [globalSearchTrigger])

  const lastGoToLineNonceRef = useRef(0)
  useEffect(() => {
    if (!goToLineTrigger?.nonce || goToLineTrigger.nonce === lastGoToLineNonceRef.current) return
    lastGoToLineNonceRef.current = goToLineTrigger.nonce
    if (goToLineTrigger.line && displayedPreview && (isTextCodeView || hasSvgSource)) {
      setPreviewRenderMd(false)
      if (hasSvgSource) setSvgSourceMode(true)
      setJumpHighlightLine(goToLineTrigger.line)
    }
  }, [goToLineTrigger, displayedPreview, isTextCodeView, hasSvgSource])

  const handleCloseTab = useCallback(
    (tabPath, e) => {
      e?.stopPropagation?.()
      if (filePreview?.path && filePreview.path === tabPath) {
        setDismissedPreviewPath(filePreview.path)
        onClearFilePreview?.()
      }
      setOpenTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === tabPath)
        const next = prev.filter((t) => t.path !== tabPath)
        if (next.length === 0 && filePreview?.path) {
          setDismissedPreviewPath(filePreview.path)
          onClearFilePreview?.()
        }
        if (activeTabPath === tabPath) {
          const fallback = next[Math.min(idx, next.length - 1)] || null
          setActiveTabPath(fallback?.path || '')
        }
        return next
      })
    },
    [activeTabPath, filePreview?.path, onClearFilePreview],
  )

  const handleCloseOtherTabs = useCallback(
    (tabPath) => {
      if (filePreview?.path && filePreview.path !== tabPath) {
        setDismissedPreviewPath(filePreview.path)
        onClearFilePreview?.()
      }
      setOpenTabs((prev) => {
        const target = prev.find((t) => t.path === tabPath)
        return target ? [target] : prev
      })
      setActiveTabPath(tabPath)
    },
    [filePreview?.path, onClearFilePreview],
  )

  const handleCloseRightTabs = useCallback(
    (tabPath) => {
      setOpenTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === tabPath)
        if (idx < 0) return prev
        const next = prev.slice(0, idx + 1)
        if (filePreview?.path && !next.some((t) => t.path === filePreview.path)) {
          setDismissedPreviewPath(filePreview.path)
          onClearFilePreview?.()
        }
        if (!next.some((t) => t.path === activeTabPath)) {
          setActiveTabPath(tabPath)
        }
        return next
      })
    },
    [activeTabPath, filePreview?.path, onClearFilePreview],
  )

  const handleCloseAllTabs = useCallback(() => {
    if (filePreview?.path) {
      setDismissedPreviewPath(filePreview.path)
      onClearFilePreview?.()
    }
    setOpenTabs([])
    setActiveTabPath('')
  }, [filePreview?.path, onClearFilePreview])

  const lastTabCmdNonceRef = useRef(0)
  useEffect(() => {
    if (!tabCommand?.nonce || tabCommand.nonce === lastTabCmdNonceRef.current) return
    lastTabCmdNonceRef.current = tabCommand.nonce
    if (tabCommand.action === 'closeTab') {
      if (activeTabPath) handleCloseTab(activeTabPath)
      return
    }
    if (openTabs.length <= 1) return
    const curIdx = Math.max(0, openTabs.findIndex((t) => t.path === activeTabPath))
    const delta = tabCommand.action === 'prevTab' ? -1 : 1
    const nextTab = openTabs[(curIdx + delta + openTabs.length) % openTabs.length]
    if (nextTab) setActiveTabPath(nextTab.path)
  }, [tabCommand, openTabs, activeTabPath, handleCloseTab])

  const { dirtyStatusMap, dirtyDirSet } = useMemo(() => {
    const map = new Map()
    const dirs = new Set()
    const record = (p, status) => {
      if (!p) return
      const norm = String(p).replace(/\\/g, '/').replace(/^\/+/, '')
      if (!map.has(norm)) map.set(norm, status)
      const segs = norm.split('/')
      let acc = ''
      for (let i = 0; i < segs.length - 1; i++) {
        acc = acc ? `${acc}/${segs[i]}` : segs[i]
        dirs.add(acc)
      }
    }
    for (const f of gitInfo?.unstagedFiles || []) record(f.path, f.status || 'M')
    for (const f of gitInfo?.untrackedFiles || []) record(f.path, '??')
    for (const f of gitInfo?.stagedFiles || []) record(f.path, f.status || 'A')
    for (const f of gitInfo?.dirtyFiles || []) record(f.path, f.status || 'M')
    return { dirtyStatusMap: map, dirtyDirSet: dirs }
  }, [gitInfo])

  const loadDirEntries = useCallback(
    async (dirPath) => {
      if (!dirPath) return
      setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }))
      setTreeError('')
      try {
        const res = await uawRpc('files.listEntries', { path: dirPath, targetId })
        setEntriesByDir((prev) => ({ ...prev, [dirPath]: res }))
      } catch (err) {
        if (dirPath === cwd) setTreeError(err?.message || '无法读取目录')
      } finally {
        setLoadingDirs((prev) => ({ ...prev, [dirPath]: false }))
      }
    },
    [cwd, targetId],
  )

  useEffect(() => {
    setEntriesByDir({})
    setExpandedDirs({})
    setTreeError('')
    setGrepMatches([])
    setGrepFileCount(0)
    if (cwd) void loadDirEntries(cwd)
  }, [cwd, targetId, loadDirEntries])

  useEffect(() => {
    if (displayedPreview) {
      setPreviewRenderMd(Boolean(displayedPreview.preferRender && isMarkdownPreview(displayedPreview)))
    }
  }, [displayedPreview])

  const effectiveHighlightLine = jumpHighlightLine || displayedPreview?.highlightLine || null
  const effectiveHighlightEndLine = jumpHighlightLine ? jumpHighlightLine : displayedPreview?.highlightEndLine || null

  // Auto-scroll highlighted line into view when file preview or jump line updates
  useEffect(() => {
    if (effectiveHighlightLine && !isRenderedMdMode) {
      requestAnimationFrame(() => {
        highlightRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    }
  }, [effectiveHighlightLine, displayedPreview?.path, isRenderedMdMode])

  const toggleTreeDir = useCallback(
    (dirPath) => {
      setExpandedDirs((prev) => {
        const nextOpen = !prev[dirPath]
        if (nextOpen && !entriesByDir[dirPath]) {
          void loadDirEntries(dirPath)
        }
        return { ...prev, [dirPath]: nextOpen }
      })
    },
    [entriesByDir, loadDirEntries],
  )

  const startSplitResize = useCallback(
    (event) => {
      event.preventDefault()
      const startX = event.clientX
      const startWidth = sidebarWidth
      setResizingSplit(true)
      let latest = startWidth

      const onMove = (e) => {
        latest = Math.round(
          Math.min(MAX_FILES_SIDEBAR_WIDTH, Math.max(MIN_FILES_SIDEBAR_WIDTH, startWidth + (e.clientX - startX))),
        )
        setSidebarWidth(latest)
      }
      const onUp = () => {
        setResizingSplit(false)
        try {
          localStorage.setItem(FILES_SIDEBAR_WIDTH_KEY, String(latest))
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

  // Debounced filename search (`files.search`)
  useEffect(() => {
    if (explorerMode === 'grep') return
    if (!cwd) {
      setSearchItems([])
      return
    }
    if (explorerMode !== 'files' && !query.trim()) return
    let alive = true
    const timer = setTimeout(() => {
      setSearchLoading(true)
      setSearchError('')
      uawRpc('files.search', { cwd, query: query.trim(), targetId })
        .then((res) => {
          if (!alive) return
          setSearchItems(Array.isArray(res?.items) ? res.items : [])
        })
        .catch((err) => {
          if (!alive) return
          setSearchItems([])
          setSearchError(err?.message || '搜索文件失败')
        })
        .finally(() => {
          if (alive) setSearchLoading(false)
        })
    }, query.trim() ? 140 : 0)

    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [cwd, query, explorerMode, targetId])

  // Client-side validation for global regex before calling backend
  const globalMatcherState = useMemo(() => {
    if (explorerMode !== 'grep') return { ok: true, regex: null, error: '' }
    const q = query.trim()
    if (!q) return { ok: true, regex: null, error: '' }
    return compileSearchMatcher(q, {
      caseSensitive: grepCaseSensitive,
      wholeWord: grepWholeWord,
      regex: grepRegex,
    })
  }, [explorerMode, query, grepCaseSensitive, grepWholeWord, grepRegex])

  // Debounced mature workspace content grep (`files.grep`)
  useEffect(() => {
    if (explorerMode !== 'grep') return
    const q = query.trim()
    const minLen = grepRegex ? 1 : 2
    if (!cwd || q.length < minLen) {
      setGrepMatches([])
      setGrepFileCount(0)
      setGrepTruncated(false)
      setGrepError('')
      setGrepLoading(false)
      return
    }
    if (!globalMatcherState.ok) {
      setGrepMatches([])
      setGrepFileCount(0)
      setGrepTruncated(false)
      setGrepError(globalMatcherState.error)
      setGrepLoading(false)
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      setGrepLoading(true)
      setGrepError('')
      uawRpc('files.grep', {
        cwd,
        query: q,
        caseSensitive: grepCaseSensitive,
        wholeWord: grepWholeWord,
        regex: grepRegex,
        include: grepInclude.trim(),
        exclude: grepExclude.trim(),
        limit: 400,
        targetId,
      })
        .then((res) => {
          if (!alive) return
          const list = Array.isArray(res?.matches) ? res.matches : []
          setGrepMatches(list)
          setGrepFileCount(typeof res?.fileCount === 'number' ? res.fileCount : 0)
          setGrepTruncated(Boolean(res?.truncated))
          setCollapsedGrepFiles({})
          setSelectedGrepFlatIdx(list.length > 0 ? 0 : -1)
        })
        .catch((err) => {
          if (!alive) return
          setGrepMatches([])
          setGrepFileCount(0)
          setGrepError(err?.message || '全局搜索失败')
        })
        .finally(() => {
          if (alive) setGrepLoading(false)
        })
    }, 180)

    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [
    explorerMode,
    cwd,
    query,
    grepCaseSensitive,
    grepWholeWord,
    grepRegex,
    grepInclude,
    grepExclude,
    grepRefreshTick,
    globalMatcherState.ok,
    globalMatcherState.error,
    targetId,
  ])

  const groupedGrepFiles = useMemo(
    () => groupGrepMatchesByFile(grepMatches, activeRepoBase, cwd),
    [grepMatches, activeRepoBase, cwd],
  )

  const visibleGrepFlatList = useMemo(() => {
    const out = []
    for (const g of groupedGrepFiles) {
      if (collapsedGrepFiles[g.key]) continue
      for (const m of g.matches) {
        out.push({ group: g, match: m })
      }
    }
    return out
  }, [groupedGrepFiles, collapsedGrepFiles])

  const allGrepCollapsed =
    groupedGrepFiles.length > 0 && groupedGrepFiles.every((g) => Boolean(collapsedGrepFiles[g.key]))

  const toggleAllGrepGroups = () => {
    if (allGrepCollapsed) {
      setCollapsedGrepFiles({})
    } else {
      const next = {}
      for (const g of groupedGrepFiles) next[g.key] = true
      setCollapsedGrepFiles(next)
    }
  }

  const openGrepMatch = useCallback(
    (m) => {
      if (!m) return
      if (query.trim().length >= 2) {
        setSearchHistory(pushSearchHistory(query.trim()))
      }
      onOpenFile?.({ filePath: m.absolutePath || m.path, cwd, line: m.line })
    },
    [cwd, onOpenFile, query],
  )

  const rawCodeLines = useMemo(() => {
    if (!displayedPreview || displayedPreview.binary || !displayedPreview.content) return []
    return displayedPreview.content.split(/\r?\n/)
  }, [displayedPreview])

  // In-Tab Code Find matcher & index (for Source Code View)
  const compiledCodeFind = useMemo(
    () =>
      codeFindOpen && codeFindQuery
        ? compileSearchMatcher(codeFindQuery, {
            caseSensitive: codeFindCase,
            wholeWord: codeFindWord,
            regex: codeFindRegex,
          })
        : { ok: true, regex: null, error: '' },
    [codeFindOpen, codeFindQuery, codeFindCase, codeFindWord, codeFindRegex],
  )

  const codeFindIndex = useMemo(() => {
    const map = new Map() // lineIdx -> { ranges, baseGlobalIdx }
    const flat = []
    if (isRenderedMdMode || !compiledCodeFind.ok || !compiledCodeFind.regex) {
      return { map, total: 0, flat }
    }
    for (let i = 0; i < rawCodeLines.length; i++) {
      const ranges = findLineMatchRanges(rawCodeLines[i], compiledCodeFind.regex)
      if (ranges.length > 0) {
        map.set(i, { ranges, baseGlobalIdx: flat.length })
        for (let r = 0; r < ranges.length; r++) flat.push(i)
      }
    }
    return { map, total: flat.length, flat }
  }, [isRenderedMdMode, compiledCodeFind, rawCodeLines])

  // Rendered Markdown in-tab find via CSS Custom Highlight API
  useEffect(() => {
    if (!isRenderedMdMode || !codeFindOpen || !codeFindQuery || !mdPreviewRef.current) {
      if (isRenderedMdMode) {
        mdFindRangesRef.current = []
        setMdFindCount(0)
        clearCssHighlights()
      }
      return
    }
    const { ranges, totalCount } = findTextRangesInContainer(mdPreviewRef.current, codeFindQuery, {
      caseSensitive: codeFindCase,
    })
    mdFindRangesRef.current = ranges
    setMdFindCount(totalCount)
    const idx = totalCount > 0 ? Math.min(Math.max(0, codeFindActiveIdx), totalCount - 1) : -1
    applyCssHighlights(ranges, idx)
    if (idx >= 0 && ranges[idx]) {
      scrollRangeIntoView(ranges[idx], mdPreviewRef.current)
    }
  }, [isRenderedMdMode, codeFindOpen, codeFindQuery, codeFindCase, codeFindActiveIdx, displayedPreview?.path])

  useEffect(() => {
    setCodeFindActiveIdx(0)
  }, [codeFindQuery, codeFindCase, codeFindWord, codeFindRegex, displayedPreview?.path])

  const totalFindMatches = isRenderedMdMode ? mdFindCount : codeFindIndex.total
  const clampedCodeFindIdx =
    totalFindMatches > 0 ? ((codeFindActiveIdx % totalFindMatches) + totalFindMatches) % totalFindMatches : -1
  const activeFindLineIdx =
    !isRenderedMdMode && clampedCodeFindIdx >= 0 ? codeFindIndex.flat[clampedCodeFindIdx] ?? -1 : -1

  useEffect(() => {
    if (activeFindLineIdx >= 0 && !isRenderedMdMode) {
      requestAnimationFrame(() => {
        activeFindLineRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    }
  }, [activeFindLineIdx, clampedCodeFindIdx, isRenderedMdMode])

  const stepCodeFind = useCallback(
    (delta) => {
      if (totalFindMatches <= 0) return
      setCodeFindActiveIdx((cur) => computeNextMatchIndex(cur, totalFindMatches, delta))
    },
    [totalFindMatches],
  )

  const previewLines = useMemo(() => {
    if (!rawCodeLines.length) return []
    const enableHighlight = (displayedPreview?.content?.length || 0) <= 150_000 && rawCodeLines.length <= 3500
    const lang = displayedPreview?.language || inferLanguageFromPath(displayedPreview?.path)
    return rawCodeLines.map((text, idx) => ({
      no: idx + 1,
      text,
      html: enableHighlight ? highlightCodeLine(text, lang) : null,
    }))
  }, [rawCodeLines, displayedPreview?.content, displayedPreview?.language, displayedPreview?.path])

  const activePreviewPath = displayedPreview?.path || ''
  const previewBaseDir = useMemo(() => getParentPosixDir(activePreviewPath), [activePreviewPath])
  const handlePreviewMdOpenFile = useCallback(
    (payload) => {
      if (!onOpenFile || !payload?.filePath) return
      const resolved = previewBaseDir
        ? resolveFileLinkPath({ filePath: payload.filePath, cwd, baseDir: previewBaseDir })
        : payload.filePath
      onOpenFile({ ...payload, filePath: resolved })
    },
    [onOpenFile, previewBaseDir, cwd],
  )
  const fileLinkMenu = useUawFileLinkContextMenu({
    cwd,
    baseDir: previewBaseDir,
    targetId,
    onOpenFile: handlePreviewMdOpenFile,
    openLabel: '在右侧预览',
  })
  const closeFileLinkMenu = fileLinkMenu.closeMenu
  const showMenuToast = fileLinkMenu.showToast
  const openMenuOverlay = fileLinkMenu.openMenu
  const ctxOpenKey = fileLinkMenu.openEntryKey

  const copyText = useCallback(
    (text, key, successMsg = '已复制') => {
      void copyTextToClipboard(text).then((ok) => {
        if (ok) {
          setCopiedKey(key)
          setTimeout(() => setCopiedKey(''), 1400)
          showMenuToast('success', successMsg, text)
        } else {
          showMenuToast('error', '复制失败，请检查剪贴板权限', text)
        }
      })
    },
    [showMenuToast],
  )

  const openFileEntryMenu = useCallback(
    (event, { filePath, line = null, endLine = null, baseCwd = '', entryKey = '', isExpanded, onToggleExpand = null }) => {
      if (!filePath) return
      const effectiveBase = baseCwd || activeRepoBase || cwd
      const meta = buildFileLinkMeta({
        filePath,
        line,
        endLine,
        cwd: effectiveBase,
        targetId,
      })
      const items = buildFileEntryMenuItems({
        meta,
        kind: 'file',
        showToast: showMenuToast,
        onOpenPreview: onOpenFile
          ? () => onOpenFile({ filePath: meta.resolvedPath || meta.rawPath, cwd: effectiveBase, line: meta.line, endLine: meta.endLine })
          : null,
        isExpanded,
        onToggleExpand,
        onInsertToComposer,
      })
      openMenuOverlay({
        event,
        entryKey,
        ariaLabel: `${meta.baseName} 文件操作`,
        items,
      })
    },
    [activeRepoBase, cwd, targetId, showMenuToast, onOpenFile, onInsertToComposer, openMenuOverlay],
  )

  const openDirEntryMenu = useCallback(
    (event, { dirPath, entryKey = '', isExpanded, onToggleExpand = null }) => {
      if (!dirPath) return
      const effectiveBase = activeRepoBase || cwd
      const meta = buildFileLinkMeta({
        filePath: dirPath,
        cwd: effectiveBase,
        targetId,
      })
      const items = buildFileEntryMenuItems({
        meta,
        kind: 'dir',
        showToast: showMenuToast,
        isExpanded,
        onToggleExpand,
        onOpenTerminal: onOpenTerminalInCwd ? () => onOpenTerminalInCwd(meta.resolvedPath || dirPath) : null,
      })
      openMenuOverlay({
        event,
        entryKey,
        ariaLabel: `${meta.baseName} 文件夹操作`,
        items,
      })
    },
    [activeRepoBase, cwd, targetId, showMenuToast, onOpenTerminalInCwd, openMenuOverlay],
  )

  const openTabContextMenu = useCallback(
    (event, tab, tabIdx) => {
      if (!tab?.path) return
      const effectiveBase = tab.worktreePath || activeRepoBase || cwd
      const meta = buildFileLinkMeta({
        filePath: tab.path,
        cwd: effectiveBase,
        targetId,
      })
      const items = buildFileEntryMenuItems({
        meta,
        kind: 'file',
        showToast: showMenuToast,
        onInsertToComposer,
        tabActions: {
          onClose: () => handleCloseTab(tab.path),
          onCloseOthers: () => handleCloseOtherTabs(tab.path),
          canCloseOthers: openTabs.length > 1,
          onCloseRight: () => handleCloseRightTabs(tab.path),
          canCloseRight: tabIdx < openTabs.length - 1,
          onCloseAll: handleCloseAllTabs,
        },
      })
      openMenuOverlay({
        event,
        entryKey: `tab:${tab.path}`,
        ariaLabel: `${tab.name} 标签操作`,
        items,
      })
    },
    [
      activeRepoBase,
      cwd,
      targetId,
      showMenuToast,
      onInsertToComposer,
      handleCloseTab,
      handleCloseOtherTabs,
      handleCloseRightTabs,
      handleCloseAllTabs,
      openTabs.length,
      openMenuOverlay,
    ],
  )

  useEffect(() => {
    closeFileLinkMenu()
  }, [activePreviewPath, closeFileLinkMenu])
  const previewDisp = useMemo(
    () => formatDisplayPath(displayedPreview?.path || displayedPreview?.relativePath || '', repoRoot, cwd),
    [displayedPreview?.path, displayedPreview?.relativePath, repoRoot, cwd],
  )

  const handleRevealInFinder = async () => {
    if (!displayedPreview?.path || targetId !== 'local') return
    try {
      await uawRpc('files.reveal', { filePath: displayedPreview.path, cwd, targetId })
      showMenuToast('success', '已在 Finder 中定位', displayedPreview.path)
    } catch (err) {
      const rawErr = String(err?.message || '').trim()
      const msg = rawErr.startsWith('文件或目录不存在')
        ? `找不到「${displayedPreview.name || displayedPreview.path}」，请确认路径存在`
        : rawErr || '无法在 Finder 中显示'
      showMenuToast('error', msg, rawErr || displayedPreview.path)
    }
  }

  const handleOpenDefaultApp = async () => {
    if (!displayedPreview?.path || targetId !== 'local') return
    try {
      await uawRpc('files.openExternal', {
        filePath: displayedPreview.path,
        cwd,
        app: 'default',
        targetId,
      })
      showMenuToast('success', '已用系统默认应用打开', displayedPreview.name || displayedPreview.path)
    } catch (err) {
      showMenuToast('error', err?.message || '无法用系统默认应用打开', displayedPreview.path)
    }
  }

  const hasActiveGrepFilters = Boolean(grepInclude.trim() || grepExclude.trim())
  const hasStackedPreview = Boolean(!isWide && displayedPreview && !explorerCollapsed)
  const clampedExplorerHeight = useMemo(
    () => computeClampedExplorerHeight({ desiredHeight: explorerHeight, paneHeight, resizerSize: 8 }),
    [explorerHeight, paneHeight],
  )
  const maxExplorerHeight = useMemo(
    () =>
      computeClampedExplorerHeight({
        desiredHeight: MAX_FILES_EXPLORER_HEIGHT,
        paneHeight,
        resizerSize: 8,
      }),
    [paneHeight],
  )
  const startRowResize = useCallback(
    (event) => {
      event.preventDefault()
      rowResizeCleanupRef.current?.()
      const startY = event.clientY
      const startHeight = clampedExplorerHeight
      setResizingRow(true)
      let latest = startHeight

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        rowResizeCleanupRef.current = null
      }
      const onMove = (e) => {
        latest = computeClampedExplorerHeight({
          desiredHeight: startHeight + (e.clientY - startY),
          paneHeight: paneRef.current?.clientHeight || paneHeight,
          resizerSize: 8,
        })
        setExplorerHeight(latest)
      }
      const onUp = () => {
        setResizingRow(false)
        try {
          localStorage.setItem(FILES_EXPLORER_HEIGHT_KEY, String(latest))
        } catch {
          // ignore
        }
        cleanup()
      }
      rowResizeCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [clampedExplorerHeight, paneHeight],
  )
  const handleRowResizerKeyDown = useCallback(
    (event) => {
      const livePaneHeight = paneRef.current?.clientHeight || paneHeight
      const step = event.shiftKey ? 64 : 24
      let rawNext = null
      if (event.key === 'ArrowUp') rawNext = clampedExplorerHeight - step
      else if (event.key === 'ArrowDown') rawNext = clampedExplorerHeight + step
      else if (event.key === 'Home') rawNext = MIN_FILES_EXPLORER_HEIGHT
      else if (event.key === 'End') {
        rawNext = computeClampedExplorerHeight({
          desiredHeight: MAX_FILES_EXPLORER_HEIGHT,
          paneHeight: livePaneHeight,
          resizerSize: 8,
        })
      }
      if (rawNext === null) return
      event.preventDefault()
      const next = computeClampedExplorerHeight({
        desiredHeight: rawNext,
        paneHeight: livePaneHeight,
        resizerSize: 8,
      })
      setExplorerHeight(next)
      try {
        localStorage.setItem(FILES_EXPLORER_HEIGHT_KEY, String(next))
      } catch {
        // ignore
      }
    },
    [clampedExplorerHeight, paneHeight],
  )
  const activeTabObj = useMemo(
    () => openTabs.find((t) => t.path === activeTabPath) || null,
    [openTabs, activeTabPath],
  )
  const previewFullRel = displayedPreview
    ? previewDisp.relPath || displayedPreview.relativePath || displayedPreview.path
    : ''
  const previewDirOnly = previewDisp.dirPath || ''
  const explorerStyle =
    isWide && !explorerCollapsed
      ? { width: `${sidebarWidth}px` }
      : hasStackedPreview
        ? { height: `${clampedExplorerHeight}px` }
        : undefined

  return (
    <div
      ref={paneRef}
      className={
        'uaw-files-pane' +
        (isWide ? ' is-split' : '') +
        (!isWide && !displayedPreview ? ' is-no-preview' : '') +
        (hasStackedPreview ? ' is-has-preview' : '') +
        (resizingSplit ? ' is-resizing-split' : '') +
        (resizingRow ? ' is-resizing-row' : '')
      }
      data-uaw-files-pane
      data-uaw-files-layout={isWide ? 'split' : 'stacked'}
    >
      {/* Left Explorer & Global Search Sidebar */}
      <section
        className={'uaw-files-explorer' + (explorerCollapsed && displayedPreview ? ' is-collapsed' : '')}
        style={explorerStyle}
      >
        {/* Mode Switcher Segmented Track + Separate Narrow Collapse Toggle */}
        <div className="uaw-files-mode-row">
          <div className="uaw-files-mode-bar">
            <button
              type="button"
              data-uaw-files-mode="tree"
              className={'uaw-files-mode-pill' + (explorerMode === 'tree' ? ' is-active' : '')}
              onClick={() => setExplorerMode('tree')}
            >
              目录树
            </button>
            <button
              type="button"
              data-uaw-files-mode="grep"
              title="全局搜索工作区代码内容 (⇧⌘F)"
              className={'uaw-files-mode-pill' + (explorerMode === 'grep' ? ' is-active' : '')}
              onClick={() => {
                setExplorerMode('grep')
                requestAnimationFrame(() => searchInputRef.current?.focus())
              }}
            >
              全局搜索
            </button>
            <button
              type="button"
              data-uaw-files-mode="files"
              className={'uaw-files-mode-pill' + (explorerMode === 'files' ? ' is-active' : '')}
              onClick={() => setExplorerMode('files')}
            >
              全部文件
            </button>
            {sessionChanges.length > 0 && (
              <button
                type="button"
                data-uaw-files-mode="session"
                className={'uaw-files-mode-pill' + (explorerMode === 'session' ? ' is-active' : '')}
                onClick={() => setExplorerMode('session')}
              >
                会话 ({sessionChanges.length})
              </button>
            )}
          </div>
          {!isWide && displayedPreview && (
            <button
              type="button"
              className="uaw-ghost-icon is-sm uaw-files-reset-dir"
              title={explorerCollapsed ? '展开文件列表' : '收起文件列表以放大预览'}
              aria-label={explorerCollapsed ? '展开文件列表' : '收起文件列表'}
              onClick={() => setExplorerCollapsed((v) => !v)}
            >
              {explorerCollapsed ? <ChevronRightIcon size={13} /> : <ChevronDownIcon size={13} />}
            </button>
          )}
        </div>

        {/* Search Input Row (Filename filter OR Mature VS Code Global Search bar) */}
        <div className="uaw-files-search-row">
          <div className="uaw-files-search-box">
            <SearchIcon size={13} className="uaw-files-search-ic" />
            <input
              ref={searchInputRef}
              type="text"
              className="uaw-files-search-input"
              data-uaw-files-search
              placeholder={
                !cwd
                  ? '当前会话未绑定目录'
                  : explorerMode === 'grep'
                    ? '全局搜索代码内容 (⇧⌘F)…'
                    : '搜索工作区文件名 (⌘P)…'
              }
              aria-label={explorerMode === 'grep' ? '全局搜索代码内容' : '搜索工作区文件'}
              value={query}
              disabled={!cwd}
              onChange={(e) => {
                setQuery(e.target.value)
                if (explorerCollapsed) setExplorerCollapsed(false)
              }}
              onCompositionStart={searchIme.onCompositionStart}
              onCompositionUpdate={searchIme.onCompositionUpdate}
              onCompositionEnd={searchIme.onCompositionEnd}
              onBlur={searchIme.reset}
              onKeyDown={(e) => {
                if (searchIme.shouldIgnoreKeyDown(e)) return
                if (explorerMode === 'grep' && visibleGrepFlatList.length > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setSelectedGrepFlatIdx((cur) => (cur + 1) % visibleGrepFlatList.length)
                    return
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setSelectedGrepFlatIdx((cur) =>
                      cur <= 0 ? visibleGrepFlatList.length - 1 : cur - 1,
                    )
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    const target = visibleGrepFlatList[Math.max(0, selectedGrepFlatIdx)]
                    if (target) openGrepMatch(target.match)
                    return
                  }
                }
                if (e.key === 'Escape' && query) {
                  e.preventDefault()
                  setQuery('')
                }
              }}
            />
            {explorerMode === 'grep' && (
              <div className="uaw-grep-toggles">
                <button
                  type="button"
                  className={'uaw-files-case-btn' + (grepCaseSensitive ? ' is-active' : '')}
                  data-uaw-grep-case=""
                  title="区分大小写 (Aa)"
                  aria-pressed={grepCaseSensitive}
                  onClick={() => setGrepCaseSensitive((v) => !v)}
                >
                  Aa
                </button>
                <button
                  type="button"
                  className={'uaw-files-case-btn' + (grepWholeWord ? ' is-active' : '')}
                  data-uaw-grep-word=""
                  title="全词匹配 (ab)"
                  aria-pressed={grepWholeWord}
                  onClick={() => setGrepWholeWord((v) => !v)}
                >
                  ab
                </button>
                <button
                  type="button"
                  className={'uaw-files-case-btn' + (grepRegex ? ' is-active' : '')}
                  data-uaw-grep-regex=""
                  title="使用正则表达式 (.*)"
                  aria-pressed={grepRegex}
                  onClick={() => setGrepRegex((v) => !v)}
                >
                  .*
                </button>
              </div>
            )}
            {query && (
              <button
                type="button"
                className="uaw-ghost-icon is-sm"
                aria-label="清除搜索"
                onClick={() => setQuery('')}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>

          {explorerMode === 'grep' && cwd && !explorerCollapsed && (
            <>
              <button
                type="button"
                className={
                  'uaw-ghost-icon is-sm' +
                  (grepFiltersOpen || hasActiveGrepFilters ? ' is-active' : '')
                }
                data-uaw-grep-filter-toggle=""
                title="包含 / 排除文件过滤规则"
                aria-label="文件过滤规则"
                aria-expanded={grepFiltersOpen}
                onClick={() => setGrepFiltersOpen((v) => !v)}
              >
                <FilterIcon size={12} />
              </button>
              <button
                type="button"
                className={'uaw-ghost-icon is-sm' + (grepLoading ? ' is-spinning' : '')}
                disabled={grepLoading}
                title="重新执行全局搜索"
                aria-label="刷新全局搜索"
                onClick={() => setGrepRefreshTick((n) => n + 1)}
              >
                <RefreshIcon size={12} />
              </button>
            </>
          )}

          {explorerMode === 'tree' && cwd && !explorerCollapsed && (
            <button
              type="button"
              className={'uaw-ghost-icon is-sm' + (loadingDirs[cwd] ? ' is-spinning' : '')}
              disabled={Boolean(loadingDirs[cwd])}
              title="刷新目录树"
              aria-label="刷新目录树"
              onClick={() => {
                setEntriesByDir({})
                void loadDirEntries(cwd)
              }}
            >
              <RefreshIcon size={12} />
            </button>
          )}
        </div>

        {(!explorerCollapsed || isWide) && (
          <>
            {/* Mature Global Search Include / Exclude Glob Filters */}
            {explorerMode === 'grep' && (grepFiltersOpen || hasActiveGrepFilters) && (
              <div className="uaw-grep-filters" data-uaw-grep-filters="">
                <label className="uaw-grep-filter-field">
                  <span>包含文件</span>
                  <input
                    type="text"
                    className="uaw-grep-filter-input"
                    data-uaw-grep-include=""
                    placeholder="如 *.py, src/**, apps/workspace"
                    value={grepInclude}
                    onChange={(e) => setGrepInclude(e.target.value)}
                  />
                </label>
                <label className="uaw-grep-filter-field">
                  <span>排除文件</span>
                  <input
                    type="text"
                    className="uaw-grep-filter-input"
                    data-uaw-grep-exclude=""
                    placeholder="如 *.test.*, dist/**, *.lock"
                    value={grepExclude}
                    onChange={(e) => setGrepExclude(e.target.value)}
                  />
                </label>
              </div>
            )}

            {/* Global Search Summary Bar */}
            {explorerMode === 'grep' && grepMatches.length > 0 && !grepLoading && (
              <div className="uaw-grep-summary-bar" data-uaw-grep-summary="">
                <span className="uaw-tabular">
                  {grepFileCount || groupedGrepFiles.length} 个文件 · {grepMatches.length} 处匹配
                  {grepTruncated ? '（已达上限）' : ''}
                </span>
                <button
                  type="button"
                  className="uaw-tiny-btn"
                  onClick={toggleAllGrepGroups}
                >
                  {allGrepCollapsed ? '全部展开' : '全部折叠'}
                </button>
              </div>
            )}

            {/* Explorer / Global Search Scrollable List */}
            <div className={'uaw-files-list-scroll' + (!isWide && displayedPreview ? ' has-preview' : '')}>
              {explorerMode === 'grep' ? (
                /* Mode: Mature VS Code Global Search (Grouped by File + Highlighted Snippets) */
                !cwd ? (
                  <div className="uaw-files-empty">选择工作目录后可全局搜索代码内容。</div>
                ) : query.trim().length < (grepRegex ? 1 : 2) ? (
                  <div className="uaw-grep-idle">
                    <p className="uaw-files-empty is-prose">
                      输入关键字在全工作区快速检索，支持 <code>Aa</code> 大小写、<code>ab</code> 全词、<code>.*</code> 正则与文件过滤。
                    </p>
                    {searchHistory.length > 0 && (
                      <div className="uaw-grep-history">
                        <div className="uaw-grep-history-title">最近搜索</div>
                        <div className="uaw-grep-history-chips">
                          {searchHistory.map((h) => (
                            <button
                              key={h}
                              type="button"
                              className="uaw-grep-history-chip"
                              onClick={() => setQuery(h)}
                            >
                              {h}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ) : grepLoading ? (
                  <div className="uaw-files-empty">
                    <span className="uaw-spin-xs" /> 正在全局检索…
                  </div>
                ) : grepError ? (
                  <div className="uaw-files-empty is-error">{grepError}</div>
                ) : groupedGrepFiles.length === 0 ? (
                  <div className="uaw-files-empty">
                    未找到匹配「{query.trim()}」的内容{hasActiveGrepFilters ? '（已应用文件过滤）' : ''}
                  </div>
                ) : (
                  <div className="uaw-grep-tree" data-uaw-grep-results="">
                    {(() => {
                      let flatCursor = 0
                      return groupedGrepFiles.map((group) => {
                        const isOpen = !collapsedGrepFiles[group.key]
                        const grepFileCtxKey = `grep-file:${group.key}`
                        const toggleGrepGroup = () =>
                          setCollapsedGrepFiles((prev) => ({
                            ...prev,
                            [group.key]: !prev[group.key],
                          }))
                        return (
                          <div key={group.key} className="uaw-grep-file-group">
                            <button
                              type="button"
                              className={'uaw-grep-file-head' + (ctxOpenKey === grepFileCtxKey ? ' is-ctx-open' : '')}
                              aria-expanded={isOpen}
                              title={group.relPath}
                              onClick={toggleGrepGroup}
                              onContextMenu={(e) =>
                                openFileEntryMenu(e, {
                                  filePath: group.absolutePath || group.path,
                                  entryKey: grepFileCtxKey,
                                  isExpanded: isOpen,
                                  onToggleExpand: toggleGrepGroup,
                                })
                              }
                            >
                              <span className="uaw-vsc-tree-chev">
                                {isOpen ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
                              </span>
                              <CodeFileBadge fileName={group.fileName} />
                              <span className="uaw-grep-file-name">{group.fileName}</span>
                              {group.dirPath && <span className="uaw-grep-file-dir">{group.dirPath}</span>}
                              <span className="uaw-vsc-group-count uaw-tabular">{group.matches.length}</span>
                            </button>
                            {isOpen && (
                              <div className="uaw-grep-file-hits">
                                {group.matches.map((m, idx) => {
                                  const myIdx = flatCursor++
                                  const isSelected = myIdx === selectedGrepFlatIdx
                                  const hitCtxKey = `grep-hit:${group.key}:${m.line}:${idx}`
                                  const html = renderGrepSnippetHtml(m.text, m.ranges, globalMatcherState.regex)
                                  return (
                                    <button
                                      key={`${m.path}:${m.line}:${idx}`}
                                      type="button"
                                      className={
                                        'uaw-grep-hit-row' +
                                        (isSelected ? ' is-selected' : '') +
                                        (ctxOpenKey === hitCtxKey ? ' is-ctx-open' : '')
                                      }
                                      title={`${group.relPath}:${m.line}`}
                                      onClick={() => {
                                        setSelectedGrepFlatIdx(myIdx)
                                        openGrepMatch(m)
                                      }}
                                      onContextMenu={(e) =>
                                        openFileEntryMenu(e, {
                                          filePath: m.absolutePath || m.path,
                                          line: m.line,
                                          entryKey: hitCtxKey,
                                        })
                                      }
                                    >
                                      <span className="uaw-grep-hit-ln uaw-tabular">{m.line}</span>
                                      <code
                                        className="uaw-grep-hit-code"
                                        dangerouslySetInnerHTML={{ __html: html }}
                                      />
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                          </div>
                        )
                      })
                    })()}
                  </div>
                )
              ) : !query.trim() && explorerMode === 'session' ? (
                /* Mode: Session Changes */
                sessionChanges.length === 0 ? (
                  <div className="uaw-files-empty">本会话暂无文件修改记录。</div>
                ) : (
                  sessionChanges.map((ch) => {
                    const pill = normalizeStatusPill(ch.kind)
                    const isActive =
                      activePreviewPath &&
                      (activePreviewPath === ch.path || activePreviewPath.endsWith('/' + ch.relPath))
                    const sessionCtxKey = `session:${ch.key}`
                    return (
                      <button
                        key={ch.key}
                        type="button"
                        className={
                          'uaw-files-row is-compact' +
                          (isActive ? ' is-active' : '') +
                          (ctxOpenKey === sessionCtxKey ? ' is-ctx-open' : '')
                        }
                        title={ch.path}
                        onClick={() => onOpenFile?.({ filePath: ch.path, cwd })}
                        onContextMenu={(e) =>
                          openFileEntryMenu(e, { filePath: ch.path, entryKey: sessionCtxKey })
                        }
                      >
                        <CodeFileBadge fileName={ch.fileName} />
                        <span className="uaw-files-row-single">
                          <span className="uaw-git-fname">{ch.fileName}</span>
                          {ch.dirPath && <span className="uaw-git-fdir">{ch.dirPath}</span>}
                        </span>
                        <span className={'uaw-vsc-status-letter is-' + pill.tone}>{pill.letter}</span>
                      </button>
                    )
                  })
                )
              ) : !query.trim() && explorerMode === 'tree' ? (
                /* Mode: Lazy Expandable File Tree */
                !cwd ? (
                  <div className="uaw-files-empty">选择工作目录后可浏览项目文件树。</div>
                ) : loadingDirs[cwd] && !entriesByDir[cwd] ? (
                  <div className="uaw-files-empty">
                    <span className="uaw-spin-xs" /> 正在加载项目目录树…
                  </div>
                ) : treeError ? (
                  <div className="uaw-files-empty is-error">{treeError}</div>
                ) : (
                  <div className="uaw-files-tree-view" data-uaw-file-tree>
                    <div
                      className={'uaw-files-dir-crumb' + (ctxOpenKey === `tree-root:${cwd}` ? ' is-ctx-open' : '')}
                      title={cwd}
                      onContextMenu={(e) =>
                        openDirEntryMenu(e, { dirPath: cwd, entryKey: `tree-root:${cwd}` })
                      }
                    >
                      <div className="uaw-files-dir-crumb-main">
                        <FolderOpenIcon size={12} />
                        <span className="uaw-files-dir-crumb-text">{shortCwd(cwd)}</span>
                      </div>
                    </div>
                    <FileTreeBranch
                      dirPath={cwd}
                      depth={0}
                      entriesByDir={entriesByDir}
                      expandedDirs={expandedDirs}
                      loadingDirs={loadingDirs}
                      activePreviewPath={activePreviewPath}
                      dirtyStatusMap={dirtyStatusMap}
                      dirtyDirSet={dirtyDirSet}
                      repoRoot={activeRepoBase}
                      cwd={cwd}
                      ctxOpenKey={ctxOpenKey}
                      onToggleDir={toggleTreeDir}
                      onOpenFile={onOpenFile}
                      onInsertToComposer={onInsertToComposer}
                      onDirContextMenu={(e, dir, isExp, key) =>
                        openDirEntryMenu(e, {
                          dirPath: dir.path,
                          entryKey: key,
                          isExpanded: isExp,
                          onToggleExpand: () => toggleTreeDir(dir.path),
                        })
                      }
                      onFileContextMenu={(e, file, key) =>
                        openFileEntryMenu(e, {
                          filePath: file.path,
                          entryKey: key,
                        })
                      }
                    />
                  </div>
                )
              ) : !cwd ? (
                <div className="uaw-files-empty">选择工作目录后可浏览或搜索项目文件。</div>
              ) : searchLoading && searchItems.length === 0 ? (
                <div className="uaw-files-empty">
                  <span className="uaw-spin-xs" /> 正在索引工作区文件…
                </div>
              ) : searchError ? (
                <div className="uaw-files-empty is-error">{searchError}</div>
              ) : searchItems.length === 0 ? (
                <div className="uaw-files-empty">
                  {query.trim() ? `未找到匹配「${query.trim()}」的文件` : '工作区暂无可展示文件'}
                </div>
              ) : (
                searchItems.map((item) => {
                  const targetFile = item.absolutePath || item.path
                  const disp = formatDisplayPath(item.path, repoRoot, cwd)
                  const isActive = activePreviewPath === targetFile
                  const searchCtxKey = `search:${targetFile}`
                  return (
                    <div
                      key={targetFile}
                      className={'uaw-tree-row-wrap' + (ctxOpenKey === searchCtxKey ? ' is-ctx-open' : '')}
                      onContextMenu={(e) =>
                        openFileEntryMenu(e, { filePath: targetFile, entryKey: searchCtxKey })
                      }
                    >
                      <button
                        type="button"
                        className={'uaw-files-row is-compact' + (isActive ? ' is-active' : '')}
                        title={targetFile}
                        onClick={() => onOpenFile?.({ filePath: targetFile, cwd })}
                      >
                        <CodeFileBadge fileName={disp.fileName || item.name} />
                        <span className="uaw-files-row-single">
                          <span className="uaw-git-fname">{disp.fileName || item.name}</span>
                          {disp.dirPath && <span className="uaw-git-fdir">{disp.dirPath}</span>}
                        </span>
                      </button>
                      {onInsertToComposer && (
                        <button
                          type="button"
                          className="uaw-ghost-icon is-sm uaw-tree-at-btn"
                          title={`引用 @${disp.relPath || item.name} 到对话`}
                          onClick={(e) => {
                            e.stopPropagation()
                            onInsertToComposer(`@${disp.relPath || item.name} `)
                          }}
                        >
                          <AtSignIcon size={11} />
                        </button>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </>
        )}
      </section>

      {/* Resizable Horizontal Splitter in Stacked Layout */}
      {hasStackedPreview && (
        <div
          className={'uaw-split-resizer is-horizontal' + (resizingRow ? ' is-active' : '')}
          data-uaw-files-row-resizer=""
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-valuemin={MIN_FILES_EXPLORER_HEIGHT}
          aria-valuemax={maxExplorerHeight}
          aria-valuenow={clampedExplorerHeight}
          aria-label="拖拽调整文件列表与文件内容阅读区高度"
          title="拖拽调整上下高度（双击恢复默认）"
          onPointerDown={startRowResize}
          onKeyDown={handleRowResizerKeyDown}
          onDoubleClick={() => {
            setExplorerHeight(DEFAULT_FILES_EXPLORER_HEIGHT)
            try {
              localStorage.setItem(FILES_EXPLORER_HEIGHT_KEY, String(DEFAULT_FILES_EXPLORER_HEIGHT))
            } catch {
              // ignore
            }
          }}
        />
      )}

      {/* Resizable Internal Splitter in Wide Split Layout */}
      {isWide && (
        <div
          className={'uaw-split-resizer' + (resizingSplit ? ' is-active' : '')}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整文件树与代码画幅宽度"
          title="拖拽调整侧边栏宽度（双击恢复默认）"
          onPointerDown={startSplitResize}
          onDoubleClick={() => {
            setSidebarWidth(DEFAULT_FILES_SIDEBAR_WIDTH)
            try { localStorage.setItem(FILES_SIDEBAR_WIDTH_KEY, String(DEFAULT_FILES_SIDEBAR_WIDTH)) } catch {}
          }}
        />
      )}

      {/* Right Main Canvas: Open File Tabs + In-Tab Find Bar + Syntax-Highlighted Code / Markdown Reader */}
      <section className={'uaw-files-preview-card' + (!isWide && !displayedPreview ? ' is-empty-compact' : '')} data-uaw-file-preview>
        {/* VS Code-style Editor Tab Bar when multiple files are opened */}
        {openTabs.length > 0 && (
          <div className="uaw-editor-tabs" role="tablist" aria-label="已打开的文件标签">
            {openTabs.map((t, tabIdx) => {
              const isActive = t.path === activePreviewPath
              const disp = formatDisplayPath(t.path, repoRoot, cwd)
              const stRaw = dirtyStatusMap.get(disp.relPath) || ''
              const stPill = stRaw ? normalizeStatusPill(stRaw) : null
              const tabCtxKey = `tab:${t.path}`
              return (
                <div
                  key={t.path}
                  role="tab"
                  aria-selected={isActive}
                  className={
                    'uaw-editor-tab' +
                    (isActive ? ' is-active' : '') +
                    (ctxOpenKey === tabCtxKey ? ' is-ctx-open' : '')
                  }
                  title={`${disp.relPath || t.path}（右键更多操作 · ⌥[ / ⌥] 切换，⌥W 关闭）`}
                  onClick={() => {
                    setActiveTabPath(t.path)
                    if (filePreview?.path !== t.path && !t.preview) {
                      onOpenFile?.({ filePath: t.path, cwd })
                    }
                  }}
                  onContextMenu={(e) => openTabContextMenu(e, t, tabIdx)}
                >
                  <CodeFileBadge fileName={t.name} />
                  <span className={'uaw-editor-tab-name' + (stPill ? ` is-git-${stPill.tone}` : '')}>
                    {t.name}
                  </span>
                  {hasMultiWtTabs && t.worktreeLabel && (
                    <span className="uaw-editor-tab-wt" title={t.worktreePath}>
                      {t.worktreeLabel}
                    </span>
                  )}
                  {stPill && (
                    <span className={'uaw-vsc-status-letter is-tab is-' + stPill.tone}>
                      {stPill.letter === '?' ? 'U' : stPill.letter}
                    </span>
                  )}
                  <button
                    type="button"
                    className="uaw-editor-tab-close"
                    aria-label={`关闭 ${t.name}`}
                    onClick={(e) => handleCloseTab(t.path, e)}
                  >
                    <CloseIcon size={10} />
                  </button>
                </div>
              )
            })}
          </div>
        )}

        <div className={'uaw-files-preview-head' + (displayedPreview ? ' is-compact' : '')}>
          <div
            className={
              'uaw-files-preview-title' +
              (displayedPreview
                ? ' uaw-files-crumb-bar is-inline' + (ctxOpenKey === `crumb:${displayedPreview.path}` ? ' is-ctx-open' : '')
                : '')
            }
            title={
              displayedPreview
                ? `${displayedPreview.path}${displayedPreview.language && displayedPreview.language !== 'text' ? ` (${displayedPreview.language})` : ''}（右键复制路径 / 在 Finder 中显示）`
                : ''
            }
            onContextMenu={
              displayedPreview
                ? (e) => {
                    openFileEntryMenu(e, {
                      filePath: displayedPreview.path,
                      line: isTextCodeView ? effectiveHighlightLine : null,
                      endLine: isTextCodeView ? effectiveHighlightEndLine : null,
                      baseCwd: activeTabObj?.worktreePath || activeRepoBase || cwd,
                      entryKey: `crumb:${displayedPreview.path}`,
                    })
                  }
                : undefined
            }
          >
            {displayedPreview ? (
              <CodeFileBadge fileName={displayedPreview.name} />
            ) : (
              <FileCodeIcon size={13} className="uaw-files-file-ic" />
            )}
            {displayedPreview && hasMultiWtTabs && activeTabObj?.worktreeLabel && (
              <span className="uaw-editor-tab-wt is-inline" title={activeTabObj.worktreePath}>
                {activeTabObj.worktreeLabel}
              </span>
            )}
            <strong className="uaw-files-head-name">
              {displayedPreview ? displayedPreview.name : '文件预览'}
            </strong>
            {displayedPreview && previewDirOnly && (
              <span className="uaw-files-head-dir" title={previewFullRel}>
                {previewDirOnly}
              </span>
            )}
            {isTextCodeView && effectiveHighlightLine && (
              <span className="uaw-files-line-badge uaw-tabular">
                L{effectiveHighlightLine}
                {effectiveHighlightEndLine && effectiveHighlightEndLine !== effectiveHighlightLine
                  ? `–L${effectiveHighlightEndLine}`
                  : ''}
              </span>
            )}
            {isTextCodeView && (
              <span className="uaw-files-head-lines uaw-tabular">
                {displayedPreview.lineCount || previewLines.length} 行
              </span>
            )}
            {!isTextCodeView && displayedPreview && (
              <span className="uaw-files-head-lines uaw-tabular">
                {isPdfView && pdfMeta?.numPages
                  ? `${pdfMeta.currentPage || 1} / ${pdfMeta.numPages} 页`
                  : isImageView && imageMeta?.width && imageMeta?.height
                    ? `${imageMeta.width}×${imageMeta.height}`
                    : typeof displayedPreview.size === 'number'
                      ? formatFileSize(displayedPreview.size)
                      : ''}
              </span>
            )}
          </div>
          <div className="uaw-files-preview-acts">
            {displayedPreview && (
              <>
                {(isTextCodeView || isPdfView) && (
                  <button
                    type="button"
                    className={'uaw-ghost-icon is-sm' + (isTextCodeView && codeFindOpen ? ' is-active' : '')}
                    data-uaw-code-find-toggle=""
                    title={isPdfView ? '在 PDF 中搜索关键词 (⌘F)' : '在当前文件中查找关键词 (⌘F)'}
                    aria-label={isPdfView ? '在 PDF 中搜索' : '在当前文件中查找'}
                    onClick={() => {
                      if (isPdfView) {
                        setPdfFindTrigger((prev) => ({ nonce: prev.nonce + 1, initialQuery: '' }))
                      } else {
                        setCodeFindOpen((v) => !v)
                        setCodeFindFocusNonce((n) => n + 1)
                      }
                    }}
                  >
                    <SearchIcon size={12} />
                  </button>
                )}
                {hasSvgSource && (
                  <button
                    type="button"
                    className={'uaw-tiny-btn' + (isSvgRenderMode ? ' is-accent' : '')}
                    data-uaw-svg-toggle=""
                    title="切换 SVG 渲染视图 / 源码视图"
                    onClick={() => {
                      setSvgSourceMode((v) => {
                        const next = !v
                        if (!next) setCodeFindOpen(false)
                        return next
                      })
                    }}
                  >
                    <BookOpenIcon size={11} />
                    <span>{isSvgRenderMode ? '源码' : '渲染'}</span>
                  </button>
                )}
                {canRenderMd && (
                  <button
                    type="button"
                    className={'uaw-tiny-btn' + (previewRenderMd ? ' is-accent' : '')}
                    title="切换 Markdown 渲染视图 / 源码视图"
                    onClick={() => setPreviewRenderMd((v) => !v)}
                  >
                    <BookOpenIcon size={11} />
                    <span>{previewRenderMd ? '源码' : '渲染'}</span>
                  </button>
                )}
                {onInsertToComposer && (
                  <button
                    type="button"
                    className="uaw-tiny-btn is-accent"
                    title="插入 @文件 引用到对话输入框"
                    onClick={() => {
                      const base = previewDisp.relPath || displayedPreview.path
                      const ref = isTextCodeView && effectiveHighlightLine
                        ? `@${base}:${effectiveHighlightLine} `
                        : `@${base} `
                      onInsertToComposer(ref)
                    }}
                  >
                    <AtSignIcon size={11} />
                    <span>引用</span>
                  </button>
                )}
                <div className="uaw-shortcuts-pop-wrap" ref={previewMenuRef}>
                  <button
                    ref={previewMenuBtnRef}
                    type="button"
                    className={'uaw-ghost-icon is-sm' + (previewMenuOpen ? ' is-active' : '')}
                    title="更多文件预览操作"
                    aria-label="更多文件预览操作"
                    aria-haspopup="menu"
                    aria-expanded={previewMenuOpen}
                    onClick={() => setPreviewMenuOpen((v) => !v)}
                  >
                    <MoreHorizontalIcon size={13} />
                  </button>
                  {previewMenuOpen && (
                    <div className="uaw-menu-pop uaw-insp-tools-pop" role="menu" aria-label="文件预览操作">
                      {isTextCodeView && !isRenderedMdMode && (
                        <button
                          type="button"
                          role="menuitemcheckbox"
                          aria-checked={wordWrap}
                          className={'uaw-menu-item' + (wordWrap ? ' is-selected' : '')}
                          onClick={() => {
                            setWordWrap((v) => !v)
                            setPreviewMenuOpen(false)
                          }}
                        >
                          <WrapTextIcon size={13} />
                          <span>自动换行</span>
                          {wordWrap && <CheckIcon size={13} className="uaw-menu-check" />}
                        </button>
                      )}
                      {!isTextCodeView && displayedPreview.assetUrl && !isBinaryView && (
                        <a
                          role="menuitem"
                          className="uaw-menu-item"
                          href={displayedPreview.assetUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={() => setPreviewMenuOpen(false)}
                        >
                          <ExternalLinkIcon size={13} />
                          <span>在新标签页打开原件</span>
                        </a>
                      )}
                      {displayedPreview.downloadUrl && !displayedPreview.assetTooLarge && (
                        <a
                          role="menuitem"
                          className="uaw-menu-item"
                          href={displayedPreview.downloadUrl}
                          download={displayedPreview.name || undefined}
                          rel="noreferrer"
                          onClick={() => setPreviewMenuOpen(false)}
                        >
                          <DownloadIcon size={13} />
                          <span>下载文件</span>
                        </a>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        className="uaw-menu-item"
                        onClick={() => {
                          copyText(previewDisp.relPath || displayedPreview.path, 'path', '已复制相对路径')
                          setPreviewMenuOpen(false)
                        }}
                      >
                        {copiedKey === 'path' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                        <span>{copiedKey === 'path' ? '已复制路径' : '复制相对路径'}</span>
                      </button>
                      {targetId === 'local' && isSafeDefaultOpenPath(displayedPreview.path) && (
                        <button
                          type="button"
                          role="menuitem"
                          className="uaw-menu-item"
                          onClick={() => {
                            setPreviewMenuOpen(false)
                            void handleOpenDefaultApp()
                          }}
                        >
                          <ExternalLinkIcon size={13} />
                          <span>用系统默认应用打开</span>
                        </button>
                      )}
                      {targetId === 'local' && (
                        <button
                          type="button"
                          role="menuitem"
                          className="uaw-menu-item"
                          onClick={() => {
                            setPreviewMenuOpen(false)
                            void handleRevealInFinder()
                          }}
                        >
                          <FolderOpenIcon size={13} />
                          <span>在 Finder 中显示</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {/* In-Tab Code / Markdown Find Bar (`⌘F`) */}
        <UawCodeFindBar
          open={codeFindOpen && isTextCodeView}
          query={codeFindQuery}
          caseSensitive={codeFindCase}
          wholeWord={codeFindWord}
          regex={codeFindRegex}
          error={isRenderedMdMode ? '' : compiledCodeFind.error}
          activeIndex={clampedCodeFindIdx}
          totalCount={totalFindMatches}
          focusNonce={codeFindFocusNonce}
          placeholder="在当前文件中查找 (⌘F)…"
          onQueryChange={setCodeFindQuery}
          onToggleCaseSensitive={() => setCodeFindCase((v) => !v)}
          onToggleWholeWord={() => setCodeFindWord((v) => !v)}
          onToggleRegex={() => setCodeFindRegex((v) => !v)}
          onPrev={() => stepCodeFind(-1)}
          onNext={() => stepCodeFind(1)}
          onClose={() => {
            setCodeFindOpen(false)
            if (isRenderedMdMode) clearCssHighlights()
          }}
        />

        {filePreviewLoading && (!displayedPreview || displayedPreview.path !== activeTabPath) ? (
          <div className="uaw-files-preview-state">
            <span className="uaw-spin-xs" />
            <span>正在读取文件内容…</span>
          </div>
        ) : filePreviewError ? (
          <div className="uaw-files-preview-pad">
            <div className="uaw-notice is-error">{filePreviewError}</div>
          </div>
        ) : !displayedPreview ? (
          <div className="uaw-files-preview-empty">
            <p>
              从{isWide ? '左侧' : '上方'}目录树或全局搜索中选择文件，或按 <code>⌘P</code> 快速打开文件、<code>⇧⌘F</code> 全局搜索、<code>⌘F</code> 在标签页内检索关键字。
            </p>
          </div>
        ) : isImageView ? (
          <UawImageFilePreview
            preview={displayedPreview}
            isLocal={targetId === 'local'}
            onOpenDefault={handleOpenDefaultApp}
            onRevealInFinder={handleRevealInFinder}
            onMetaChange={setImageMeta}
          />
        ) : isPdfView ? (
          displayedPreview.assetTooLarge || !displayedPreview.assetUrl ? (
            <UawBinaryFileCard
              preview={displayedPreview}
              isLocal={targetId === 'local'}
              onOpenDefault={handleOpenDefaultApp}
              onRevealInFinder={handleRevealInFinder}
            />
          ) : (
            <WorkspacePdfPreview
              key={displayedPreview.path}
              pdfUrl={displayedPreview.assetUrl}
              name={displayedPreview.name}
              findTrigger={pdfFindTrigger}
              onMetaChange={setPdfMeta}
              onOpenExternal={
                targetId === 'local' && isSafeDefaultOpenPath(displayedPreview.path)
                  ? handleOpenDefaultApp
                  : null
              }
            />
          )
        ) : isAudioView ? (
          <UawAudioFilePreview
            preview={displayedPreview}
            isLocal={targetId === 'local'}
            onOpenDefault={handleOpenDefaultApp}
            onRevealInFinder={handleRevealInFinder}
          />
        ) : isVideoView ? (
          <UawVideoFilePreview
            preview={displayedPreview}
            isLocal={targetId === 'local'}
            onOpenDefault={handleOpenDefaultApp}
            onRevealInFinder={handleRevealInFinder}
          />
        ) : isBinaryView ? (
          <UawBinaryFileCard
            preview={displayedPreview}
            isLocal={targetId === 'local'}
            onOpenDefault={handleOpenDefaultApp}
            onRevealInFinder={handleRevealInFinder}
          />
        ) : (
          <>
            {displayedPreview.truncated && (
              <div className="uaw-git-diff-trunc">文件较大，已截断至前 256 KB。</div>
            )}
            {isRenderedMdMode ? (
              <div
                ref={mdPreviewRef}
                className="uaw-files-md-preview"
                data-uaw-md-preview
                onContextMenu={fileLinkMenu.handleContextMenu}
              >
                <UawMarkdown text={displayedPreview.content || ''} onOpenFile={handlePreviewMdOpenFile} />
              </div>
            ) : (
              <div className={'uaw-code-preview uaw-files-code-box' + (wordWrap ? ' is-wrap' : '')}>
                {previewLines.map((ln, idx) => {
                  const start = effectiveHighlightLine
                  const end = effectiveHighlightEndLine || start
                  const isHit = Boolean(start && ln.no >= start && ln.no <= end)
                  const matchEntry = codeFindIndex.map.get(idx)
                  const localActiveIdx =
                    matchEntry &&
                    clampedCodeFindIdx >= matchEntry.baseGlobalIdx &&
                    clampedCodeFindIdx < matchEntry.baseGlobalIdx + matchEntry.ranges.length
                      ? clampedCodeFindIdx - matchEntry.baseGlobalIdx
                      : -1
                  const isFindActiveLine = activeFindLineIdx === idx
                  const lineHtml = matchEntry
                    ? renderHighlightedMatchLine(ln.text, matchEntry.ranges, localActiveIdx)
                    : ln.html
                  const lineRef = `${previewDisp.relPath || displayedPreview.name}:${ln.no}`
                  const assignRef = (el) => {
                    if (ln.no === start) highlightRef.current = el
                    if (isFindActiveLine) activeFindLineRef.current = el
                  }
                  return (
                    <div
                      key={ln.no}
                      ref={ln.no === start || isFindActiveLine ? assignRef : undefined}
                      className={
                        'uaw-code-line' +
                        (isHit ? ' is-hit' : '') +
                        (isFindActiveLine ? ' is-find-active' : '')
                      }
                    >
                      <button
                        type="button"
                        className="uaw-line-no uaw-line-no-btn"
                        title={`点击复制 ${lineRef}${onInsertToComposer ? '；Shift+点击直接 @引用到对话' : ''}`}
                        onClick={(e) => {
                          if (e.shiftKey && onInsertToComposer) {
                            onInsertToComposer(`@${lineRef} `)
                          } else {
                            copyText(lineRef, `ln-${ln.no}`, '已复制行位置')
                          }
                        }}
                      >
                        {ln.no}
                      </button>
                      {lineHtml != null ? (
                        <span className="uaw-line-text" dangerouslySetInnerHTML={{ __html: lineHtml }} />
                      ) : (
                        <span className="uaw-line-text">{ln.text || ' '}</span>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
      </section>
      {fileLinkMenu.overlay}
    </div>
  )
}

export function UawInspector({
  tab = 'git',
  onTabChange,
  openOptionalTabs = [],
  onAddInspectorTab,
  onCloseInspectorTab,
  width,
  isExpandedWidth = false,
  isFocusMode = false,
  onToggleExpandWidth,
  onToggleFocusMode,
  findTrigger = null,
  globalSearchTrigger = null,
  tabCommand = null,
  goToLineTrigger = null,
  onOpenGlobalSearch,
  onOpenQuickOpen,
  onOpenTabsChange,
  onActiveWorktreeChange,
  session = null,
  providerMeta = null,
  providers = [],
  sessions = [],
  parallelActiveSessions = [],
  pendingRequests = [],
  items = [],
  cwd = '',
  targetId = 'local',
  gitInfo = null,
  gitLoading = false,
  onRefreshGit,
  filePreview = null,
  filePreviewLoading = false,
  filePreviewError = '',
  onOpenFile,
  onClearFilePreview,
  onInsertToComposer,
  onQuoteToComposer,
  sideQuestion = null,
  onClearSideQuestionQuote,
  onCloseSideQuestion,
  onPromoteSideQuestion,
  onSelectSession,
  onCreateSubtopic,
  onNewSessionInCwd,
  onCreateWorktree,
  onDeleteWorktree,
  onUpdateWorktreeMeta,
  onClose,
}) {
  const validTabs = new Set(['git', 'files', 'terminal', 'artifacts', 'side-question'])
  const activeTab = validTabs.has(tab) ? tab : 'git'
  const visibleOptionalTabs = useMemo(
    () => normalizeOpenOptionalTabs(openOptionalTabs, activeTab),
    [openOptionalTabs, activeTab],
  )
  const visibleTabs = useMemo(
    () => [...PINNED_INSPECTOR_TABS, ...visibleOptionalTabs],
    [visibleOptionalTabs],
  )

  const asideRef = useRef(null)
  const [measuredWidth, setMeasuredWidth] = useState(() => (typeof width === 'number' ? width : 0))
  const [terminalOverrideCwd, setTerminalOverrideCwd] = useState('')
  const [sqActivity, setSqActivity] = useState({ turnCount: 0, busy: false, hasQuote: false })
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false)
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false)
  const [toolsShortcutsOpen, setToolsShortcutsOpen] = useState(false)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [addMenuAlign, setAddMenuAlign] = useState('left')
  const shortcutsRef = useRef(null)
  const shortcutsBtnRef = useRef(null)
  const toolsRef = useRef(null)
  const toolsBtnRef = useRef(null)
  const addMenuRef = useRef(null)
  const addMenuBtnRef = useRef(null)

  useEffect(() => {
    const seg = asideRef.current?.querySelector('.uaw-insp-seg')
    if (!seg) return
    const tabBtn = seg.querySelector(`[data-uaw-insp-tab="${activeTab}"]`)
    const target = tabBtn?.closest('.uaw-insp-tab-wrap') || tabBtn
    target?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [activeTab, visibleOptionalTabs.length])

  useEffect(() => {
    setAddMenuOpen(false)
  }, [activeTab])

  useEffect(() => {
    if (!shortcutsHelpOpen && !toolsMenuOpen && !addMenuOpen) return
    const onDown = (e) => {
      if (shortcutsHelpOpen && shortcutsRef.current && !shortcutsRef.current.contains(e.target)) {
        setShortcutsHelpOpen(false)
      }
      if (toolsMenuOpen && toolsRef.current && !toolsRef.current.contains(e.target)) {
        setToolsMenuOpen(false)
        setToolsShortcutsOpen(false)
      }
      if (addMenuOpen && addMenuRef.current && !addMenuRef.current.contains(e.target)) {
        setAddMenuOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (shortcutsHelpOpen) {
          e.stopPropagation()
          setShortcutsHelpOpen(false)
          shortcutsBtnRef.current?.focus()
        }
        if (toolsMenuOpen) {
          e.stopPropagation()
          setToolsMenuOpen(false)
          setToolsShortcutsOpen(false)
          toolsBtnRef.current?.focus()
        }
        if (addMenuOpen) {
          e.stopPropagation()
          setAddMenuOpen(false)
          addMenuBtnRef.current?.focus()
        }
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [shortcutsHelpOpen, toolsMenuOpen, addMenuOpen])

  const handleAddOptionalTab = useCallback(
    (tabId) => {
      setAddMenuOpen(false)
      if (onAddInspectorTab) onAddInspectorTab(tabId)
      else onTabChange?.(tabId)
    },
    [onAddInspectorTab, onTabChange],
  )

  const handleCloseOptionalTab = useCallback(
    (tabId) => {
      setAddMenuOpen(false)
      if (onCloseInspectorTab) onCloseInspectorTab(tabId)
      else if (activeTab === tabId) onTabChange?.('files')
    },
    [onCloseInspectorTab, activeTab, onTabChange],
  )

  const handleToggleAddMenu = useCallback(() => {
    setAddMenuOpen((prev) => {
      if (!prev) {
        const rect = addMenuBtnRef.current?.getBoundingClientRect?.()
        setAddMenuAlign(rect && rect.left + 210 > window.innerWidth - 8 ? 'right' : 'left')
      }
      return !prev
    })
  }, [])

  const handleTabListKeyDown = useCallback(
    (e) => {
      const focusedTab = e.target?.closest?.('[data-uaw-insp-tab]')?.getAttribute?.('data-uaw-insp-tab')
      const idx = visibleTabs.indexOf(focusedTab || activeTab)
      if (idx < 0) return
      let nextIdx = -1
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % visibleTabs.length
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length
      else if (e.key === 'Home') nextIdx = 0
      else if (e.key === 'End') nextIdx = visibleTabs.length - 1
      if (nextIdx < 0) return
      e.preventDefault()
      const nextId = visibleTabs[nextIdx]
      onTabChange?.(nextId)
      requestAnimationFrame(() => {
        asideRef.current?.querySelector(`[data-uaw-insp-tab="${nextId}"]`)?.focus()
      })
    },
    [visibleTabs, activeTab, onTabChange],
  )

  const handleHeaderMouseDown = useCallback((e) => {
    if (typeof window === 'undefined' || !window.__SILING_NATIVE_MAC_APP__) return
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    const target = e.target instanceof Element ? e.target : null
    if (!target || target.closest(MAC_TITLEBAR_INTERACTIVE_SEL)) return
    e.preventDefault()
    try {
      window.webkit?.messageHandlers?.nativeWorkspace?.postMessage({
        type: e.detail === 2 ? 'titlebarDoubleClick' : 'titlebarDrag',
      })
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const el = asideRef.current
    if (!el) return
    const sync = () => {
      const w = el.getBoundingClientRect().width
      if (w > 0) setMeasuredWidth(Math.round(w))
    }
    sync()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [isFocusMode])

  const effectivePanelWidth = measuredWidth || (typeof width === 'number' ? width : 0)
  const isWideLayout = Boolean(isFocusMode) || effectivePanelWidth >= INSPECTOR_WIDE_THRESHOLD

  useEffect(() => {
    if (isWideLayout) {
      setToolsMenuOpen(false)
      setToolsShortcutsOpen(false)
    } else {
      setShortcutsHelpOpen(false)
    }
  }, [isWideLayout])

  const effectiveCwd = cwd || session?.cwd || gitInfo?.cwd || ''
  const effectiveTargetId = targetId || session?.targetId || 'local'
  const repoRoot = gitInfo?.repoRoot || effectiveCwd
  const defaultRepoRoot = normalizeWorktreePath(repoRoot)

  // Shared worktree inspection state synced across Git & Files tabs
  const [selectedWorktreePath, setSelectedWorktreePath] = useState('')
  const [worktreeInspectCache, setWorktreeInspectCache] = useState({})
  const [copiedWtPath, setCopiedWtPath] = useState('')
  const [wtActionNotice, setWtActionNotice] = useState(null)
  const [compareTrigger, setCompareTrigger] = useState({ nonce: 0 })
  const inspectSeqRef = useRef(new Map())
  const wtNoticeTimerRef = useRef(null)

  useEffect(() => {
    setSelectedWorktreePath('')
    setWorktreeInspectCache({})
    setWtActionNotice(null)
    inspectSeqRef.current.clear()
  }, [defaultRepoRoot, effectiveTargetId])

  useEffect(() => {
    return () => {
      if (wtNoticeTimerRef.current) clearTimeout(wtNoticeTimerRef.current)
    }
  }, [])

  const inspectWorktree = useCallback(
    async (wtPath, { force = false } = {}) => {
      const norm = normalizeWorktreePath(wtPath)
      if (!norm || norm === defaultRepoRoot) return
      const prevEntry = worktreeInspectCache[norm]
      if (!force && prevEntry?.data && !prevEntry?.error) return
      const seq = (inspectSeqRef.current.get(norm) || 0) + 1
      inspectSeqRef.current.set(norm, seq)
      setWorktreeInspectCache((prev) => ({
        ...prev,
        [norm]: { ...(prev[norm] || {}), loading: true, error: '' },
      }))
      try {
        const data = await uawRpc('git.inspect', { cwd: wtPath, targetId: effectiveTargetId })
        if (inspectSeqRef.current.get(norm) !== seq) return
        setWorktreeInspectCache((prev) => ({
          ...prev,
          [norm]: { loading: false, data: data || null, error: '' },
        }))
      } catch (err) {
        if (inspectSeqRef.current.get(norm) !== seq) return
        setWorktreeInspectCache((prev) => ({
          ...prev,
          [norm]: { loading: false, data: null, error: err?.message || '无法读取工作树 Git 状态' },
        }))
      }
    },
    [defaultRepoRoot, effectiveTargetId, worktreeInspectCache],
  )

  const handleSelectWorktree = useCallback(
    (wtPath) => {
      const norm = normalizeWorktreePath(wtPath)
      setTerminalOverrideCwd('')
      if (!norm || norm === defaultRepoRoot) {
        setSelectedWorktreePath('')
        return
      }
      setSelectedWorktreePath(wtPath)
      void inspectWorktree(wtPath, { force: true })
    },
    [defaultRepoRoot, inspectWorktree],
  )

  const normSelectedWt = normalizeWorktreePath(selectedWorktreePath)
  const isInspectingOtherWt = Boolean(normSelectedWt && normSelectedWt !== defaultRepoRoot)
  const otherWtState = isInspectingOtherWt ? worktreeInspectCache[normSelectedWt] : null
  const activeGitInfo = isInspectingOtherWt ? otherWtState?.data || gitInfo : gitInfo
  const activeGitLoading = isInspectingOtherWt ? Boolean(otherWtState?.loading) : gitLoading
  const activeRepoRoot = isInspectingOtherWt ? selectedWorktreePath : repoRoot
  const effectiveViewCwd = selectedWorktreePath || effectiveCwd

  useEffect(() => {
    onActiveWorktreeChange?.({ cwd: effectiveViewCwd, repoRoot: activeRepoRoot })
  }, [effectiveViewCwd, activeRepoRoot, onActiveWorktreeChange])

  const mergedWorktrees = useMemo(() => {
    const raw =
      Array.isArray(gitInfo?.worktrees) && gitInfo.worktrees.length > 0
        ? gitInfo.worktrees
        : Array.isArray(activeGitInfo?.worktrees)
          ? activeGitInfo.worktrees
          : []
    return raw.map((wt, idx) => {
      const norm = normalizeWorktreePath(wt.path)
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
      return { ...wt, isPrimary: Boolean(wt.isPrimary) || idx === 0 }
    })
  }, [gitInfo?.worktrees, activeGitInfo?.worktrees, worktreeInspectCache])

  const sessionWtSummary = useMemo(
    () => summarizeSessionWorktrees(session, mergedWorktrees, defaultRepoRoot, effectiveCwd),
    [session, mergedWorktrees, defaultRepoRoot, effectiveCwd],
  )

  const activeWtMeta = useMemo(() => {
    const normActive = normalizeWorktreePath(effectiveViewCwd).replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1')
    return (
      sessionWtSummary.list.find(
        (wt) => normalizeWorktreePath(wt.path).replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1') === normActive,
      ) || null
    )
  }, [sessionWtSummary.list, effectiveViewCwd])

  const otherTouchedWt = useMemo(() => {
    if ((activeWtMeta?.sessionCount || 0) > 0 || (activeWtMeta?.writeToolCount || 0) > 0) return null
    const normActive = normalizeWorktreePath(effectiveViewCwd).replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1')
    return (
      sessionWtSummary.list.find((wt) => {
        const key = normalizeWorktreePath(wt.path).replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1')
        return key !== normActive && (wt.sessionCount > 0 || wt.writeToolCount > 0)
      }) || null
    )
  }, [sessionWtSummary.list, activeWtMeta, effectiveViewCwd])

  const canCompare =
    Boolean(activeGitInfo?.isGitRepo || gitInfo?.isGitRepo) &&
    (mergedWorktrees.length > 1 || (activeGitInfo?.branches || gitInfo?.branches || []).length > 1)

  const handleOpenCompare = useCallback(() => {
    onTabChange?.('git')
    setCompareTrigger((prev) => ({ nonce: prev.nonce + 1 }))
  }, [onTabChange])

  const sessionChanges = useMemo(() => {
    const normActive = normalizeWorktreePath(activeRepoRoot)
    const bucket = sessionWtSummary.byPath.get(normActive)
    if (bucket) return bucket.files
    return isInspectingOtherWt ? [] : extractSessionFileChanges(session, activeRepoRoot, effectiveCwd)
  }, [sessionWtSummary, activeRepoRoot, isInspectingOtherWt, session, effectiveCwd])

  const showWtNotice = useCallback((tone, text) => {
    if (wtNoticeTimerRef.current) clearTimeout(wtNoticeTimerRef.current)
    setWtActionNotice({ tone, text })
    if (tone === 'ok') {
      wtNoticeTimerRef.current = setTimeout(() => {
        setWtActionNotice((prev) => (prev?.text === text ? null : prev))
      }, 2600)
    }
  }, [])

  const handleCopyWorktreePath = useCallback(
    (wtPath) => {
      if (!wtPath) return
      navigator.clipboard
        ?.writeText(wtPath)
        .then(() => {
          setCopiedWtPath(wtPath)
          setTimeout(() => setCopiedWtPath((cur) => (cur === wtPath ? '' : cur)), 1400)
          showWtNotice('ok', '已复制工作区路径')
        })
        .catch(() => {
          showWtNotice('err', '复制路径失败，请手动复制')
        })
    },
    [showWtNotice],
  )

  const handleOpenExternalWorktree = useCallback(
    async (wtPath, app = 'auto') => {
      if (!wtPath || effectiveTargetId !== 'local') return
      try {
        const res = await uawRpc('files.openExternal', {
          filePath: wtPath,
          cwd: wtPath,
          app,
          targetId: effectiveTargetId,
        })
        showWtNotice('ok', `已在 ${res?.appName || (app === 'finder' ? 'Finder' : '外部工具')} 打开`)
      } catch (err) {
        showWtNotice('err', err?.message || '打开外部工具失败')
      }
    },
    [effectiveTargetId, showWtNotice],
  )
  const sessionCommands = useMemo(() => extractSessionCommands(session), [session])
  const failedCmdCount = useMemo(() => sessionCommands.filter((c) => c.failed).length, [sessionCommands])
  const sessionPlan = useMemo(() => extractSessionPlan(session), [session])
  const sessionArtifacts = useMemo(
    () => extractSessionArtifacts(session, repoRoot, effectiveCwd),
    [session, repoRoot, effectiveCwd],
  )

  const totalChangedFilesCount = useMemo(() => {
    const unique = new Set()
    if (
      Array.isArray(gitInfo?.stagedFiles) ||
      Array.isArray(gitInfo?.unstagedFiles) ||
      Array.isArray(gitInfo?.untrackedFiles)
    ) {
      for (const f of gitInfo.stagedFiles || []) unique.add(f.path)
      for (const f of gitInfo.unstagedFiles || []) unique.add(f.path)
      for (const f of gitInfo.untrackedFiles || []) unique.add(f.path)
    } else {
      for (const f of gitInfo?.dirtyFiles || []) unique.add(f.path)
    }
    for (const ch of sessionChanges) unique.add(ch.relPath || ch.path)
    return unique.size
  }, [gitInfo, sessionChanges])

  const openItemsCount = useMemo(
    () =>
      (Array.isArray(items) ? items : []).filter((it) => {
        const st = String(it?.status || 'open').toLowerCase()
        return st !== 'done' && st !== 'resolved' && st !== 'archived' && st !== 'closed'
      }).length,
    [items],
  )

  const inboxCount = pendingRequests.length + openItemsCount
  const artifactsBadgeCount = inboxCount > 0 ? inboxCount : sessionArtifacts.length + (sessionPlan ? 1 : 0)

  const handleOpenTerminalInCwd = useCallback(
    (targetPath) => {
      setTerminalOverrideCwd(targetPath || '')
      onTabChange?.('terminal')
    },
    [onTabChange],
  )

  const optionalTabMeta = {
    terminal: {
      id: 'terminal',
      label: '终端',
      title: undefined,
      icon: <TerminalIcon size={12} />,
      menuIcon: <TerminalIcon size={13} />,
      tabBadge:
        failedCmdCount > 0 ? (
          <span className="uaw-insp-tab-badge is-danger uaw-tabular">{failedCmdCount}</span>
        ) : sessionCommands.length > 0 ? (
          <span className="uaw-insp-tab-badge uaw-tabular">{sessionCommands.length}</span>
        ) : null,
      menuBadge:
        failedCmdCount > 0 ? (
          <span className="uaw-insp-tab-badge is-danger uaw-tabular">{failedCmdCount}</span>
        ) : sessionCommands.length > 0 ? (
          <span className="uaw-insp-tab-badge uaw-tabular">{sessionCommands.length}</span>
        ) : null,
    },
    artifacts: {
      id: 'artifacts',
      label: '产出',
      title: undefined,
      icon: <LayersIcon size={12} />,
      menuIcon: <LayersIcon size={13} />,
      tabBadge:
        artifactsBadgeCount > 0 ? (
          <span className={'uaw-insp-tab-badge uaw-tabular' + (inboxCount > 0 ? ' is-warn' : '')}>
            {artifactsBadgeCount}
          </span>
        ) : null,
      menuBadge:
        artifactsBadgeCount > 0 ? (
          <span className={'uaw-insp-tab-badge uaw-tabular' + (inboxCount > 0 ? ' is-warn' : '')}>
            {artifactsBadgeCount}
          </span>
        ) : null,
    },
    'side-question': {
      id: 'side-question',
      label: '追问',
      title: '侧边追问（选中对话文本按 ⌘E）',
      icon: <SideQuestionIcon size={12} />,
      menuIcon: <SideQuestionIcon size={13} />,
      tabBadge: sqActivity.busy ? (
        <span className="uaw-insp-tab-dot is-busy" aria-label="追问回答中" />
      ) : sqActivity.turnCount > 0 ? (
        <span className="uaw-insp-tab-badge uaw-tabular">{sqActivity.turnCount}</span>
      ) : sqActivity.hasQuote && activeTab !== 'side-question' ? (
        <span className="uaw-insp-tab-dot" aria-label="有待追问片段" />
      ) : null,
      menuBadge: sqActivity.busy ? (
        <>
          <span className="uaw-insp-tab-dot is-busy" aria-hidden="true" />
          <span className="uaw-insp-add-item-status">回答中</span>
        </>
      ) : sqActivity.turnCount > 0 ? (
        <span className="uaw-insp-tab-badge uaw-tabular">{sqActivity.turnCount}</span>
      ) : sqActivity.hasQuote ? (
        <span className="uaw-insp-tab-dot" aria-label="有待追问片段" />
      ) : null,
    },
  }

  return (
    <aside
      ref={asideRef}
      className={
        'uaw-inspector uaw-inspector-v2' +
        (isWideLayout ? ' is-wide' : '') +
        (isFocusMode ? ' is-focus' : '')
      }
      style={!isFocusMode && width ? { width: `${width}px` } : undefined}
      aria-label="右侧检视器与代码阅读画幅"
      data-uaw-inspector
      data-uaw-inspector-layout={isFocusMode ? 'focus' : isWideLayout ? 'wide' : 'compact'}
    >
      {/* Unified 44px Top Navigation Strip (aligns flush with main topbar) */}
      <header className="uaw-insp-tabs uaw-insp-header-v2" onMouseDown={handleHeaderMouseDown}>
        <div className="uaw-insp-nav">
          <div
            className="uaw-insp-seg"
            role="tablist"
            aria-label="右侧侧边栏视图"
            onKeyDown={handleTabListKeyDown}
          >
            {PINNED_INSPECTOR_TABS.map((id) => {
              if (id === 'git') {
                return (
                  <button
                    key="git"
                    type="button"
                    role="tab"
                    tabIndex={activeTab === 'git' ? 0 : -1}
                    aria-selected={activeTab === 'git'}
                    title={
                      sessionWtSummary.totalFiles > 0
                        ? `工作树 ${totalChangedFilesCount} 项改动 · 本会话改了 ${sessionWtSummary.totalFiles} 个文件（${sessionWtSummary.touchedCount} 个 Worktree）`
                        : `工作树 ${totalChangedFilesCount} 项改动`
                    }
                    data-uaw-insp-tab="git"
                    className={'uaw-insp-tab' + (activeTab === 'git' ? ' is-active' : '')}
                    onClick={() => {
                      setAddMenuOpen(false)
                      onTabChange?.('git')
                    }}
                  >
                    <GitBranchIcon size={12} />
                    <span>Git</span>
                    {totalChangedFilesCount > 0 && (
                      <span className="uaw-insp-tab-badge uaw-tabular">{totalChangedFilesCount}</span>
                    )}
                  </button>
                )
              }
              return (
                <button
                  key="files"
                  type="button"
                  role="tab"
                  tabIndex={activeTab === 'files' ? 0 : -1}
                  aria-selected={activeTab === 'files'}
                  data-uaw-insp-tab="files"
                  className={'uaw-insp-tab' + (activeTab === 'files' ? ' is-active' : '')}
                  onClick={() => {
                    setAddMenuOpen(false)
                    onTabChange?.('files')
                  }}
                >
                  <FileIcon size={12} />
                  <span>文件</span>
                </button>
              )
            })}

            {visibleOptionalTabs.map((id) => {
              const meta = optionalTabMeta[id]
              if (!meta) return null
              const isActive = activeTab === id
              return (
                <div
                  key={id}
                  role="presentation"
                  className={'uaw-insp-tab-wrap' + (isActive ? ' is-active' : '')}
                >
                  <button
                    type="button"
                    role="tab"
                    tabIndex={isActive ? 0 : -1}
                    aria-selected={isActive}
                    title={meta.title}
                    data-uaw-insp-tab={id}
                    className={'uaw-insp-tab is-closable' + (isActive ? ' is-active' : '')}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault()
                        handleCloseOptionalTab(id)
                      }
                    }}
                    onClick={() => {
                      setAddMenuOpen(false)
                      onTabChange?.(id)
                    }}
                  >
                    {meta.icon}
                    <span>{meta.label}</span>
                    {meta.tabBadge}
                  </button>
                  <button
                    type="button"
                    className="uaw-insp-tab-close"
                    data-uaw-insp-tab-close={id}
                    title={'关闭' + meta.label}
                    aria-label={'关闭' + meta.label}
                    onClick={(e) => {
                      e.stopPropagation()
                      handleCloseOptionalTab(id)
                    }}
                  >
                    <CloseIcon size={10} />
                  </button>
                </div>
              )
            })}
          </div>

          <div className="uaw-insp-add-wrap" ref={addMenuRef}>
            <button
              ref={addMenuBtnRef}
              type="button"
              className={'uaw-ghost-icon uaw-insp-add-btn' + (addMenuOpen ? ' is-active' : '')}
              data-uaw-insp-add-tab=""
              title="新增侧边栏页面"
              aria-label="新增侧边栏页面"
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              onClick={handleToggleAddMenu}
            >
              <PlusIcon size={13} />
            </button>
            {addMenuOpen && (
              <div
                className={'uaw-menu-pop uaw-insp-add-pop' + (addMenuAlign === 'right' ? ' is-align-right' : '')}
                role="menu"
                aria-label="新增侧边栏页面"
                data-uaw-insp-add-menu=""
              >
                {OPTIONAL_INSPECTOR_TABS.map((id) => {
                  const meta = optionalTabMeta[id]
                  if (!meta) return null
                  const isOpen = visibleOptionalTabs.includes(id)
                  return (
                    <button
                      key={id}
                      type="button"
                      role="menuitem"
                      data-uaw-insp-add-item={id}
                      className={'uaw-menu-item uaw-insp-add-item' + (isOpen ? ' is-open' : '')}
                      onClick={() => handleAddOptionalTab(id)}
                    >
                      {meta.menuIcon}
                      <span>{meta.label}</span>
                      <span className="uaw-insp-add-item-meta">
                        {meta.menuBadge}
                        {isOpen && <CheckIcon size={12} className="uaw-menu-check" />}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        <div className="uaw-insp-head-acts">
          {isWideLayout ? (
            <>
              {onOpenGlobalSearch && (
                <button
                  type="button"
                  className="uaw-ghost-icon uaw-insp-head-btn"
                  data-uaw-insp-global-search=""
                  title="全局搜索工作区代码 (⇧⌘F)"
                  aria-label="全局搜索工作区代码"
                  onClick={() => onOpenGlobalSearch()}
                >
                  <SearchIcon size={14} />
                </button>
              )}
              <div className="uaw-shortcuts-pop-wrap" ref={shortcutsRef}>
                <button
                  ref={shortcutsBtnRef}
                  type="button"
                  className={'uaw-ghost-icon uaw-insp-head-btn uaw-kbd-hint-btn' + (shortcutsHelpOpen ? ' is-active' : '')}
                  title="查看代码阅读与搜索快捷键"
                  aria-label="快捷键列表"
                  aria-expanded={shortcutsHelpOpen}
                  onClick={() => setShortcutsHelpOpen((v) => !v)}
                >
                  <span>?</span>
                </button>
                {shortcutsHelpOpen && (
                  <div className="uaw-shortcuts-pop" role="dialog" aria-label="代码阅读快捷键">
                    <div className="uaw-shortcuts-pop-title">代码与搜索快捷键</div>
                    <div className="uaw-shortcuts-list">
                      <div className="uaw-shortcut-row">
                        <span>当前标签页内查找</span>
                        <kbd>⌘F</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>下一个 / 上一个匹配</span>
                        <kbd>⌘G / ⇧⌘G</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>全局搜索工作区</span>
                        <kbd>⇧⌘F</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>快速打开文件</span>
                        <kbd>⌘P</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>跳转到指定行</span>
                        <kbd>⌃G</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>切换上/下标签页</span>
                        <kbd>⌥[ / ⌥]</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>关闭当前代码标签</span>
                        <kbd>⌥W</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>隐藏 / 显示对话全画幅</span>
                        <kbd>⇧⌘\</kbd>
                      </div>
                    </div>
                    {onOpenQuickOpen && (
                      <button
                        type="button"
                        className="uaw-tiny-btn is-accent uaw-shortcuts-quick-btn"
                        onClick={() => {
                          setShortcutsHelpOpen(false)
                          onOpenQuickOpen('')
                        }}
                      >
                        打开快速跳转 (⌘P)
                      </button>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="uaw-shortcuts-pop-wrap" ref={toolsRef}>
              <button
                ref={toolsBtnRef}
                type="button"
                className={'uaw-ghost-icon uaw-insp-head-btn' + (toolsMenuOpen ? ' is-active' : '')}
                data-uaw-insp-tools-menu=""
                title="侧边栏工具与快捷键"
                aria-label="侧边栏工具与快捷键"
                aria-haspopup="menu"
                aria-expanded={toolsMenuOpen}
                onClick={() => {
                  setToolsMenuOpen((v) => !v)
                  setToolsShortcutsOpen(false)
                }}
              >
                <MoreHorizontalIcon size={15} />
              </button>
              {toolsMenuOpen && (
                <div className="uaw-menu-pop uaw-insp-tools-pop" role="menu" aria-label="侧边栏工具">
                  {onOpenGlobalSearch && (
                    <button
                      type="button"
                      role="menuitem"
                      className="uaw-menu-item"
                      data-uaw-insp-global-search=""
                      onClick={() => {
                        setToolsMenuOpen(false)
                        onOpenGlobalSearch()
                      }}
                    >
                      <SearchIcon size={14} />
                      <span>全局搜索工作区</span>
                      <span className="uaw-insp-menu-kbd">⇧⌘F</span>
                    </button>
                  )}
                  {onOpenQuickOpen && (
                    <button
                      type="button"
                      role="menuitem"
                      className="uaw-menu-item"
                      onClick={() => {
                        setToolsMenuOpen(false)
                        onOpenQuickOpen('')
                      }}
                    >
                      <FileCodeIcon size={14} />
                      <span>快速打开文件</span>
                      <span className="uaw-insp-menu-kbd">⌘P</span>
                    </button>
                  )}
                  <div className="uaw-menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className={'uaw-menu-item' + (toolsShortcutsOpen ? ' is-selected' : '')}
                    aria-expanded={toolsShortcutsOpen}
                    onClick={() => setToolsShortcutsOpen((v) => !v)}
                  >
                    <span className="uaw-insp-kbd-q">?</span>
                    <span>代码与搜索快捷键</span>
                    <ChevronRightIcon
                      size={12}
                      className={'uaw-insp-menu-chev' + (toolsShortcutsOpen ? ' is-open' : '')}
                    />
                  </button>
                  {toolsShortcutsOpen && (
                    <div className="uaw-insp-tools-shortcuts">
                      <div className="uaw-shortcut-row">
                        <span>标签页内查找</span>
                        <kbd>⌘F</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>全局搜索</span>
                        <kbd>⇧⌘F</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>快速打开文件</span>
                        <kbd>⌘P</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>跳转指定行</span>
                        <kbd>⌃G</kbd>
                      </div>
                      <div className="uaw-shortcut-row">
                        <span>全画幅切换</span>
                        <kbd>⇧⌘\</kbd>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {onToggleExpandWidth && (
            <button
              type="button"
              className={'uaw-ghost-icon uaw-insp-head-btn' + (isExpandedWidth && !isFocusMode ? ' is-active' : '')}
              data-uaw-insp-expand
              title={
                isFocusMode
                  ? '退出全画幅，切换为对话 + 代码左右分栏'
                  : isWideLayout
                    ? '还原默认侧栏宽度'
                    : '展开宽屏分栏阅读'
              }
              aria-label={isFocusMode ? '退出全画幅，切换左右分栏' : isWideLayout ? '还原检视器宽度' : '展开宽屏分栏阅读'}
              aria-pressed={Boolean(isExpandedWidth && !isFocusMode)}
              onClick={onToggleExpandWidth}
            >
              <ColumnsIcon size={14} />
            </button>
          )}

          {onToggleFocusMode && (
            <button
              type="button"
              className={'uaw-ghost-icon uaw-insp-head-btn' + (isFocusMode ? ' is-active' : '')}
              data-uaw-insp-focus=""
              title={isFocusMode ? '退出全画幅，恢复显示对话区域 (⇧⌘\\)' : '全画幅查看侧边栏 (⇧⌘\\)'}
              aria-label={isFocusMode ? '恢复显示对话' : '全画幅查看侧边栏'}
              aria-pressed={isFocusMode}
              onClick={onToggleFocusMode}
            >
              {isFocusMode ? <MinimizeIcon size={14} /> : <MaximizeIcon size={14} />}
            </button>
          )}

          <button
            type="button"
            className="uaw-ghost-icon uaw-insp-head-btn is-active uaw-insp-panel-toggle"
            data-uaw-inspector-toggle
            title="收起右侧侧边栏"
            aria-label="收起右侧侧边栏"
            aria-pressed={true}
            onClick={onClose}
          >
            <PanelRightIcon size={15} />
          </button>
        </div>
      </header>

      {/* Global Worktree Context Bar: single source of truth above Git / Files / Terminal / Artifacts */}
      {activeTab !== 'side-question' && (effectiveViewCwd || mergedWorktrees.length > 0) && (
        <div className="uaw-wt-context-bar" data-uaw-wt-context-bar="">
          <div className="uaw-wt-context-row">
            <div className="uaw-wt-context-main">
              {mergedWorktrees.length > 1 ? (
                <>
                  <GitBranchIcon size={12} className="uaw-wt-ctx-ic" />
                  <select
                    className="uaw-wt-context-select"
                    data-uaw-wt-global-select=""
                    aria-label="切换当前审阅的 Worktree"
                    title={`${activeGitInfo?.branch || shortCwd(effectiveViewCwd)} · ${effectiveViewCwd}`}
                    value={activeWtMeta ? normalizeWorktreePath(activeWtMeta.path) : normalizeWorktreePath(effectiveViewCwd)}
                    onChange={(e) => {
                      const nextNorm = e.target.value
                      const hit = sessionWtSummary.list.find((wt) => normalizeWorktreePath(wt.path) === nextNorm)
                      handleSelectWorktree(hit ? hit.path : nextNorm)
                    }}
                  >
                    {!activeWtMeta && effectiveViewCwd && (
                      <option value={normalizeWorktreePath(effectiveViewCwd)}>{shortCwd(effectiveViewCwd)}</option>
                    )}
                    {sessionWtSummary.list.map((wt) => {
                      const parts = [
                        `${wt.branch || (wt.detached ? 'detached' : 'worktree')}${wt.isPrimary ? ' (主)' : ''}`,
                      ]
                      if (wt.signalLabel) parts.push(wt.signalLabel)
                      if (wt.dirtyCount > 0) parts.push(`${wt.dirtyCount} 改`)
                      const sp = wt.shortPath || shortenWorktreePathLabel(wt.path, defaultRepoRoot)
                      if (sp) parts.push(sp)
                      return (
                        <option key={wt.path} value={normalizeWorktreePath(wt.path)}>
                          {parts.join(' · ')}
                        </option>
                      )
                    })}
                  </select>
                </>
              ) : (
                <div className="uaw-wt-context-static" title={effectiveViewCwd}>
                  <GitBranchIcon size={12} className="uaw-wt-ctx-ic" />
                  <span className="uaw-wt-context-branch">
                    {activeGitInfo?.isGitRepo === false
                      ? `${shortCwd(effectiveViewCwd)}（非 Git 仓）`
                      : activeGitInfo?.branch || shortCwd(effectiveViewCwd)}
                  </span>
                </div>
              )}
              {activeGitInfo?.isGitRepo && ((activeGitInfo.ahead || 0) > 0 || (activeGitInfo.behind || 0) > 0) && (
                <span
                  className="uaw-wt-sync-badge uaw-tabular"
                  title={`领先上游 ${activeGitInfo.ahead || 0} 个提交，落后 ${activeGitInfo.behind || 0} 个提交`}
                >
                  {(activeGitInfo.ahead || 0) > 0 ? `↑${activeGitInfo.ahead}` : ''}
                  {(activeGitInfo.ahead || 0) > 0 && (activeGitInfo.behind || 0) > 0 ? ' ' : ''}
                  {(activeGitInfo.behind || 0) > 0 ? `↓${activeGitInfo.behind}` : ''}
                </span>
              )}
              {activeWtMeta?.signalLabel && (
                <span
                  className={
                    'uaw-wt-session-pill uaw-tabular' +
                    (activeWtMeta.confidence === 'command'
                      ? ' is-cmd'
                      : activeWtMeta.confidence === 'read'
                        ? ' is-read'
                        : '')
                  }
                  title={
                    activeWtMeta.confidence === 'write'
                      ? `本会话修改了 ${activeWtMeta.sessionCount || activeWtMeta.writeToolCount} 个文件`
                      : activeWtMeta.confidence === 'command'
                        ? `本会话在此 Worktree 执行了 ${activeWtMeta.commandCount} 次命令`
                        : activeWtMeta.confidence === 'read'
                          ? `本会话浏览了 ${activeWtMeta.readCount} 个文件`
                          : '当前会话已关联此 Worktree'
                  }
                >
                  {activeWtMeta.signalLabel}
                </span>
              )}
            </div>
            <div className="uaw-wt-context-acts">
              {canCompare && activeTab !== 'git' && (
                <button
                  type="button"
                  className="uaw-wt-compare-btn"
                  data-uaw-wt-compare-open=""
                  title="对比两个 Worktree 或分支的差异"
                  onClick={handleOpenCompare}
                >
                  <SwapIcon size={11} />
                  <span>对比</span>
                </button>
              )}
              <WorktreeQuickActions
                path={effectiveViewCwd}
                targetId={effectiveTargetId}
                copiedPath={copiedWtPath}
                onCopyPath={handleCopyWorktreePath}
                onOpenExternal={handleOpenExternalWorktree}
                compact
              />
            </div>
          </div>

          {otherTouchedWt && (
            <div className="uaw-wt-jump-hint is-bar" data-uaw-wt-jump-hint="">
              <GitBranchIcon size={11} />
              <span className="uaw-wt-jump-text" title={otherTouchedWt.path}>
                本会话改了 <strong>{otherTouchedWt.branch || otherTouchedWt.shortPath}</strong> ({otherTouchedWt.sessionCount || otherTouchedWt.writeToolCount})
              </span>
              <button
                type="button"
                className="uaw-tiny-btn is-accent"
                onClick={() => handleSelectWorktree(otherTouchedWt.path)}
              >
                切换
              </button>
            </div>
          )}
        </div>
      )}

      <div className="uaw-insp-body uaw-insp-body-v2">
        {wtActionNotice && (
          <div
            className={'uaw-wt-action-notice is-' + wtActionNotice.tone}
            role={wtActionNotice.tone === 'err' ? 'alert' : 'status'}
            data-uaw-wt-notice=""
          >
            <span>{wtActionNotice.text}</span>
            <button
              type="button"
              className="uaw-alert-close"
              aria-label="关闭提示"
              onClick={() => setWtActionNotice(null)}
            >
              <CloseIcon size={11} />
            </button>
          </div>
        )}
        {activeTab === 'git' ? (
          <UawGitPanel
            gitInfo={gitInfo}
            gitLoading={gitLoading}
            isWide={isWideLayout}
            findTrigger={activeTab === 'git' ? findTrigger : null}
            tabCommand={activeTab === 'git' ? tabCommand : null}
            onToggleExpandWidth={onToggleExpandWidth}
            session={session}
            cwd={effectiveCwd}
            targetId={effectiveTargetId}
            selectedWorktreePath={selectedWorktreePath}
            onSelectWorktree={handleSelectWorktree}
            worktreeInspectCache={worktreeInspectCache}
            onInspectWorktree={inspectWorktree}
            activeGitInfo={activeGitInfo}
            activeGitLoading={activeGitLoading}
            sessionWtSummary={sessionWtSummary}
            onCopyWorktreePath={handleCopyWorktreePath}
            copiedWtPath={copiedWtPath}
            onOpenExternalWorktree={handleOpenExternalWorktree}
            compareTrigger={compareTrigger}
            onRefreshGit={onRefreshGit}
            onOpenFile={onOpenFile}
            onInsertToComposer={onInsertToComposer}
            onOpenTerminalInCwd={handleOpenTerminalInCwd}
            onNewSessionInCwd={onNewSessionInCwd}
            onCreateWorktree={onCreateWorktree}
            onDeleteWorktree={onDeleteWorktree}
            onUpdateWorktreeMeta={onUpdateWorktreeMeta}
          />
        ) : activeTab === 'files' ? (
          <FileExplorerPane
            cwd={effectiveCwd}
            repoRoot={repoRoot}
            targetId={effectiveTargetId}
            gitInfo={activeGitInfo}
            selectedWorktreePath={selectedWorktreePath}
            onSelectWorktree={handleSelectWorktree}
            sessionWtSummary={sessionWtSummary}
            onCopyWorktreePath={handleCopyWorktreePath}
            copiedWtPath={copiedWtPath}
            onOpenExternalWorktree={handleOpenExternalWorktree}
            sessionChanges={sessionChanges}
            filePreview={filePreview}
            filePreviewLoading={filePreviewLoading}
            filePreviewError={filePreviewError}
            isWide={isWideLayout}
            findTrigger={activeTab === 'files' ? findTrigger : null}
            globalSearchTrigger={globalSearchTrigger}
            tabCommand={activeTab === 'files' ? tabCommand : null}
            goToLineTrigger={goToLineTrigger}
            onOpenTabsChange={onOpenTabsChange}
            onToggleExpandWidth={onToggleExpandWidth}
            onOpenFile={onOpenFile}
            onClearFilePreview={onClearFilePreview}
            onInsertToComposer={onInsertToComposer}
            onOpenTerminalInCwd={handleOpenTerminalInCwd}
          />
        ) : activeTab === 'terminal' ? (
          <UawTerminalPanel
            session={session}
            cwd={effectiveViewCwd}
            targetId={effectiveTargetId}
            overrideCwd={terminalOverrideCwd}
            onClearOverrideCwd={() => setTerminalOverrideCwd('')}
            onInsertToComposer={onInsertToComposer}
            onCommandCompleted={() => onRefreshGit?.()}
          />
        ) : activeTab === 'artifacts' ? (
          <UawArtifactsPanel
            session={session}
            cwd={effectiveViewCwd}
            repoRoot={activeRepoRoot}
            sessions={sessions}
            parallelActiveSessions={parallelActiveSessions}
            pendingRequests={pendingRequests}
            items={items}
            onOpenFile={onOpenFile}
            onSelectSession={onSelectSession}
            onCreateSubtopic={onCreateSubtopic}
            onInsertToComposer={onInsertToComposer}
          />
        ) : null}

        <UawSideQuestionPanel
          variant="docked"
          keepMounted={true}
          open={activeTab === 'side-question'}
          quote={sideQuestion?.quote || ''}
          turnId={sideQuestion?.turnId || ''}
          nonce={sideQuestion?.nonce || 0}
          session={session}
          providerMeta={providerMeta}
          providers={providers}
          cwd={effectiveCwd}
          onClose={onCloseSideQuestion || onClose}
          onClearQuote={onClearSideQuestionQuote}
          onQuoteToComposer={onQuoteToComposer}
          onOpenFile={onOpenFile}
          onPromoteToSubtopic={onPromoteSideQuestion}
          onActivityChange={setSqActivity}
        />
      </div>
    </aside>
  )
}
