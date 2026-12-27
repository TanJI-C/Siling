/**
 * Add Workspace Modal (`AddWorkspaceDialog`) — Local Projects + Remote SSH Projects.
 * Extracted from `uaw-sidebar.jsx` for modularity.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { uawRpc } from './uaw-api.mjs'
import {
  CloseIcon,
  FolderIcon,
  GitBranchIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
  TriangleRightIcon,
} from './uaw-icons.jsx'
import {
  abbreviateHomePath,
  canonicalProjectPath,
  normalizePosixPath,
  pathBasename,
  remoteWorkspaceKey,
} from './uaw-project-tree.mjs'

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

function slugifySshTargetId(raw = '') {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 38)
}

const EMPTY_SSH_FORM = {
  id: '',
  name: '',
  host: '',
  user: '',
  port: '',
  identityFile: '',
  remoteCwd: '',
  codexBin: '',
  agyBin: '',
  agyAppDataDir: '',
}

/* ============================================================================
 * Add Workspace Modal (`AddWorkspaceDialog`) — Local Projects + Remote SSH Projects
 * ============================================================================ */


export function AddWorkspaceDialog({
  open,
  initialTab = 'local',
  homeDir = '',
  existingPaths = new Set(),
  existingRemoteKeys = new Set(),
  targets = [],
  targetRuntimes = {},
  sessions = [],
  onClose,
  onAdd,
  onTargetSaved,
  onSyncTarget,
  onOpenTargets,
}) {
  const remoteTargets = useMemo(() => (targets || []).filter((t) => t && t.id !== 'local'), [targets])
  const [tab, setTab] = useState(initialTab === 'remote' ? 'remote' : 'local')

  // Local directory browser state
  const [pathInput, setPathInput] = useState('')
  const [currentPath, setCurrentPath] = useState('')
  const [parentPath, setParentPath] = useState('')
  const [dirs, setDirs] = useState([])
  const [dirFilter, setDirFilter] = useState('')
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  // Remote SSH server + remote directory browser state
  const [selectedTargetId, setSelectedTargetId] = useState('')
  const [showNewSshForm, setShowNewSshForm] = useState(false)
  const [showAdvancedSsh, setShowAdvancedSsh] = useState(false)
  const [sshHosts, setSshHosts] = useState([])
  const [sshDraft, setSshDraft] = useState(EMPTY_SSH_FORM)
  const [sshIdTouched, setSshIdTouched] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState(null)
  const [savingSsh, setSavingSsh] = useState(false)
  const [syncingRemote, setSyncingRemote] = useState(false)
  const [remoteNotice, setRemoteNotice] = useState('')

  const [remoteHomeDir, setRemoteHomeDir] = useState('')
  const [remotePathInput, setRemotePathInput] = useState('')
  const [remoteCurrentPath, setRemoteCurrentPath] = useState('')
  const [remoteParentPath, setRemoteParentPath] = useState('')
  const [remoteDirs, setRemoteDirs] = useState([])
  const [remoteDirFilter, setRemoteDirFilter] = useState('')
  const [remoteLoading, setRemoteLoading] = useState(false)

  const selectedTarget = useMemo(
    () => remoteTargets.find((t) => t.id === selectedTargetId) || null,
    [remoteTargets, selectedTargetId],
  )

  const browseLocalDir = useCallback(async (targetPath = '') => {
    setLoading(true)
    setError('')
    try {
      const expanded = expandHomeTilde(targetPath, homeDir)
      const res = await uawRpc('files.listDirs', { path: expanded || '', targetId: 'local' })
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

  const browseRemoteDir = useCallback(async (targetId, rawPath = '') => {
    if (!targetId) return
    const target = remoteTargets.find((t) => t.id === targetId)
    if (!target) return
    if (target.kind !== 'ssh') {
      const fallbackPath = normalizePosixPath(rawPath || target.remoteCwd || '')
      setRemoteCurrentPath(fallbackPath)
      setRemotePathInput(fallbackPath)
      setRemoteParentPath('')
      setRemoteDirs([])
      setRemoteLoading(false)
      return
    }
    setRemoteLoading(true)
    setError('')
    try {
      const res = await uawRpc('files.listDirs', {
        path: rawPath || target.remoteCwd || '~',
        targetId,
      })
      const resolved = normalizePosixPath(res?.currentPath || rawPath || '')
      setRemoteCurrentPath(resolved)
      setRemoteParentPath(normalizePosixPath(res?.parentPath || ''))
      if (res?.homeDir) setRemoteHomeDir(normalizePosixPath(res.homeDir))
      setRemoteDirs(Array.isArray(res?.dirs) ? res.dirs : [])
      setRemotePathInput(resolved)
      setRemoteDirFilter('')
    } catch (err) {
      setRemoteDirs([])
      setError(err?.message || '无法通过 SSH 读取远端目录，请检查连接或路径')
    } finally {
      setRemoteLoading(false)
    }
  }, [remoteTargets])

  useEffect(() => {
    if (!open) return
    const nextTab = initialTab === 'remote' ? 'remote' : 'local'
    setTab(nextTab)
    setError('')
    setRemoteNotice('')
    setDirFilter('')
    setRemoteDirFilter('')
    setSubmitting(false)
    setProbeResult(null)
    setSshDraft(EMPTY_SSH_FORM)
    setSshIdTouched(false)
    setShowAdvancedSsh(false)
    if (remoteTargets.length > 0) {
      setSelectedTargetId((prev) => (prev && remoteTargets.some((t) => t.id === prev) ? prev : remoteTargets[0].id))
      setShowNewSshForm(false)
    } else {
      setSelectedTargetId('')
      setShowNewSshForm(true)
    }
    void browseLocalDir(homeDir || '')
    uawRpc('targets.sshConfigHosts')
      .then((res) => setSshHosts(Array.isArray(res?.hosts) ? res.hosts : []))
      .catch(() => setSshHosts([]))
  }, [open, initialTab, homeDir, browseLocalDir]) // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-browse selected remote SSH target when switching into remote tab or changing server
  useEffect(() => {
    if (!open || tab !== 'remote' || showNewSshForm || !selectedTargetId) return
    const t = remoteTargets.find((item) => item.id === selectedTargetId)
    if (!t) return
    setRemoteHomeDir('')
    setProbeResult(null)
    void browseRemoteDir(t.id, t.remoteCwd || '~')
  }, [open, tab, showNewSshForm, selectedTargetId, remoteTargets, browseRemoteDir])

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

  const filteredRemoteDirs = useMemo(() => {
    const q = remoteDirFilter.trim().toLowerCase()
    if (!q) return remoteDirs
    return remoteDirs.filter((d) => String(d.name || '').toLowerCase().includes(q))
  }, [remoteDirs, remoteDirFilter])

  const breadcrumbs = useMemo(() => buildPathBreadcrumbs(currentPath, homeDir), [currentPath, homeDir])
  const remoteBreadcrumbs = useMemo(
    () => buildPathBreadcrumbs(remoteCurrentPath, remoteHomeDir),
    [remoteCurrentPath, remoteHomeDir],
  )

  // Discovered remote project directories from synced Codex / Antigravity sessions on this server
  const discoveredRemoteSessionDirs = useMemo(() => {
    if (!selectedTargetId) return []
    const counts = new Map()
    for (const s of sessions || []) {
      if ((s.targetId || 'local') !== selectedTargetId) continue
      const p = canonicalProjectPath(s.cwd, '')
      if (!p) continue
      counts.set(p, (counts.get(p) || 0) + 1)
    }
    return [...counts.entries()]
      .map(([path, count]) => ({
        path,
        name: pathBasename(path),
        count,
        alreadyAdded: existingRemoteKeys.has(remoteWorkspaceKey(selectedTargetId, path)),
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  }, [sessions, selectedTargetId, existingRemoteKeys])

  const handleConfirmLocal = async (rawTarget) => {
    const candidate = expandHomeTilde(rawTarget || pathInput || currentPath, homeDir)
    if (!candidate) {
      setError('请输入或选择一个有效的本地目录路径')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onAdd?.(candidate, 'local')
      onClose?.()
    } catch (err) {
      setError(err?.message || '添加工作区失败')
    } finally {
      setSubmitting(false)
    }
  }

  const handleConfirmRemote = async (rawTarget) => {
    if (!selectedTargetId) {
      setError('请先选择或新增一台远程 SSH 服务器')
      return
    }
    const candidate = normalizePosixPath(rawTarget || remotePathInput || remoteCurrentPath)
    if (!candidate) {
      setError('请输入或选择一个有效的远端项目目录路径')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onAdd?.(candidate, selectedTargetId)
      onClose?.()
    } catch (err) {
      setError(err?.message || '添加远程项目失败')
    } finally {
      setSubmitting(false)
    }
  }

  const handleProbeTarget = async (targetObj) => {
    setProbing(true)
    setProbeResult(null)
    setError('')
    try {
      const res = await uawRpc('targets.test', { target: targetObj })
      setProbeResult(res)
    } catch (err) {
      setError(err?.message || '探测远程连接失败')
    } finally {
      setProbing(false)
    }
  }

  const handleSyncSelectedRemote = async (tid = selectedTargetId) => {
    if (!tid || syncingRemote) return
    setSyncingRemote(true)
    setError('')
    setRemoteNotice('')
    try {
      const res = onSyncTarget
        ? await onSyncTarget(tid)
        : await uawRpc('targets.sync', { targetId: tid, force: true })
      const count = Array.isArray(res?.targetSessions) ? res.targetSessions.length : 0
      const agyStatus = res?.runtimes?.antigravity?.status
      const agyHint = agyStatus?.error || (agyStatus?.sharedDirNeedsAuth ? agyStatus?.detail : '')
      setRemoteNotice(
        agyHint
          ? `已同步远端 CLI（共 ${count} 条会话）。${agyHint}`
          : `已连接并同步远端 Codex / Antigravity CLI（共 ${count} 条会话）`,
      )
    } catch (err) {
      setError(err?.message || '同步远端会话失败')
    } finally {
      setSyncingRemote(false)
    }
  }

  const handleSaveNewSsh = async (e) => {
    e.preventDefault()
    const host = sshDraft.host.trim()
    if (!host) {
      setError('请填写 SSH 主机地址或 ~/.ssh/config 别名')
      return
    }
    const id = (sshDraft.id.trim() || slugifySshTargetId(sshDraft.name || host) || `ssh-${Date.now().toString(36)}`)
    const payload = {
      id,
      name: sshDraft.name.trim() || host,
      kind: 'ssh',
      host,
      user: sshDraft.user.trim(),
      port: sshDraft.port ? Number(sshDraft.port) || 22 : null,
      identityFile: sshDraft.identityFile.trim(),
      remoteCwd: sshDraft.remoteCwd.trim(),
      codexBin: sshDraft.codexBin.trim(),
      agyBin: sshDraft.agyBin.trim(),
      agyAppDataDir: sshDraft.agyAppDataDir.trim(),
    }
    setSavingSsh(true)
    setError('')
    setRemoteNotice('')
    try {
      const res = await uawRpc('targets.save', { target: payload })
      const saved = res?.target || payload
      await onTargetSaved?.(saved)
      setSelectedTargetId(saved.id)
      setShowNewSshForm(false)
      setSshDraft(EMPTY_SSH_FORM)
      setSshIdTouched(false)
      setRemoteNotice(`已保存远程服务器「${saved.name}」，正在探测远端目录与 CLI…`)
      void handleSyncSelectedRemote(saved.id)
    } catch (err) {
      setError(err?.message || '保存 SSH 服务器失败')
    } finally {
      setSavingSsh(false)
    }
  }

  const applySshHostPreset = (entry) => {
    const slug = slugifySshTargetId(entry.alias || entry.hostName)
    setSshIdTouched(false)
    setSshDraft((prev) => ({
      ...EMPTY_SSH_FORM,
      ...prev,
      id: slug,
      name: entry.alias,
      host: entry.alias,
      user: entry.user || '',
      port: entry.port || '',
      identityFile: entry.identityFile || '',
    }))
    setProbeResult(null)
    setError('')
  }

  if (!open || typeof document === 'undefined') return null

  const effectivePath = expandHomeTilde(pathInput || currentPath, homeDir)
  const effectiveRemotePath = normalizePosixPath(remotePathInput || remoteCurrentPath)
  const selectedRt = selectedTargetId ? targetRuntimes?.[selectedTargetId] || {} : {}
  const remoteCodexState = selectedRt.codex?.status?.state || ''
  const remoteAgyStatus = selectedRt.antigravity?.status || null
  const remoteAgyState = remoteAgyStatus?.state || ''
  const remoteAgyHint =
    remoteAgyStatus?.error || (remoteAgyStatus?.sharedDirNeedsAuth ? remoteAgyStatus?.detail : '')

  return createPortal(
    <div
      className="uaw-modal-backdrop uaw-portal-modal"
      data-uaw-add-workspace-modal=""
      onClick={onClose}
    >
      <div
        className={'uaw-modal uaw-ws-modal' + (tab === 'remote' ? ' is-remote-tab' : '')}
        role="dialog"
        aria-modal="true"
        aria-label="新增项目工作区"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="uaw-modal-head">
          <div>
            <h3>新增 Agent 项目</h3>
            <p className="uaw-muted">
              {tab === 'local'
                ? '添加本机项目目录到 Agent 工作台，查看并管理该目录下的 Codex / Antigravity / DSH 会话。'
                : '通过 SSH 连接远程服务器，浏览远端目录并接入服务器上的 Codex CLI 与 Antigravity CLI。'}
            </p>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose}>
            <CloseIcon size={15} />
          </button>
        </header>

        <div className="uaw-modal-body uaw-ws-modal-body">
          {/* Mode Switch Tabs: Local Project vs Remote SSH Project */}
          <div className="uaw-ws-mode-bar">
            <div className="uaw-cleanup-tabs" role="tablist" aria-label="项目位置">
              <button
                type="button"
                role="tab"
                data-uaw-add-tab="local"
                aria-selected={tab === 'local'}
                className={'uaw-cleanup-tab' + (tab === 'local' ? ' is-active' : '')}
                onClick={() => {
                  setTab('local')
                  setError('')
                }}
              >
                <FolderIcon size={13} />
                <span>本地项目</span>
              </button>
              <button
                type="button"
                role="tab"
                data-uaw-add-tab="remote"
                aria-selected={tab === 'remote'}
                className={'uaw-cleanup-tab' + (tab === 'remote' ? ' is-active' : '')}
                onClick={() => {
                  setTab('remote')
                  setError('')
                }}
              >
                <ServerIcon size={13} />
                <span>远程 SSH 项目</span>
                {remoteTargets.length > 0 && (
                  <span className="uaw-cleanup-tab-count">{remoteTargets.length}</span>
                )}
              </button>
            </div>
            {tab === 'remote' && onOpenTargets && (
              <button
                type="button"
                className="uaw-mini-btn"
                onClick={() => {
                  onClose?.()
                  onOpenTargets?.()
                }}
              >
                管理全部服务器…
              </button>
            )}
          </div>

          {tab === 'local' ? (
            <>
              {/* Manual Path Input + Jump */}
              <form
                className="uaw-ws-path-bar"
                onSubmit={(e) => {
                  e.preventDefault()
                  const cleaned = normalizePosixPath(pathInput)
                  if (cleaned && cleaned !== currentPath) {
                    void browseLocalDir(cleaned)
                  } else {
                    void handleConfirmLocal(cleaned)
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
                  onClick={() => void browseLocalDir(pathInput.trim())}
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
                        onClick={() => void browseLocalDir(crumb.path)}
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

              {/* Interactive Local Directory List */}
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
                        onClick={() => void browseLocalDir(parentPath)}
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
                              onClick={() => void browseLocalDir(dir.path)}
                              onDoubleClick={() => void handleConfirmLocal(dir.path)}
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
                                  void handleConfirmLocal(dir.path)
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
                    onClick={() => void handleConfirmLocal(effectivePath)}
                  >
                    {submitting ? '添加中…' : '选择当前目录'}
                  </button>
                </div>
              </footer>
            </>
          ) : (
            /* ==================== Remote SSH Server & Project Tab ==================== */
            <>
              {/* Step 1: Server Selector Chips + Add SSH Server Toggle */}
              <div className="uaw-ssh-server-strip">
                {remoteTargets.map((t) => {
                  const active = !showNewSshForm && selectedTargetId === t.id
                  return (
                    <button
                      key={t.id}
                      type="button"
                      data-uaw-ssh-server-chip={t.id}
                      className={'uaw-ssh-server-chip' + (active ? ' is-active' : '')}
                      onClick={() => {
                        setShowNewSshForm(false)
                        setSelectedTargetId(t.id)
                        setError('')
                        setRemoteNotice('')
                      }}
                    >
                      <ServerIcon size={12} />
                      <span>{t.name}</span>
                      <span className="uaw-ssh-kind-tag">{t.kind}</span>
                    </button>
                  )
                })}
                <button
                  type="button"
                  data-uaw-toggle-new-ssh=""
                  className={'uaw-ssh-server-chip is-add' + (showNewSshForm ? ' is-active' : '')}
                  onClick={() => {
                    setShowNewSshForm((v) => (remoteTargets.length === 0 ? true : !v))
                    setProbeResult(null)
                    setError('')
                  }}
                >
                  <PlusIcon size={12} />
                  <span>新增 SSH 服务器</span>
                </button>
              </div>

              {showNewSshForm || !selectedTarget ? (
                /* Inline Add SSH Server Form */
                <form className="uaw-ssh-new-form" onSubmit={handleSaveNewSsh} data-uaw-new-ssh-form="">
                  {sshHosts.length > 0 && (
                    <div className="uaw-ssh-presets">
                      <span className="uaw-ssh-presets-label">从 ~/.ssh/config 一键填入：</span>
                      <div className="uaw-ssh-presets-list">
                        {sshHosts.slice(0, 12).map((h) => (
                          <button
                            key={h.alias}
                            type="button"
                            className={'uaw-ssh-preset-chip' + (sshDraft.host === h.alias ? ' is-active' : '')}
                            title={`${h.user ? `${h.user}@` : ''}${h.hostName || h.alias}${h.port ? `:${h.port}` : ''}`}
                            onClick={() => applySshHostPreset(h)}
                          >
                            {h.alias}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="uaw-form-grid">
                    <label className="uaw-field">
                      <span>SSH 主机或别名</span>
                      <input
                        className="uaw-input"
                        required
                        placeholder="~/.ssh/config 别名或 IP，如 gpu-box"
                        value={sshDraft.host}
                        onChange={(e) => {
                          const val = e.target.value
                          setSshDraft((d) => ({
                            ...d,
                            host: val,
                            ...(!sshIdTouched ? { id: slugifySshTargetId(val) } : {}),
                            ...(!d.name ? { name: val } : {}),
                          }))
                        }}
                      />
                    </label>
                    <label className="uaw-field">
                      <span>显示名称</span>
                      <input
                        className="uaw-input"
                        placeholder="例如 Lab GPU 4090"
                        value={sshDraft.name}
                        onChange={(e) => {
                          const val = e.target.value
                          setSshDraft((d) => ({
                            ...d,
                            name: val,
                            ...(!sshIdTouched && !d.host ? { id: slugifySshTargetId(val) } : {}),
                          }))
                        }}
                      />
                    </label>
                  </div>

                  <div className="uaw-form-grid">
                    <label className="uaw-field">
                      <span>用户名（可选）</span>
                      <input
                        className="uaw-input"
                        placeholder="省略则读取 ~/.ssh/config"
                        value={sshDraft.user}
                        onChange={(e) => setSshDraft((d) => ({ ...d, user: e.target.value }))}
                      />
                    </label>
                    <label className="uaw-field">
                      <span>端口（可选）</span>
                      <input
                        className="uaw-input"
                        placeholder="22"
                        value={sshDraft.port}
                        onChange={(e) => setSshDraft((d) => ({ ...d, port: e.target.value }))}
                      />
                    </label>
                  </div>

                  <button
                    type="button"
                    className="uaw-ssh-adv-toggle"
                    onClick={() => setShowAdvancedSsh((v) => !v)}
                  >
                    <TriangleRightIcon size={9} className={'uaw-tri' + (showAdvancedSsh ? ' is-open' : '')} />
                    <span>高级选项（目标 ID、私钥路径、远端 codex / agy 路径）</span>
                  </button>

                  {showAdvancedSsh && (
                    <div className="uaw-ssh-adv-grid">
                      <div className="uaw-form-grid">
                        <label className="uaw-field">
                          <span>目标 ID</span>
                          <input
                            className="uaw-input"
                            placeholder="自动生成，如 gpu-box"
                            value={sshDraft.id}
                            onChange={(e) => {
                              setSshIdTouched(true)
                              setSshDraft((d) => ({ ...d, id: e.target.value }))
                            }}
                          />
                        </label>
                        <label className="uaw-field">
                          <span>默认远端目录（可选）</span>
                          <input
                            className="uaw-input"
                            placeholder="/home/user/workspace"
                            value={sshDraft.remoteCwd}
                            onChange={(e) => setSshDraft((d) => ({ ...d, remoteCwd: e.target.value }))}
                          />
                        </label>
                      </div>
                      <div className="uaw-form-grid">
                        <label className="uaw-field">
                          <span>远端 codex 路径（可选）</span>
                          <input
                            className="uaw-input"
                            placeholder="默认 PATH 中 codex"
                            value={sshDraft.codexBin}
                            onChange={(e) => setSshDraft((d) => ({ ...d, codexBin: e.target.value }))}
                          />
                        </label>
                        <label className="uaw-field">
                          <span>远端 agy 路径（可选）</span>
                          <input
                            className="uaw-input"
                            placeholder="默认 ~/.local/bin/agy"
                            value={sshDraft.agyBin}
                            onChange={(e) => setSshDraft((d) => ({ ...d, agyBin: e.target.value }))}
                          />
                        </label>
                      </div>
                      <label className="uaw-field">
                        <span>Antigravity 数据目录（--app-data-dir）</span>
                        <select
                          className="uaw-input"
                          value={sshDraft.agyAppDataDir || ''}
                          onChange={(e) => setSshDraft((d) => ({ ...d, agyAppDataDir: e.target.value }))}
                        >
                          <option value="">自动探测（优先 antigravity，未登录时回退 antigravity-cli）</option>
                          <option value="antigravity">antigravity（与远端 IDE / Hub 共用会话）</option>
                          <option value="antigravity-cli">antigravity-cli（仅 CLI 独立会话）</option>
                        </select>
                      </label>
                      <label className="uaw-field">
                        <span>SSH 私钥文件路径（可选）</span>
                        <input
                          className="uaw-input"
                          placeholder="例如 ~/.ssh/id_ed25519（留空读 ssh config）"
                          value={sshDraft.identityFile}
                          onChange={(e) => setSshDraft((d) => ({ ...d, identityFile: e.target.value }))}
                        />
                      </label>
                    </div>
                  )}

                  {probeResult && (
                    <div className={'uaw-notice ' + (probeResult.reachable ? 'is-ok' : 'is-error')}>
                      {probeResult.reachable ? (
                        <>
                          <strong>SSH 连接成功</strong>（{probeResult.latencyMs}ms）
                          {probeResult.hostname && ` · ${probeResult.hostname}${probeResult.platform ? ` (${probeResult.platform})` : ''}`}
                          <div>
                            Codex CLI: <code>{probeResult.codexPath || '未检测到'}</code> · Antigravity CLI: <code>{probeResult.agyPath || '未检测到'}</code>
                          </div>
                        </>
                      ) : (
                        <>
                          <strong>连接失败：</strong> {probeResult.error}
                        </>
                      )}
                    </div>
                  )}

                  {error && <div className="uaw-notice is-error">{error}</div>}

                  <footer className="uaw-modal-foot uaw-ws-modal-foot">
                    <span className="uaw-ws-selected-preview">
                      凭据仅通过本机 OpenSSH（免密公钥 / ssh-agent）验证
                    </span>
                    <div className="uaw-ws-foot-acts">
                      <button
                        type="button"
                        className="uaw-btn uaw-btn-secondary"
                        disabled={probing || !sshDraft.host.trim()}
                        onClick={() =>
                          void handleProbeTarget({
                            ...sshDraft,
                            kind: 'ssh',
                            port: sshDraft.port ? Number(sshDraft.port) || 22 : null,
                          })
                        }
                      >
                        {probing ? '探测中…' : '测试连接并探测 CLI'}
                      </button>
                      <button
                        type="submit"
                        className="uaw-btn uaw-btn-primary"
                        data-uaw-save-ssh-server=""
                        disabled={savingSsh || !sshDraft.host.trim()}
                      >
                        {savingSsh ? '保存中…' : '保存并连接'}
                      </button>
                    </div>
                  </footer>
                </form>
              ) : (
                /* Step 2: Connected Server Status + Remote Directory Browser */
                <>
                  <div className="uaw-ssh-status-bar">
                    <div className="uaw-ssh-status-meta">
                      <strong className="uaw-ssh-status-host">
                        {selectedTarget.kind === 'ssh'
                          ? `${selectedTarget.user ? `${selectedTarget.user}@` : ''}${selectedTarget.host}`
                          : selectedTarget.wsUrl}
                      </strong>
                      <div className="uaw-target-cli-pills">
                        <span
                          className={
                            'uaw-ws-badge ' +
                            (remoteCodexState === 'ready' || probeResult?.codexPath
                              ? 'is-git'
                              : remoteCodexState === 'auth_required'
                                ? 'is-warn'
                                : 'is-muted')
                          }
                        >
                          Codex CLI:{' '}
                          {remoteCodexState === 'ready'
                            ? '在线'
                            : remoteCodexState === 'auth_required'
                              ? '需登录'
                              : probeResult?.codexPath
                                ? '已检测'
                                : '未探测'}
                        </span>
                        {selectedTarget.kind === 'ssh' && (
                          <span
                            className={
                              'uaw-ws-badge ' +
                              (remoteAgyState === 'auth_required' || remoteAgyStatus?.sharedDirNeedsAuth
                                ? 'is-warn'
                                : remoteAgyState === 'ready' || probeResult?.agyPath
                                  ? 'is-git'
                                  : 'is-muted')
                            }
                          >
                            Antigravity CLI{remoteAgyStatus?.appDataDir ? ` (${remoteAgyStatus.appDataDir})` : ''}:{' '}
                            {remoteAgyState === 'ready'
                              ? remoteAgyStatus?.sharedDirNeedsAuth
                                ? '在线·IDE会话需登录'
                                : '在线'
                              : remoteAgyState === 'auth_required'
                                ? '需登录'
                                : probeResult?.agyPath
                                  ? '已检测'
                                  : '未探测'}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="uaw-ssh-status-acts">
                      <button
                        type="button"
                        className="uaw-mini-btn"
                        disabled={probing}
                        onClick={() => void handleProbeTarget(selectedTarget)}
                      >
                        {probing ? '探测中…' : '探测 CLI'}
                      </button>
                      <button
                        type="button"
                        className="uaw-mini-btn is-restore"
                        disabled={syncingRemote}
                        data-uaw-sync-remote-server=""
                        onClick={() => void handleSyncSelectedRemote(selectedTarget.id)}
                      >
                        <RefreshIcon size={11} className={syncingRemote ? 'is-spinning' : ''} />
                        <span>{syncingRemote ? '同步中…' : '同步远端会话'}</span>
                      </button>
                    </div>
                  </div>

                  {probeResult && (
                    <div className={'uaw-notice ' + (probeResult.reachable ? 'is-ok' : 'is-error')}>
                      {probeResult.reachable ? (
                        <>
                          <strong>SSH 在线</strong>（{probeResult.latencyMs}ms）
                          {probeResult.hostname && ` · ${probeResult.hostname}`}
                          {' · '}Codex: <code>{probeResult.codexPath || '未检测到'}</code>
                          {' · '}Antigravity: <code>{probeResult.agyPath || '未检测到'}</code>
                          {probeResult.agySharedDirExists && (
                            <div>
                              IDE/Hub 目录 <code>~/.gemini/antigravity</code>：
                              {probeResult.agySharedAuth ? (
                                <span>已就绪（自动同步）</span>
                              ) : (
                                <span>
                                  未登录 CLI（请在远端运行{' '}
                                  <code>{`${selectedTarget?.agyBin || 'agy'} acp --app-data-dir antigravity --login`}</code>
                                  ）
                                </span>
                              )}
                            </div>
                          )}
                        </>
                      ) : (
                        <>
                          <strong>连接失败：</strong> {probeResult.error}
                        </>
                      )}
                    </div>
                  )}

                  {remoteAgyHint && !remoteNotice && (
                    <div className={'uaw-notice ' + (remoteAgyState === 'auth_required' ? 'is-error' : 'is-info')}>
                      {remoteAgyHint}
                    </div>
                  )}

                  {remoteNotice && <div className="uaw-notice is-ok">{remoteNotice}</div>}

                  {discoveredRemoteSessionDirs.length > 0 && (
                    <div className="uaw-ssh-presets">
                      <span className="uaw-ssh-presets-label">远端已有 CLI 会话的项目目录（点击快速添加）：</span>
                      <div className="uaw-ssh-presets-list">
                        {discoveredRemoteSessionDirs.slice(0, 8).map((item) => (
                          <button
                            key={item.path}
                            type="button"
                            className={'uaw-ssh-preset-chip' + (item.alreadyAdded ? ' is-active' : '')}
                            disabled={submitting || item.alreadyAdded}
                            title={item.path}
                            onClick={() => void handleConfirmRemote(item.path)}
                          >
                            <span>{item.name}</span>
                            <small>{item.alreadyAdded ? '已添加' : `${item.count} 条`}</small>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Remote Path Input + Browse */}
                  <form
                    className="uaw-ws-path-bar"
                    onSubmit={(e) => {
                      e.preventDefault()
                      const cleaned = normalizePosixPath(remotePathInput)
                      if (selectedTarget.kind === 'ssh' && cleaned && cleaned !== remoteCurrentPath) {
                        void browseRemoteDir(selectedTarget.id, cleaned)
                      } else {
                        void handleConfirmRemote(cleaned)
                      }
                    }}
                  >
                    <input
                      type="text"
                      className="uaw-input uaw-ws-path-input"
                      aria-label="远端项目目录路径"
                      placeholder="/home/user/project 或 ~/workspace"
                      value={remotePathInput}
                      onChange={(e) => setRemotePathInput(e.target.value)}
                    />
                    {selectedTarget.kind === 'ssh' && (
                      <button
                        type="button"
                        className="uaw-btn uaw-btn-secondary uaw-ws-jump-btn"
                        disabled={remoteLoading || !remotePathInput.trim()}
                        onClick={() => void browseRemoteDir(selectedTarget.id, remotePathInput.trim())}
                      >
                        打开目录
                      </button>
                    )}
                  </form>

                  {selectedTarget.kind === 'ssh' ? (
                    <>
                      <div className="uaw-ws-browser-bar">
                        <div className="uaw-ws-crumbs" role="navigation" aria-label="远端路径层级">
                          {remoteBreadcrumbs.map((crumb, idx) => (
                            <React.Fragment key={crumb.path}>
                              {idx > 0 && <span className="uaw-ws-crumb-sep">/</span>}
                              <button
                                type="button"
                                className={'uaw-ws-crumb' + (idx === remoteBreadcrumbs.length - 1 ? ' is-current' : '')}
                                onClick={() => void browseRemoteDir(selectedTarget.id, crumb.path)}
                              >
                                {crumb.label}
                              </button>
                            </React.Fragment>
                          ))}
                        </div>
                        {remoteDirs.length > 6 && (
                          <div className="uaw-ws-dir-search">
                            <SearchIcon size={12} />
                            <input
                              type="text"
                              value={remoteDirFilter}
                              placeholder="筛选远端子目录…"
                              aria-label="筛选远端子文件夹"
                              onChange={(e) => setRemoteDirFilter(e.target.value)}
                            />
                          </div>
                        )}
                      </div>

                      <div className="uaw-ws-dir-list is-remote" role="listbox" aria-label="远端文件夹列表">
                        {remoteLoading ? (
                          <div className="uaw-ws-dir-state">
                            <span className="uaw-spin-xs" />
                            <span>正在通过 SSH 读取远端目录…</span>
                          </div>
                        ) : (
                          <>
                            {remoteParentPath && remoteParentPath !== remoteCurrentPath && (
                              <button
                                type="button"
                                className="uaw-ws-dir-row is-parent"
                                onClick={() => void browseRemoteDir(selectedTarget.id, remoteParentPath)}
                              >
                                <ArrowUpDirIcon size={14} className="uaw-ws-dir-ic" />
                                <span className="uaw-ws-dir-name">..</span>
                                <span className="uaw-ws-dir-hint">返回上级目录</span>
                              </button>
                            )}

                            {filteredRemoteDirs.length === 0 ? (
                              <div className="uaw-ws-dir-state">
                                {remoteDirFilter
                                  ? '没有匹配的远端子目录'
                                  : '此远端目录下没有子文件夹，可直接添加当前目录'}
                              </div>
                            ) : (
                              filteredRemoteDirs.map((dir) => {
                                const normDir = normalizePosixPath(dir.path)
                                const alreadyAdded = existingRemoteKeys.has(
                                  remoteWorkspaceKey(selectedTarget.id, normDir),
                                )
                                return (
                                  <div key={dir.path} className="uaw-ws-dir-row-wrap">
                                    <button
                                      type="button"
                                      className="uaw-ws-dir-row"
                                      onClick={() => void browseRemoteDir(selectedTarget.id, dir.path)}
                                      onDoubleClick={() => void handleConfirmRemote(dir.path)}
                                      title={`进入 ${selectedTarget.name}:${dir.path}`}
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
                                        title={`直接添加 ${selectedTarget.name} · ${dir.name}`}
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          void handleConfirmRemote(dir.path)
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
                    </>
                  ) : (
                    <div className="uaw-ws-dir-state">
                      WebSocket 模式不支持目录浏览，请直接输入远端项目绝对路径后添加。
                    </div>
                  )}

                  {error && <div className="uaw-notice is-error">{error}</div>}

                  <footer className="uaw-modal-foot uaw-ws-modal-foot">
                    <span className="uaw-ws-selected-preview" title={effectiveRemotePath}>
                      {effectiveRemotePath
                        ? `${selectedTarget.name}:${effectiveRemotePath}`
                        : '未选择远端目录'}
                    </span>
                    <div className="uaw-ws-foot-acts">
                      <button type="button" className="uaw-btn uaw-btn-secondary" onClick={onClose}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="uaw-btn uaw-btn-primary"
                        data-uaw-confirm-add-remote-workspace=""
                        disabled={submitting || !effectiveRemotePath}
                        onClick={() => void handleConfirmRemote(effectiveRemotePath)}
                      >
                        {submitting ? '添加中…' : '添加远程项目'}
                      </button>
                    </div>
                  </footer>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
