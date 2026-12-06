/**
 * Coding-Agent Right Inspector Drawer for Unified Agent Workspace.
 *
 * Purely code-focused 2-tab workspace (all Runtime / Quota / Verbosity /
 * Sync Contract / Capabilities / Diagnostics now live in `UawSettingsModal`):
 * 1. `git`   — Default tab: Repo status strip, Working Tree + Session Changes
 *              with inline unified diffs, VS Code Git Graph SVG commit rail,
 *              and horizontal Git Worktrees.
 * 2. `files` — Workspace File Explorer (`files.search` + `files.listDirs`)
 *              paired with a line-numbered, syntax-highlighted Code Previewer
 *              that auto-scrolls to clicked `file:line` chips.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { shortCwd, uawRpc } from './uaw-api.mjs'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  SearchIcon,
} from './uaw-icons.jsx'
import {
  UawGitPanel,
  extractSessionFileChanges,
  formatDisplayPath,
  normalizeStatusPill,
} from './uaw-git-graph.jsx'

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

function FileIconSvg({ size = 13, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
    >
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
      <path d="M14 3v5h5" />
    </svg>
  )
}

function FileExplorerPane({
  cwd = '',
  repoRoot = '',
  targetId = 'local',
  sessionChanges = [],
  filePreview = null,
  filePreviewLoading = false,
  filePreviewError = '',
  onOpenFile,
}) {
  const [query, setQuery] = useState('')
  const [explorerMode, setExplorerMode] = useState('files') // 'files' | 'dirs' | 'session'
  const [explorerCollapsed, setExplorerCollapsed] = useState(false)
  const [searchItems, setSearchItems] = useState([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState('')

  const [browseDir, setBrowseDir] = useState(cwd)
  const [dirData, setDirData] = useState(null)
  const [dirLoading, setDirLoading] = useState(false)
  const [dirError, setDirError] = useState('')

  const [copiedKey, setCopiedKey] = useState('')
  const highlightRef = useRef(null)

  useEffect(() => {
    setBrowseDir(cwd)
    setQuery('')
  }, [cwd])

  // Auto-scroll highlighted line into view when file preview updates
  useEffect(() => {
    if (filePreview?.highlightLine) {
      requestAnimationFrame(() => {
        highlightRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    }
  }, [filePreview])

  // Debounced workspace file search (`files.search`)
  useEffect(() => {
    const searchCwd = browseDir || cwd
    if (!searchCwd) {
      setSearchItems([])
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      setSearchLoading(true)
      setSearchError('')
      uawRpc('files.search', { cwd: searchCwd, query: query.trim(), targetId })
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
  }, [browseDir, cwd, query, targetId])

  // Subdirectory listing (`files.listDirs`) when browsing directories locally
  useEffect(() => {
    if (explorerMode !== 'dirs' || targetId !== 'local') return
    const targetPath = browseDir || cwd
    if (!targetPath) return
    let alive = true
    setDirLoading(true)
    setDirError('')
    uawRpc('files.listDirs', { path: targetPath })
      .then((res) => {
        if (!alive) return
        setDirData(res || null)
      })
      .catch((err) => {
        if (!alive) return
        setDirData(null)
        setDirError(err?.message || '无法列出目录')
      })
      .finally(() => {
        if (alive) setDirLoading(false)
      })
    return () => {
      alive = false
    }
  }, [explorerMode, browseDir, cwd, targetId])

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
              placeholder={cwd ? '搜索工作区文件…' : '当前会话未绑定目录'}
              aria-label="搜索工作区文件"
              value={query}
              disabled={!cwd}
              onChange={(e) => {
                setQuery(e.target.value)
                if (explorerCollapsed) setExplorerCollapsed(false)
              }}
            />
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
            {!query.trim() && (
              <div className="uaw-files-mode-bar">
                <button
                  type="button"
                  className={'uaw-files-mode-pill' + (explorerMode === 'files' ? ' is-active' : '')}
                  onClick={() => setExplorerMode('files')}
                >
                  全部文件
                </button>
                {targetId === 'local' && cwd && (
                  <button
                    type="button"
                    className={'uaw-files-mode-pill' + (explorerMode === 'dirs' ? ' is-active' : '')}
                    onClick={() => setExplorerMode('dirs')}
                  >
                    目录浏览
                  </button>
                )}
                {sessionChanges.length > 0 && (
                  <button
                    type="button"
                    className={'uaw-files-mode-pill' + (explorerMode === 'session' ? ' is-active' : '')}
                    onClick={() => setExplorerMode('session')}
                  >
                    会话修改 ({sessionChanges.length})
                  </button>
                )}
                {browseDir && browseDir !== cwd && (
                  <button
                    type="button"
                    className="uaw-tiny-btn uaw-files-reset-dir"
                    title={`回到工作区根目录: ${cwd}`}
                    onClick={() => setBrowseDir(cwd)}
                  >
                    返回根目录
                  </button>
                )}
              </div>
            )}

            {/* Explorer Scrollable List */}
            <div className={'uaw-files-list-scroll' + (filePreview ? ' has-preview' : '')}>
              {/* Mode: Session Changes */}
              {!query.trim() && explorerMode === 'session' ? (
                sessionChanges.length === 0 ? (
                  <div className="uaw-files-empty">本会话暂无文件修改记录。</div>
                ) : (
                  sessionChanges.map((ch) => {
                    const pill = normalizeStatusPill(ch.kind)
                    const isActive = activePreviewPath && (activePreviewPath === ch.path || activePreviewPath.endsWith('/' + ch.relPath))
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
              ) : !query.trim() && explorerMode === 'dirs' ? (
                /* Mode: Directory Browser (`files.listDirs` + current dir files) */
                <div className="uaw-files-dir-view">
                  <div className="uaw-files-dir-crumb" title={browseDir || cwd}>
                    <FolderOpenIcon size={12} />
                    <span>{shortCwd(browseDir || cwd)}</span>
                  </div>
                  {dirData?.parentPath && dirData.parentPath !== dirData.currentPath && (
                    <button
                      type="button"
                      className="uaw-files-row is-dir"
                      onClick={() => setBrowseDir(dirData.parentPath)}
                    >
                      <FolderIcon size={13} className="uaw-files-dir-ic" />
                      <span className="uaw-files-row-copy">
                        <span className="uaw-git-fname">..</span>
                        <span className="uaw-git-fdir">上级目录</span>
                      </span>
                    </button>
                  )}
                  {dirLoading ? (
                    <div className="uaw-files-empty">
                      <span className="uaw-spin-xs" /> 正在读取目录…
                    </div>
                  ) : dirError ? (
                    <div className="uaw-files-empty is-error">{dirError}</div>
                  ) : (
                    <>
                      {(dirData?.dirs || []).map((d) => (
                        <button
                          key={d.path}
                          type="button"
                          className="uaw-files-row is-dir"
                          title={d.path}
                          onClick={() => setBrowseDir(d.path)}
                        >
                          <FolderIcon size={13} className="uaw-files-dir-ic" />
                          <span className="uaw-files-row-copy">
                            <span className="uaw-git-fname">{d.name}</span>
                          </span>
                          {d.isGitRepo && (
                            <span className="uaw-files-git-tag" title="Git 仓库">
                              <GitBranchIcon size={10} />
                            </span>
                          )}
                          <ChevronRightIcon size={12} className="uaw-files-dir-chev" />
                        </button>
                      ))}
                      {searchItems
                        .filter((it) => !it.path.includes('/'))
                        .slice(0, 20)
                        .map((item) => {
                          const targetFile = item.absolutePath || item.path
                          const isActive = activePreviewPath === targetFile
                          return (
                            <button
                              key={targetFile}
                              type="button"
                              className={'uaw-files-row' + (isActive ? ' is-active' : '')}
                              title={targetFile}
                              onClick={() => onOpenFile?.({ filePath: targetFile })}
                            >
                              <FileIconSvg size={13} className="uaw-files-file-ic" />
                              <span className="uaw-files-row-copy">
                                <span className="uaw-git-fname">{item.name}</span>
                              </span>
                            </button>
                          )
                        })}
                      {(dirData?.dirs || []).length === 0 && searchItems.length === 0 && (
                        <div className="uaw-files-empty">此目录下暂无可展示项。</div>
                      )}
                    </>
                  )}
                </div>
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
                  const disp = formatDisplayPath(item.path, repoRoot, browseDir || cwd)
                  const isActive = activePreviewPath === targetFile
                  return (
                    <button
                      key={targetFile}
                      type="button"
                      className={'uaw-files-row' + (isActive ? ' is-active' : '')}
                      title={targetFile}
                      onClick={() => onOpenFile?.({ filePath: targetFile })}
                    >
                      <FileIconSvg size={13} className="uaw-files-file-ic" />
                      <span className="uaw-files-row-copy">
                        <span className="uaw-git-fname">{disp.fileName || item.name}</span>
                        {disp.dirPath && <span className="uaw-git-fdir">{disp.dirPath}</span>}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </>
        )}
      </section>

      {/* Code Previewer Card */}
      <section className="uaw-files-preview-card" data-uaw-file-preview>
        <div className="uaw-files-preview-head">
          <div className="uaw-files-preview-title">
            <FileIconSvg size={13} className="uaw-files-file-ic" />
            <strong title={filePreview?.path || ''}>{filePreview ? filePreview.name : '代码预览'}</strong>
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
              <button
                type="button"
                className="uaw-tiny-btn"
                title="复制相对路径"
                onClick={() => copyText(previewDisp.relPath || filePreview.path, 'path')}
              >
                {copiedKey === 'path' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                <span>{copiedKey === 'path' ? '已复制' : '路径'}</span>
              </button>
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
              从上方列表选择文件，或点击对话与 Git 更改中的任意 <code>file:line</code> 引用，即可在此处查看源码并自动定位到目标行。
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
            <div className="uaw-code-preview uaw-files-code-box">
              {previewLines.map((ln) => {
                const start = filePreview.highlightLine
                const end = filePreview.highlightEndLine || start
                const isHit = Boolean(start && ln.no >= start && ln.no <= end)
                return (
                  <div
                    key={ln.no}
                    ref={ln.no === start ? highlightRef : undefined}
                    className={'uaw-code-line' + (isHit ? ' is-hit' : '')}
                  >
                    <button
                      type="button"
                      className="uaw-line-no uaw-line-no-btn"
                      title={`复制引用 ${previewDisp.relPath || filePreview.name}:${ln.no}`}
                      onClick={() => copyText(`${previewDisp.relPath || filePreview.name}:${ln.no}`, `ln-${ln.no}`)}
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
  session = null,
  cwd = '',
  targetId = 'local',
  gitInfo = null,
  gitLoading = false,
  onRefreshGit,
  filePreview = null,
  filePreviewLoading = false,
  filePreviewError = '',
  onOpenFile,
  onNewSessionInCwd,
  onCreateWorktree,
  onDeleteWorktree,
  onUpdateWorktreeMeta,
  onClose,
}) {
  // Normalize any legacy tab ids (`workspace` / `runtime` / `diag`) cleanly to `'git'`
  const activeTab = tab === 'files' ? 'files' : 'git'

  const effectiveCwd = cwd || session?.cwd || gitInfo?.cwd || ''
  const effectiveTargetId = targetId || session?.targetId || 'local'
  const repoRoot = gitInfo?.repoRoot || effectiveCwd

  const sessionChanges = useMemo(
    () => extractSessionFileChanges(session, repoRoot, effectiveCwd),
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

  return (
    <aside
      className="uaw-inspector uaw-inspector-v2"
      style={width ? { width: `${width}px` } : undefined}
      aria-label="Git 与代码文件检视器"
      data-uaw-inspector
    >
      {/* Crisp 2-Tab Coding Agent Segmented Header */}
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
            <FileIconSvg size={13} />
            <span>文件</span>
          </button>
        </div>

        <button
          type="button"
          className="uaw-ghost-icon is-sm uaw-insp-close"
          title="收起右侧面板"
          aria-label="收起右侧面板"
          onClick={onClose}
        >
          <CloseIcon size={14} />
        </button>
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
            onNewSessionInCwd={onNewSessionInCwd}
            onCreateWorktree={onCreateWorktree}
            onDeleteWorktree={onDeleteWorktree}
            onUpdateWorktreeMeta={onUpdateWorktreeMeta}
          />
        ) : (
          <FileExplorerPane
            cwd={effectiveCwd}
            repoRoot={repoRoot}
            targetId={effectiveTargetId}
            sessionChanges={sessionChanges}
            filePreview={filePreview}
            filePreviewLoading={filePreviewLoading}
            filePreviewError={filePreviewError}
            onOpenFile={onOpenFile}
          />
        )}
      </div>
    </aside>
  )
}
