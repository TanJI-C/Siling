/**
 * Dedicated Settings Modal for Unified Agent Workspace.
 *
 * Houses all Runtime Status, Real Quotas, Display/Verbosity Preferences,
 * Hidden Workspace Restoration, Native Sync Contract, Capability Discovery,
 * and Live Connection Diagnostics — keeping the Right Inspector purely
 * code-focused (Git & Files).
 */

import React, { useEffect, useMemo, useState } from 'react'
import { formatResetCountdown, formatTokens, shortCwd } from './uaw-api.mjs'
import {
  CheckIcon,
  CloseIcon,
  CpuIcon,
  FolderIcon,
  LayersIcon,
  RefreshIcon,
  RestoreIcon,
  ServerIcon,
  SlidersIcon,
  TerminalIcon,
  RuntimeMark,
} from './uaw-icons.jsx'
import { DETAIL_MODES } from './uaw-timeline-groups.mjs'

const SYNC_MODE_LABELS = {
  read_only: { text: '原生只读', cls: 'is-ro' },
  live_read: { text: '实时推送', cls: 'is-live' },
  bidirectional: { text: '双向同步', cls: 'is-rw' },
  overlay: { text: '工作台叠加', cls: 'is-overlay' },
}

const CAPABILITY_LABELS = [
  ['sessionList', '原生历史会话发现'],
  ['sessionResume', '原生会话恢复'],
  ['sessionFork', '原生会话 Fork'],
  ['sessionRename', '会话重命名'],
  ['sessionArchive', '会话归档'],
  ['streaming', '流式输出'],
  ['interrupt', '任务中断 (Stop)'],
  ['steerWhileRunning', '运行中引导 (Steer)'],
  ['interactiveApproval', '交互权限审批'],
  ['userInputRequests', '结构化问答 (Ask User)'],
  ['reasoningStream', '实时思考流'],
  ['diffView', '结构化文件 Diff'],
  ['planView', '结构化执行计划'],
  ['imageAttachments', '图片附件上传'],
  ['slashCommands', '原生 Slash 命令'],
  ['quotaTracking', '实时订阅配额'],
  ['remoteSsh', '远程 SSH CLI'],
  ['remoteWs', '远程 WebSocket'],
]

const NAV_TABS = [
  {
    id: 'runtimes',
    label: '运行时与额度',
    subtitle: '管理本地与远程 Agent 运行时、账号状态及订阅配额',
    Icon: CpuIcon,
  },
  {
    id: 'display',
    label: '展示与偏好',
    subtitle: '控制工具步骤折叠粒度与已隐藏的工作区列表',
    Icon: SlidersIcon,
  },
  {
    id: 'capabilities',
    label: '同步与能力',
    subtitle: '查看原生状态同步契约（真相源）与各运行时支持能力',
    Icon: LayersIcon,
  },
  {
    id: 'diag',
    label: '连接与诊断',
    subtitle: '检查 SSE 事件流、已解析 CLI 进程与协议日志',
    Icon: TerminalIcon,
  },
]

function folderBaseName(p = '') {
  const parts = String(p || '').replace(/\/+$/, '').split('/').filter(Boolean)
  return parts[parts.length - 1] || p || '工作区'
}

function runtimeStateText(state) {
  if (state === 'ready') return '已就绪'
  if (state === 'auth_required') return '需要认证'
  if (state === 'connecting') return '连接中'
  return '不可用'
}

function sseStateText(sseStatus) {
  if (sseStatus === 'connected') return '已连接'
  if (sseStatus === 'reconnecting') return '重连中'
  if (sseStatus === 'connecting') return '连接中'
  return sseStatus || '未知'
}

