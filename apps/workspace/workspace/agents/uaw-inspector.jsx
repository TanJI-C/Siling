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
import { UawMarkdown } from './uaw-markdown.jsx'
import {
  INSPECTOR_WIDE_THRESHOLD,
  compileSearchMatcher,
  extractSessionArtifacts,
  extractSessionCommands,
  extractSessionPlan,
  findLineMatchRanges,
  groupGrepMatchesByFile,
  highlightCodeLine,
  inferLanguageFromPath,
  renderHighlightedMatchLine,
  resolveCodeFileBadge,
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
  RefreshIcon,
  SearchIcon,
  SideQuestionIcon,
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
import { UawArtifactsPanel } from './uaw-inspector-artifacts.jsx'
import { UawSideQuestionPanel } from './uaw-side-question.jsx'

const FILES_SIDEBAR_WIDTH_KEY = 'uaw.files.sidebarWidth.v1'
const GLOBAL_SEARCH_HISTORY_KEY = 'uaw.globalSearch.history.v1'
const DEFAULT_FILES_SIDEBAR_WIDTH = 264
const MIN_FILES_SIDEBAR_WIDTH = 190
const MAX_FILES_SIDEBAR_WIDTH = 460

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
  onToggleDir,
  onOpenFile,
  onInsertToComposer,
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
        return (
          <React.Fragment key={d.path}>
            <div className="uaw-tree-row-wrap" style={{ '--uaw-tree-depth': depth }}>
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
                onToggleDir={onToggleDir}
                onOpenFile={onOpenFile}
                onInsertToComposer={onInsertToComposer}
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
        return (
          <div
            key={f.path}
            className={'uaw-tree-row-wrap' + (isActive ? ' is-active' : '')}
            style={{ '--uaw-tree-depth': depth }}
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

function FileExplorerPane({
  cwd: sessionCwd = '',
  repoRoot = '',
  targetId = 'local',
  gitInfo = null,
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
  onInsertToComposer,
}) {
  const [browseCwdOverride, setBrowseCwdOverride] = useState('')
  const [query, setQuery] = useState('')
  const [explorerMode, setExplorerMode] = useState('tree') // 'tree' | 'grep' | 'files' | 'session'
  const [explorerCollapsed, setExplorerCollapsed] = useState(false)
  const [searchItems, setSearchItems] = useState([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState('')

  // VS Code Multi-Tab Open Files state
  const [openTabs, setOpenTabs] = useState([]) // Array<{ path, name, language, relativePath, preview }>
  const [activeTabPath, setActiveTabPath] = useState('')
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

  // Resizable internal left explorer width in wide split mode
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredSidebarWidth(
      FILES_SIDEBAR_WIDTH_KEY,
      DEFAULT_FILES_SIDEBAR_WIDTH,
      MIN_FILES_SIDEBAR_WIDTH,
      MAX_FILES_SIDEBAR_WIDTH,
    ),
  )
  const [resizingSplit, setResizingSplit] = useState(false)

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

  // Previewer Markdown render toggle & feedback
  const [previewRenderMd, setPreviewRenderMd] = useState(false)
  const [copiedKey, setCopiedKey] = useState('')
  const highlightRef = useRef(null)

  const worktrees = useMemo(() => (Array.isArray(gitInfo?.worktrees) ? gitInfo.worktrees : []), [gitInfo?.worktrees])
  const cwd = browseCwdOverride || sessionCwd

  useEffect(() => {
    setBrowseCwdOverride('')
  }, [sessionCwd, targetId])

  // Notify parent of open tabs (for Quick Open `⌘P` recent/open tabs list)
  useEffect(() => {
    onOpenTabsChange?.(openTabs.map((t) => ({ path: t.path, name: t.name, relativePath: t.relativePath })))
  }, [openTabs, onOpenTabsChange])

  // Sync incoming `filePreview` into VS Code open tabs
  useEffect(() => {
    if (!filePreview?.path) return
    setJumpHighlightLine(null)
    setActiveTabPath(filePreview.path)
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.path === filePreview.path)
      const entry = {
        path: filePreview.path,
        name: filePreview.name || filePreview.path.split('/').pop() || 'file',
        language: filePreview.language || '',
        relativePath: filePreview.relativePath || '',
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

  const displayedPreview = useMemo(() => {
    if (activeTabPath) {
      if (filePreview?.path === activeTabPath) return filePreview
      const tab = openTabs.find((t) => t.path === activeTabPath)
      if (tab?.preview) return tab.preview
    }
    return filePreview
  }, [activeTabPath, filePreview, openTabs])

  const canRenderMd = isMarkdownPreview(displayedPreview)
  const isRenderedMdMode = Boolean(previewRenderMd && canRenderMd)

  // External triggers: In-Tab Find (`⌘F`), Global Search (`⇧⌘F`), Go-to-Line (`⌃G`), Tab Nav (`⌥[`/`⌥]`/`⌥W`)
  const lastFindNonceRef = useRef(0)
  useEffect(() => {
    if (!findTrigger?.nonce || findTrigger.nonce === lastFindNonceRef.current) return
    lastFindNonceRef.current = findTrigger.nonce
    if (findTrigger.initialQuery) setCodeFindQuery(findTrigger.initialQuery)
    setCodeFindOpen(true)
    setCodeFindFocusNonce((n) => n + 1)
  }, [findTrigger])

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
    if (goToLineTrigger.line && displayedPreview) {
      setPreviewRenderMd(false)
      setJumpHighlightLine(goToLineTrigger.line)
    }
  }, [goToLineTrigger, displayedPreview])

  const handleCloseTab = useCallback(
    (tabPath, e) => {
      e?.stopPropagation?.()
      setOpenTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === tabPath)
        const next = prev.filter((t) => t.path !== tabPath)
        if (activeTabPath === tabPath) {
          const fallback = next[Math.min(idx, next.length - 1)] || null
          setActiveTabPath(fallback?.path || '')
        }
        return next
      })
    },
    [activeTabPath],
  )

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
    () => groupGrepMatchesByFile(grepMatches, browseCwdOverride || repoRoot, cwd),
    [grepMatches, browseCwdOverride, repoRoot, cwd],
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

  const copyText = (text, key) => {
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedKey(key)
        setTimeout(() => setCopiedKey(''), 1400)
      })
      .catch(() => {})
  }

  const activePreviewPath = displayedPreview?.path || ''
  const previewDisp = useMemo(
    () => formatDisplayPath(displayedPreview?.path || displayedPreview?.relativePath || '', repoRoot, cwd),
    [displayedPreview?.path, displayedPreview?.relativePath, repoRoot, cwd],
  )

  const handleRevealInFinder = async () => {
    if (!displayedPreview?.path || targetId !== 'local') return
    try {
      await uawRpc('files.reveal', { filePath: displayedPreview.path, cwd, targetId })
    } catch {
      // Ignore reveal errors gracefully
    }
  }

  const hasActiveGrepFilters = Boolean(grepInclude.trim() || grepExclude.trim())
  const explorerStyle = isWide && !explorerCollapsed ? { width: `${sidebarWidth}px` } : undefined

  return (
    <div
      className={
        'uaw-files-pane' +
        (isWide ? ' is-split' : '') +
        (resizingSplit ? ' is-resizing-split' : '')
      }
      data-uaw-files-pane
      data-uaw-files-layout={isWide ? 'split' : 'stacked'}
    >
      {/* Left Explorer & Global Search Sidebar */}
      <section
        className={'uaw-files-explorer' + (explorerCollapsed && displayedPreview ? ' is-collapsed' : '')}
        style={explorerStyle}
      >
        {/* Mode Switcher Pills */}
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

            {/* Optional Worktree Root Switcher when repo has multiple worktrees */}
            {worktrees.length > 1 && (
              <div className="uaw-files-wt-switch">
                <GitBranchIcon size={11} />
                <select
                  className="uaw-files-wt-select"
                  aria-label="切换要浏览或搜索的 Worktree 目录"
                  value={cwd}
                  onChange={(e) => setBrowseCwdOverride(e.target.value)}
                >
                  {worktrees.map((wt) => (
                    <option key={wt.path} value={wt.path}>
                      {wt.branch || (wt.detached ? 'detached' : 'worktree')}
                      {wt.isPrimary ? ' (主仓库)' : ''}
                    </option>
                  ))}
                </select>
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
                    <div className="uaw-files-empty">
                      输入关键字在全工作区快速检索，支持 <code>Aa</code> 大小写、<code>ab</code> 全词、<code>.*</code> 正则与文件过滤。
                    </div>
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
                        return (
                          <div key={group.key} className="uaw-grep-file-group">
                            <button
                              type="button"
                              className="uaw-grep-file-head"
                              aria-expanded={isOpen}
                              title={group.relPath}
                              onClick={() =>
                                setCollapsedGrepFiles((prev) => ({
                                  ...prev,
                                  [group.key]: !prev[group.key],
                                }))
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
                                  const html = renderGrepSnippetHtml(m.text, m.ranges, globalMatcherState.regex)
                                  return (
                                    <button
                                      key={`${m.path}:${m.line}:${idx}`}
                                      type="button"
                                      className={'uaw-grep-hit-row' + (isSelected ? ' is-selected' : '')}
                                      title={`${group.relPath}:${m.line}`}
                                      onClick={() => {
                                        setSelectedGrepFlatIdx(myIdx)
                                        openGrepMatch(m)
                                      }}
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
                    return (
                      <button
                        key={ch.key}
                        type="button"
                        className={'uaw-files-row is-compact' + (isActive ? ' is-active' : '')}
                        title={ch.path}
                        onClick={() => onOpenFile?.({ filePath: ch.path, cwd })}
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
                    <div className="uaw-files-dir-crumb" title={cwd}>
                      <FolderOpenIcon size={12} />
                      <span>{shortCwd(cwd)}</span>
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
                      repoRoot={browseCwdOverride || repoRoot}
                      cwd={cwd}
                      onToggleDir={toggleTreeDir}
                      onOpenFile={onOpenFile}
                      onInsertToComposer={onInsertToComposer}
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
                  return (
                    <div key={targetFile} className="uaw-tree-row-wrap">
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
      <section className="uaw-files-preview-card" data-uaw-file-preview>
        {/* VS Code-style Editor Tab Bar when multiple files are opened */}
        {openTabs.length > 0 && (
          <div className="uaw-editor-tabs" role="tablist" aria-label="已打开的文件标签">
            {openTabs.map((t) => {
              const isActive = t.path === activePreviewPath
              const disp = formatDisplayPath(t.path, repoRoot, cwd)
              const stRaw = dirtyStatusMap.get(disp.relPath) || ''
              const stPill = stRaw ? normalizeStatusPill(stRaw) : null
              return (
                <div
                  key={t.path}
                  role="tab"
                  aria-selected={isActive}
                  className={'uaw-editor-tab' + (isActive ? ' is-active' : '')}
                  title={`${disp.relPath || t.path}（⌥[ / ⌥] 切换，⌥W 关闭）`}
                  onClick={() => {
                    setActiveTabPath(t.path)
                    if (filePreview?.path !== t.path && !t.preview) {
                      onOpenFile?.({ filePath: t.path, cwd })
                    }
                  }}
                >
                  <CodeFileBadge fileName={t.name} />
                  <span className={'uaw-editor-tab-name' + (stPill ? ` is-git-${stPill.tone}` : '')}>
                    {t.name}
                  </span>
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

        <div className="uaw-files-preview-head">
          <div className="uaw-files-preview-title">
            <FileCodeIcon size={13} className="uaw-files-file-ic" />
            <strong title={displayedPreview?.path || ''}>
              {displayedPreview ? displayedPreview.name : '代码阅读画幅'}
            </strong>
            {displayedPreview?.language && displayedPreview.language !== 'text' && (
              <span className="uaw-tag">{displayedPreview.language}</span>
            )}
            {effectiveHighlightLine && (
              <span className="uaw-files-line-badge uaw-tabular">
                L{effectiveHighlightLine}
                {effectiveHighlightEndLine && effectiveHighlightEndLine !== effectiveHighlightLine
                  ? `–L${effectiveHighlightEndLine}`
                  : ''}
              </span>
            )}
          </div>
          <div className="uaw-files-preview-acts">
            {displayedPreview && !displayedPreview.binary && (
              <>
                <button
                  type="button"
                  className={'uaw-ghost-icon is-sm' + (codeFindOpen ? ' is-active' : '')}
                  data-uaw-code-find-toggle=""
                  title="在当前文件中查找关键词 (⌘F)"
                  aria-label="在当前文件中查找"
                  onClick={() => {
                    setCodeFindOpen((v) => !v)
                    setCodeFindFocusNonce((n) => n + 1)
                  }}
                >
                  <SearchIcon size={12} />
                </button>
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
                {!isRenderedMdMode && (
                  <button
                    type="button"
                    className={'uaw-ghost-icon is-sm' + (wordWrap ? ' is-active' : '')}
                    title={wordWrap ? '关闭自动换行' : '开启代码自动换行'}
                    aria-pressed={wordWrap}
                    onClick={() => setWordWrap((v) => !v)}
                  >
                    <WrapTextIcon size={12} />
                  </button>
                )}
                {onInsertToComposer && (
                  <button
                    type="button"
                    className="uaw-tiny-btn is-accent"
                    title="插入 @文件 引用到对话输入框"
                    onClick={() => {
                      const base = previewDisp.relPath || displayedPreview.path
                      const ref = effectiveHighlightLine
                        ? `@${base}:${effectiveHighlightLine} `
                        : `@${base} `
                      onInsertToComposer(ref)
                    }}
                  >
                    <AtSignIcon size={11} />
                    <span>引用</span>
                  </button>
                )}
                <button
                  type="button"
                  className="uaw-tiny-btn"
                  title="复制相对路径"
                  onClick={() => copyText(previewDisp.relPath || displayedPreview.path, 'path')}
                >
                  {copiedKey === 'path' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                  <span>{copiedKey === 'path' ? '已复制' : '路径'}</span>
                </button>
                {targetId === 'local' && (
                  <button
                    type="button"
                    className="uaw-ghost-icon is-sm"
                    title="在 Finder 中显示"
                    aria-label="在 Finder 中显示"
                    onClick={() => void handleRevealInFinder()}
                  >
                    <ExternalLinkIcon size={12} />
                  </button>
                )}
              </>
            )}
            {!isWide && onToggleExpandWidth && (
              <button
                type="button"
                className="uaw-tiny-btn"
                title="拉宽切换为左右分栏阅读代码"
                onClick={onToggleExpandWidth}
              >
                <ColumnsIcon size={11} />
                <span>分栏</span>
              </button>
            )}
          </div>
        </div>

        {/* In-Tab Code / Markdown Find Bar (`⌘F`) */}
        <UawCodeFindBar
          open={codeFindOpen && Boolean(displayedPreview && !displayedPreview.binary)}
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
        ) : displayedPreview.binary ? (
          <div className="uaw-files-preview-state">
            二进制文件（{displayedPreview.size} bytes），暂不支持文本预览。
          </div>
        ) : (
          <>
            <div className="uaw-preview-path uaw-files-crumb-bar" title={displayedPreview.path}>
              <span>{previewDisp.relPath || displayedPreview.relativePath || displayedPreview.path}</span>
              <span className="uaw-tabular">{displayedPreview.lineCount || previewLines.length} 行</span>
            </div>
            {displayedPreview.truncated && (
              <div className="uaw-git-diff-trunc">文件较大，已截断至前 256 KB。</div>
            )}
            {isRenderedMdMode ? (
              <div ref={mdPreviewRef} className="uaw-files-md-preview" data-uaw-md-preview>
                <UawMarkdown text={displayedPreview.content || ''} onOpenFile={onOpenFile} />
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
                            copyText(lineRef, `ln-${ln.no}`)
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
    </div>
  )
}

export function UawInspector({
  tab = 'git',
  onTabChange,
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
  session = null,
  providerMeta = null,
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
  onInsertToComposer,
  onQuoteToComposer,
  sideQuestion = null,
  onClearSideQuestionQuote,
  onCloseSideQuestion,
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

  const asideRef = useRef(null)
  const [measuredWidth, setMeasuredWidth] = useState(() => (typeof width === 'number' ? width : 0))
  const [terminalOverrideCwd, setTerminalOverrideCwd] = useState('')
  const [sqActivity, setSqActivity] = useState({ turnCount: 0, busy: false, hasQuote: false })
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false)
  const shortcutsRef = useRef(null)

  useEffect(() => {
    if (!shortcutsHelpOpen) return
    const onDown = (e) => {
      if (shortcutsRef.current && !shortcutsRef.current.contains(e.target)) {
        setShortcutsHelpOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setShortcutsHelpOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [shortcutsHelpOpen])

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

  const effectiveCwd = cwd || session?.cwd || gitInfo?.cwd || ''
  const effectiveTargetId = targetId || session?.targetId || 'local'
  const repoRoot = gitInfo?.repoRoot || effectiveCwd

  const sessionChanges = useMemo(
    () => extractSessionFileChanges(session, repoRoot, effectiveCwd),
    [session, repoRoot, effectiveCwd],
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
      {/* 5-Tab Auxiliary Rail Header (Git · 文件 · 终端 · 产出 · 追问) */}
      <header className="uaw-insp-tabs uaw-insp-header-v2">
        <div className="uaw-insp-seg" role="tablist" aria-label="右侧检视器视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'git'}
            data-uaw-insp-tab="git"
            className={'uaw-insp-tab' + (activeTab === 'git' ? ' is-active' : '')}
            onClick={() => onTabChange?.('git')}
          >
            <GitBranchIcon size={12} />
            <span>Git</span>
            {totalChangedFilesCount > 0 && (
              <span className="uaw-insp-tab-badge uaw-tabular">{totalChangedFilesCount}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'files'}
            data-uaw-insp-tab="files"
            className={'uaw-insp-tab' + (activeTab === 'files' ? ' is-active' : '')}
            onClick={() => onTabChange?.('files')}
          >
            <FileIcon size={12} />
            <span>文件</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'terminal'}
            data-uaw-insp-tab="terminal"
            className={'uaw-insp-tab' + (activeTab === 'terminal' ? ' is-active' : '')}
            onClick={() => onTabChange?.('terminal')}
          >
            <TerminalIcon size={12} />
            <span>终端</span>
            {failedCmdCount > 0 ? (
              <span className="uaw-insp-tab-badge is-danger uaw-tabular">{failedCmdCount}</span>
            ) : sessionCommands.length > 0 ? (
              <span className="uaw-insp-tab-badge uaw-tabular">{sessionCommands.length}</span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'artifacts'}
            data-uaw-insp-tab="artifacts"
            className={'uaw-insp-tab' + (activeTab === 'artifacts' ? ' is-active' : '')}
            onClick={() => onTabChange?.('artifacts')}
          >
            <LayersIcon size={12} />
            <span>产出</span>
            {artifactsBadgeCount > 0 && (
              <span className={'uaw-insp-tab-badge uaw-tabular' + (inboxCount > 0 ? ' is-warn' : '')}>
                {artifactsBadgeCount}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'side-question'}
            data-uaw-insp-tab="side-question"
            title="侧边追问（选中对话文本按 ⌘E）"
            className={'uaw-insp-tab' + (activeTab === 'side-question' ? ' is-active' : '')}
            onClick={() => onTabChange?.('side-question')}
          >
            <SideQuestionIcon size={12} />
            <span>追问</span>
            {sqActivity.busy ? (
              <span className="uaw-insp-tab-dot is-busy" aria-label="追问回答中" />
            ) : sqActivity.turnCount > 0 ? (
              <span className="uaw-insp-tab-badge uaw-tabular">{sqActivity.turnCount}</span>
            ) : sqActivity.hasQuote && activeTab !== 'side-question' ? (
              <span className="uaw-insp-tab-dot" aria-label="有待追问片段" />
            ) : null}
          </button>
        </div>

        <div className="uaw-insp-head-acts">
          {onOpenGlobalSearch && (
            <button
              type="button"
              className="uaw-ghost-icon is-sm"
              data-uaw-insp-global-search=""
              title="全局搜索工作区代码 (⇧⌘F)"
              aria-label="全局搜索工作区代码"
              onClick={() => onOpenGlobalSearch()}
            >
              <SearchIcon size={12} />
            </button>
          )}
          <div className="uaw-shortcuts-pop-wrap" ref={shortcutsRef}>
            <button
              type="button"
              className={'uaw-ghost-icon is-sm uaw-kbd-hint-btn' + (shortcutsHelpOpen ? ' is-active' : '')}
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
          {onToggleFocusMode && (
            <button
              type="button"
              className={
                isFocusMode
                  ? 'uaw-tiny-btn is-accent uaw-insp-focus-pill'
                  : 'uaw-ghost-icon is-sm'
              }
              data-uaw-insp-focus=""
              title={isFocusMode ? '恢复显示对话区域 (⇧⌘\\)' : '临时隐藏对话，让代码与 Git 占据主画幅 (⇧⌘\\)'}
              aria-label={isFocusMode ? '恢复显示对话' : '隐藏对话全画幅看代码'}
              aria-pressed={isFocusMode}
              onClick={onToggleFocusMode}
            >
              {isFocusMode ? <MinimizeIcon size={12} /> : <MaximizeIcon size={12} />}
              {isFocusMode && <span>显示对话</span>}
            </button>
          )}
          {onToggleExpandWidth && (
            <button
              type="button"
              className={'uaw-ghost-icon is-sm' + (isExpandedWidth && !isFocusMode ? ' is-active' : '')}
              data-uaw-insp-expand
              title={
                isFocusMode
                  ? '退出全画幅，切换为对话 + 代码左右分栏'
                  : isExpandedWidth
                    ? '还原默认侧栏宽度'
                    : '展开为左右分栏阅读代码'
              }
              aria-label={isExpandedWidth ? '还原检视器宽度' : '展开左右分栏'}
              onClick={onToggleExpandWidth}
            >
              <ColumnsIcon size={13} />
            </button>
          )}
          <button
            type="button"
            className="uaw-ghost-icon is-sm uaw-insp-close"
            title="收起右侧面板"
            aria-label="收起右侧面板"
            onClick={onClose}
          >
            <CloseIcon size={14} />
          </button>
        </div>
      </header>

      <div className="uaw-insp-body uaw-insp-body-v2">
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
            gitInfo={gitInfo}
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
            onInsertToComposer={onInsertToComposer}
          />
        ) : activeTab === 'terminal' ? (
          <UawTerminalPanel
            session={session}
            cwd={effectiveCwd}
            targetId={effectiveTargetId}
            overrideCwd={terminalOverrideCwd}
            onClearOverrideCwd={() => setTerminalOverrideCwd('')}
            onInsertToComposer={onInsertToComposer}
            onCommandCompleted={() => onRefreshGit?.()}
          />
        ) : activeTab === 'artifacts' ? (
          <UawArtifactsPanel
            session={session}
            cwd={effectiveCwd}
            repoRoot={repoRoot}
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
          onClose={onCloseSideQuestion || onClose}
          onClearQuote={onClearSideQuestionQuote}
          onQuoteToComposer={onQuoteToComposer}
          onOpenFile={onOpenFile}
          onActivityChange={setSqActivity}
        />
      </div>
    </aside>
  )
}
