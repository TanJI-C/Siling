/**
 * Native Git Worktree Create & Two-Layer Safety Delete Modals for Unified Agent Workspace.
 *
 * - CreateWorktreeModal: task name -> branch slug, base ref picker, `--no-track` vs existing branch,
 *   detected `.worktreeinclude` & `uaw.yaml`/`orca.yaml` sharedDirectories preview, status/comment,
 *   and optional 1-click Agent session launch inside the new worktree.
 * - DeleteWorktreeModal: live two-layer preflight (`dirtyFiles` + `atRiskIgnoredFiles` + `unpushedCount`),
 *   protected branch guards, archive-sessions option, and explicit force-delete confirmation.
 */

import React, { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { uawRpc } from './uaw-api.mjs'
import {
  AlertCircleIcon,
  CheckIcon,
  CloseIcon,
  FolderIcon,
  GitBranchIcon,
  LayersIcon,
  RuntimeMark,
  ShieldIcon,
  SparklesIcon,
  TrashIcon,
} from './uaw-icons.jsx'

export const WORKTREE_STATUS_META = {
  todo: { id: 'todo', label: '待开始', tone: 'muted' },
  'in-progress': { id: 'in-progress', label: '进行中', tone: 'info' },
  'in-review': { id: 'in-review', label: '待审阅', tone: 'warn' },
  completed: { id: 'completed', label: '已完成', tone: 'ok' },
}

export const WORKTREE_STATUS_ORDER = ['todo', 'in-progress', 'in-review', 'completed']

function quickSlug(raw = '') {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^(?:feat|fix|chore|docs|refactor|exp)\//, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
  return s.slice(0, 44)
}

function formatBytes(bytes = 0) {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function CreateWorktreeModal({
  open,
  repoPath = '',
  providers = [],
  defaultProviderId = 'codex',
  parentWorktreePath = '',
  onClose,
  onCreated,
}) {
  const [repoInfo, setRepoInfo] = useState(null)
  const [loadingInfo, setLoadingInfo] = useState(false)
  const [infoError, setInfoError] = useState('')

  const [mode, setMode] = useState('new') // 'new' | 'existing'
  const [name, setName] = useState('')
  const [branch, setBranch] = useState('')
  const [branchTouched, setBranchTouched] = useState(false)
  const [baseRef, setBaseRef] = useState('')
  const [existingBranch, setExistingBranch] = useState('')
  const [status, setStatus] = useState('in-progress')
  const [comment, setComment] = useState('')
  const [runSetup, setRunSetup] = useState(false)

  const [autoCreateSession, setAutoCreateSession] = useState(true)
  const [providerId, setProviderId] = useState(defaultProviderId || 'codex')
  const [initialPrompt, setInitialPrompt] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const runnableProviders = useMemo(
    () => providers.filter((p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web'),
    [providers],
  )

  useEffect(() => {
    if (!open || !repoPath) return
    let alive = true
    setLoadingInfo(true)
    setInfoError('')
    setError('')
    setMode('new')
    setName('')
    setBranch('')
    setBranchTouched(false)
    setComment('')
    setStatus('in-progress')
    setInitialPrompt('')
    setAutoCreateSession(true)
    setProviderId(defaultProviderId || runnableProviders[0]?.id || 'codex')

    uawRpc('git.worktrees.list', { cwd: repoPath })
      .then((res) => {
        if (!alive) return
        setRepoInfo(res)
        setBaseRef(res.defaultBase || 'main')
        const checkedOutBranches = new Set((res.worktrees || []).map((w) => w.branch).filter(Boolean))
        const available = (res.localBranches || []).find((b) => !checkedOutBranches.has(b.name))
        setExistingBranch(available?.name || '')
        setRunSetup(Boolean(res.setup?.hasSetupScript))
      })
      .catch((err) => {
        if (!alive) return
        setRepoInfo(null)
        setInfoError(err?.message || '无法读取仓库 Worktree 信息')
      })
      .finally(() => {
        if (alive) setLoadingInfo(false)
      })
    return () => {
      alive = false
    }
  }, [open, repoPath, defaultProviderId])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape' && !submitting) onClose?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, submitting, onClose])

  if (!open) return null

  const checkedOutBranches = new Set((repoInfo?.worktrees || []).map((w) => w.branch).filter(Boolean))
  const availableExistingBranches = (repoInfo?.localBranches || []).filter((b) => !checkedOutBranches.has(b.name))

  const derivedSlug = quickSlug(name || branch || 'task')
  const effectiveBranch =
    mode === 'existing'
      ? existingBranch
      : branch.trim() || (derivedSlug ? `feat/${derivedSlug}` : '')
  const previewPath = repoInfo?.repoRoot
    ? `${repoInfo.repoRoot}/.worktrees/${quickSlug(name || effectiveBranch) || '<name>'}`
    : `.worktrees/${derivedSlug || '<name>'}`

  const handleNameChange = (val) => {
    setName(val)
    if (!branchTouched) {
      const slug = quickSlug(val)
      setBranch(slug ? `feat/${slug}` : '')
    }
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!effectiveBranch) {
      setError(mode === 'existing' ? '请选择一个未检出的本地分支' : '请输入工作树名称或分支名')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const res = await uawRpc('git.worktrees.create', {
        repoPath: repoInfo?.repoRoot || repoPath,
        name: name.trim() || effectiveBranch,
        branch: effectiveBranch,
        baseRef: mode === 'new' ? baseRef : '',
        checkoutExistingBranch: mode === 'existing',
        displayName: name.trim() || effectiveBranch,
        status,
        comment: comment.trim(),
        parentWorktreePath,
        runSetup,
        autoCreateSession,
        providerId,
        initialPrompt: initialPrompt.trim(),
      })
      onCreated?.(res)
      onClose?.()
    } catch (err) {
      setError(err?.message || '创建 Worktree 失败')
    } finally {
      setSubmitting(false)
    }
  }

  const hasEnvCarry =
    (repoInfo?.setup?.includePaths?.length || 0) > 0 ||
    (repoInfo?.setup?.sharedDirectories?.length || 0) > 0 ||
    Boolean(repoInfo?.setup?.hasSetupScript)

  return createPortal(
    <div className="uaw-modal-backdrop" onClick={() => !submitting && onClose?.()}>
      <div
        className="uaw-modal uaw-wt-modal"
        role="dialog"
        aria-modal="true"
        aria-label="新建 Git Worktree"
        data-uaw-create-worktree-modal=""
        onClick={(e) => e.stopPropagation()}
      >
        <header className="uaw-modal-head">
          <div className="uaw-modal-title-row">
            <span className="uaw-modal-icon-chip is-accent">
              <GitBranchIcon size={16} />
            </span>
            <div>
              <h3>新建并行 Worktree</h3>
              <p className="uaw-muted">
                为独立任务分配隔离目录与分支，默认 <code>--no-track</code> 保护上游并记录基准血缘。
              </p>
            </div>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose} disabled={submitting}>
            <CloseIcon size={15} />
          </button>
        </header>

        <form className="uaw-modal-body" onSubmit={handleSubmit}>
          {loadingInfo ? (
            <div className="uaw-wt-loading-row">
              <span className="uaw-spin-sm" />
              <span>正在读取仓库分支与环境配置…</span>
            </div>
          ) : infoError ? (
            <div className="uaw-notice is-error">{infoError}</div>
          ) : (
            <>
              {/* Repo & Mode Strip */}
              <div className="uaw-wt-repo-strip">
                <span className="uaw-wt-repo-pill">
                  <FolderIcon size={13} />
                  <strong>{repoInfo?.repoName || repoPath}</strong>
                </span>
                <div className="uaw-seg-control" role="tablist" aria-label="分支模式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mode === 'new'}
                    className={'uaw-seg-btn' + (mode === 'new' ? ' is-active' : '')}
                    onClick={() => setMode('new')}
                  >
                    基于基准新建分支
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mode === 'existing'}
                    className={'uaw-seg-btn' + (mode === 'existing' ? ' is-active' : '')}
                    onClick={() => setMode('existing')}
                    disabled={availableExistingBranches.length === 0}
                  >
                    检出已有分支 ({availableExistingBranches.length})
                  </button>
                </div>
              </div>

              {mode === 'new' ? (
                <div className="uaw-form-grid-2">
                  <label className="uaw-field">
                    <span>任务名称</span>
                    <input
                      className="uaw-input"
                      autoFocus
                      placeholder="例如：diff-review-loop 或 修复录音卡顿"
                      value={name}
                      onChange={(e) => handleNameChange(e.target.value)}
                    />
                  </label>
                  <label className="uaw-field">
                    <span>新建分支名</span>
                    <input
                      className="uaw-input uaw-mono"
                      placeholder="feat/my-task"
                      value={branch}
                      onChange={(e) => {
                        setBranchTouched(true)
                        setBranch(e.target.value)
                      }}
                    />
                  </label>
                  <label className="uaw-field">
                    <span>基准引用（Start from）</span>
                    <select className="uaw-input" value={baseRef} onChange={(e) => setBaseRef(e.target.value)}>
                      {(repoInfo?.localBranches || []).map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.name} {b.current ? '(当前)' : ''} · {b.sha}
                        </option>
                      ))}
                      {(repoInfo?.remoteBranches || []).slice(0, 20).map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.name} · {b.sha}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="uaw-field">
                    <span>初始状态</span>
                    <select className="uaw-input" value={status} onChange={(e) => setStatus(e.target.value)}>
                      {WORKTREE_STATUS_ORDER.map((st) => (
                        <option key={st} value={st}>
                          {WORKTREE_STATUS_META[st].label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : (
                <div className="uaw-form-grid-2">
                  <label className="uaw-field">
                    <span>选择未检出的本地分支</span>
                    <select
                      className="uaw-input"
                      value={existingBranch}
                      onChange={(e) => setExistingBranch(e.target.value)}
                    >
                      {availableExistingBranches.map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.name} · {b.sha}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="uaw-field">
                    <span>展示标签（可选）</span>
                    <input
                      className="uaw-input"
                      placeholder={existingBranch || '自定义展示名'}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                </div>
              )}

              <div className="uaw-wt-path-preview" title={previewPath}>
                <span className="uaw-wt-path-label">落盘目录</span>
                <code>{previewPath}</code>
              </div>

              <label className="uaw-field">
                <span>Checkpoint 备注（可选，一句话标明目标）</span>
                <input
                  className="uaw-input"
                  placeholder="例如：复现权限弹窗竞态并补齐单元测试"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
              </label>

              {/* Environment carry-over preview */}
              {hasEnvCarry && (
                <div className="uaw-wt-env-card">
                  <div className="uaw-wt-env-head">
                    <LayersIcon size={13} />
                    <span>检测到仓库环境复用规则</span>
                    {repoInfo?.setup?.sourceFile && <code>{repoInfo.setup.sourceFile}</code>}
                  </div>
                  <div className="uaw-wt-env-pills">
                    {(repoInfo?.setup?.includePaths || []).map((p) => (
                      <span key={`inc:${p}`} className="uaw-env-pill is-copy" title="从 .worktreeinclude 复制">
                        复制 {p}
                      </span>
                    ))}
                    {(repoInfo?.setup?.sharedDirectories || []).map((p) => (
                      <span key={`sym:${p}`} className="uaw-env-pill is-link" title="从 sharedDirectories 软链">
                        软链 {p}
                      </span>
                    ))}
                  </div>
                  {repoInfo?.setup?.hasSetupScript && (
                    <label className="uaw-check-row">
                      <input
                        type="checkbox"
                        checked={runSetup}
                        onChange={(e) => setRunSetup(e.target.checked)}
                      />
                      <span>创建后自动执行 <code>scripts.setup</code> 初始化脚本</span>
                    </label>
                  )}
                </div>
              )}

              {/* Optional auto-launch Agent session */}
              <div className="uaw-wt-launch-card">
                <label className="uaw-check-row is-strong">
                  <input
                    type="checkbox"
                    checked={autoCreateSession}
                    onChange={(e) => setAutoCreateSession(e.target.checked)}
                  />
                  <SparklesIcon size={14} />
                  <span>创建完成后立即在此 Worktree 启动 Agent 会话</span>
                </label>

                {autoCreateSession && (
                  <div className="uaw-wt-launch-body">
                    <div className="uaw-provider-pills">
                      {runnableProviders.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className={'uaw-provider-pill' + (providerId === p.id ? ' is-selected' : '')}
                          onClick={() => setProviderId(p.id)}
                        >
                          <RuntimeMark providerId={p.id} size={14} />
                          <span>{p.name}</span>
                          {providerId === p.id && <CheckIcon size={12} />}
                        </button>
                      ))}
                    </div>
                    <textarea
                      className="uaw-input uaw-textarea"
                      rows={2}
                      placeholder="可选：输入首轮任务指令（留空则仅打开空会话）…"
                      value={initialPrompt}
                      onChange={(e) => setInitialPrompt(e.target.value)}
                    />
                  </div>
                )}
              </div>
            </>
          )}

          {error && <div className="uaw-notice is-error">{error}</div>}

          <footer className="uaw-modal-foot">
            <button type="button" className="uaw-btn" onClick={onClose} disabled={submitting}>
              取消
            </button>
            <button
              type="submit"
              className="uaw-btn uaw-btn-primary"
              disabled={submitting || loadingInfo || Boolean(infoError)}
            >
              {submitting ? '正在创建 Worktree…' : autoCreateSession ? '创建并启动会话' : '创建 Worktree'}
            </button>
          </footer>
        </form>
      </div>
    </div>,
    document.body,
  )
}

export function DeleteWorktreeModal({ open, repoPath = '', worktree = null, onClose, onDeleted }) {
  const [preflight, setPreflight] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [deleteBranch, setDeleteBranch] = useState(false)
  const [archiveSessions, setArchiveSessions] = useState(true)
  const [force, setForce] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open || !worktree?.path) return
    let alive = true
    setLoading(true)
    setError('')
    setPreflight(null)
    setForce(false)
    setArchiveSessions(true)

    uawRpc('git.worktrees.preflight', {
      repoPath: repoPath || worktree.repoRoot || worktree.path,
      worktreePath: worktree.path,
    })
      .then((res) => {
        if (!alive) return
        setPreflight(res)
        setDeleteBranch(Boolean(res.canDeleteBranch && res.unpushedCount === 0))
      })
      .catch((err) => {
        if (!alive) return
        setError(err?.message || '预检 Worktree 失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, repoPath, worktree?.path])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape' && !submitting) onClose?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, submitting, onClose])

  if (!open || !worktree) return null

  const handleConfirm = async () => {
    setSubmitting(true)
    setError('')
    try {
      const res = await uawRpc('git.worktrees.remove', {
        repoPath: preflight?.repoRoot || repoPath || worktree.path,
        worktreePath: worktree.path,
        deleteBranch,
        force,
        archiveSessions,
      })
      onDeleted?.(res)
      onClose?.()
    } catch (err) {
      setError(err?.message || '删除 Worktree 失败')
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(
    <div className="uaw-modal-backdrop" onClick={() => !submitting && onClose?.()}>
      <div
        className="uaw-modal uaw-wt-modal"
        role="dialog"
        aria-modal="true"
        aria-label="安全删除 Git Worktree"
        data-uaw-delete-worktree-modal=""
        onClick={(e) => e.stopPropagation()}
      >
        <header className="uaw-modal-head">
          <div className="uaw-modal-title-row">
            <span className="uaw-modal-icon-chip is-danger">
              <TrashIcon size={16} />
            </span>
            <div>
              <h3>安全删除 Worktree</h3>
              <p className="uaw-muted">
                删除前自动执行两层体检：Git 脏改动检查 + 独有 ignored 本地文件风险扫描。
              </p>
            </div>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose} disabled={submitting}>
            <CloseIcon size={15} />
          </button>
        </header>

        <div className="uaw-modal-body">
          <div className="uaw-wt-target-box">
            <div className="uaw-wt-target-head">
              <GitBranchIcon size={14} />
              <strong>{worktree.branch || worktree.displayName || 'Worktree'}</strong>
              {preflight?.unpushedCount > 0 && (
                <span className="uaw-pill is-warn">{preflight.unpushedCount} 个待合并提交</span>
              )}
            </div>
            <code>{worktree.path}</code>
          </div>

          {loading ? (
            <div className="uaw-wt-loading-row">
              <span className="uaw-spin-sm" />
              <span>正在执行两层安全预检…</span>
            </div>
          ) : preflight ? (
            !preflight.canRemove ? (
              <div className="uaw-notice is-error">{preflight.blockedReason}</div>
            ) : (
              <>
                {/* Layer 1: Dirty status */}
                <div className={'uaw-preflight-card' + (preflight.dirtyCount > 0 ? ' is-warn' : ' is-ok')}>
                  <div className="uaw-preflight-head">
                    {preflight.dirtyCount > 0 ? <AlertCircleIcon size={14} /> : <ShieldIcon size={14} />}
                    <strong>
                      {preflight.dirtyCount > 0
                        ? `工作区存在 ${preflight.dirtyCount} 个未提交改动`
                        : 'Git 工作区干净（无未提交改动）'}
                    </strong>
                  </div>
                  {preflight.dirtyFiles?.length > 0 && (
                    <ul className="uaw-preflight-list">
                      {preflight.dirtyFiles.slice(0, 8).map((f) => (
                        <li key={f.path}>
                          <code>{f.status}</code>
                          <span>{f.path}</span>
                        </li>
                      ))}
                      {preflight.dirtyFiles.length > 8 && (
                        <li className="uaw-muted">…其余 {preflight.dirtyFiles.length - 8} 个文件</li>
                      )}
                    </ul>
                  )}
                </div>

                {/* Layer 2: At-risk gitignored local files */}
                <div
                  className={
                    'uaw-preflight-card' + (preflight.atRiskIgnoredFiles?.length > 0 ? ' is-warn' : ' is-ok')
                  }
                >
                  <div className="uaw-preflight-head">
                    {preflight.atRiskIgnoredFiles?.length > 0 ? (
                      <AlertCircleIcon size={14} />
                    ) : (
                      <CheckIcon size={14} />
                    )}
                    <strong>
                      {preflight.atRiskIgnoredFiles?.length > 0
                        ? `检测到 ${preflight.atRiskIgnoredFiles.length} 个主仓库无副本的本地忽略文件`
                        : '未发现会丢失的独有本地忽略文件'}
                    </strong>
                  </div>
                  {preflight.atRiskIgnoredFiles?.length > 0 && (
                    <ul className="uaw-preflight-list">
                      {preflight.atRiskIgnoredFiles.slice(0, 6).map((f) => (
                        <li key={f.path}>
                          <span>{f.path}</span>
                          <small className="uaw-muted">
                            {f.reason}
                            {f.size ? ` · ${formatBytes(f.size)}` : ''}
                          </small>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="uaw-preflight-checks">
                  <label className="uaw-check-row">
                    <input
                      type="checkbox"
                      checked={deleteBranch}
                      disabled={!preflight.canDeleteBranch}
                      onChange={(e) => setDeleteBranch(e.target.checked)}
                    />
                    <span>
                      同时删除本地分支 <code>{preflight.branch || '无'}</code>
                      {preflight.preserveBranchReason && (
                        <small className="uaw-muted">（{preflight.preserveBranchReason}）</small>
                      )}
                    </span>
                  </label>

                  <label className="uaw-check-row">
                    <input
                      type="checkbox"
                      checked={archiveSessions}
                      onChange={(e) => setArchiveSessions(e.target.checked)}
                    />
                    <span>同时归档此 Worktree 下的会话记录</span>
                  </label>

                  {preflight.requiresForce && (
                    <label className="uaw-check-row is-danger-text">
                      <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                      <span>我已确认上述未提交改动无需保留，强制删除此 Worktree</span>
                    </label>
                  )}
                </div>
              </>
            )
          ) : null}

          {error && <div className="uaw-notice is-error">{error}</div>}

          <footer className="uaw-modal-foot">
            <button type="button" className="uaw-btn" onClick={onClose} disabled={submitting}>
              取消
            </button>
            <button
              type="button"
              className="uaw-btn uaw-btn-danger"
              disabled={
                submitting ||
                loading ||
                !preflight?.canRemove ||
                (preflight.requiresForce && !force)
              }
              onClick={handleConfirm}
            >
              {submitting ? '正在删除…' : '确认删除 Worktree'}
            </button>
          </footer>
        </div>
      </div>
    </div>,
    document.body,
  )
}