export function UawSettingsModal({
  open,
  initialTab = 'runtimes',
  providers = [],
  targets = [],
  session = null,
  diagnostics = null,
  sseStatus = 'connected',
  detailMode = 'standard',
  hiddenWorkspaces = [],
  onDetailModeChange,
  onRefreshStatus,
  onRefreshQuota,
  onLoadDiagnostics,
  onOpenTargets,
  onRestoreWorkspace,
  onClose,
}) {
  const validInitialTab = NAV_TABS.some((t) => t.id === initialTab) ? initialTab : 'runtimes'
  const [activeTab, setActiveTab] = useState(validInitialTab)
  const [capProviderId, setCapProviderId] = useState('')
  const [busyStatusById, setBusyStatusById] = useState({})
  const [busyQuotaById, setBusyQuotaById] = useState({})
  const [diagLoading, setDiagLoading] = useState(false)
  const [restoringPath, setRestoringPath] = useState('')

  useEffect(() => {
    if (open) {
      setActiveTab(NAV_TABS.some((t) => t.id === initialTab) ? initialTab : 'runtimes')
    }
  }, [open, initialTab])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  useEffect(() => {
    if (!open || activeTab !== 'diag') return
    let alive = true
    setDiagLoading(true)
    Promise.resolve(onLoadDiagnostics?.())
      .catch(() => {})
      .finally(() => {
        if (alive) setDiagLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, activeTab, onLoadDiagnostics])

  const effectiveCapProvider = useMemo(() => {
    if (!providers.length) return null
    if (capProviderId && providers.some((p) => p.id === capProviderId)) {
      return providers.find((p) => p.id === capProviderId)
    }
    if (session?.providerId && providers.some((p) => p.id === session.providerId)) {
      return providers.find((p) => p.id === session.providerId)
    }
    return providers[0]
  }, [providers, capProviderId, session?.providerId])

  const readyCount = useMemo(
    () => providers.filter((p) => p?.status?.state === 'ready').length,
    [providers],
  )

  const normalizedHiddenWorkspaces = useMemo(() => {
    return (Array.isArray(hiddenWorkspaces) ? hiddenWorkspaces : [])
      .map((item) => (typeof item === 'string' ? { path: item } : item))
      .filter((item) => item && item.path)
  }, [hiddenWorkspaces])

  if (!open) return null

  const activeNavMeta = NAV_TABS.find((t) => t.id === activeTab) || NAV_TABS[0]

  const triggerRefreshStatus = async (pid) => {
    setBusyStatusById((prev) => ({ ...prev, [pid]: true }))
    try {
      await onRefreshStatus?.(pid)
    } catch {
      // Errors are surfaced via provider status
    } finally {
      setBusyStatusById((prev) => ({ ...prev, [pid]: false }))
    }
  }

  const triggerRefreshQuota = async (pid) => {
    setBusyQuotaById((prev) => ({ ...prev, [pid]: true }))
    try {
      await onRefreshQuota?.(pid)
    } catch {
      // Ignore transient refresh failures
    } finally {
      setBusyQuotaById((prev) => ({ ...prev, [pid]: false }))
    }
  }

  const triggerReloadDiagnostics = async () => {
    setDiagLoading(true)
    try {
      await onLoadDiagnostics?.()
    } catch {
      // ignore
    } finally {
      setDiagLoading(false)
    }
  }

  const triggerRestoreWorkspace = async (wsPath) => {
    setRestoringPath(wsPath)
    try {
      await onRestoreWorkspace?.(wsPath)
    } finally {
      setRestoringPath('')
    }
  }

  const syncRows =
    effectiveCapProvider?.syncContract ||
    (session?.providerId === effectiveCapProvider?.id ? session?.config?.syncContract : null) ||
    []
  const capObj = effectiveCapProvider?.capabilities || {}
  const supportedCapCount = CAPABILITY_LABELS.filter(([key]) => Boolean(capObj[key])).length

  return (
    <div className="uaw-modal-backdrop uaw-settings-backdrop" onClick={onClose}>
      <div
        className="uaw-modal uaw-settings-modal"
        data-uaw-settings-modal
        role="dialog"
        aria-modal="true"
        aria-label="工作台设置"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Left Navigation Column */}
        <aside className="uaw-settings-nav" aria-label="设置分类">
          <div className="uaw-settings-nav-head">
            <h3 className="uaw-settings-nav-title">工作台设置</h3>
            <span className="uaw-settings-nav-sub">Agent Workspace</span>
          </div>

          <nav className="uaw-settings-nav-list" role="tablist" aria-orientation="vertical">
            {NAV_TABS.map(({ id, label, Icon }) => {
              const isActive = activeTab === id
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-uaw-settings-tab={id}
                  className={'uaw-settings-nav-item' + (isActive ? ' is-active' : '')}
                  onClick={() => setActiveTab(id)}
                >
                  <Icon size={15} className="uaw-settings-nav-ic" />
                  <span className="uaw-settings-nav-label">{label}</span>
                  {id === 'runtimes' && providers.length > 0 && (
                    <span className="uaw-settings-nav-badge">
                      {readyCount}/{providers.length}
                    </span>
                  )}
                  {id === 'display' && normalizedHiddenWorkspaces.length > 0 && (
                    <span className="uaw-settings-nav-badge">{normalizedHiddenWorkspaces.length}</span>
                  )}
                  {id === 'diag' && sseStatus !== 'connected' && (
                    <span className="uaw-dot is-auth_required" aria-hidden="true" />
                  )}
                </button>
              )
            })}
          </nav>

          <div className="uaw-settings-nav-foot">
            <div className="uaw-settings-sse-chip">
              <span
                className={'uaw-dot ' + (sseStatus === 'connected' ? 'is-ready' : 'is-auth_required')}
                aria-hidden="true"
              />
              <span>实时通道 · {sseStateText(sseStatus)}</span>
            </div>
          </div>
        </aside>

        {/* Right Content Pane */}
        <div className="uaw-settings-content">
          <header className="uaw-settings-pane-head">
            <div className="uaw-settings-pane-heading">
              <h4>{activeNavMeta.label}</h4>
              <p>{activeNavMeta.subtitle}</p>
            </div>
            <button
              type="button"
              className="uaw-ghost-icon uaw-settings-close"
              aria-label="关闭设置"
              title="关闭 (Esc)"
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </header>

          <div className="uaw-settings-pane-body">
            {/* TAB 1: Runtimes & Quotas */}
            {activeTab === 'runtimes' && (
              <div className="uaw-settings-stack">
                {providers.length === 0 ? (
                  <div className="uaw-settings-empty">暂未检测到已注册的 Agent 运行时。</div>
                ) : (
                  providers.map((p) => {
                    const status = p.status || {}
                    const quota = p.quota || null
                    const caps = p.capabilities || {}
                    const isSessionProvider = session?.providerId === p.id
                    const statusBusy = Boolean(busyStatusById[p.id])
                    const quotaBusy = Boolean(busyQuotaById[p.id])

                    return (
                      <section
                        key={p.id}
                        className={'uaw-settings-card' + (isSessionProvider ? ' is-current-rt' : '')}
                      >
                        <div className="uaw-settings-rt-head">
                          <div className="uaw-settings-rt-id">
                            <span className="uaw-settings-rt-mark">
                              <RuntimeMark providerId={p.id} size={17} />
                            </span>
                            <div className="uaw-settings-rt-copy">
                              <div className="uaw-settings-rt-title-row">
                                <strong>{p.name}</strong>
                                {isSessionProvider && <span className="uaw-settings-pill is-accent">当前会话</span>}
                                {status.account?.planType && (
                                  <span className="uaw-settings-pill">{status.account.planType}</span>
                                )}
                              </div>
                              <div className="uaw-settings-rt-meta">
                                <span className={'uaw-settings-status is-' + (status.state || 'unavailable')}>
                                  <span className={'uaw-dot is-' + (status.state || 'unavailable')} />
                                  {runtimeStateText(status.state)}
                                </span>
                                {status.version && <code>{status.version}</code>}
                                {p.protocol && <span className="uaw-settings-proto">{p.protocol}</span>}
                                {status.account?.email && (
                                  <span className="uaw-settings-email" title={status.account.email}>
                                    {status.account.email}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="uaw-settings-rt-acts">
                            <button
                              type="button"
                              className="uaw-mini-btn"
                              disabled={statusBusy}
                              onClick={() => void triggerRefreshStatus(p.id)}
                            >
                              <RefreshIcon size={12} className={statusBusy ? 'uaw-spin-svg' : ''} />
                              <span>{statusBusy ? '刷新中' : '刷新状态'}</span>
                            </button>
                          </div>
                        </div>

                        {isSessionProvider && session?.usage?.totalTokens > 0 && (
                          <div className="uaw-settings-usage-strip">
                            <span>当前会话上下文用量</span>
                            <strong>
                              {formatTokens(session.usage.totalTokens)}
                              {session.usage.contextWindow ? ` / ${formatTokens(session.usage.contextWindow)}` : ' tokens'}
                            </strong>
                          </div>
                        )}

                        {status.error && <div className="uaw-notice is-error">{status.error}</div>}

                        {/* Quota Subsection */}
                        <div className="uaw-settings-quota-box">
                          <div className="uaw-settings-quota-head">
                            <span>原生订阅额度与重置周期</span>
                            {caps.quotaTracking && (
                              <button
                                type="button"
                                className="uaw-mini-btn"
                                disabled={quotaBusy}
                                onClick={() => void triggerRefreshQuota(p.id)}
                              >
                                <RefreshIcon size={12} className={quotaBusy ? 'uaw-spin-svg' : ''} />
                                <span>{quotaBusy ? '同步中' : '同步额度'}</span>
                              </button>
                            )}
                          </div>

                          {!caps.quotaTracking ? (
                            <p className="uaw-settings-hint">该运行时未暴露配额查询接口。</p>
                          ) : !quota?.buckets?.length ? (
                            <p className="uaw-settings-hint">暂无额度数据，点击「同步额度」从原生运行时拉取。</p>
                          ) : (
                            <div className="uaw-quota-list">
                              {quota.buckets.map((b) => {
                                const pct = typeof b.remainingPercent === 'number' ? b.remainingPercent : null
                                const fillTone =
                                  pct != null && pct <= 10 ? ' is-critical' : pct != null && pct <= 25 ? ' is-low' : ''
                                return (
                                  <div key={b.id} className="uaw-quota-row">
                                    <div className="uaw-quota-meta">
                                      <strong>{b.group ? `${b.group} · ${b.name}` : b.name}</strong>
                                      <span className="uaw-tabular">{pct != null ? `剩余 ${pct}%` : '—'}</span>
                                    </div>
                                    <div className="uaw-quota-bar">
                                      <div
                                        className={'uaw-quota-fill' + fillTone}
                                        style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }}
                                      />
                                    </div>
                                    <div className="uaw-quota-sub">
                                      <span>{b.resetsAt ? formatResetCountdown(b.resetsAt) : b.description || ''}</span>
                                      {b.resetsAt && (
                                        <small className="uaw-tabular">
                                          {b.resetsAt.slice(0, 16).replace('T', ' ')} UTC
                                        </small>
                                      )}
                                    </div>
                                  </div>
                                )
                              })}
                              {quota.source && <div className="uaw-source-note">数据源：{quota.source}</div>}
                            </div>
                          )}
                        </div>
                      </section>
                    )
                  })
                )}

                {/* Remote Targets Shortcut Card */}
                <section className="uaw-settings-card uaw-settings-targets-card">
                  <div className="uaw-settings-card-head">
                    <div className="uaw-settings-card-title-group">
                      <ServerIcon size={15} className="uaw-settings-sec-ic" />
                      <div>
                        <strong>远程执行主机 ({targets.length})</strong>
                        <p>通过 OpenSSH 隧道或 Codex WebSocket 连接远端开发机运行 Agent CLI。</p>
                      </div>
                    </div>
                    {onOpenTargets && (
                      <button
                        type="button"
                        className="uaw-btn uaw-btn-secondary uaw-settings-sm-btn"
                        onClick={() => {
                          onClose?.()
                          onOpenTargets()
                        }}
                      >
                        管理主机
                      </button>
                    )}
                  </div>
                  {targets.length > 0 && (
                    <div className="uaw-settings-target-chips">
                      {targets.map((t) => (
                        <span key={t.id} className="uaw-settings-target-chip">
                          <span className="uaw-dot is-ready" />
                          <strong>{t.name}</strong>
                          <small>{t.kind === 'local' ? '本机' : t.kind}</small>
                        </span>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* TAB 2: Display & Preferences */}
            {activeTab === 'display' && (
              <div className="uaw-settings-stack">
                <section className="uaw-settings-card">
                  <div className="uaw-settings-sec-header">
                    <strong>工作细节展示</strong>
                    <p>设置对话时间线中思考过程、终端命令与工具调用的默认折叠详略程度。</p>
                  </div>
                  <div className="uaw-settings-radio-grid" role="radiogroup" aria-label="工作细节展示">
                    {DETAIL_MODES.map((m) => {
                      const active = detailMode === m.id
                      return (
                        <button
                          key={m.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-uaw-detail-mode={m.id}
                          className={'uaw-settings-radio-card' + (active ? ' is-active' : '')}
                          onClick={() => onDetailModeChange?.(m.id)}
                        >
                          <div className="uaw-settings-radio-top">
                            <span className={'uaw-settings-radio-dot' + (active ? ' is-checked' : '')}>
                              {active && <CheckIcon size={10} strokeWidth={2.6} />}
                            </span>
                            <strong>{m.name}</strong>
                            {m.id === 'standard' && <span className="uaw-settings-pill">推荐</span>}
                          </div>
                          <p>{m.description}</p>
                        </button>
                      )
                    })}
                  </div>
                </section>

                <section className="uaw-settings-card">
                  <div className="uaw-settings-sec-header">
                    <div className="uaw-settings-sec-row">
                      <strong>已隐藏 / 归档的工作区</strong>
                      <span className="uaw-settings-pill">{normalizedHiddenWorkspaces.length}</span>
                    </div>
                    <p>在左侧工作区栏中移除或隐藏的目录会保留在此，随时可一键恢复显示。</p>
                  </div>

                  {normalizedHiddenWorkspaces.length === 0 ? (
                    <div className="uaw-settings-empty is-compact">
                      当前没有已隐藏的工作区。
                    </div>
                  ) : (
                    <div className="uaw-settings-ws-list">
                      {normalizedHiddenWorkspaces.map((ws) => {
                        const busy = restoringPath === ws.path
                        return (
                          <div key={ws.path} className="uaw-settings-ws-row">
                            <FolderIcon size={15} className="uaw-settings-ws-ic" />
                            <div className="uaw-settings-ws-copy">
                              <strong>{ws.name || folderBaseName(ws.path)}</strong>
                              <small title={ws.path}>{shortCwd(ws.path)}</small>
                            </div>
                            <button
                              type="button"
                              className="uaw-mini-btn uaw-wt-action"
                              disabled={busy}
                              onClick={() => void triggerRestoreWorkspace(ws.path)}
                            >
                              <RestoreIcon size={12} />
                              <span>{busy ? '恢复中…' : '恢复显示'}</span>
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* TAB 3: Sync Contract & Capability Discovery */}
            {activeTab === 'capabilities' && (
              <div className="uaw-settings-stack">
                {providers.length > 1 && (
                  <div className="uaw-settings-seg-bar" role="tablist" aria-label="选择要检查的运行时">
                    {providers.map((p) => {
                      const active = effectiveCapProvider?.id === p.id
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          className={'uaw-settings-seg-btn' + (active ? ' is-active' : '')}
                          onClick={() => setCapProviderId(p.id)}
                        >
                          <RuntimeMark providerId={p.id} size={14} />
                          <span>{p.name}</span>
                        </button>
                      )
                    })}
                  </div>
                )}

                {!effectiveCapProvider ? (
                  <div className="uaw-settings-empty">暂无可用运行时能力信息。</div>
                ) : (
                  <>
                    <section className="uaw-settings-card">
                      <div className="uaw-settings-sec-header">
                        <div className="uaw-settings-sec-row">
                          <strong>状态同步契约（真相源）</strong>
                          <span className="uaw-settings-pill">{effectiveCapProvider.name}</span>
                        </div>
                        <p>明确每类配置与状态是由原生 CLI 持有，还是由工作台以叠加层方式管理。</p>
                      </div>

                      {syncRows.length === 0 ? (
                        <p className="uaw-settings-hint">当前运行时未声明同步契约条目。</p>
                      ) : (
                        <div className="uaw-sync-list uaw-settings-sync-table">
                          {syncRows.map((row) => {
                            const badge = SYNC_MODE_LABELS[row.mode] || { text: row.mode, cls: '' }
                            return (
                              <div key={row.field} className="uaw-sync-row uaw-settings-sync-row">
                                <div className="uaw-settings-sync-copy">
                                  <strong>{row.label}</strong>
                                  <small>{row.source}</small>
                                </div>
                                <span className={'uaw-sync-badge ' + badge.cls}>{badge.text}</span>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </section>

                    <section className="uaw-settings-card">
                      <div className="uaw-settings-sec-header">
                        <div className="uaw-settings-sec-row">
                          <strong>Capability Discovery</strong>
                          <span className="uaw-settings-pill is-accent">
                            {supportedCapCount} / {CAPABILITY_LABELS.length} 项支持
                          </span>
                        </div>
                        <p>基于运行时握手自动探测的协议与交互特性矩阵。</p>
                      </div>

                      <div className="uaw-cap-grid uaw-settings-cap-grid">
                        {CAPABILITY_LABELS.map(([key, label]) => {
                          const val = capObj[key]
                          const supported = Boolean(val)
                          const detail =
                            typeof val === 'string'
                              ? val === 'native'
                                ? '原生'
                                : '叠加'
                              : supported
                                ? '支持'
                                : '不支持'
                          return (
                            <div
                              key={key}
                              className={'uaw-cap-item uaw-settings-cap-item' + (supported ? ' is-on' : ' is-off')}
                            >
                              <span className="uaw-settings-cap-left">
                                <span className={'uaw-settings-cap-dot' + (supported ? ' is-on' : '')} />
                                <span>{label}</span>
                              </span>
                              <small>{detail}</small>
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  </>
                )}
              </div>
            )}

            {/* TAB 4: Connection & Diagnostics */}
            {activeTab === 'diag' && (
              <div className="uaw-settings-stack">
                <section className="uaw-settings-card">
                  <div className="uaw-settings-card-head">
                    <strong>实时事件通道概览</strong>
                    <button
                      type="button"
                      className="uaw-mini-btn"
                      disabled={diagLoading}
                      onClick={() => void triggerReloadDiagnostics()}
                    >
                      <RefreshIcon size={12} className={diagLoading ? 'uaw-spin-svg' : ''} />
                      <span>{diagLoading ? '刷新中' : '刷新诊断'}</span>
                    </button>
                  </div>

                  <div className="uaw-settings-kpi-grid">
                    <div className="uaw-settings-kpi">
                      <span>SSE 状态</span>
                      <strong
                        className={'uaw-status-text is-' + (sseStatus === 'connected' ? 'ready' : 'auth_required')}
                      >
                        {sseStateText(sseStatus)}
                      </strong>
                    </div>
                    <div className="uaw-settings-kpi">
                      <span>事件序号</span>
                      <strong className="uaw-tabular">#{diagnostics?.seq ?? 0}</strong>
                    </div>
                    <div className="uaw-settings-kpi">
                      <span>活跃任务</span>
                      <strong className="uaw-tabular">{diagnostics?.activeRunCount ?? 0}</strong>
                    </div>
                    <div className="uaw-settings-kpi">
                      <span>待处理审批</span>
                      <strong className="uaw-tabular">{diagnostics?.pendingRequestCount ?? 0}</strong>
                    </div>
                  </div>
                </section>

                {diagnostics?.providers && Object.keys(diagnostics.providers).length > 0 && (
                  <section className="uaw-settings-card">
                    <div className="uaw-settings-sec-header">
                      <strong>已解析插件与本地进程</strong>
                    </div>
                    <div className="uaw-settings-diag-providers">
                      {Object.entries(diagnostics.providers).map(([id, info]) => {
                        const rt = info?.runtime || {}
                        const pid = rt.pid || rt.processPid || info?.pid || null
                        return (
                          <div key={id} className="uaw-settings-diag-proc">
                            <div className="uaw-settings-diag-proc-head">
                              <RuntimeMark providerId={id} size={14} />
                              <strong>{info?.meta?.name || id}</strong>
                              {info?.meta?.protocol && <span className="uaw-settings-pill">{info.meta.protocol}</span>}
                              {pid && <code className="uaw-settings-pid">PID {pid}</code>}
                            </div>
                            <div className="uaw-kv">
                              <span>二进制路径</span>
                              <code className="uaw-wrap-code">{rt.resolvedLocalBinary || '未发现'}</code>
                              <span>检测版本</span>
                              <code>{rt.localVersion || '—'}</code>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )}

                <section className="uaw-settings-card">
                  <div className="uaw-settings-sec-header">
                    <div className="uaw-settings-sec-row">
                      <strong>近期运行时与协议日志</strong>
                      <span className="uaw-settings-pill">{(diagnostics?.logs || []).length} 条</span>
                    </div>
                  </div>
                  <div className="uaw-settings-log-box">
                    {(diagnostics?.logs || []).length === 0 ? (
                      <div className="uaw-settings-empty is-compact">暂无诊断日志事件。</div>
                    ) : (
                      (diagnostics.logs || [])
                        .slice()
                        .reverse()
                        .slice(0, 40)
                        .map((entry) => (
                          <div key={entry.id} className={'uaw-settings-log-row is-' + (entry.level || 'info')}>
                            <span className="uaw-settings-log-ts">{entry.timestamp?.slice(11, 19) || '--:--:--'}</span>
                            <span className="uaw-settings-log-src">[{entry.source || 'hub'}]</span>
                            <span className="uaw-settings-log-msg">{entry.message}</span>
                          </div>
                        ))
                    )}
                  </div>
                </section>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
