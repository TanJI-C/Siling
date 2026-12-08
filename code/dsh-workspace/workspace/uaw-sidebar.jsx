/**
 * Unified Multi-Agent Sidebar — DeepSeek Harness `WorkspaceBrowser` Mirror (v2).
 *
 * Features:
 * - Resizable width (driven by parent drag handle)
 * - Elevated `⊕ 新会话` pill & borderless Runtime panel rows (All / Codex CLI / Antigravity / Remote CLI)
 * - `工作区` section header with Add Workspace (`+`), inline-expanding Search, Cleanup Workspaces,
 *   View Options menu (分组 / 筛选 / 清理工作区 / 重置手动排序), and Sync button
 * - Minimal session hover actions: ONLY Pin (`置顶`) and Archive (`归档`), with persistent subtle
 *   pin indicator on pinned sessions even when not hovered
 * - Reusable frosted-glass right-click context menu (`UawContextMenu`) on BOTH Session rows and
 *   Project/Workspace rows
 * - Interactive `AddWorkspaceDialog` (type/paste path OR browse local folders via `files.listDirs`)
 * - Batch `WorkspaceCleanupModal` (smart badges for 1-session & temp/scattered paths, quick select,
 *   batch archive+hide / remove from sidebar, plus Hidden Workspaces tab with 1-click restore)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { formatRelativeTime, uawRpc } from './uaw-api.mjs'
import { UawContextMenu } from './uaw-context-menu.jsx'
import { SettingsIcon, WorkspaceIcon } from './workbench.jsx'
import { formatWorkspaceOriginBadge } from '../agent-chat-window/contract.mjs'
import {
  ArchiveIcon,
  BellIcon,
  BotIcon,
  CalendarClockIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  CornerDownRightIcon,
  EditIcon,
  ExternalLinkIcon,
  FlatListIcon,
  FolderIcon,
  FolderOpenIcon,
  ForkIcon,
  GitBranchIcon,
  HomeIcon,
  GlobeIcon,
  LayersIcon,
  MoreHorizontalIcon,
  NewChatIcon,
  PinIcon,
  PlusCircleIcon,
  PlusIcon,
  RefreshIcon,
  RestoreIcon,
  RuntimeMark,
  SearchIcon,
  ServerIcon,
  SlidersIcon,
  SparklesIcon,
  SwapIcon,
  TriangleRightIcon,
  WorkspaceTreeIcon,
} from './uaw-icons.jsx'
import { BotAvatar } from './uaw-bot-studio.jsx'
import { WORKTREE_STATUS_META } from './uaw-worktree-modals.jsx'
import {
  abbreviateHomePath,
  AGENT_WORKSPACE_ID,
  buildSessionSubtopicForest,
  canonicalProjectPath,
  collectDiscoveredWorkspaces,
  deriveProjectGroups,
  getWorkspaceSectionMeta,
  groupProjectSessionsByWorktree,
  isSessionInExplicitWorkspaces,
  normalizePosixPath,
  pathBasename,
  requiredWatermark,
  resolveSessionWorkspace,
  SESSION_WATERMARK_BASE,
  SESSION_WATERMARK_STEP,
  watermarkRows,
  workspaceSectionKey,
} from './uaw-project-tree.mjs'

const EXPANSION_STORAGE_KEY = 'uaw.sidebar.projectExpansion.v1'
const GROUP_BY_STORAGE_KEY = 'uaw.sidebar.groupBy.v2'
const PROJECT_ORDER_STORAGE_KEY = 'uaw.sidebar.projectOrder.v1'
const SESSION_ORDER_STORAGE_KEY = 'uaw.sidebar.sessionOrder.v1'

/* Compact local monochrome SVG icons matching uaw-icons.jsx (1.65px stroke) */
function TrashMiniIcon({ size = 14, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
    >
      <path d="M4 7h16" />
      <path d="M9 7V4.8c0-.44.36-.8.8-.8h4.4c.44 0 .8.36.8.8V7" />
      <path d="M6.5 7 7.4 19a2 2 0 0 0 2 1.85h5.2a2 2 0 0 0 2-1.85L17.5 7" />
      <path d="M10 11.5v5M14 11.5v5" />
    </svg>
  )
}

function CleanupIcon({ size = 14, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
    >
      <path d="m14.5 4.5 5 5" />
      <path d="m17 2 5 5-9.5 9.5a2 2 0 0 1-1.4.6H5v-6.1c0-.53.21-1.04.59-1.41L17 2Z" />
      <path d="M3 21h18" />
    </svg>
  )
}

function ArrowUpDirIcon({ size = 14, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
    >
      <path d="M9 14 4 9l5-5" />
      <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
    </svg>
  )
}

function EyeOffMiniIcon({ size = 14, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
    >
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19" />
      <path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 8 10 8a9.74 9.74 0 0 0 5.39-1.61" />
      <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
      <path d="m2 2 20 20" />
    </svg>
  )
}

function loadStoredJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}

function saveStoredJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore storage quota errors
  }
}

