/**
 * Batch Workspace Cleanup Modal (`WorkspaceCleanupModal`).
 * Extracted from `uaw-sidebar.jsx` for modularity.
 */

import React, { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { formatRelativeTime } from './uaw-api.mjs'
import {
  CloseIcon,
  FolderIcon,
  RestoreIcon,
  SearchIcon,
  ServerIcon,
} from './uaw-icons.jsx'
import { pathBasename } from './uaw-project-tree.mjs'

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

export function WorkspaceCleanupModal({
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

  // Drop selected keys that are no longer in activeWorkspaces
  useEffect(() => {
    if (!open) return
    const activeSet = new Set(activeWorkspaces.map((w) => w.workspaceKey || w.path))
    setSelectedPaths((prev) => {
      let changed = false
      const next = new Set()
      for (const k of prev) {
        if (activeSet.has(k)) next.add(k)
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
    () => activeWorkspaces.filter((w) => w.classification.isSingleSession).map((w) => w.workspaceKey || w.path),
    [activeWorkspaces],
  )
  const tempPaths = useMemo(
    () => activeWorkspaces.filter((w) => w.classification.isTempOrScattered).map((w) => w.workspaceKey || w.path),
    [activeWorkspaces],
  )
  const emptyPaths = useMemo(
    () => activeWorkspaces.filter((w) => w.classification.isEmpty).map((w) => w.workspaceKey || w.path),
    [activeWorkspaces],
  )

  const selectedSessionTotal = useMemo(() => {
    let total = 0
    for (const w of activeWorkspaces) {
      if (selectedPaths.has(w.workspaceKey || w.path)) total += w.sessionCount
    }
    return total
  }, [activeWorkspaces, selectedPaths])

  const toggleSelect = (key) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const selectGroup = (keys) => {
    if (!keys.length) return
    setSelectedPaths((prev) => {
      const allAlready = keys.every((k) => prev.has(k))
      const next = new Set(prev)
      if (allAlready) {
        for (const k of keys) next.delete(k)
      } else {
        for (const k of keys) next.add(k)
      }
      return next
    })
  }

  const runBatchRemove = async (archiveSessions) => {
    const byKey = new Map(activeWorkspaces.map((w) => [w.workspaceKey || w.path, w]))
    const targets = [...selectedPaths].map((k) => byKey.get(k)).filter(Boolean)
    if (!targets.length || busy) return
    setBusy(true)
    setError('')
    let okCount = 0
    const failed = []
    for (const w of targets) {
      try {
        await onRemoveWorkspace?.(w.path, { targetId: w.targetId || 'local', archiveSessions })
        okCount += 1
      } catch (err) {
        failed.push(`${w.label || pathBasename(w.path)}: ${err?.message || '失败'}`)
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

  const runRestore = async (w, unarchiveSessions = false) => {
    if (busy || !w) return
    setBusy(true)
    setError('')
    try {
      await onRestoreWorkspace?.(w.path, { targetId: w.targetId || 'local', unarchiveSessions })
      onNotify?.(`已恢复工作区 ${w.label || pathBasename(w.path)}`)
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
        await onRestoreWorkspace?.(w.path, { targetId: w.targetId || 'local', unarchiveSessions: false })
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
                    const rowKey = w.workspaceKey || w.path
                    const checked = selectedPaths.has(rowKey)
                    return (
                      <label
                        key={rowKey}
                        className={'uaw-cleanup-row' + (checked ? ' is-selected' : '')}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSelect(rowKey)}
                        />
                        {w.isRemote ? (
                          <ServerIcon size={15} className="uaw-cleanup-row-ic is-remote" />
                        ) : (
                          <FolderIcon size={15} className="uaw-cleanup-row-ic" />
                        )}
                        <div className="uaw-cleanup-row-main">
                          <div className="uaw-cleanup-row-head">
                            <span className="uaw-cleanup-row-name">
                              {w.isRemote && w.projectName ? w.projectName : w.label}
                            </span>
                            {w.disambiguator && (
                              <span className="uaw-cleanup-row-disambig">{w.disambiguator}</span>
                            )}
                            {w.isRemote && (
                              <span className="uaw-ws-badge is-info">{w.targetName || '远程'}</span>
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
                    <div key={w.workspaceKey || w.path} className="uaw-cleanup-row is-hidden-item">
                      {w.isRemote ? (
                        <ServerIcon size={15} className="uaw-cleanup-row-ic is-remote" />
                      ) : (
                        <EyeOffMiniIcon size={15} className="uaw-cleanup-row-ic" />
                      )}
                      <div className="uaw-cleanup-row-main">
                        <div className="uaw-cleanup-row-head">
                          <span className="uaw-cleanup-row-name">
                            {w.isRemote && w.projectName ? w.projectName : w.label}
                          </span>
                          {w.isRemote && (
                            <span className="uaw-ws-badge is-info">{w.targetName || '远程'}</span>
                          )}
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
                            onClick={() => void runRestore(w, true)}
                          >
                            恢复含会话
                          </button>
                        )}
                        <button
                          type="button"
                          className="uaw-mini-btn is-restore"
                          disabled={busy}
                          data-uaw-restore-workspace=""
                          onClick={() => void runRestore(w, false)}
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
