/**
 * Upgraded 4-Tab Auxiliary Right Inspector Drawer for Unified Agent Workspace.
 *
 * Benchmarked against Antigravity 2.0 Auxiliary Pane & Codex Desktop Review Panel:
 * 1. `git`       — Actionable Changes & Review (Stage / Unstage / Discard / Commit / Branch Switcher /
 *                  Inline Diff Review Comments -> Composer), VS Code SVG Git Graph, and Worktrees.
 * 2. `files`     — Expandable File Tree (`files.listEntries`), Fuzzy File Search (`files.search`),
 *                  Workspace Content Grep (`files.grep`), Session Modified list, plus Syntax-Highlighted
 *                  Code & Rendered Markdown Previewer with `@`-insertion and Finder reveal.
 * 3. `terminal`  — Integrated Workspace Shell (`terminal.exec`) + Agent Session Command Runs with
 *                  1-click `@terminal` quote back into Composer.
 * 4. `artifacts` — Antigravity-style Pending Approvals/Review Inbox, Live Plan Checklist, Session
 *                  Artifacts/Deliverables, and Parallel Subagents / Subtopics.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { shortCwd, uawRpc } from './uaw-api.mjs'
import { UawMarkdown } from './uaw-markdown.jsx'
import {
  extractSessionArtifacts,
  extractSessionCommands,
  extractSessionPlan,
} from './uaw-inspector-helpers.mjs'
import {
  AtSignIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  LayersIcon,
  PanelRightIcon,
  RefreshIcon,
  SearchIcon,
  TerminalIcon,
} from './uaw-icons.jsx'
import {
  UawGitPanel,
  extractSessionFileChanges,
  formatDisplayPath,
  normalizeStatusPill,
} from './uaw-git-graph.jsx'
import { UawTerminalPanel } from './uaw-inspector-terminal.jsx'
import { UawArtifactsPanel } from './uaw-inspector-artifacts.jsx'

const CODE_KEYWORDS =
  /\b(async|await|break|case|catch|class|const|continue|def|default|delete|do|elif|else|enum|export|extends|false|finally|fn|for|from|func|function|if|impl|import|in|interface|let|match|mod|mut|new|nil|None|null|package|pass|private|pub|public|raise|readonly|return|self|static|struct|super|switch|this|throw|trait|true|True|False|try|type|typeof|undefined|use|var|void|while|with|yield)\b/g

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function highlightCodeLine(line, lang = '') {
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

function isMarkdownPreview(preview) {
  if (!preview || preview.binary) return false
  const lang = String(preview.language || '').toLowerCase()
  if (lang === 'markdown') return true
  return /\.(md|markdown|mdx)$/i.test(String(preview.name || preview.path || ''))
}

function FileTreeBranch({
  dirPath,
  depth = 0,
  entriesByDir,
  expandedDirs,
  loadingDirs,
  activePreviewPath,
  dirtyPathSet,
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
                dirtyPathSet={dirtyPathSet}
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
        const isDirty = dirtyPathSet.has(disp.relPath) || dirtyPathSet.has(f.path)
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
              onClick={() => onOpenFile?.({ filePath: f.path })}
            >
              <span className="uaw-tree-chev" />
              <FileIcon size={13} className="uaw-files-file-ic" />
              <span className="uaw-tree-name">{f.name}</span>
              {isDirty && <span className="uaw-tree-dirty-dot" title="有未提交变更" />}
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
  cwd = '',
  repoRoot = '',
  targetId = 'local',
  gitInfo = null,
  sessionChanges = [],
  filePreview = null,
  filePreviewLoading = false,
  filePreviewError = '',
  onOpenFile,
  onInsertToComposer,
}) {
  const [query, setQuery] = useState('')
  const [explorerMode, setExplorerMode] = useState('tree') // 'tree' | 'files' | 'grep' | 'session'
  const [explorerCollapsed, setExplorerCollapsed] = useState(false)
  const [searchItems, setSearchItems] = useState([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState('')

  // Lazy File Tree state (`files.listEntries`)
  const [entriesByDir, setEntriesByDir] = useState({})
  const [expandedDirs, setExpandedDirs] = useState({})
  const [loadingDirs, setLoadingDirs] = useState({})
  const [treeError, setTreeError] = useState('')

  // Workspace Content Grep state (`files.grep`)
  const [grepCaseSensitive, setGrepCaseSensitive] = useState(false)
  const [grepMatches, setGrepMatches] = useState([])
  const [grepTruncated, setGrepTruncated] = useState(false)
  const [grepLoading, setGrepLoading] = useState(false)
  const [grepError, setGrepError] = useState('')

  // Previewer Markdown render toggle & feedback
  const [previewRenderMd, setPreviewRenderMd] = useState(false)
  const [copiedKey, setCopiedKey] = useState('')
  const highlightRef = useRef(null)

  const dirtyPathSet = useMemo(() => {
    const set = new Set()
    for (const f of gitInfo?.stagedFiles || []) set.add(f.path)
    for (const f of gitInfo?.unstagedFiles || []) set.add(f.path)
    for (const f of gitInfo?.untrackedFiles || []) set.add(f.path)
    for (const f of gitInfo?.dirtyFiles || []) set.add(f.path)
    return set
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
    setQuery('')
    setEntriesByDir({})
    setExpandedDirs({})
    setTreeError('')
    setGrepMatches([])
    if (cwd) void loadDirEntries(cwd)
  }, [cwd, targetId, loadDirEntries])

  useEffect(() => {
    if (filePreview) {
      setPreviewRenderMd(Boolean(filePreview.preferRender && isMarkdownPreview(filePreview)))
    }
  }, [filePreview])

  // Auto-scroll highlighted line into view when file preview updates
  useEffect(() => {
    if (filePreview?.highlightLine && !previewRenderMd) {
      requestAnimationFrame(() => {
        highlightRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    }
  }, [filePreview, previewRenderMd])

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

  // Debounced workspace content grep (`files.grep`)
  useEffect(() => {
    if (explorerMode !== 'grep') return
    const q = query.trim()
    if (!cwd || q.length < 2) {
      setGrepMatches([])
      setGrepTruncated(false)
      setGrepError('')
      setGrepLoading(false)
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      setGrepLoading(true)
      setGrepError('')
      uawRpc('files.grep', { cwd, query: q, caseSensitive: grepCaseSensitive, limit: 120, targetId })
        .then((res) => {
          if (!alive) return
          setGrepMatches(Array.isArray(res?.matches) ? res.matches : [])
          setGrepTruncated(Boolean(res?.truncated))
        })
        .catch((err) => {
          if (!alive) return
          setGrepMatches([])
          setGrepError(err?.message || '内容搜索失败')
        })
        .finally(() => {
          if (alive) setGrepLoading(false)
        })
    }, 200)

    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [explorerMode, cwd, query, grepCaseSensitive, targetId])

  const previewLines = useMemo(() => {
    if (!filePreview || filePreview.binary || !filePreview.content) return []
    const rawLines = filePreview.content.split(/\r?\n/)
    const enableHighlight = filePreview.content.length <= 150_000 && rawLines.length <= 3500
    const lang = filePreview.language || ''
    return rawLines.map((text, idx) => ({
      no: idx + 1,
      text,
      html: enableHighlight ? highlightCodeLine(text, lang) : null,
    }))
  }, [filePreview])

  const copyText = (text, key) => {
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedKey(key)
        setTimeout(() => setCopiedKey(''), 1400)
      })
      .catch(() => {})
  }

  const activePreviewPath = filePreview?.path || ''
  const previewDisp = useMemo(
    () => formatDisplayPath(filePreview?.path || filePreview?.relativePath || '', repoRoot, cwd),
    [filePreview?.path, filePreview?.relativePath, repoRoot, cwd],
  )
  const canRenderMd = isMarkdownPreview(filePreview)

  const handleRevealInFinder = async () => {
    if (!filePreview?.path || targetId !== 'local') return
    try {
      await uawRpc('files.reveal', { filePath: filePreview.path, cwd, targetId })
    } catch {
      // Ignore reveal errors gracefully
    }
  }

  return (
    <div className="uaw-files-pane" data-uaw-files-pane>
      {/* Top File Explorer Card */}
      <section className={'uaw-files-explorer' + (explorerCollapsed && filePreview ? ' is-collapsed' : '')}>
        <div className="uaw-files-search-row">
          <div className="uaw-files-search-box">
            <SearchIcon size={13} className="uaw-files-search-ic" />
            <input
              type="text"
              className="uaw-files-search-input"
              data-uaw-files-search
              placeholder={
                !cwd
                  ? '当前会话未绑定目录'
                  : explorerMode === 'grep'
                    ? '全文搜索代码内容（至少 2 个字符）…'
                    : '搜索工作区文件名…'
              }
              aria-label={explorerMode === 'grep' ? '全文搜索代码内容' : '搜索工作区文件'}
              value={query}
              disabled={!cwd}
              onChange={(e) => {
                setQuery(e.target.value)
                if (explorerCollapsed) setExplorerCollapsed(false)
              }}
            />
            {explorerMode === 'grep' && (
              <button
                type="button"
                className={'uaw-files-case-btn' + (grepCaseSensitive ? ' is-active' : '')}
                title="区分大小写"
                aria-pressed={grepCaseSensitive}
                onClick={() => setGrepCaseSensitive((v) => !v)}
              >
                Aa
              </button>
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
          {filePreview && (
            <button
              type="button"
              className="uaw-ghost-icon is-sm"
              title={explorerCollapsed ? '展开文件列表' : '收起文件列表以放大预览'}
              aria-label={explorerCollapsed ? '展开文件列表' : '收起文件列表'}
              onClick={() => setExplorerCollapsed((v) => !v)}
            >
              {explorerCollapsed ? <ChevronRightIcon size={13} /> : <ChevronDownIcon size={13} />}
            </button>
          )}
        </div>

        {!explorerCollapsed && (
          <>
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
                data-uaw-files-mode="files"
                className={'uaw-files-mode-pill' + (explorerMode === 'files' ? ' is-active' : '')}
                onClick={() => setExplorerMode('files')}
              >
                全部文件
              </button>
              <button
                type="button"
                data-uaw-files-mode="grep"
                className={'uaw-files-mode-pill' + (explorerMode === 'grep' ? ' is-active' : '')}
                onClick={() => setExplorerMode('grep')}
              >
                全文搜索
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

            {/* Explorer Scrollable List */}
            <div className={'uaw-files-list-scroll' + (filePreview ? ' has-preview' : '')}>
              {explorerMode === 'grep' ? (
                /* Mode: Workspace Content Grep */
                !cwd ? (
                  <div className="uaw-files-empty">选择工作目录后可全文搜索代码内容。</div>
                ) : query.trim().length < 2 ? (
                  <div className="uaw-files-empty">输入至少 2 个字符，在工作区文件中快速检索代码位置。</div>
                ) : grepLoading ? (
                  <div className="uaw-files-empty">
                    <span className="uaw-spin-xs" /> 正在全文检索…
                  </div>
                ) : grepError ? (
                  <div className="uaw-files-empty is-error">{grepError}</div>
                ) : grepMatches.length === 0 ? (
                  <div className="uaw-files-empty">未找到包含「{query.trim()}」的内容</div>
                ) : (
                  <>
                    {grepMatches.map((m, idx) => {
                      const disp = formatDisplayPath(m.path, repoRoot, cwd)
                      return (
                        <button
                          key={`${m.path}:${m.line}:${idx}`}
                          type="button"
                          className="uaw-grep-row"
                          title={`${m.path}:${m.line}`}
                          onClick={() => onOpenFile?.({ filePath: m.absolutePath || m.path, line: m.line })}
                        >
                          <div className="uaw-grep-row-head">
                            <span className="uaw-git-fname">{disp.fileName || m.path}</span>
                            {disp.dirPath && <span className="uaw-git-fdir">{disp.dirPath}</span>}
                            <span className="uaw-grep-ln uaw-tabular">:{m.line}</span>
                          </div>
                          <code className="uaw-grep-snippet">{m.text.trim()}</code>
                        </button>
                      )
                    })}
                    {grepTruncated && (
                      <div className="uaw-files-empty">结果较多，已显示前 {grepMatches.length} 条匹配。</div>
                    )}
                  </>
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
                        className={'uaw-files-row' + (isActive ? ' is-active' : '')}
                        title={ch.path}
                        onClick={() => onOpenFile?.({ filePath: ch.path })}
                      >
                        <span className={'uaw-git-status-pill is-' + pill.tone}>{pill.letter}</span>
                        <span className="uaw-files-row-copy">
                          <span className="uaw-git-fname">{ch.fileName}</span>
                          {ch.dirPath && <span className="uaw-git-fdir">{ch.dirPath}</span>}
                        </span>
                        {(ch.additions > 0 || ch.deletions > 0) && (
                          <span className="uaw-git-file-stats uaw-tabular">
                            {ch.additions > 0 && <span className="uaw-stat-add">+{ch.additions}</span>}
                            {ch.deletions > 0 && <span className="uaw-stat-del">-{ch.deletions}</span>}
                          </span>
                        )}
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
                      dirtyPathSet={dirtyPathSet}
                      repoRoot={repoRoot}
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
                        className={'uaw-files-row' + (isActive ? ' is-active' : '')}
                        title={targetFile}
                        onClick={() => onOpenFile?.({ filePath: targetFile })}
                      >
                        <FileIcon size={13} className="uaw-files-file-ic" />
                        <span className="uaw-files-row-copy">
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

      {/* Code & Markdown Previewer Card */}
      <section className="uaw-files-preview-card" data-uaw-file-preview>
        <div className="uaw-files-preview-head">
          <div className="uaw-files-preview-title">
            <FileCodeIcon size={13} className="uaw-files-file-ic" />
            <strong title={filePreview?.path || ''}>{filePreview ? filePreview.name : '文件预览'}</strong>
            {filePreview?.language && filePreview.language !== 'text' && (
              <span className="uaw-tag">{filePreview.language}</span>
            )}
            {filePreview?.highlightLine && (
              <span className="uaw-files-line-badge uaw-tabular">
                L{filePreview.highlightLine}
                {filePreview.highlightEndLine ? `–L${filePreview.highlightEndLine}` : ''}
              </span>
            )}
          </div>
          {filePreview && !filePreview.binary && (
            <div className="uaw-files-preview-acts">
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
                    const base = previewDisp.relPath || filePreview.path
                    const ref = filePreview.highlightLine ? `@${base}:${filePreview.highlightLine} ` : `@${base} `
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
                onClick={() => copyText(previewDisp.relPath || filePreview.path, 'path')}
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
            </div>
          )}
        </div>

        {filePreviewLoading ? (
          <div className="uaw-files-preview-state">
            <span className="uaw-spin-xs" />
            <span>正在读取文件内容…</span>
          </div>
        ) : filePreviewError ? (
          <div className="uaw-files-preview-pad">
            <div className="uaw-notice is-error">{filePreviewError}</div>
          </div>
        ) : !filePreview ? (
          <div className="uaw-files-preview-empty">
            <p>
              从上方目录树或全文搜索结果中选择文件，或点击对话与 Git 差异中的任意 <code>file:line</code>，即可预览源码/Markdown 并一键 <code>@引用</code> 到对话。
            </p>
          </div>
        ) : filePreview.binary ? (
          <div className="uaw-files-preview-state">
            二进制文件（{filePreview.size} bytes），暂不支持文本预览。
          </div>
        ) : (
          <>
            <div className="uaw-preview-path uaw-files-crumb-bar" title={filePreview.path}>
              <span>{previewDisp.relPath || filePreview.relativePath || filePreview.path}</span>
              <span className="uaw-tabular">{filePreview.lineCount || previewLines.length} 行</span>
            </div>
            {filePreview.truncated && (
              <div className="uaw-git-diff-trunc">文件较大，已截断至前 256 KB。</div>
            )}
            {previewRenderMd && canRenderMd ? (
              <div className="uaw-files-md-preview" data-uaw-md-preview>
                <UawMarkdown text={filePreview.content || ''} onOpenFile={onOpenFile} />
              </div>
            ) : (
              <div className="uaw-code-preview uaw-files-code-box">
                {previewLines.map((ln) => {
                  const start = filePreview.highlightLine
                  const end = filePreview.highlightEndLine || start
                  const isHit = Boolean(start && ln.no >= start && ln.no <= end)
                  const lineRef = `${previewDisp.relPath || filePreview.name}:${ln.no}`
                  return (
                    <div
                      key={ln.no}
                      ref={ln.no === start ? highlightRef : undefined}
                      className={'uaw-code-line' + (isHit ? ' is-hit' : '')}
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
                      {ln.html != null ? (
                        <span className="uaw-line-text" dangerouslySetInnerHTML={{ __html: ln.html }} />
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
  onToggleExpandWidth,
  session = null,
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
  onSelectSession,
  onCreateSubtopic,
  onNewSessionInCwd,
  onCreateWorktree,
  onDeleteWorktree,
  onUpdateWorktreeMeta,
  onClose,
}) {
  const validTabs = new Set(['git', 'files', 'terminal', 'artifacts'])
  const activeTab = validTabs.has(tab) ? tab : 'git'

  const [terminalOverrideCwd, setTerminalOverrideCwd] = useState('')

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
      className="uaw-inspector uaw-inspector-v2"
      style={width ? { width: `${width}px` } : undefined}
      aria-label="右侧检视器与辅助工作面板"
      data-uaw-inspector
    >
      {/* 4-Tab Auxiliary Rail Header (Git · 文件 · 终端 · 产出) */}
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
            <GitBranchIcon size={13} />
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
            <FileIcon size={13} />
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
            <TerminalIcon size={13} />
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
            <LayersIcon size={13} />
            <span>产出</span>
            {artifactsBadgeCount > 0 && (
              <span className={'uaw-insp-tab-badge uaw-tabular' + (inboxCount > 0 ? ' is-warn' : '')}>
                {artifactsBadgeCount}
              </span>
            )}
          </button>
        </div>

        <div className="uaw-insp-head-acts">
          {onToggleExpandWidth && (
            <button
              type="button"
              className={'uaw-ghost-icon is-sm' + (isExpandedWidth ? ' is-active' : '')}
              data-uaw-insp-expand
              title={isExpandedWidth ? '还原检视器宽度' : '加宽检视器以审阅代码与产出'}
              aria-label={isExpandedWidth ? '还原检视器宽度' : '加宽检视器'}
              onClick={onToggleExpandWidth}
            >
              <PanelRightIcon size={13} />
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
        ) : (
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
        )}
      </div>
    </aside>
  )
}