async function copyTextToClipboard(text) {
  const value = String(text || '')
  if (!value) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function primaryQuotaPercent(quota) {
  const bucket = quota?.buckets?.[0]
  if (!bucket || typeof bucket.remainingPercent !== 'number') return null
  return Math.round(bucket.remainingPercent)
}

function isWebCompanionProvider(p) {
  return Boolean(p && (p.id === 'chatgpt-web' || p.capabilities?.webCompanion || p.capabilities?.readOnly))
}

function isChatGptSession(s, providerMap) {
  if (!s) return false
  return s.providerId === 'chatgpt-web' || Boolean(providerMap?.get(s.providerId)?.capabilities?.webCompanion)
}

function countTreeSessions(node) {
  let n = node.sessions.length
  for (const child of node.children || []) n += countTreeSessions(child)
  return n
}

function formatOriginBadgeForContext(origin, containerWorkspaceId = '') {
  const ob = formatWorkspaceOriginBadge(origin)
  if (!ob) return null
  if (!containerWorkspaceId || containerWorkspaceId !== ob.workspace) {
    return { ...ob, fullLabel: ob.label }
  }
  const wsMeta = getWorkspaceSectionMeta(ob.workspace, { workspaceOrigin: origin })
  const wsName = String(wsMeta?.label || '').trim()
  let shortLabel = ob.label
  if (wsName) {
    if (shortLabel === wsName) return null
    const sepPrefix = `${wsName} · `
    if (shortLabel.startsWith(sepPrefix)) {
      shortLabel = shortLabel.slice(sepPrefix.length).trim()
    }
  }
  if (!shortLabel) return null
  return { ...ob, label: shortLabel, fullLabel: ob.label }
}

function pointerHalf(event) {
  const rect = event.currentTarget.getBoundingClientRect()
  return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

function reorderKeys(currentKeys, draggedKey, targetKey, half) {
  if (!draggedKey || !targetKey || draggedKey === targetKey) return null
  const without = currentKeys.filter((k) => k !== draggedKey)
  const idx = without.indexOf(targetKey)
  if (idx < 0) return null
  const insertAt = idx + (half === 'after' ? 1 : 0)
  without.splice(insertAt, 0, draggedKey)
  return without
}

function expandHomeTilde(rawPath = '', homeDir = '') {
  const trimmed = String(rawPath || '').trim()
  if (!trimmed) return ''
  const normHome = normalizePosixPath(homeDir)
  if (!normHome) return normalizePosixPath(trimmed)
  if (trimmed === '~') return normHome
  if (trimmed.startsWith('~/')) return normalizePosixPath(`${normHome}${trimmed.slice(1)}`)
  return normalizePosixPath(trimmed)
}

function buildPathBreadcrumbs(currentPath = '', homeDir = '') {
  const norm = normalizePosixPath(currentPath)
  const normHome = normalizePosixPath(homeDir)
  if (!norm) return []
  if (norm === '/') return [{ label: '/', path: '/' }]

  const crumbs = []
  if (normHome && (norm === normHome || norm.startsWith(`${normHome}/`))) {
    crumbs.push({ label: '~', path: normHome })
    const rel = norm.slice(normHome.length).split('/').filter(Boolean)
    let acc = normHome
    for (const seg of rel) {
      acc = `${acc}/${seg}`
      crumbs.push({ label: seg, path: acc })
    }
    return crumbs
  }

  crumbs.push({ label: '/', path: '/' })
  const segs = norm.split('/').filter(Boolean)
  let acc = ''
  for (const seg of segs) {
    acc = `${acc}/${seg}`
    crumbs.push({ label: seg, path: acc })
  }
  return crumbs
}

/* ============================================================================
 * Add Workspace Modal (`AddWorkspaceDialog`)
 * ============================================================================ */

function AddWorkspaceDialog({ open, homeDir = '', existingPaths = new Set(), onClose, onAdd }) {
  const [pathInput, setPathInput] = useState('')
  const [currentPath, setCurrentPath] = useState('')
  const [parentPath, setParentPath] = useState('')
  const [dirs, setDirs] = useState([])
  const [dirFilter, setDirFilter] = useState('')
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const browseDir = useCallback(async (targetPath = '') => {
    setLoading(true)
    setError('')
    try {
      const expanded = expandHomeTilde(targetPath, homeDir)
      const res = await uawRpc('files.listDirs', { path: expanded || '' })
      const resolved = normalizePosixPath(res?.currentPath || expanded || '')
      setCurrentPath(resolved)
      setParentPath(normalizePosixPath(res?.parentPath || ''))
      setDirs(Array.isArray(res?.dirs) ? res.dirs : [])
      setPathInput(resolved)
      setDirFilter('')
    } catch (err) {
      setError(err?.message || '无法读取该目录，请检查路径是否存在')
    } finally {
      setLoading(false)
    }
  }, [homeDir])

  useEffect(() => {
    if (!open) return
    setError('')
    setDirFilter('')
    setSubmitting(false)
    void browseDir(homeDir || '')
  }, [open, homeDir, browseDir])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose?.()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const filteredDirs = useMemo(() => {
    const q = dirFilter.trim().toLowerCase()
    if (!q) return dirs
    return dirs.filter((d) => String(d.name || '').toLowerCase().includes(q))
  }, [dirs, dirFilter])

  const breadcrumbs = useMemo(() => buildPathBreadcrumbs(currentPath, homeDir), [currentPath, homeDir])

  const handleConfirm = async (rawTarget) => {
    const candidate = expandHomeTilde(rawTarget || pathInput || currentPath, homeDir)
    if (!candidate) {
      setError('请输入或选择一个有效的本地目录路径')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onAdd?.(candidate)
      onClose?.()
    } catch (err) {
      setError(err?.message || '添加工作区失败')
    } finally {
      setSubmitting(false)
    }
  }

  if (!open || typeof document === 'undefined') return null

  const effectivePath = expandHomeTilde(pathInput || currentPath, homeDir)

  return createPortal(
    <div
      className="uaw-modal-backdrop uaw-portal-modal"
      data-uaw-add-workspace-modal=""
      onClick={onClose}
    >
      <div
        className="uaw-modal uaw-ws-modal"
        role="dialog"
        aria-modal="true"
        aria-label="新增工作区"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="uaw-modal-head">
          <div>
            <h3>新增工作区</h3>
            <p className="uaw-muted">输入或浏览本机目录，只有你主动添加的项目目录才会展示在侧栏工作区中。</p>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose}>
            <CloseIcon size={15} />
          </button>
        </header>

        <div className="uaw-modal-body uaw-ws-modal-body">
          {/* Manual Path Input + Jump */}
          <form
            className="uaw-ws-path-bar"
            onSubmit={(e) => {
              e.preventDefault()
              const cleaned = normalizePosixPath(pathInput)
              if (cleaned && cleaned !== currentPath) {
                void browseDir(cleaned)
              } else {
                void handleConfirm(cleaned)
              }
            }}
          >
            <input
              type="text"
              className="uaw-input uaw-ws-path-input"
              aria-label="本地目录路径"
              placeholder="/Users/... 或粘贴本地文件夹路径"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
            />
            <button
              type="button"
              className="uaw-btn uaw-btn-secondary uaw-ws-jump-btn"
              disabled={loading || !pathInput.trim()}
              onClick={() => void browseDir(pathInput.trim())}
            >
              打开目录
            </button>
          </form>

          {/* Clickable Breadcrumbs + Inline Folder Filter */}
          <div className="uaw-ws-browser-bar">
            <div className="uaw-ws-crumbs" role="navigation" aria-label="当前路径层级">
              {breadcrumbs.map((crumb, idx) => (
                <React.Fragment key={crumb.path}>
                  {idx > 0 && <span className="uaw-ws-crumb-sep">/</span>}
                  <button
                    type="button"
                    className={'uaw-ws-crumb' + (idx === breadcrumbs.length - 1 ? ' is-current' : '')}
                    onClick={() => void browseDir(crumb.path)}
                  >
                    {crumb.label}
                  </button>
                </React.Fragment>
              ))}
            </div>
            {dirs.length > 6 && (
              <div className="uaw-ws-dir-search">
                <SearchIcon size={12} />
                <input
                  type="text"
                  value={dirFilter}
                  placeholder="筛选子目录…"
                  aria-label="筛选当前目录下的子文件夹"
                  onChange={(e) => setDirFilter(e.target.value)}
                />
              </div>
            )}
          </div>

          {/* Interactive Directory List */}
          <div className="uaw-ws-dir-list" role="listbox" aria-label="本地文件夹列表">
            {loading ? (
              <div className="uaw-ws-dir-state">
                <span className="uaw-spin-xs" />
                <span>正在读取目录…</span>
              </div>
            ) : (
              <>
                {parentPath && parentPath !== currentPath && (
                  <button
                    type="button"
                    className="uaw-ws-dir-row is-parent"
                    onClick={() => void browseDir(parentPath)}
                  >
                    <ArrowUpDirIcon size={14} className="uaw-ws-dir-ic" />
                    <span className="uaw-ws-dir-name">..</span>
                    <span className="uaw-ws-dir-hint">返回上级目录</span>
                  </button>
                )}

                {filteredDirs.length === 0 ? (
                  <div className="uaw-ws-dir-state">
                    {dirFilter ? '没有匹配的子目录' : '此目录下没有子文件夹，可直接选择当前目录'}
                  </div>
                ) : (
                  filteredDirs.map((dir) => {
                    const normDir = normalizePosixPath(dir.path)
                    const alreadyAdded = existingPaths.has(normDir)
                    return (
                      <div key={dir.path} className="uaw-ws-dir-row-wrap">
                        <button
                          type="button"
                          className="uaw-ws-dir-row"
                          onClick={() => void browseDir(dir.path)}
                          onDoubleClick={() => void handleConfirm(dir.path)}
                          title={`进入 ${dir.path}`}
                        >
                          <FolderIcon size={14} className="uaw-ws-dir-ic" />
                          <span className="uaw-ws-dir-name">{dir.name}</span>
                          {dir.isGitRepo && (
                            <span className="uaw-ws-badge is-git">
                              <GitBranchIcon size={10} />
                              <span>Git</span>
                            </span>
                          )}
                          {alreadyAdded && <span className="uaw-ws-badge is-added">已在侧栏</span>}
                        </button>
                        {!alreadyAdded && (
                          <button
                            type="button"
                            className="uaw-ws-dir-quick-add"
                            disabled={submitting}
                            title={`直接添加 ${dir.name}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleConfirm(dir.path)
                            }}
                          >
                            选择
                          </button>
                        )}
                      </div>
                    )
                  })
                )}
              </>
            )}
          </div>

          {error && <div className="uaw-notice is-error">{error}</div>}

          <footer className="uaw-modal-foot uaw-ws-modal-foot">
            <span className="uaw-ws-selected-preview" title={effectivePath}>
              {effectivePath ? abbreviateHomePath(effectivePath, homeDir) : '未选择目录'}
            </span>
            <div className="uaw-ws-foot-acts">
              <button type="button" className="uaw-btn uaw-btn-secondary" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="uaw-btn uaw-btn-primary"
                data-uaw-confirm-add-workspace=""
                disabled={submitting || !effectivePath}
                onClick={() => void handleConfirm(effectivePath)}
              >
                {submitting ? '添加中…' : '选择当前目录'}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/* ============================================================================
 * Workspace Cleanup Modal (`WorkspaceCleanupModal`)
 * ============================================================================ */

function WorkspaceCleanupModal({
  open,
  activeWorkspaces = [],
  hiddenWorkspaces = [],
  onRemoveWorkspace,
  onRestoreWorkspace,
  onClose,
  onNotify,
}) {
  const [tab, setTab] = useState('active') // 'active' | 'hidden'
  const [filterText, setFilterText] = useState('')
  const [selectedPaths, setSelectedPaths] = useState(() => new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setFilterText('')
    setSelectedPaths(new Set())
    setError('')
    setBusy(false)
    if (activeWorkspaces.length === 0 && hiddenWorkspaces.length > 0) {
      setTab('hidden')
    } else {
      setTab('active')
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // Drop selected paths that are no longer in activeWorkspaces
  useEffect(() => {
    if (!open) return
    const activeSet = new Set(activeWorkspaces.map((w) => w.path))
    setSelectedPaths((prev) => {
      let changed = false
      const next = new Set()
      for (const p of prev) {
        if (activeSet.has(p)) next.add(p)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [open, activeWorkspaces])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose?.()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const filteredActive = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    if (!q) return activeWorkspaces
    return activeWorkspaces.filter(
      (w) => w.label.toLowerCase().includes(q) || w.displayPath.toLowerCase().includes(q) || w.path.toLowerCase().includes(q),
    )
  }, [activeWorkspaces, filterText])

  const filteredHidden = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    if (!q) return hiddenWorkspaces
    return hiddenWorkspaces.filter(
      (w) => w.label.toLowerCase().includes(q) || w.displayPath.toLowerCase().includes(q) || w.path.toLowerCase().includes(q),
    )
  }, [hiddenWorkspaces, filterText])

  const singleSessionPaths = useMemo(
    () => activeWorkspaces.filter((w) => w.classification.isSingleSession).map((w) => w.path),
    [activeWorkspaces],
  )
  const tempPaths = useMemo(
    () => activeWorkspaces.filter((w) => w.classification.isTempOrScattered).map((w) => w.path),
    [activeWorkspaces],
  )
  const emptyPaths = useMemo(
    () => activeWorkspaces.filter((w) => w.classification.isEmpty).map((w) => w.path),
    [activeWorkspaces],
  )

  const selectedSessionTotal = useMemo(() => {
    let total = 0
    for (const w of activeWorkspaces) {
      if (selectedPaths.has(w.path)) total += w.sessionCount
    }
    return total
  }, [activeWorkspaces, selectedPaths])

  const toggleSelect = (path) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const selectGroup = (paths) => {
    if (!paths.length) return
    setSelectedPaths((prev) => {
      const allAlready = paths.every((p) => prev.has(p))
      const next = new Set(prev)
      if (allAlready) {
        for (const p of paths) next.delete(p)
      } else {
        for (const p of paths) next.add(p)
      }
      return next
    })
  }

  const runBatchRemove = async (archiveSessions) => {
    const targets = [...selectedPaths]
    if (!targets.length || busy) return
    setBusy(true)
    setError('')
    let okCount = 0
    const failed = []
    for (const path of targets) {
      try {
        await onRemoveWorkspace?.(path, { archiveSessions })
        okCount += 1
      } catch (err) {
        failed.push(`${pathBasename(path)}: ${err?.message || '失败'}`)
      }
    }
    setBusy(false)
    setSelectedPaths(new Set())
    if (failed.length) {
      setError(`部分工作区处理失败：${failed.slice(0, 3).join('；')}`)
    } else if (okCount > 0) {
      onNotify?.(
        archiveSessions
          ? `已归档并隐藏 ${okCount} 个工作区`
          : `已从侧栏移除 ${okCount} 个工作区`,
      )
    }
  }

  const runRestore = async (path, unarchiveSessions = false) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onRestoreWorkspace?.(path, { unarchiveSessions })
      onNotify?.(`已恢复工作区 ${pathBasename(path)}`)
    } catch (err) {
      setError(err?.message || '恢复工作区失败')
    } finally {
      setBusy(false)
    }
  }

  const runRestoreAll = async () => {
    if (busy || !hiddenWorkspaces.length) return
    setBusy(true)
    setError('')
    try {
      for (const w of hiddenWorkspaces) {
        await onRestoreWorkspace?.(w.path, { unarchiveSessions: false })
      }
      onNotify?.(`已恢复全部 ${hiddenWorkspaces.length} 个工作区`)
    } catch (err) {
      setError(err?.message || '恢复工作区失败')
    } finally {
      setBusy(false)
    }
  }

  if (!open || typeof document === 'undefined') return null

  const allSingleSelected = singleSessionPaths.length > 0 && singleSessionPaths.every((p) => selectedPaths.has(p))
  const allTempSelected = tempPaths.length > 0 && tempPaths.every((p) => selectedPaths.has(p))

  return createPortal(
    <div
      className="uaw-modal-backdrop uaw-portal-modal"
      data-uaw-cleanup-modal=""
      onClick={onClose}
    >
      <div
        className="uaw-modal uaw-cleanup-modal"
        role="dialog"
        aria-modal="true"
        aria-label="清理工作区"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="uaw-modal-head">
          <div>
            <h3>管理工作区</h3>
            <p className="uaw-muted">侧栏仅展示你主动添加的工作区目录；可在此批量移除或从「已隐藏工作区」一键恢复。</p>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose}>
            <CloseIcon size={15} />
          </button>
        </header>

        <div className="uaw-modal-body uaw-cleanup-body">
          {/* Tabs + Search */}
          <div className="uaw-cleanup-top">
            <div className="uaw-cleanup-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'active'}
                className={'uaw-cleanup-tab' + (tab === 'active' ? ' is-active' : '')}
                onClick={() => setTab('active')}
              >
                <span>已添加工作区</span>
                <span className="uaw-cleanup-tab-count">{activeWorkspaces.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'hidden'}
                className={'uaw-cleanup-tab' + (tab === 'hidden' ? ' is-active' : '')}
                onClick={() => setTab('hidden')}
              >
                <EyeOffMiniIcon size={13} />
                <span>已隐藏工作区</span>
                <span className="uaw-cleanup-tab-count">{hiddenWorkspaces.length}</span>
              </button>
            </div>

            <div className="uaw-cleanup-search">
              <SearchIcon size={13} />
              <input
                type="text"
                value={filterText}
                placeholder="筛选工作区…"
                aria-label="筛选工作区"
                onChange={(e) => setFilterText(e.target.value)}
              />
              {filterText && (
                <button
                  type="button"
                  className="uaw-cleanup-search-clear"
                  aria-label="清除筛选"
                  onClick={() => setFilterText('')}
                >
                  <CloseIcon size={11} />
                </button>
              )}
            </div>
          </div>

          {tab === 'active' ? (
            <>
              {/* One-click Smart Quick Selectors */}
              <div className="uaw-cleanup-quickbar">
                <button
                  type="button"
                  className={'uaw-cleanup-chip' + (allSingleSelected ? ' is-active' : '')}
                  disabled={singleSessionPaths.length === 0}
                  data-uaw-select-single=""
                  onClick={() => selectGroup(singleSessionPaths)}
                >
                  <span>全选仅 1 条会话的工作区</span>
                  <strong>{singleSessionPaths.length}</strong>
                </button>
                <button
                  type="button"
                  className={'uaw-cleanup-chip is-warn' + (allTempSelected ? ' is-active' : '')}
                  disabled={tempPaths.length === 0}
                  data-uaw-select-temp=""
                  onClick={() => selectGroup(tempPaths)}
                >
                  <span>全选临时目录</span>
                  <strong>{tempPaths.length}</strong>
                </button>
                {emptyPaths.length > 0 && (
                  <button
                    type="button"
                    className={
                      'uaw-cleanup-chip' +
                      (emptyPaths.every((p) => selectedPaths.has(p)) ? ' is-active' : '')
                    }
                    onClick={() => selectGroup(emptyPaths)}
                  >
                    <span>空工作区</span>
                    <strong>{emptyPaths.length}</strong>
                  </button>
                )}
                {selectedPaths.size > 0 && (
                  <button
                    type="button"
                    className="uaw-cleanup-clear-sel"
                    onClick={() => setSelectedPaths(new Set())}
                  >
                    清空选择
                  </button>
                )}
              </div>

              {/* Active Workspaces List */}
              <div className="uaw-cleanup-list" role="list">
                {filteredActive.length === 0 ? (
                  <div className="uaw-ws-dir-state">
                    {filterText ? '没有匹配的工作区' : '暂无可清理的活跃工作区'}
                  </div>
                ) : (
                  filteredActive.map((w) => {
                    const checked = selectedPaths.has(w.path)
                    return (
                      <label
                        key={w.path}
                        className={'uaw-cleanup-row' + (checked ? ' is-selected' : '')}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSelect(w.path)}
                        />
                        <FolderIcon size={15} className="uaw-cleanup-row-ic" />
                        <div className="uaw-cleanup-row-main">
                          <div className="uaw-cleanup-row-head">
                            <span className="uaw-cleanup-row-name">{w.label}</span>
                            {w.disambiguator && (
                              <span className="uaw-cleanup-row-disambig">{w.disambiguator}</span>
                            )}
                            {w.classification.badges.map((b) => (
                              <span key={b.id} className={'uaw-ws-badge is-' + b.tone}>
                                {b.label}
                              </span>
                            ))}
                          </div>
                          <div className="uaw-cleanup-row-path" title={w.path}>
                            {w.displayPath}
                          </div>
                        </div>
                        <div className="uaw-cleanup-row-meta">
                          <span className="uaw-cleanup-row-count">{w.sessionCount} 条会话</span>
                          {w.latestAt > 0 && (
                            <span className="uaw-cleanup-row-time">
                              {formatRelativeTime(new Date(w.latestAt).toISOString())}
                            </span>
                          )}
                        </div>
                      </label>
                    )
                  })
                )}
              </div>

              {error && <div className="uaw-notice is-error">{error}</div>}

              <footer className="uaw-modal-foot uaw-ws-modal-foot">
                <span className="uaw-cleanup-summary">
                  {selectedPaths.size > 0
                    ? `已选 ${selectedPaths.size} 个工作区（含 ${selectedSessionTotal} 条活跃会话）`
                    : '勾选需要整理的工作区'}
                </span>
                <div className="uaw-ws-foot-acts">
                  <button type="button" className="uaw-btn uaw-btn-secondary" onClick={onClose}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="uaw-btn"
                    data-uaw-batch-remove=""
                    disabled={selectedPaths.size === 0 || busy}
                    onClick={() => void runBatchRemove(false)}
                  >
                    仅从侧栏移除{selectedPaths.size > 0 ? ` (${selectedPaths.size})` : ''}
                  </button>
                  <button
                    type="button"
                    className="uaw-btn uaw-btn-danger"
                    data-uaw-batch-archive=""
                    disabled={selectedPaths.size === 0 || busy}
                    onClick={() => void runBatchRemove(true)}
                  >
                    {busy ? '处理中…' : `批量归档并隐藏${selectedPaths.size > 0 ? ` (${selectedPaths.size})` : ''}`}
                  </button>
                </div>
              </footer>
            </>
          ) : (
            <>
              {/* Hidden Workspaces List */}
              <div className="uaw-cleanup-list" role="list">
                {filteredHidden.length === 0 ? (
                  <div className="uaw-ws-dir-state">
                    {filterText ? '没有匹配的已隐藏工作区' : '暂无已隐藏的工作区'}
                  </div>
                ) : (
                  filteredHidden.map((w) => (
                    <div key={w.path} className="uaw-cleanup-row is-hidden-item">
                      <EyeOffMiniIcon size={15} className="uaw-cleanup-row-ic" />
                      <div className="uaw-cleanup-row-main">
                        <div className="uaw-cleanup-row-head">
                          <span className="uaw-cleanup-row-name">{w.label}</span>
                          {w.archivedSessionCount > 0 && (
                            <span className="uaw-ws-badge is-muted">{w.archivedSessionCount} 条已归档</span>
                          )}
                          {w.sessionCount > 0 && (
                            <span className="uaw-ws-badge is-info">{w.sessionCount} 条活跃</span>
                          )}
                        </div>
                        <div className="uaw-cleanup-row-path" title={w.path}>
                          {w.displayPath}
                        </div>
                      </div>
                      <div className="uaw-cleanup-hidden-acts">
                        {w.archivedSessionCount > 0 && (
                          <button
                            type="button"
                            className="uaw-mini-btn"
                            disabled={busy}
                            title="恢复此工作区并取消归档旗下会话"
                            onClick={() => void runRestore(w.path, true)}
                          >
                            恢复含会话
                          </button>
                        )}
                        <button
                          type="button"
                          className="uaw-mini-btn is-restore"
                          disabled={busy}
                          data-uaw-restore-workspace=""
                          onClick={() => void runRestore(w.path, false)}
                        >
                          <RestoreIcon size={12} />
                          <span>恢复显示</span>
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {error && <div className="uaw-notice is-error">{error}</div>}

              <footer className="uaw-modal-foot uaw-ws-modal-foot">
                <span className="uaw-cleanup-summary">
                  共 {hiddenWorkspaces.length} 个已隐藏工作区
                </span>
                <div className="uaw-ws-foot-acts">
                  {hiddenWorkspaces.length > 1 && (
                    <button
                      type="button"
                      className="uaw-btn uaw-btn-secondary"
                      disabled={busy}
                      onClick={() => void runRestoreAll()}
                    >
                      全部恢复显示
                    </button>
                  )}
                  <button type="button" className="uaw-btn uaw-btn-primary" onClick={onClose}>
                    完成
                  </button>
                </div>
              </footer>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}

/* ============================================================================
 * Main Sidebar (`UawSidebar`)
 * ============================================================================ */

export function UawSidebar({
  width = 272,
  providers = [],
  sessions = [],
  targets = [],
  homeDir = '',
  defaultCwd = '',
  customWorkspaces = [],
  hiddenWorkspaces = [],
  worktreeMeta = {},
  liveWorktrees = [],
  bots = [],
  items = [],
  activeSessionKey = '',
  activeBotStudioId = '',
  selectedNewProviderId = '',
  sseStatus = 'connected',
  refreshing = false,
  onSelectSession,
  onStartNew,
  onStartNewInProject,
  onPinSession,
  onRenameSession,
  onArchiveSession,
  onDeleteChat,
  onForkSession,
  onCreateSubtopic,
  onCreateWorktree,
  onDeleteWorktree,
  onUpdateWorktreeMeta,
  onBindSessionWorktree,
  onOpenBotStudio,
  onOpenBotHome,
  onOpenCreateBot,
  onOpenHandoff,
  onHandoffSession,
  onAddWorkspace,
  onRemoveWorkspace,
  onRestoreWorkspace,
  onOpenTargets,
  onOpenInspector,
  onOpenSettings,
  onOpenBridgeSettings,
  onOpenWorkspace,
  onRefreshAll,
}) {
  const triggerHandoff = onHandoffSession || onOpenHandoff
  const openBridgeSettings = useCallback(() => {
    if (onOpenBridgeSettings) onOpenBridgeSettings()
    else onOpenSettings?.('bridge')
  }, [onOpenBridgeSettings, onOpenSettings])

  const [botsSectionOpen, setBotsSectionOpen] = useState(true)
  const [expandedBots, setExpandedBots] = useState({})
  const [expandedWtSection, setExpandedWtSection] = useState({})
  const [expandedWorktrees, setExpandedWorktrees] = useState({})
  const [expandedSubtopics, setExpandedSubtopics] = useState({})
  const [needsYouOpen, setNeedsYouOpen] = useState(false)

  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [filterMenuOpen, setFilterMenuOpen] = useState(false)
  const [agentFilter, setAgentFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('active') // 'active' | 'running' | 'show_archived' | 'archived'
  const [groupBy, setGroupBy] = useState(() => {
    const saved = loadStoredJson(GROUP_BY_STORAGE_KEY, 'workspace')
    return ['workspace', 'workspace-tree', 'directory-tree', 'agent', 'flat'].includes(saved)
      ? saved
      : 'workspace'
  })
  const [expansionMap, setExpansionMap] = useState(() => loadStoredJson(EXPANSION_STORAGE_KEY, {}))
  const [projectOrder, setProjectOrder] = useState(() => loadStoredJson(PROJECT_ORDER_STORAGE_KEY, []))
  const [sessionOrderMap, setSessionOrderMap] = useState(() => loadStoredJson(SESSION_ORDER_STORAGE_KEY, {}))
  const [watermarks, setWatermarks] = useState({})
  const [renamingKey, setRenamingKey] = useState('')
  const [renameDraft, setRenameDraft] = useState('')

  // Optimistic pin map so clicking Pin gives instantaneous visual reordering even before SSE round-trip
  const [optimisticPins, setOptimisticPins] = useState({})

  // Right-click context menu & workspace modals
  const [contextMenu, setContextMenu] = useState(null) // { x, y, targetKey, ariaLabel, items }
  const [addWorkspaceOpen, setAddWorkspaceOpen] = useState(false)
  const [cleanupModalOpen, setCleanupModalOpen] = useState(false)

  // Brief non-intrusive toast pill inside sidebar
  const [toastMsg, setToastMsg] = useState('')
  const toastTimerRef = useRef(null)

  // Drag-and-drop state for Projects and Sessions
  const [dragProject, setDragProject] = useState(null) // { key, parentKey, hasPinned, overKey, half }
  const [dragSession, setDragSession] = useState(null) // { sessionKey, groupKey, pinned, overKey, half }

  const searchInputRef = useRef(null)
  const filterMenuRef = useRef(null)

  const providerMap = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers])
  const targetMap = useMemo(() => new Map(targets.map((t) => [t.id, t])), [targets])

  const showToast = useCallback((msg) => {
    if (!msg) return
    setToastMsg(msg)
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToastMsg(''), 2200)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    }
  }, [])

  // Prune optimistic pin overrides once upstream `sessions` reflects the committed value
  useEffect(() => {
    setOptimisticPins((prev) => {
      const keys = Object.keys(prev)
      if (!keys.length) return prev
      let changed = false
      const next = { ...prev }
      const byKey = new Map(sessions.map((s) => [s.sessionKey, s]))
      for (const k of keys) {
        const s = byKey.get(k)
        if (!s || Boolean(s.pinned) === Boolean(prev[k])) {
          delete next[k]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [sessions])

  const effectiveSessions = useMemo(() => {
    if (!Object.keys(optimisticPins).length) return sessions
    return sessions.map((s) =>
      Object.prototype.hasOwnProperty.call(optimisticPins, s.sessionKey)
        ? { ...s, pinned: Boolean(optimisticPins[s.sessionKey]) }
        : s,
    )
  }, [sessions, optimisticPins])

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    if (!filterMenuOpen) return
    const onDocClick = (e) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target)) {
        setFilterMenuOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setFilterMenuOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [filterMenuOpen])

  const changeGroupBy = useCallback((next) => {
    setGroupBy(next)
    saveStoredJson(GROUP_BY_STORAGE_KEY, next)
    setWatermarks({})
  }, [])

  const hasManualOrder = projectOrder.length > 0 || Object.keys(sessionOrderMap).length > 0
  const resetManualOrder = useCallback(() => {
    setProjectOrder([])
    setSessionOrderMap({})
    saveStoredJson(PROJECT_ORDER_STORAGE_KEY, [])
    saveStoredJson(SESSION_ORDER_STORAGE_KEY, {})
  }, [])

  const discovered = useMemo(
    () =>
      collectDiscoveredWorkspaces(effectiveSessions, {
        homeDir,
        customWorkspaces,
        defaultCwd,
        hiddenWorkspaces,
        explicitWorkspacesOnly: true,
      }),
    [effectiveSessions, homeDir, customWorkspaces, defaultCwd, hiddenWorkspaces],
  )

  const existingWorkspacePaths = useMemo(
    () => new Set(discovered.active.map((w) => w.path)),
    [discovered.active],
  )

  const botHomeDirSet = useMemo(() => {
    const set = new Set()
    for (const b of bots || []) {
      if (b.homeDir) set.add(normalizePosixPath(b.homeDir))
    }
    return set
  }, [bots])

  const scopedSessions = useMemo(
    () =>
      effectiveSessions.filter((s) => {
        if (s.botId) return true
        if (resolveSessionWorkspace(s) !== AGENT_WORKSPACE_ID) return true
        const normCwd = normalizePosixPath(s.cwd)
        if (normCwd && botHomeDirSet.has(normCwd)) return true
        return isSessionInExplicitWorkspaces(s, {
          homeDir,
          customWorkspaces,
          defaultCwd,
          hiddenWorkspaces,
          includeHidden: statusFilter === 'archived',
          providerMap,
        })
      }),
    [effectiveSessions, botHomeDirSet, homeDir, customWorkspaces, defaultCwd, hiddenWorkspaces, statusFilter, providerMap],
  )

  const activeSessionsTotal = useMemo(() => scopedSessions.filter((s) => !s.archived).length, [scopedSessions])

  const activeCountByProvider = useMemo(() => {
    const map = new Map()
    for (const s of scopedSessions) {
      if (s.archived) continue
      map.set(s.providerId, (map.get(s.providerId) || 0) + 1)
    }
    return map
  }, [scopedSessions])

  const runningCount = useMemo(
    () =>
      scopedSessions.filter(
        (s) => !s.archived && (s.status === 'running' || s.status === 'waiting_approval' || s.status === 'waiting_input'),
      ).length,
    [scopedSessions],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return scopedSessions.filter((s) => {
      if (agentFilter !== 'all' && s.providerId !== agentFilter) return false
      if (statusFilter === 'active' && s.archived) return false
      if (statusFilter === 'archived' && !s.archived) return false
      if (
        statusFilter === 'running' &&
        (s.archived || !(s.status === 'running' || s.status === 'waiting_approval' || s.status === 'waiting_input'))
      ) {
        return false
      }
      if (q) {
        const hay = [
          s.title,
          s.preview,
          s.cwd,
          s.providerId,
          s.gitInfo?.branch,
          s.targetId,
          s.workspaceOrigin?.workspace,
          s.workspaceOrigin?.module,
          s.workspaceOrigin?.label,
          s.workspaceOrigin?.entityTitle,
          ...(s.tags || []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [scopedSessions, query, agentFilter, statusFilter])

  const workspaceSessions = useMemo(
    () =>
      filtered.filter((s) => {
        if (s.botId && !s.worktreePath) return false
        const normCwd = normalizePosixPath(s.cwd)
        if (normCwd && botHomeDirSet.has(normCwd)) return false
        return true
      }),
    [filtered, botHomeDirSet],
  )

  const needsYouEntries = useMemo(() => {
    const out = []
    for (const s of effectiveSessions) {
      if (!s.archived && (s.status === 'waiting_approval' || s.status === 'waiting_input')) {
        out.push({
          id: `sess:${s.sessionKey}`,
          kind: 'session',
          title: s.title,
          sub: s.status === 'waiting_approval' ? '等待权限审批' : '等待你的回答',
          sessionKey: s.sessionKey,
          providerId: s.providerId,
        })
      }
    }
    const botById = new Map((bots || []).map((b) => [b.id, b]))
    for (const it of items || []) {
      if (it.status === 'needs_you') {
        const b = it.ownerBotId ? botById.get(it.ownerBotId) : null
        out.push({
          id: `item:${it.id}`,
          kind: 'item',
          title: `#${it.number} ${it.title}`,
          sub: it.question?.prompt || (b ? `${b.name} · 等你拍板` : '工作项等你拍板'),
          botId: it.ownerBotId || '',
          sessionKey: it.sessionKey || '',
        })
      }
    }
    return out
  }, [effectiveSessions, items, bots])

  const tree = useMemo(
    () =>
      deriveProjectGroups(workspaceSessions, {
        homeDir,
        groupBy,
        providerMap,
        targetMap,
        activeSessionKey,
        projectOrder,
        sessionOrderMap,
        customWorkspaces,
        defaultCwd,
        hiddenWorkspaces,
        includeHidden: statusFilter === 'archived',
        explicitWorkspacesOnly: true,
        showEmptyWorkspaces: statusFilter !== 'running' && statusFilter !== 'archived',
      }),
    [
      workspaceSessions,
      homeDir,
      groupBy,
      providerMap,
      targetMap,
      activeSessionKey,
      projectOrder,
      sessionOrderMap,
      customWorkspaces,
      defaultCwd,
      hiddenWorkspaces,
      statusFilter,
    ],
  )

  const defaultExpandedRootKeys = useMemo(() => {
    const set = new Set()
    const hasWorkspaceSections = tree.roots.some((r) => r.isWorkspaceGroup)
    if (hasWorkspaceSections) {
      const agentsKey = workspaceSectionKey(AGENT_WORKSPACE_ID)
      const hasAgents = tree.roots.some((r) => r.key === agentsKey)
      if (hasAgents) set.add(agentsKey)
      else if (tree.roots.length > 0) set.add(tree.roots[0].key)

      // Within each workspace section, auto-expand its top 2 directories so expanding
      // a workspace immediately reveals its sessions in 1 click.
      for (const wsNode of tree.roots) {
        let opened = 0
        for (const child of wsNode.children || []) {
          if (!child.isUngrouped && opened < 2) {
            set.add(child.key)
            opened += 1
          }
        }
        if (opened === 0 && (wsNode.children || []).length > 0) {
          set.add(wsNode.children[0].key)
        }
      }
      return set
    }

    let opened = 0
    for (const root of tree.roots) {
      if (!root.isUngrouped && !root.isQuickChat && opened < 2) {
        set.add(root.key)
        opened += 1
      }
    }
    if (set.size === 0 && tree.roots.length > 0) set.add(tree.roots[0].key)
    return set
  }, [tree.roots])

  const isGroupExpanded = useCallback(
    (node) => {
      if (Object.prototype.hasOwnProperty.call(expansionMap, node.key)) {
        return Boolean(expansionMap[node.key])
      }
      if (
        node.containsCurrent ||
        node.containsCurrentDescendant ||
        node.hasAttention ||
        node.hasPinned ||
        node.hasPinnedDescendant ||
        (node.isWebCompanion && agentFilter === 'chatgpt-web')
      ) {
        return true
      }
      return defaultExpandedRootKeys.has(node.key)
    },
    [expansionMap, defaultExpandedRootKeys, agentFilter],
  )

  const toggleGroup = useCallback((node, currentlyExpanded) => {
    const nextExpanded = !currentlyExpanded
    setExpansionMap((prev) => {
      const next = { ...prev, [node.key]: nextExpanded }
      saveStoredJson(EXPANSION_STORAGE_KEY, next)
      return next
    })
    if (!nextExpanded) {
      const keysToDrop = new Set()
      const collect = (n) => {
        keysToDrop.add(n.key)
        for (const c of n.children || []) collect(c)
      }
      collect(node)
      setWatermarks((prev) => {
        let changed = false
        const copy = { ...prev }
        for (const k of keysToDrop) {
          if (k in copy) {
            delete copy[k]
            changed = true
          }
        }
        return changed ? copy : prev
      })
    }
  }, [])

  const expandPathForSession = useCallback(
    (sessionKey) => {
      let owningKey = ''
      for (const [k, g] of tree.byKey.entries()) {
        if (g.sessions.some((s) => s.sessionKey === sessionKey)) {
          owningKey = k
          break
        }
      }
      if (!owningKey) return
      setExpansionMap((prev) => {
        const next = { ...prev }
        let cur = owningKey
        let changed = false
        while (cur) {
          if (next[cur] !== true) {
            next[cur] = true
            changed = true
          }
          cur = tree.parentOf.get(cur) || ''
        }
        if (changed) saveStoredJson(EXPANSION_STORAGE_KEY, next)
        return changed ? next : prev
      })
    },
    [tree],
  )

  const handlePinSession = useCallback(
    async (sessionKey, nextPinned) => {
      const targetPinned = Boolean(nextPinned)
      setOptimisticPins((prev) => ({ ...prev, [sessionKey]: targetPinned }))
      try {
        if (onPinSession) {
          await onPinSession(sessionKey, targetPinned)
        } else {
          await uawRpc('sessions.updateMeta', { sessionKey, pinned: targetPinned })
        }
        showToast(targetPinned ? '已置顶会话' : '已取消置顶')
      } catch (err) {
        setOptimisticPins((prev) => {
          const copy = { ...prev }
          delete copy[sessionKey]
          return copy
        })
        showToast(err?.message || '置顶操作失败')
      }
    },
    [onPinSession, showToast],
  )

  const handleAddWorkspace = useCallback(
    async (rawPath) => {
      const clean = normalizePosixPath(rawPath)
      if (!clean) throw new Error('请输入有效的本地目录路径')
      if (onAddWorkspace) {
        await onAddWorkspace(clean)
      } else {
        await uawRpc('workspaces.add', { path: clean })
      }
      setExpansionMap((prev) => {
        const next = { ...prev, [workspaceSectionKey(AGENT_WORKSPACE_ID)]: true, [clean]: true }
        saveStoredJson(EXPANSION_STORAGE_KEY, next)
        return next
      })
      showToast(`已添加工作区 ${pathBasename(clean)}`)
    },
    [onAddWorkspace, showToast],
  )

  const handleRemoveWorkspace = useCallback(
    async (rawPath, { archiveSessions = false } = {}) => {
      const clean = normalizePosixPath(rawPath)
      if (!clean) return
      if (onRemoveWorkspace) {
        await onRemoveWorkspace(clean, { archiveSessions })
      } else {
        await uawRpc('workspaces.remove', { path: clean, archiveSessions })
      }
      showToast(
        archiveSessions
          ? `已归档并隐藏 ${pathBasename(clean)}`
          : `已从侧栏移除 ${pathBasename(clean)}`,
      )
    },
    [onRemoveWorkspace, showToast],
  )

  const handleRestoreWorkspace = useCallback(
    async (rawPath, { unarchiveSessions = false } = {}) => {
      const clean = normalizePosixPath(rawPath)
      if (!clean) return
      if (onRestoreWorkspace) {
        await onRestoreWorkspace(clean, { unarchiveSessions })
      } else {
        await uawRpc('workspaces.restore', { path: clean, unarchiveSessions })
      }
    },
    [onRestoreWorkspace],
  )

  const openSessionContextMenu = useCallback(
    (e, s) => {
      e.preventDefault()
      e.stopPropagation()
      const p = providerMap.get(s.providerId)
      const isChatGpt = isChatGptSession(s, providerMap)
      const items = [
        {
          id: 'pin',
          label: s.pinned ? '取消置顶' : '置顶会话',
          icon: <PinIcon size={14} />,
          active: Boolean(s.pinned),
          onSelect: () => void handlePinSession(s.sessionKey, !s.pinned),
        },
        {
          id: 'rename',
          label: '重命名',
          icon: <EditIcon size={14} />,
          onSelect: () => {
            setRenamingKey(s.sessionKey)
            setRenameDraft(s.title || '')
          },
        },
        {
          id: 'archive',
          label: s.archived ? '取消归档' : '归档会话',
          icon: s.archived ? <RestoreIcon size={14} /> : <ArchiveIcon size={14} />,
          onSelect: () => void onArchiveSession?.(s.sessionKey, !s.archived),
        },
        { type: 'divider' },
      ]

      if (onCreateSubtopic) {
        items.push({
          id: 'subtopic',
          label: '开启子话题 / 派发子任务…',
          icon: <CornerDownRightIcon size={14} />,
          onSelect: () => onCreateSubtopic(s),
        })
      }

      if (
        onBindSessionWorktree &&
        (s.targetId || 'local') === 'local' &&
        s.cwd &&
        (resolveSessionWorkspace(s) === AGENT_WORKSPACE_ID || Boolean(s.worktreePath))
      ) {
        const projPath = canonicalProjectPath(s.cwd, homeDir)
        const wtMap = new Map()
        for (const w of liveWorktrees || []) {
          if (!w?.path || w.isPrimary) continue
          const normW = normalizePosixPath(w.path)
          const parent = canonicalProjectPath(normW, homeDir)
          if (projPath && (parent === projPath || normalizePosixPath(w.repoRoot) === projPath)) {
            wtMap.set(normW, {
              path: normW,
              label: worktreeMeta?.[normW]?.displayName || w.displayName || w.branch || normW.split('/').pop(),
            })
          }
        }
        for (const [wtPath, meta] of Object.entries(worktreeMeta || {})) {
          const normW = normalizePosixPath(wtPath)
          if (!normW || wtMap.has(normW)) continue
          if (projPath && (normalizePosixPath(meta?.repoRoot) === projPath || canonicalProjectPath(normW, homeDir) === projPath)) {
            wtMap.set(normW, {
              path: normW,
              label: meta?.displayName || normW.split('/').pop(),
            })
          }
        }

        const currentBound = normalizePosixPath(s.worktreePath || '')
        const normSessionCwd = normalizePosixPath(s.cwd)
        const hasManualUnbind = Boolean(currentBound && currentBound !== normSessionCwd)
        const otherWts = [...wtMap.values()].filter((w) => w.path !== currentBound && w.path !== normSessionCwd)

        if (hasManualUnbind || otherWts.length > 0) {
          items.push({ type: 'divider' })
          if (hasManualUnbind) {
            items.push({
              id: 'wt-unbind',
              label: '解除 Worktree 绑定（回到主仓库）',
              icon: <GitBranchIcon size={14} />,
              onSelect: async () => {
                await onBindSessionWorktree(s.sessionKey, '', {
                  source: 'manual',
                  dismissPath: currentBound,
                })
                showToast('已解除 Worktree 绑定')
              },
            })
          }
          for (const wt of otherWts.slice(0, 5)) {
            items.push({
              id: `wt-bind:${wt.path}`,
              label: `归入 Worktree：${wt.label}`,
              icon: <GitBranchIcon size={14} />,
              onSelect: async () => {
                await onBindSessionWorktree(s.sessionKey, wt.path, { source: 'manual' })
                showToast(`已归入工作树 ${wt.label}`)
              },
            })
          }
        }
      }

      if (isChatGpt) items.push({
        id: 'delete-chat', label: '删除会话…', danger: true, icon: <TrashMiniIcon size={14} />,
        onSelect: () => void onDeleteChat?.(s),
      })
      if (isChatGpt && s.externalUrl) {
        items.push({
          id: 'open-external',
          label: '在 ChatGPT 网页打开 ↗',
          icon: <ExternalLinkIcon size={14} />,
          onSelect: () => {
            try {
              window.open(s.externalUrl, '_blank', 'noopener,noreferrer')
            } catch {
              // ignore popup errors
            }
          },
        })
      }

      if (p?.capabilities?.sessionFork && onForkSession) {
        items.push({
          id: 'fork',
          label: '原生 Fork 会话',
          icon: <ForkIcon size={14} />,
          onSelect: () => void onForkSession(s.sessionKey),
        })
      }

      items.push(
        {
          id: 'handoff',
          label: '迁移到其他 Agent…',
          icon: <SwapIcon size={14} />,
          onSelect: () => triggerHandoff?.(s),
        },
        {
          id: 'copy-title',
          label: '复制会话标题',
          icon: <CopyIcon size={14} />,
          disabled: !s.title,
          onSelect: async () => {
            const ok = await copyTextToClipboard(s.title)
            if (ok) showToast('已复制会话标题')
          },
        },
      )

      if (isChatGpt && s.externalUrl) {
        items.push({
          id: 'copy-url',
          label: '复制会话链接',
          icon: <CopyIcon size={14} />,
          onSelect: async () => {
            const ok = await copyTextToClipboard(s.externalUrl)
            if (ok) showToast('已复制 ChatGPT 会话链接')
          },
        })
      } else {
        items.push({
          id: 'copy-cwd',
          label: '复制工作目录',
          icon: <CopyIcon size={14} />,
          disabled: !s.cwd,
          onSelect: async () => {
            const ok = await copyTextToClipboard(s.cwd)
            if (ok) showToast('已复制工作目录')
          },
        })
      }

      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        targetKey: s.sessionKey,
        ariaLabel: `会话操作：${s.title}`,
        items,
      })
    },
    [
      providerMap,
      handlePinSession,
      onArchiveSession,
      onDeleteChat,
      onForkSession,
      onCreateSubtopic,
      onBindSessionWorktree,
      liveWorktrees,
      worktreeMeta,
      homeDir,
      triggerHandoff,
      showToast,
    ],
  )

  const openProjectContextMenu = useCallback(
    (eventOrCoords, node, expanded) => {
      if (typeof eventOrCoords?.preventDefault === 'function') {
        eventOrCoords.preventDefault()
        eventOrCoords.stopPropagation()
      }
      if (node.isWebCompanion && groupBy !== 'agent') {
        const companionOnline = Boolean(providerMap.get('chatgpt-web')?.status?.bridgeConnected)
        const companionItems = []
        if (companionOnline) {
          companionItems.push({
            id: 'new-chatgpt-session',
            label: '新建 ChatGPT 网页对话',
            icon: <NewChatIcon size={14} />,
            onSelect: () => onStartNew?.('chatgpt-web'),
          })
        }
        companionItems.push(
          {
            id: 'sync-chatgpt',
            label: companionOnline ? '同步与 Chrome 扩展设置…' : '连接 Chrome v0.4.0 扩展 / 导入会话…',
            icon: <PlusIcon size={14} />,
            onSelect: () => openBridgeSettings(),
          },
          {
            id: 'open-chatgpt',
            label: '在浏览器中打开 ChatGPT ↗',
            icon: <ExternalLinkIcon size={14} />,
            onSelect: () => {
              try {
                window.open('https://chatgpt.com/', '_blank', 'noopener,noreferrer')
              } catch {
                // ignore popup errors
              }
            },
          },
        )
        setContextMenu({
          x: eventOrCoords.clientX,
          y: eventOrCoords.clientY,
          targetKey: node.key,
          ariaLabel: `网页伴随操作：${node.label}`,
          items: companionItems,
        })
        return
      }
      if (node.isUngrouped || groupBy === 'agent' || !node.cwd) return

      const isAgentBaseDir = !node.workspaceId || node.workspaceId === AGENT_WORKSPACE_ID
      if (!isAgentBaseDir) {
        const wsMeta = getWorkspaceSectionMeta(node.workspaceId)
        const canJumpWs = Boolean(
          onOpenWorkspace && (node.workspaceId === 'library' || node.workspaceId === 'personal' || node.workspaceId === 'mail'),
        )
        const extraItems = [
          ...(canJumpWs
            ? [
                {
                  id: 'open-workspace',
                  label: `前往「${wsMeta.label}」工作区 ↗`,
                  icon: <ExternalLinkIcon size={14} />,
                  onSelect: () => onOpenWorkspace?.(node.workspaceId),
                },
              ]
            : []),
          {
            id: 'copy-path',
            label: '复制目录路径',
            icon: <CopyIcon size={14} />,
            onSelect: async () => {
              const ok = await copyTextToClipboard(node.cwd)
              if (ok) showToast('已复制目录路径')
            },
          },
        ]
        setContextMenu({
          x: eventOrCoords.clientX,
          y: eventOrCoords.clientY,
          targetKey: node.key,
          ariaLabel: `目录操作：${node.label}`,
          items: extraItems,
        })
        return
      }

      const items = [
        {
          id: 'new-session',
          label: '在此目录新建会话',
          icon: <NewChatIcon size={14} />,
          onSelect: () => {
            if (!expanded) toggleGroup(node, false)
            onStartNewInProject?.(node.cwd, node.targetId || 'local')
          },
        },
        ...(onCreateWorktree && (node.targetId || 'local') === 'local'
          ? [
              {
                id: 'new-worktree',
                label: '新建并行 Worktree…',
                icon: <GitBranchIcon size={14} />,
                onSelect: () => onCreateWorktree(node.cwd),
              },
            ]
          : []),
        {
          id: 'copy-path',
          label: '复制目录路径',
          icon: <CopyIcon size={14} />,
          onSelect: async () => {
            const ok = await copyTextToClipboard(node.cwd)
            if (ok) showToast('已复制目录路径')
          },
        },
        { type: 'divider' },
        {
          id: 'archive-workspace',
          label: '归档此目录（归档旗下会话并隐藏）',
          icon: <ArchiveIcon size={14} />,
          onSelect: () => void handleRemoveWorkspace(node.cwd, { archiveSessions: true }),
        },
        {
          id: 'remove-workspace',
          label: '从侧栏移除此目录',
          icon: <TrashMiniIcon size={14} />,
          danger: true,
          onSelect: () => void handleRemoveWorkspace(node.cwd, { archiveSessions: false }),
        },
      ]

      setContextMenu({
        x: eventOrCoords.clientX,
        y: eventOrCoords.clientY,
        targetKey: node.key,
        ariaLabel: `目录操作：${node.label}`,
        items,
      })
    },
    [groupBy, providerMap, toggleGroup, onStartNew, onStartNewInProject, onOpenWorkspace, onCreateWorktree, showToast, handleRemoveWorkspace, openBridgeSettings],
  )

  const openWorkspaceSectionContextMenu = useCallback(
    (e, wsNode, expanded) => {
      e.preventDefault()
      e.stopPropagation()
      const wsId = wsNode.workspaceId
      const canJumpWs = Boolean(onOpenWorkspace && (wsId === 'library' || wsId === 'personal' || wsId === 'mail'))
      const menuItems = [
        {
          id: 'toggle-ws',
          label: expanded ? `收起「${wsNode.label}」` : `展开「${wsNode.label}」`,
          icon: <FolderOpenIcon size={14} />,
          onSelect: () => toggleGroup(wsNode, expanded),
        },
      ]
      if (wsId === AGENT_WORKSPACE_ID) {
        menuItems.push(
          {
            id: 'new-agent-session',
            label: '在 Agent 工作台新建会话',
            icon: <NewChatIcon size={14} />,
            onSelect: () => {
              if (!expanded) toggleGroup(wsNode, false)
              const providerId =
                agentFilter === 'all' ? selectedNewProviderId || providers[0]?.id || 'codex' : agentFilter
              onStartNew?.(providerId)
            },
          },
          {
            id: 'add-project-dir',
            label: '新增项目目录…',
            icon: <PlusIcon size={14} />,
            onSelect: () => setAddWorkspaceOpen(true),
          },
        )
      } else if (canJumpWs) {
        menuItems.push({
          id: 'jump-workspace',
          label: `前往「${wsNode.label}」工作区 ↗`,
          icon: <ExternalLinkIcon size={14} />,
          onSelect: () => onOpenWorkspace?.(wsId),
        })
      }
      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        targetKey: wsNode.key,
        ariaLabel: `工作区操作：${wsNode.label}`,
        items: menuItems,
      })
    },
    [agentFilter, selectedNewProviderId, providers, toggleGroup, onStartNew, onOpenWorkspace],
  )

  const commitProjectDrop = useCallback((sourceKey, targetKey, half, siblings) => {
    const siblingKeys = siblings.filter((n) => !n.isUngrouped).map((n) => n.key)
    const reorderedSiblings = reorderKeys(siblingKeys, sourceKey, targetKey, half)
    if (!reorderedSiblings) return
    setProjectOrder((prev) => {
      const siblingSet = new Set(reorderedSiblings)
      const preservedOthers = prev.filter((k) => !siblingSet.has(k))
      const next = [...reorderedSiblings, ...preservedOthers]
      saveStoredJson(PROJECT_ORDER_STORAGE_KEY, next)
      return next
    })
  }, [])

  const commitSessionDrop = useCallback((groupKey, sourceKey, targetKey, half, groupSessions) => {
    const keys = groupSessions.map((s) => s.sessionKey)
    const nextOrder = reorderKeys(keys, sourceKey, targetKey, half)
    if (!nextOrder) return
    setSessionOrderMap((prev) => {
      const next = { ...prev, [groupKey]: nextOrder }
      saveStoredJson(SESSION_ORDER_STORAGE_KEY, next)
      return next
    })
  }, [])

  const remoteCount = Math.max(0, targets.length - 1)
  const isSearching = query.trim().length > 0
  const showCleanupShortcut = discovered.active.length > 6 || discovered.hidden.length > 0

  const commitRename = async (sessionKey) => {
    const next = renameDraft.trim()
    setRenamingKey('')
    if (!next) return
    await onRenameSession?.(sessionKey, next)
  }

  const renderSessionRow = (
    s,
    {
      depth = 0,
      groupKey = '__flat__',
      groupSessions = [],
      inProject = false,
      subtopicNode = null,
      isChildSubtopic = false,
      containerWorkspaceId = '',
    } = {},
  ) => {
    const p = providerMap.get(s.providerId)
    const isSelected = s.sessionKey === activeSessionKey && !activeBotStudioId
    const isRenaming = renamingKey === s.sessionKey
    const isWaiting = s.status === 'waiting_approval' || s.status === 'waiting_input'
    const isRunning = s.status === 'running'
    const isPinned = Boolean(s.pinned) && !s.archived
    const isContextOpen = contextMenu?.targetKey === s.sessionKey
    const isChatGpt = isChatGptSession(s, providerMap)
    const badge = isChatGpt ? 'GPT' : p?.badge || s.providerId.slice(0, 3).toUpperCase()
    const abbrCwd = s.cwd ? abbreviateHomePath(s.cwd, homeDir) : ''
    const hasSubtopics = Boolean(subtopicNode && subtopicNode.children?.length > 0)
    const subtopicsOpen = hasSubtopics
      ? Object.prototype.hasOwnProperty.call(expandedSubtopics, s.sessionKey)
        ? Boolean(expandedSubtopics[s.sessionKey])
        : subtopicNode.children.some((c) => c.session.sessionKey === activeSessionKey) ||
          subtopicNode.waitingChildren > 0 ||
          subtopicNode.runningChildren > 0
      : false

    const sameGroupDrag =
      dragSession && dragSession.groupKey === groupKey && Boolean(dragSession.pinned) === Boolean(s.pinned)
    const dropMarker =
      sameGroupDrag && dragSession.overKey === s.sessionKey && dragSession.sessionKey !== s.sessionKey
        ? dragSession.half
        : ''

    return (
      <React.Fragment key={s.sessionKey}>
        <div
          data-session-key={s.sessionKey}
          data-provider-id={s.providerId}
          data-pinned={isPinned ? 'true' : undefined}
          draggable={!isRenaming}
          onContextMenu={(e) => openSessionContextMenu(e, s)}
          onDragStart={(e) => {
            e.stopPropagation()
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', s.sessionKey)
            setDragSession({
              sessionKey: s.sessionKey,
              groupKey,
              pinned: Boolean(s.pinned),
              overKey: null,
              half: 'before',
            })
          }}
          onDragOver={(e) => {
            if (!sameGroupDrag || dragSession.sessionKey === s.sessionKey) return
            e.preventDefault()
            e.stopPropagation()
            e.dataTransfer.dropEffect = 'move'
            const half = pointerHalf(e)
            setDragSession((cur) =>
              cur && cur.overKey === s.sessionKey && cur.half === half
                ? cur
                : cur
                  ? { ...cur, overKey: s.sessionKey, half }
                  : null,
            )
          }}
          onDrop={(e) => {
            if (!sameGroupDrag || dragSession.sessionKey === s.sessionKey) return
            e.preventDefault()
            e.stopPropagation()
            const half = pointerHalf(e)
            commitSessionDrop(groupKey, dragSession.sessionKey, s.sessionKey, half, groupSessions)
            setDragSession(null)
          }}
          onDragEnd={() => setDragSession(null)}
          style={depth > 0 ? { '--uaw-indent': `${depth * 14}px` } : undefined}
          className={
            'uaw-session-row' +
            (inProject ? ' is-in-project' : '') +
            (isChildSubtopic ? ' is-subtopic-child' : '') +
            (isSelected ? ' is-active' : '') +
            (isPinned ? ' is-pinned' : '') +
            (isWaiting ? ' is-waiting' : '') +
            (s.archived ? ' is-archived' : '') +
            (isContextOpen ? ' is-context-open' : '') +
            (dragSession?.sessionKey === s.sessionKey ? ' is-dragging' : '') +
            (dropMarker === 'before' ? ' is-drop-before' : '') +
            (dropMarker === 'after' ? ' is-drop-after' : '')
          }
        >
          {hasSubtopics && (
            <button
              type="button"
              className="uaw-subtopic-toggle"
              title={subtopicsOpen ? '收起子话题' : `展开 ${subtopicNode.totalDescendants} 个子话题`}
              aria-label={subtopicsOpen ? '收起子话题' : '展开子话题'}
              onClick={(e) => {
                e.stopPropagation()
                setExpandedSubtopics((prev) => ({ ...prev, [s.sessionKey]: !subtopicsOpen }))
              }}
            >
              <TriangleRightIcon size={9} className={'uaw-tri' + (subtopicsOpen ? ' is-open' : '')} />
            </button>
          )}
          <button
            type="button"
            className="uaw-session-main"
            title={`${p?.name || s.providerId} · ${s.title}${abbrCwd ? `\n${abbrCwd}` : ''}`}
            onClick={() => onSelectSession?.(s.sessionKey)}
          >
            <span className="uaw-session-lead" aria-hidden="true">
              {isRunning ? (
                <span className="uaw-spin-xs" />
              ) : isWaiting ? (
                <span className="uaw-dot is-auth_required" />
              ) : isChildSubtopic ? (
                s.topicKind === 'branch' ? (
                  <ForkIcon size={12} className="uaw-subtopic-branch-ic" />
                ) : (
                  <CornerDownRightIcon size={12} className="uaw-subtopic-branch-ic" />
                )
              ) : s.topicKind === 'home' ? (
                <HomeIcon size={13} />
              ) : s.topicKind === 'automation' ? (
                <CalendarClockIcon size={13} />
              ) : (
                <RuntimeMark providerId={s.providerId} size={14} />
              )}
            </span>
            {isRenaming ? (
              <input
                className="uaw-inline-rename"
                autoFocus
                value={renameDraft}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                onContextMenu={(e) => e.stopPropagation()}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={() => void commitRename(s.sessionKey)}
                onKeyUp={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === ' ') e.stopPropagation()
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.stopPropagation()
                    void commitRename(s.sessionKey)
                  } else if (e.key === 'Escape') {
                    e.stopPropagation()
                    setRenamingKey('')
                  }
                }}
              />
            ) : (
              <span className="uaw-session-title">{s.title}</span>
            )}
            <span className="uaw-session-trailing">
              {hasSubtopics && !subtopicsOpen && (
                <span
                  className={
                    'uaw-subtopic-count-pill' +
                    (subtopicNode.waitingChildren > 0
                      ? ' is-warn'
                      : subtopicNode.runningChildren > 0
                        ? ' is-info'
                        : '')
                  }
                  title={`${subtopicNode.totalDescendants} 个子话题`}
                >
                  +{subtopicNode.totalDescendants}
                </span>
              )}
              {isPinned && (
                <span className="uaw-pin-persistent" title="已置顶">
                  <PinIcon size={11} className="uaw-pin-ic is-pinned" />
                </span>
              )}
              {s.workspaceOrigin && (() => {
                const ob = formatOriginBadgeForContext(s.workspaceOrigin, containerWorkspaceId)
                return ob ? (
                  <span className={`uaw-origin-badge is-${ob.tone}`} title={`工作区来源：${ob.fullLabel || ob.label}`}>
                    {ob.label}
                  </span>
                ) : null
              })()}
              {agentFilter === 'all' && !isChildSubtopic && <span className={'uaw-session-badge' + (isChatGpt ? ' is-gpt' : '')}>{badge}</span>}
              <span className="uaw-session-time">{formatRelativeTime(s.updatedAt || s.createdAt)}</span>
            </span>
          </button>

          {/* Minimal Session Hover Actions: Pin + Archive */}
          <div
            className="uaw-session-actions"
            role="group"
            aria-label="会话快捷操作"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              data-uaw-action="pin"
              className={s.pinned ? 'is-pinned' : ''}
              title={s.pinned ? '取消置顶' : '置顶'}
              aria-label={s.pinned ? '取消置顶' : '置顶'}
              aria-pressed={Boolean(s.pinned)}
              onClick={(e) => {
                e.stopPropagation()
                void handlePinSession(s.sessionKey, !s.pinned)
              }}
            >
              <PinIcon size={13} />
            </button>
            <button
              type="button"
              data-uaw-action="archive"
              title={s.archived ? '恢复归档' : '归档'}
              aria-label={s.archived ? '恢复归档' : '归档'}
              onClick={(e) => {
                e.stopPropagation()
                void onArchiveSession?.(s.sessionKey, !s.archived)
              }}
            >
              {s.archived ? <RestoreIcon size={13} /> : <ArchiveIcon size={13} />}
            </button>
          </div>
        </div>

        {hasSubtopics && subtopicsOpen && (
          <div className="uaw-subtopic-children">
            {subtopicNode.children.map((childNode) =>
              renderSessionRow(childNode.session, {
                depth: depth + 1,
                groupKey,
                groupSessions,
                inProject,
                subtopicNode: childNode,
                isChildSubtopic: true,
                containerWorkspaceId,
              }),
            )}
          </div>
        )}
      </React.Fragment>
    )
  }

  const renderProjectGroup = (
    node,
    depth = 0,
    parentKey = '__root__',
    siblings = tree.roots,
    { containerWorkspaceId = '' } = {},
  ) => {
    const expanded = isGroupExpanded(node)
    const activeFolder = node.containsCurrentDescendant || (expanded && node.containsCurrent)
    const totalCount = countTreeSessions(node)
    const isAgentGroup = groupBy === 'agent'
    const isAgentBaseDir = !node.workspaceId || node.workspaceId === AGENT_WORKSPACE_ID
    const nodeHasPinned = Boolean(node.hasPinned || node.hasPinnedDescendant)
    const isContextOpen = contextMenu?.targetKey === node.key

    const baseMark = watermarks[node.key] ?? SESSION_WATERMARK_BASE
    const autoReq = requiredWatermark(node.sessions, activeSessionKey)
    const effectiveMark = Math.max(baseMark, autoReq)
    const visible = watermarkRows(node.sessions, effectiveMark)
    const collapsedBaseline = watermarkRows(node.sessions, Math.max(SESSION_WATERMARK_BASE, autoReq))
    const canToggleOverflow = collapsedBaseline.hiddenCount > 0
    const allShown = visible.hiddenCount === 0

    const canDragProject = !node.isUngrouped && !isAgentGroup
    const compatibleProjectDrop =
      canDragProject &&
      dragProject &&
      dragProject.parentKey === parentKey &&
      dragProject.hasPinned === nodeHasPinned &&
      dragProject.key !== node.key
    const projectDropMarker =
      compatibleProjectDrop && dragProject.overKey === node.key ? dragProject.half : ''

    return (
      <div
        key={node.key}
        className={
          'uaw-project-group' +
          (nodeHasPinned ? ' has-pinned' : '') +
          (dragProject?.key === node.key ? ' is-dragging' : '') +
          (projectDropMarker === 'before' ? ' is-drop-before' : '') +
          (projectDropMarker === 'after' ? ' is-drop-after' : '')
        }
        data-project-key={node.key}
        style={{ '--uaw-indent': `${depth * 14}px` }}
        onDragOver={(e) => {
          if (!compatibleProjectDrop) return
          e.preventDefault()
          e.stopPropagation()
          e.dataTransfer.dropEffect = 'move'
          const half = pointerHalf(e)
          setDragProject((cur) =>
            cur && cur.overKey === node.key && cur.half === half
              ? cur
              : cur
                ? { ...cur, overKey: node.key, half }
                : null,
          )
        }}
        onDrop={(e) => {
          if (!compatibleProjectDrop) return
          e.preventDefault()
          e.stopPropagation()
          commitProjectDrop(dragProject.key, node.key, pointerHalf(e), siblings)
          setDragProject(null)
        }}
      >
        {/* Exact DSH `ProjectRow` (32px, draggable, folder<->triangle hover swap, hover New Chat + More/Remove) */}
        <div
          className={
            'uaw-project-row' +
            (expanded ? ' is-expanded' : '') +
            (node.isWebCompanion ? ' is-web-companion' : '') +
            (isContextOpen ? ' is-context-open' : '')
          }
          role="treeitem"
          aria-expanded={expanded}
          tabIndex={0}
          draggable={canDragProject}
          onContextMenu={(e) => openProjectContextMenu(e, node, expanded)}
          onDragStart={(e) => {
            if (!canDragProject) return
            e.stopPropagation()
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', node.key)
            setDragProject({
              key: node.key,
              parentKey,
              hasPinned: nodeHasPinned,
              overKey: null,
              half: 'before',
            })
          }}
          onDragEnd={() => setDragProject(null)}
          title={
            node.isWebCompanion
              ? providerMap.get('chatgpt-web')?.status?.bridgeConnected
                ? `${node.label}（双向桥接在线 · 可直接发消息与同步）`
                : `${node.label}（Chrome 扩展未连接 · 右键配置或导入）`
              : `${node.displayPath || node.label}${canDragProject ? '（右键管理工作区 · 可拖拽排序）' : ''}`
          }
          onClick={() => toggleGroup(node, expanded)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              toggleGroup(node, expanded)
            }
          }}
        >
          <span
            className={
              'uaw-project-slot uaw-project-folder' +
              (activeFolder ? ' is-active' : '') +
              (node.isWebCompanion ? ' is-web-companion' : '') +
              (node.isQuickChat ? ' is-quick-chat' : '')
            }
            aria-hidden="true"
          >
            {isAgentGroup ? (
              <RuntimeMark providerId={node.key.replace(/^agent:/, '')} size={15} />
            ) : node.isQuickChat ? (
              <SparklesIcon size={15} />
            ) : node.isWebCompanion ? (
              <GlobeIcon size={15} />
            ) : expanded ? (
              <FolderOpenIcon size={15} />
            ) : (
              <FolderIcon size={15} />
            )}
          </span>
          <span className="uaw-project-slot uaw-project-chev" aria-hidden="true">
            <TriangleRightIcon size={11} className={'uaw-tri' + (expanded ? ' is-open' : '')} />
          </span>

          <span className="uaw-project-label">
            <span className="uaw-project-name">{node.label}</span>
            {node.disambiguator && <span className="uaw-project-disambig">{node.disambiguator}</span>}
          </span>

          <span className="uaw-project-resting">
            {nodeHasPinned && !expanded && <PinIcon size={10} className="uaw-pin-ic is-pinned" />}
            {node.hasAttention && !expanded && <span className="uaw-dot is-auth_required" />}
            <span className="uaw-project-count">{totalCount}</span>
          </span>

          {node.isWebCompanion && !isAgentGroup ? (
            <span className="uaw-project-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="uaw-project-new-btn"
                data-uaw-project-bridge=""
                title={
                  providerMap.get('chatgpt-web')?.status?.bridgeConnected
                    ? '新建 ChatGPT 网页对话'
                    : '连接 Chrome v0.4.0 伴随扩展或导入会话'
                }
                aria-label={
                  providerMap.get('chatgpt-web')?.status?.bridgeConnected
                    ? '新建 ChatGPT 网页对话'
                    : '连接 Chrome 伴随扩展或导入会话'
                }
                onClick={() => {
                  if (providerMap.get('chatgpt-web')?.status?.bridgeConnected) {
                    onStartNew?.('chatgpt-web')
                  } else {
                    openBridgeSettings()
                  }
                }}
              >
                {providerMap.get('chatgpt-web')?.status?.bridgeConnected ? (
                  <NewChatIcon size={14} />
                ) : (
                  <PlusIcon size={14} />
                )}
              </button>
            </span>
          ) : !node.isUngrouped && !isAgentGroup && node.cwd ? (
            <span className="uaw-project-actions" onClick={(e) => e.stopPropagation()}>
              {isAgentBaseDir && (
                <button
                  type="button"
                  className="uaw-project-new-btn"
                  title={`在 ${node.label} 中新建会话`}
                  aria-label={`在 ${node.label} 中新建会话`}
                  onClick={() => {
                    if (!expanded) toggleGroup(node, false)
                    onStartNewInProject?.(node.cwd, node.targetId || 'local')
                  }}
                >
                  <NewChatIcon size={14} />
                </button>
              )}
              <button
                type="button"
                className="uaw-project-more-btn"
                data-uaw-project-more=""
                title={isAgentBaseDir ? '目录操作（归档 / 移除 / 复制路径）' : '目录操作（前往工作区 / 复制路径）'}
                aria-label={`更多目录操作：${node.label}`}
                onClick={(e) => {
                  e.stopPropagation()
                  const rect = e.currentTarget.getBoundingClientRect()
                  openProjectContextMenu({ clientX: rect.left, clientY: rect.bottom + 4 }, node, expanded)
                }}
              >
                <MoreHorizontalIcon size={14} />
              </button>
            </span>
          ) : null}
        </div>

        {/* Expanded Children: clearly indented beneath parent project with Worktrees & Sub-topics */}
        {expanded && (() => {
          const split =
            !node.isUngrouped && !isAgentGroup && node.cwd
              ? groupProjectSessionsByWorktree(node.cwd, node.sessions, {
                  worktreeMetaMap: isAgentBaseDir ? worktreeMeta : {},
                  liveWorktrees: isAgentBaseDir ? liveWorktrees : [],
                })
              : { primarySessions: node.sessions, worktrees: [] }

          const primaryForest = buildSessionSubtopicForest(split.primarySessions)
          const visibleForest = watermarkRows(primaryForest, effectiveMark)
          const hasOverflow =
            watermarkRows(primaryForest, Math.max(SESSION_WATERMARK_BASE, autoReq)).hiddenCount > 0
          const allForestShown = visibleForest.hiddenCount === 0

          return (
            <div className="uaw-project-children" role="group">
              {/* Collapsible Linked Git Worktrees Drawer (cleanly aligned under this repo, never confused with subdirs!) */}
              {split.worktrees.length > 0 && (() => {
                const wtSectionHasActive = split.worktrees.some(
                  (w) =>
                    w.sessions.some((s) => s.sessionKey === activeSessionKey) ||
                    w.runningCount > 0 ||
                    w.waitingCount > 0,
                )
                const wtSectionOpen = Object.prototype.hasOwnProperty.call(expandedWtSection, node.key)
                  ? Boolean(expandedWtSection[node.key])
                  : split.worktrees.length <= 2 || wtSectionHasActive

                return (
                  <div
                    className="uaw-wt-section-wrap"
                    style={{ '--uaw-indent': `${depth * 14}px` }}
                  >
                    <div
                      className={'uaw-wt-section-row' + (wtSectionOpen ? ' is-open' : '')}
                      onClick={() =>
                        setExpandedWtSection((prev) => ({ ...prev, [node.key]: !wtSectionOpen }))
                      }
                    >
                      <span className="uaw-wt-tree-chev" aria-hidden="true">
                        <TriangleRightIcon size={9} className={'uaw-tri' + (wtSectionOpen ? ' is-open' : '')} />
                      </span>
                      <GitBranchIcon size={12} className="uaw-wt-tree-ic" />
                      <span className="uaw-wt-section-label">并行工作树</span>
                      <span className="uaw-wt-section-pill">{split.worktrees.length}</span>
                      {onCreateWorktree && (node.targetId || 'local') === 'local' && (
                        <button
                          type="button"
                          className="uaw-wt-section-add"
                          title={`在 ${node.label} 中新建并行 Worktree`}
                          onClick={(e) => {
                            e.stopPropagation()
                            onCreateWorktree(node.cwd)
                          }}
                        >
                          <PlusIcon size={12} />
                        </button>
                      )}
                    </div>

                    {wtSectionOpen &&
                      split.worktrees.map((wt) => {
                        const wtOpen = Object.prototype.hasOwnProperty.call(expandedWorktrees, wt.path)
                          ? Boolean(expandedWorktrees[wt.path])
                          : wt.sessions.some((s) => s.sessionKey === activeSessionKey) ||
                            wt.runningCount > 0 ||
                            wt.waitingCount > 0
                        const wtStMeta = WORKTREE_STATUS_META[wt.status] || WORKTREE_STATUS_META['in-progress']
                        const wtForest = buildSessionSubtopicForest(wt.sessions)
                        return (
                          <div
                            key={wt.path}
                            className="uaw-wt-tree-group"
                            data-worktree-path={wt.path}
                            style={{ '--uaw-indent': `${(depth + 1) * 14}px` }}
                          >
                            <div
                              className={'uaw-wt-tree-row' + (wtOpen ? ' is-expanded' : '')}
                              title={`${wt.displayName}${wt.comment ? `\n${wt.comment}` : ''}\n${wt.path}`}
                              onClick={() => setExpandedWorktrees((prev) => ({ ...prev, [wt.path]: !wtOpen }))}
                              onContextMenu={(e) => {
                                e.preventDefault()
                                e.stopPropagation()
                                const wtItems = [
                                  {
                                    id: 'wt-new-session',
                                    label: '在此 Worktree 新建会话',
                                    icon: <NewChatIcon size={14} />,
                                    onSelect: () => onStartNewInProject?.(wt.path, node.targetId || 'local'),
                                  },
                                  {
                                    id: 'wt-copy-path',
                                    label: '复制 Worktree 路径',
                                    icon: <CopyIcon size={14} />,
                                    onSelect: async () => {
                                      const ok = await copyTextToClipboard(wt.path)
                                      if (ok) showToast('已复制 Worktree 路径')
                                    },
                                  },
                                  ...(onUpdateWorktreeMeta
                                    ? [
                                        { type: 'divider' },
                                        {
                                          id: 'wt-st-review',
                                          label: '标记为「待审阅」',
                                          icon: <CheckIcon size={14} />,
                                          onSelect: () => void onUpdateWorktreeMeta(wt.path, { status: 'in-review' }),
                                        },
                                        {
                                          id: 'wt-st-done',
                                          label: '标记为「已完成」',
                                          icon: <CheckIcon size={14} />,
                                          onSelect: () => void onUpdateWorktreeMeta(wt.path, { status: 'completed' }),
                                        },
                                      ]
                                    : []),
                                  ...(onDeleteWorktree
                                    ? [
                                        { type: 'divider' },
                                        {
                                          id: 'wt-delete',
                                          label: '安全删除此 Worktree…',
                                          icon: <TrashMiniIcon size={14} />,
                                          danger: true,
                                          onSelect: () => onDeleteWorktree({ ...wt, repoRoot: node.cwd }),
                                        },
                                      ]
                                    : []),
                                ]
                                setContextMenu({
                                  x: e.clientX,
                                  y: e.clientY,
                                  targetKey: wt.path,
                                  ariaLabel: `Worktree 操作：${wt.displayName}`,
                                  items: wtItems,
                                })
                              }}
                            >
                              <span className="uaw-wt-tree-chev" aria-hidden="true">
                                <TriangleRightIcon size={9} className={'uaw-tri' + (wtOpen ? ' is-open' : '')} />
                              </span>
                              <span
                                className={'uaw-wt-mini-dot is-' + wtStMeta.tone}
                                title={`状态：${wtStMeta.label}${wt.comment ? ` · ${wt.comment}` : ''}`}
                              />
                              <span className="uaw-wt-tree-name">{wt.displayName}</span>
                              <span className="uaw-wt-tree-count">
                                {wt.waitingCount > 0 ? (
                                  <span className="uaw-dot is-auth_required" />
                                ) : wt.runningCount > 0 ? (
                                  <span className="uaw-spin-xs" />
                                ) : wt.sessions.length > 0 ? (
                                  wt.sessions.length
                                ) : null}
                              </span>
                              <span className="uaw-wt-tree-actions" onClick={(e) => e.stopPropagation()}>
                                <button
                                  type="button"
                                  className="uaw-project-new-btn"
                                  title={`在 Worktree「${wt.displayName}」中新建会话`}
                                  onClick={() => onStartNewInProject?.(wt.path, node.targetId || 'local')}
                                >
                                  <NewChatIcon size={13} />
                                </button>
                              </span>
                            </div>

                            {wtOpen && (
                              <div className="uaw-wt-tree-children">
                                {wtForest.length === 0 ? (
                                  <button
                                    type="button"
                                    className="uaw-project-empty-new"
                                    onClick={() => onStartNewInProject?.(wt.path, node.targetId || 'local')}
                                  >
                                    <PlusIcon size={11} />
                                    <span>在此 Worktree 新建会话</span>
                                  </button>
                                ) : (
                                  wtForest.map((subNode) =>
                                    renderSessionRow(subNode.session, {
                                      depth: depth + 1,
                                      groupKey: wt.path,
                                      groupSessions: wt.sessions,
                                      inProject: true,
                                      subtopicNode: subNode,
                                      containerWorkspaceId,
                                    }),
                                  )
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                  </div>
                )
              })()}

              {(node.children || []).map((child) =>
                renderProjectGroup(child, depth + 1, node.key, node.children, { containerWorkspaceId }),
              )}

              {/* Primary checkout sessions with nested sub-topics */}
              {visibleForest.rows.map((subNode) =>
                renderSessionRow(subNode.session, {
                  depth,
                  groupKey: node.key,
                  groupSessions: split.primarySessions,
                  inProject: true,
                  subtopicNode: subNode,
                  containerWorkspaceId,
                }),
              )}

              {visibleForest.rows.length === 0 &&
                split.worktrees.length === 0 &&
                (node.children || []).length === 0 &&
                node.cwd &&
                isAgentBaseDir && (
                <button
                  type="button"
                  className="uaw-project-empty-new"
                  onClick={() => onStartNewInProject?.(node.cwd, node.targetId || 'local')}
                >
                  <PlusIcon size={12} />
                  <span>在此目录新建会话</span>
                </button>
              )}

              {hasOverflow && (
                <button
                  type="button"
                  className="uaw-overflow-btn"
                  aria-expanded={allForestShown}
                  onClick={() => {
                    if (allForestShown) {
                      setWatermarks((prev) => {
                        const next = { ...prev }
                        delete next[node.key]
                        return next
                      })
                    } else {
                      setWatermarks((prev) => ({
                        ...prev,
                        [node.key]:
                          visibleForest.hiddenCount <= SESSION_WATERMARK_STEP
                            ? Infinity
                            : effectiveMark + SESSION_WATERMARK_STEP,
                      }))
                    }
                  }}
                >
                  {allForestShown ? '收起' : `展开其余 ${visibleForest.hiddenCount} 条`}
                </button>
              )}
            </div>
          )
        })()}
      </div>
    )
  }

  const renderWorkspaceSection = (wsNode) => {
    const expanded = isGroupExpanded(wsNode)
    const totalCount = countTreeSessions(wsNode)
    const wsHasPinned = Boolean(wsNode.hasPinned || wsNode.hasPinnedDescendant)
    const isContextOpen = contextMenu?.targetKey === wsNode.key
    const wsId = wsNode.workspaceId || AGENT_WORKSPACE_ID
    const canJumpWs = Boolean(onOpenWorkspace && (wsId === 'library' || wsId === 'personal' || wsId === 'mail'))
    const hasQuickAction = wsId === AGENT_WORKSPACE_ID || canJumpWs

    return (
      <div
        key={wsNode.key}
        className={
          'uaw-ws-section' +
          (expanded ? ' is-expanded' : '') +
          (wsNode.containsCurrentDescendant ? ' has-current' : '') +
          ` is-ws-${wsNode.tone || 'default'}`
        }
        data-workspace-group={wsId}
      >
        <div
          className={
            'uaw-ws-section-head' +
            (expanded ? ' is-expanded' : '') +
            (isContextOpen ? ' is-context-open' : '')
          }
          role="treeitem"
          aria-expanded={expanded}
          tabIndex={0}
          title={`${wsNode.label}工作区（共 ${totalCount} 条会话 · 右键查看更多操作）`}
          onClick={() => toggleGroup(wsNode, expanded)}
          onContextMenu={(e) => openWorkspaceSectionContextMenu(e, wsNode, expanded)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              toggleGroup(wsNode, expanded)
            }
          }}
        >
          <span className="uaw-ws-section-chev" aria-hidden="true">
            <TriangleRightIcon size={9} className={'uaw-tri' + (expanded ? ' is-open' : '')} />
          </span>
          <span className={`uaw-ws-section-icon is-${wsNode.tone || 'default'}`} aria-hidden="true">
            {wsId === 'quick-chat' ? (
              <SparklesIcon size={12} />
            ) : wsId === 'agents' || wsId === 'library' || wsId === 'personal' || wsId === 'mail' ? (
              <WorkspaceIcon kind={wsId} size={12} />
            ) : (
              <LayersIcon size={12} />
            )}
          </span>
          <span className="uaw-ws-section-name">{wsNode.label}</span>

          <span className="uaw-ws-section-resting">
            {wsHasPinned && !expanded && <PinIcon size={10} className="uaw-pin-ic is-pinned" />}
            {wsNode.hasAttention && !expanded && <span className="uaw-dot is-auth_required" />}
            <span className="uaw-ws-section-count">{totalCount}</span>
          </span>

          {hasQuickAction && (
            <span className="uaw-ws-section-actions" onClick={(e) => e.stopPropagation()}>
              {wsId === AGENT_WORKSPACE_ID ? (
                <button
                  type="button"
                  className="uaw-project-new-btn"
                  title="在 Agent 工作台新建会话"
                  aria-label="在 Agent 工作台新建会话"
                  onClick={() => {
                    if (!expanded) toggleGroup(wsNode, false)
                    const providerId =
                      agentFilter === 'all' ? selectedNewProviderId || providers[0]?.id || 'codex' : agentFilter
                    if (providerId === 'chatgpt-web' && !providerMap.get(providerId)?.status?.bridgeConnected) {
                      openBridgeSettings()
                    } else {
                      onStartNew?.(providerId)
                    }
                  }}
                >
                  <NewChatIcon size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  className="uaw-project-new-btn"
                  title={`前往「${wsNode.label}」工作区`}
                  aria-label={`前往 ${wsNode.label} 工作区`}
                  onClick={() => onOpenWorkspace?.(wsId)}
                >
                  <ExternalLinkIcon size={12} />
                </button>
              )}
            </span>
          )}
        </div>

        {expanded && (
          <div className="uaw-ws-section-body" role="group">
            {(wsNode.children || []).map((child) =>
              renderProjectGroup(child, 0, wsNode.key, wsNode.children, { containerWorkspaceId: wsId }),
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <aside
      className="uaw-sidebar"
      style={{ width: `${width}px` }}
      aria-label="多 Agent 运行时与统一项目会话管理"
    >
      {/* Compact Action Strip: New Session + All-Sessions Pill */}
      <div className="uaw-side-top-row">
        <button
          type="button"
          className="uaw-new-btn is-compact"
          onClick={() => {
            const providerId = agentFilter === 'all' ? selectedNewProviderId || providers[0]?.id || 'codex' : agentFilter
            if (providerId === 'chatgpt-web' && !providerMap.get(providerId)?.status?.bridgeConnected) {
              openBridgeSettings()
            } else {
              onStartNew?.(providerId)
            }
          }}
        >
          <PlusCircleIcon size={15} />
          <span>新会话</span>
        </button>
        <button
          type="button"
          className={'uaw-all-chip' + (agentFilter === 'all' && statusFilter === 'active' ? ' is-active' : '')}
          title={`显示全部活跃会话（共 ${activeSessionsTotal} 条）`}
          onClick={() => {
            setAgentFilter('all')
            setStatusFilter('active')
          }}
        >
          <span>全部</span>
          <span className="uaw-all-chip-count">{activeSessionsTotal}</span>
        </button>
      </div>

      {/* Compact 2-Column Native Runtime Filter & Quota Grid */}
      <nav className="uaw-side-nav is-compact" aria-label="运行时与工具导航">
        <div className="uaw-rt-grid">
          {providers.map((p) => {
            const state = p.status?.state || 'unavailable'
            const isCompanion = isWebCompanionProvider(p)
            const bridgeConnected = Boolean(p.status?.bridgeConnected)
            const pct = isCompanion ? null : primaryQuotaPercent(p.quota)
            const addLabel = isCompanion
              ? (bridgeConnected ? '新建 ChatGPT 网页对话' : '配置或连接 Chrome 伴随扩展')
              : `新建 ${p.name} 会话`
            const isFiltered = agentFilter === p.id
            return (
              <div
                key={p.id}
                data-runtime-id={p.id}
                data-bridge-connected={isCompanion ? String(bridgeConnected) : undefined}
                className={
                  'uaw-rt-chip uaw-rt-card' +
                  (isCompanion ? ' is-web-companion' : '') +
                  (isFiltered ? ' is-active' : '') +
                  (state === 'unavailable' ? ' is-offline' : '')
                }
              >
                <button
                  type="button"
                  className="uaw-rt-chip-main"
                  title={`${p.name} · ${p.status?.account?.planType || (state === 'ready' ? '已就绪' : '未连接')}${pct !== null ? ` · 剩余配额 ${pct}%` : ''}（点击筛选）`}
                  onClick={() => {
                    setAgentFilter((cur) => (cur === p.id ? 'all' : p.id))
                    if (!activeSessionKey && (!isCompanion || bridgeConnected)) onStartNew?.(p.id)
                  }}
                >
                  <RuntimeMark providerId={p.id} size={13} className="uaw-rt-chip-ic" />
                  <span className="uaw-rt-chip-name">{String(p.name || p.id).replace(/\s+CLI$/i, '')}</span>
                  <span className="uaw-rt-chip-meta">
                    <span className={'uaw-dot is-' + state} aria-hidden="true" />
                    {isCompanion ? <span>{bridgeConnected ? `${activeCountByProvider.get(p.id) || 0} 条` : '未连扩展'}</span> : pct !== null ? <span>{pct}%</span> : state !== 'ready' ? <span>离线</span> : null}
                  </span>
                </button>
                <button
                  type="button"
                  className="uaw-rt-chip-add"
                  data-uaw-new-chatgpt={isCompanion && bridgeConnected ? '' : undefined}
                  data-uaw-open-bridge={isCompanion && !bridgeConnected ? '' : undefined}
                  title={addLabel}
                  aria-label={addLabel}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (isCompanion && !bridgeConnected) openBridgeSettings()
                    else onStartNew?.(p.id)
                  }}
                >
                  <PlusIcon size={12} />
                </button>
              </div>
            )
          })}
        </div>

        {/* Attention Banner: Needs You (only rendered when approvals or Bot decisions await you) */}
        {needsYouEntries.length > 0 && (
          <div className="uaw-needs-you-wrap">
            <button
              type="button"
              className={'uaw-needs-you-bar' + (needsYouOpen ? ' is-open' : '')}
              data-uaw-needs-you-toggle=""
              onClick={() => setNeedsYouOpen((v) => !v)}
            >
              <BellIcon size={12} />
              <span className="uaw-needs-you-label">待你确认（Needs You）</span>
              <span className="uaw-needs-you-badge">{needsYouEntries.length}</span>
            </button>
            {needsYouOpen && (
              <div className="uaw-needs-you-list">
                {needsYouEntries.slice(0, 8).map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    className="uaw-needs-you-item"
                    onClick={() => {
                      if (entry.kind === 'item' && entry.botId) {
                        onOpenBotStudio?.(entry.botId)
                      } else if (entry.sessionKey) {
                        onSelectSession?.(entry.sessionKey)
                      }
                    }}
                  >
                    <strong>{entry.title}</strong>
                    <small>{entry.sub}</small>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </nav>

      {/* Persistent Bots Section: Single compact strip when empty; collapsible list when populated */}
      <div className={'uaw-side-bots-block' + (bots.length === 0 ? ' is-empty' : '')} data-uaw-bots-section="">
        <div className="uaw-side-sec-head uaw-bots-sec-head">
          {bots.length > 0 ? (
            <button
              type="button"
              className="uaw-bots-sec-toggle"
              aria-expanded={botsSectionOpen}
              onClick={() => setBotsSectionOpen((v) => !v)}
            >
              <TriangleRightIcon size={9} className={'uaw-tri' + (botsSectionOpen ? ' is-open' : '')} />
              <span className="uaw-side-sec-title">常驻 Bots · {bots.length}</span>
            </button>
          ) : (
            <span className="uaw-bots-sec-empty-label">
              <BotIcon size={12} />
              <span className="uaw-side-sec-title">常驻 Bots</span>
            </span>
          )}
          <div className="uaw-side-sec-tools">
            {bots.length === 0 ? (
              <button
                type="button"
                className="uaw-bots-inline-new"
                data-uaw-add-bot=""
                title="创建常驻 Bot（SOUL.md + 长期记忆 + 定时计划）"
                onClick={() => onOpenCreateBot?.()}
              >
                <PlusIcon size={11} />
                <span>新建</span>
              </button>
            ) : (
              <button
                type="button"
                className="uaw-ghost-icon is-sm"
                data-uaw-add-bot=""
                title="创建常驻 Bot（SOUL.md + 长期记忆 + 定时计划）"
                aria-label="创建常驻 Bot"
                onClick={() => onOpenCreateBot?.()}
              >
                <PlusIcon size={14} />
              </button>
            )}
          </div>
        </div>

        {botsSectionOpen && bots.length > 0 && (
          <div className="uaw-bots-list">
            {bots.map((bot) => {
                const isBotExpanded = Boolean(expandedBots[bot.id])
                const isStudioActive = activeBotStudioId === bot.id
                const botSessions = effectiveSessions.filter((s) => s.botId === bot.id && !s.archived)
                const botForest = buildSessionSubtopicForest(botSessions)
                const liveNeedsYou =
                  (items || []).filter((it) => it.ownerBotId === bot.id && it.status === 'needs_you').length +
                  botSessions.filter((s) => s.status === 'waiting_approval' || s.status === 'waiting_input').length
                const liveRunning = botSessions.filter((s) => s.status === 'running').length
                return (
                  <div key={bot.id} className="uaw-bot-group" data-bot-id={bot.id}>
                    <div className={'uaw-bot-row' + (isStudioActive ? ' is-active' : '')}>
                      <button
                        type="button"
                        className="uaw-bot-expand-btn"
                        aria-label={isBotExpanded ? '收起 Bot 话题' : '展开 Bot 话题'}
                        onClick={() =>
                          setExpandedBots((prev) => ({ ...prev, [bot.id]: !isBotExpanded }))
                        }
                      >
                        <TriangleRightIcon size={9} className={'uaw-tri' + (isBotExpanded ? ' is-open' : '')} />
                      </button>
                      <button
                        type="button"
                        className="uaw-bot-row-main"
                        title={`${bot.name} — 点击打开 Bot 工作室`}
                        onClick={() => onOpenBotStudio?.(bot.id)}
                      >
                        <BotAvatar icon={bot.icon} accent={bot.accent} size={18} paused={bot.paused} />
                        <span className="uaw-bot-row-name">{bot.name}</span>
                        <span className="uaw-bot-row-trailing">
                          {liveNeedsYou > 0 ? (
                            <span className="uaw-needs-you-mini" title={`${liveNeedsYou} 项等你拍板`}>
                              {liveNeedsYou}
                            </span>
                          ) : liveRunning > 0 ? (
                            <span className="uaw-spin-xs" />
                          ) : botSessions.length > 0 ? (
                            <span className="uaw-project-count">{botSessions.length}</span>
                          ) : null}
                        </span>
                      </button>
                      <span className="uaw-bot-row-actions">
                        <button
                          type="button"
                          className="uaw-project-new-btn"
                          title={`打开「${bot.name}」主对话`}
                          onClick={(e) => {
                            e.stopPropagation()
                            void onOpenBotHome?.(bot.id)
                          }}
                        >
                          <HomeIcon size={12} />
                        </button>
                        <button
                          type="button"
                          className="uaw-project-new-btn"
                          title={`在「${bot.name}」下新建子话题`}
                          onClick={(e) => {
                            e.stopPropagation()
                            onCreateSubtopic?.(null, bot)
                          }}
                        >
                          <PlusIcon size={13} />
                        </button>
                      </span>
                    </div>

                    {isBotExpanded && (
                      <div className="uaw-bot-row-children">
                        {botForest.length === 0 ? (
                          <button
                            type="button"
                            className="uaw-project-empty-new"
                            onClick={() => void onOpenBotHome?.(bot.id)}
                          >
                            <HomeIcon size={11} />
                            <span>开启主对话</span>
                          </button>
                        ) : (
                          botForest.map((subNode) =>
                            renderSessionRow(subNode.session, {
                              depth: 1,
                              groupKey: `bot:${bot.id}`,
                              groupSessions: botSessions,
                              inProject: true,
                              subtopicNode: subNode,
                            }),
                          )
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
          </div>
        )}
      </div>

      {/* `工作区` Section Header with Add Workspace (`+`), Search, Cleanup, View Options, Sync */}
      <div className={'uaw-side-sec-head' + (searchOpen ? ' is-search-open' : '')} ref={filterMenuRef}>
        {!searchOpen ? (
          <>
            <span className="uaw-side-sec-title">
              工作区
              {runningCount > 0 ? ` · ${runningCount} 运行中` : ''}
              {statusFilter === 'archived' ? ' · 归档' : ''}
            </span>
            <div className="uaw-side-sec-tools">
              <button
                type="button"
                className="uaw-ghost-icon is-sm"
                data-uaw-add-workspace=""
                title="新增工作区"
                aria-label="新增工作区"
                onClick={() => setAddWorkspaceOpen(true)}
              >
                <PlusIcon size={14} />
              </button>
              <button
                type="button"
                className="uaw-ghost-icon is-sm"
                title="搜索会话或项目"
                aria-label="搜索会话或项目"
                onClick={() => setSearchOpen(true)}
              >
                <SearchIcon size={14} />
              </button>
              {showCleanupShortcut && (
                <button
                  type="button"
                  className="uaw-ghost-icon is-sm"
                  data-uaw-cleanup-workspaces=""
                  title="清理工作区（批量归档 / 隐藏 / 恢复）"
                  aria-label="清理工作区"
                  onClick={() => setCleanupModalOpen(true)}
                >
                  <CleanupIcon size={13} />
                </button>
              )}
              <button
                type="button"
                className={
                  'uaw-ghost-icon is-sm' +
                  (filterMenuOpen || statusFilter !== 'active' || groupBy !== 'workspace' || hasManualOrder
                    ? ' is-active'
                    : '')
                }
                title="视图选项（分组、排序与筛选）"
                aria-label="视图选项"
                onClick={() => setFilterMenuOpen((v) => !v)}
              >
                <SlidersIcon size={14} />
              </button>
              <button
                type="button"
                className={'uaw-ghost-icon is-sm' + (refreshing ? ' is-spinning' : '')}
                disabled={refreshing}
                title="同步全部原生会话与配额"
                aria-label="同步全部原生会话与配额"
                onClick={onRefreshAll}
              >
                <RefreshIcon size={14} />
              </button>
            </div>
          </>
        ) : (
          <div className="uaw-inline-search-box">
            <SearchIcon size={13} className="uaw-inline-search-ic" />
            <input
              ref={searchInputRef}
              type="text"
              className="uaw-inline-search-input"
              aria-label="搜索全部 Agent 会话"
              placeholder="搜索标题、项目、分支…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setQuery('')
                  setSearchOpen(false)
                }
              }}
            />
            <button
              type="button"
              className="uaw-ghost-icon is-sm"
              aria-label="关闭搜索"
              onClick={() => {
                setQuery('')
                setSearchOpen(false)
              }}
            >
              <CloseIcon size={13} />
            </button>
          </div>
        )}

        {filterMenuOpen && (
          <div className="uaw-menu-pop uaw-side-filter-pop" role="menu">
            <div className="uaw-menu-group-label">分组方式</div>
            {[
              ['workspace', '按工作区 · 目录平级', <FolderIcon key="w" size={14} />],
              ['workspace-tree', '按工作区 · 目录树', <WorkspaceTreeIcon key="wt" size={14} />],
              ['directory-tree', '仅按目录树', <FolderOpenIcon key="dt" size={14} />],
              ['agent', '按 Agent', <LayersIcon key="a" size={14} />],
              ['flat', '平铺列表', <FlatListIcon key="f" size={14} />],
            ].map(([id, label, icon]) => (
              <button
                key={id}
                type="button"
                role="menuitem"
                className={'uaw-menu-item' + (groupBy === id ? ' is-selected' : '')}
                onClick={() => {
                  changeGroupBy(id)
                  setFilterMenuOpen(false)
                }}
              >
                {icon}
                <span>{label}</span>
                {groupBy === id && <CheckIcon size={14} className="uaw-menu-check" />}
              </button>
            ))}
            <div className="uaw-menu-sep" />
            <div className="uaw-menu-group-label">筛选会话</div>
            {[
              ['active', '隐藏已归档'],
              ['running', `仅运行中 (${runningCount})`],
              ['show_archived', '全部对话（含归档）'],
              ['archived', '仅显示已归档'],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="menuitem"
                className={'uaw-menu-item' + (statusFilter === id ? ' is-selected' : '')}
                onClick={() => {
                  setStatusFilter(id)
                  setFilterMenuOpen(false)
                }}
              >
                <span>{label}</span>
                {statusFilter === id && <CheckIcon size={14} className="uaw-menu-check" />}
              </button>
            ))}
            <div className="uaw-menu-sep" />
            <button
              type="button"
              role="menuitem"
              data-uaw-open-cleanup=""
              className="uaw-menu-item"
              onClick={() => {
                setFilterMenuOpen(false)
                setCleanupModalOpen(true)
              }}
            >
              <CleanupIcon size={14} />
              <span>清理工作区…</span>
              {(discovered.active.length > 0 || discovered.hidden.length > 0) && (
                <span className="uaw-menu-pill">{discovered.active.length}</span>
              )}
            </button>
            <button
              type="button"
              role="menuitem"
              className="uaw-menu-item"
              onClick={() => {
                setFilterMenuOpen(false)
                setAddWorkspaceOpen(true)
              }}
            >
              <PlusIcon size={14} />
              <span>新增工作区…</span>
            </button>
            {hasManualOrder && (
              <>
                <div className="uaw-menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="uaw-menu-item uaw-menu-action"
                  onClick={() => {
                    resetManualOrder()
                    setFilterMenuOpen(false)
                  }}
                >
                  <span>恢复默认按时间排序</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Collapsible Project-Grouped Tree OR Flat Search Results */}
      <div className="uaw-session-list" role="tree" aria-label="项目与会话列表">
        {isSearching ? (
          filtered.length === 0 ? (
            <div className="uaw-side-empty">未找到匹配会话</div>
          ) : (
            <div className="uaw-search-results">
              {filtered.slice(0, 40).map((s) => {
                const p = providerMap.get(s.providerId)
                const isChatGpt = isChatGptSession(s, providerMap)
                const proj = canonicalProjectPath(s.cwd, homeDir)
                const projLabel = proj
                  ? proj.split('/').filter(Boolean).pop()
                  : isChatGpt
                    ? p?.name || 'ChatGPT 网页'
                    : '未指定项目'
                const badge = isChatGpt ? 'GPT' : p?.badge || s.providerId
                const isSelected = s.sessionKey === activeSessionKey
                const wsId = resolveSessionWorkspace(s)
                const wsMeta = getWorkspaceSectionMeta(wsId, s)
                const originBadge = s.workspaceOrigin ? formatWorkspaceOriginBadge(s.workspaceOrigin) : null
                return (
                  <button
                    key={s.sessionKey}
                    type="button"
                    className={'uaw-search-result-row' + (isSelected ? ' is-active' : '')}
                    onContextMenu={(e) => openSessionContextMenu(e, s)}
                    onClick={() => {
                      expandPathForSession(s.sessionKey)
                      setQuery('')
                      setSearchOpen(false)
                      onSelectSession?.(s.sessionKey)
                    }}
                  >
                    <span className="uaw-search-result-head">
                      <RuntimeMark providerId={s.providerId} size={14} className="uaw-session-lead" />
                      <span className="uaw-search-result-title">{s.title}</span>
                      {s.pinned && !s.archived && <PinIcon size={11} className="uaw-pin-ic is-pinned" />}
                    </span>
                    <span className="uaw-search-result-meta">
                      {originBadge ? (
                        <span className={`uaw-origin-badge is-${originBadge.tone}`}>{originBadge.label}</span>
                      ) : (
                        <span>{wsMeta.label}</span>
                      )}
                      <span>·</span>
                      <span>{projLabel}</span>
                      <span>·</span>
                      <span className={isChatGpt ? 'uaw-session-badge is-gpt' : undefined}>{badge}</span>
                      <span>·</span>
                      <span>{formatRelativeTime(s.updatedAt || s.createdAt)}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          )
        ) : groupBy === 'flat' ? (
          tree.flat?.length === 0 ? (
            <div className="uaw-side-empty">暂无会话</div>
          ) : (
            <div className="uaw-flat-list">
              {(tree.flat || []).map((s) =>
                renderSessionRow(s, {
                  depth: 0,
                  groupKey: '__flat__',
                  groupSessions: tree.flat || [],
                  inProject: false,
                }),
              )}
            </div>
          )
        ) : tree.roots.length === 0 ? (
          <div className="uaw-side-empty">
            {statusFilter === 'running'
              ? '当前没有运行中的会话'
              : statusFilter === 'archived'
                ? '暂无已归档会话'
                : '暂无会话'}
          </div>
        ) : (
          tree.roots.map((root) =>
            root.isWorkspaceGroup
              ? renderWorkspaceSection(root)
              : renderProjectGroup(root, 0, '__root__', tree.roots),
          )
        )}
      </div>

      {/* Subtle Floating Toast Feedback */}
      {toastMsg && (
        <div className="uaw-side-toast" role="status" aria-live="polite">
          {toastMsg}
        </div>
      )}

      {/* Minimal Bottom Footer */}
      <div className="uaw-side-footer">
        <button
          type="button"
          className="uaw-nav-row uaw-side-more"
          onClick={onOpenInspector}
          title="查看运行状态、原生配额与工作台设置"
        >
          <MoreHorizontalIcon size={15} className="uaw-nav-icon" />
          <span className="uaw-nav-label">状态与额度</span>
          {sseStatus !== 'connected' && <span className="uaw-dot is-auth_required" title="正在重连事件流" />}
        </button>
        <button
          type="button"
          className="uaw-ghost-icon uaw-footer-btn uaw-remote-footer-btn"
          aria-label="远程服务器 CLI"
          title={remoteCount > 0 ? `远程服务器 CLI（已配置 ${remoteCount} 台）` : '远程服务器 CLI 连接管理'}
          onClick={onOpenTargets}
        >
          <ServerIcon size={15} />
          {remoteCount > 0 && <span className="uaw-remote-count-badge">{remoteCount}</span>}
        </button>
      </div>

      {/* Portaled Right-Click Context Menu */}
      <UawContextMenu
        open={Boolean(contextMenu)}
        x={contextMenu?.x || 0}
        y={contextMenu?.y || 0}
        ariaLabel={contextMenu?.ariaLabel || '上下文菜单'}
        items={contextMenu?.items || []}
        onClose={() => setContextMenu(null)}
      />

      {/* Portaled Add Workspace Dialog */}
      <AddWorkspaceDialog
        open={addWorkspaceOpen}
        homeDir={homeDir}
        existingPaths={existingWorkspacePaths}
        onClose={() => setAddWorkspaceOpen(false)}
        onAdd={handleAddWorkspace}
      />

      {/* Portaled Workspace Cleanup Manager */}
      <WorkspaceCleanupModal
        open={cleanupModalOpen}
        activeWorkspaces={discovered.active}
        hiddenWorkspaces={discovered.hidden}
        onRemoveWorkspace={handleRemoveWorkspace}
        onRestoreWorkspace={handleRestoreWorkspace}
        onClose={() => setCleanupModalOpen(false)}
        onNotify={showToast}
      />
    </aside>
  )
}
