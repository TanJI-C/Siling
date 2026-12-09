/**
 * Reusable Embedded UAW Chat Engine for `AgentChatWindowPlugin`.
 *
 * Reuses `UawTimeline` + `UawComposer` (`ModelEffortPicker` + `PermissionPicker`)
 * + `uaw-api.mjs` shared SSE/RPC directly so every extra workspace (`Library`,
 * `个人管家`, `邮件`) shares 100% identical runtime/model/effort/permission config
 * and automatically appends every conversation to `Agent 工作台`.
 */

import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import {
  applyLiveEventToSession,
  getCachedBootstrap,
  prefetchUawBootstrap,
  subscribeUawStream,
  uawRpc,
} from '../workspace/agents/uaw-api.mjs'
import { UawComposer } from '../workspace/agents/uaw-composer.jsx'
import { CloseIcon, ExternalLinkIcon, PlusIcon, RuntimeMark, SettingsGearIcon } from '../workspace/agents/uaw-icons.jsx'
import { UawTimeline } from '../workspace/agents/uaw-timeline.jsx'
import {
  formatWorkspaceOriginBadge,
  readSharedDetailMode,
  subscribeSharedDetailMode,
} from './contract.mjs'
import { QuickActionsBar } from './quick-actions-bar.jsx'

export const ChatSessionView = forwardRef(function ChatSessionView(
  {
    workspaceId = 'library',
    cwd = '',
    sessionKey = '',
    nativeSessionId = '',
    providerId = 'dsh',
    isExistingSession = false,
    sessionTitle = '',
    allowRuntimeSwitch = true,
    workspaceOrigin = null,
    workspaceContext = null,
    quickActions = [],
    contextStrip = null,
    excerpts = [],
    onRemoveExcerpt,
    onClearExcerpts,
    placeholder = '',
    providers = [],
    pendingRequests = [],
    onSessionResolved,
    onProviderChange,
    onBeforeSend,
    onNewSession,
    onOpenInAgentBase,
    onOpenSettings,
    onTimelineLinkClick,
    onRunningChange,
  },
  ref,
) {
  const [session, setSession] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [config, setConfig] = useState(null)
  const [configProviderId, setConfigProviderId] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedEffort, setSelectedEffort] = useState('')
  const [selectedMode, setSelectedMode] = useState('')
  const [selectedSandbox, setSelectedSandbox] = useState('')
  const [detailMode, setDetailMode] = useState(() => readSharedDetailMode())

  const inputRef = useRef(null)
  const activeKeyRef = useRef(sessionKey)
  activeKeyRef.current = sessionKey
  const sessionRef = useRef(session)
  sessionRef.current = session

  const runnableProviders = useMemo(() => {
    const filtered = (Array.isArray(providers) ? providers : []).filter(
      (p) => p && !p.capabilities?.readOnly && p.id !== 'chatgpt-web',
    )
    return filtered.length ? filtered : [{ id: 'dsh', shortName: 'DSH', name: 'DSH 内置' }]
  }, [providers])

  const effectiveProviderId = session?.providerId || providerId || runnableProviders[0]?.id || 'dsh'
  const providerMeta = useMemo(
    () =>
      providers.find((p) => p.id === effectiveProviderId) ||
      runnableProviders[0] ||
      null,
    [providers, runnableProviders, effectiveProviderId],
  )

  const [localPendingRequests, setLocalPendingRequests] = useState([])
  const sessionPendingRequests = useMemo(() => {
    const key = session?.sessionKey || sessionKey
    if (!key) return []
    const byId = new Map()
    for (const r of Array.isArray(pendingRequests) ? pendingRequests : []) {
      if (r?.sessionKey === key && r.requestId) byId.set(r.requestId, r)
    }
    for (const r of localPendingRequests) {
      if (r?.sessionKey === key && r.requestId) byId.set(r.requestId, r)
    }
    return [...byId.values()]
  }, [pendingRequests, localPendingRequests, session?.sessionKey, sessionKey])

  const hasOnlyNextTurnInput =
    sessionPendingRequests.length > 0 &&
    sessionPendingRequests.every((r) => r.nextTurnReply) &&
    session?.status !== 'running'
  const isRunning =
    session?.status === 'running' ||
    session?.status === 'waiting_approval' ||
    (session?.status === 'waiting_input' && !hasOnlyNextTurnInput) ||
    (sessionPendingRequests.length > 0 && !hasOnlyNextTurnInput)

  useEffect(() => {
    onRunningChange?.(isRunning)
  }, [isRunning, onRunningChange])

  // Sync shared timeline detailMode live across Agent Base & all workspace chat windows
  useEffect(() => subscribeSharedDetailMode(setDetailMode), [])

  const applyConfigSnapshot = useCallback((cfg, fallback = null, ownerProviderId = '') => {
    if (!cfg) return
    setConfig(cfg)
    if (ownerProviderId) setConfigProviderId(ownerProviderId)
    const cur = cfg.current || cfg
    setSelectedModel(cur.model || fallback?.model || '')
    setSelectedEffort(cur.effort || fallback?.effort || '')
    setSelectedMode(cur.mode || fallback?.mode || '')
    setSelectedSandbox(cur.sandbox || fallback?.sandbox || '')
  }, [])

  // Load session when sessionKey changes (gracefully handles uncreated lazy nativeSessionId)
  useEffect(() => {
    let alive = true
    setError('')
    if (!sessionKey) {
      setSession(null)
      setLocalPendingRequests([])
      setLoading(false)
      return undefined
    }
    if (sessionRef.current?.sessionKey && sessionRef.current.sessionKey !== sessionKey) {
      setSession(null)
      setLocalPendingRequests([])
    }
    setLoading(true)
    uawRpc('sessions.load', { sessionKey, cwd, optional: !isExistingSession })
      .then((detail) => {
        if (!alive) return
        if (!detail || detail.exists === false) {
          setSession(null)
          setLocalPendingRequests([])
          if (isExistingSession) {
            setError('无法加载所选会话，请确认对应运行时已连接')
          }
          return
        }
        setSession(detail)
        setLocalPendingRequests(Array.isArray(detail?.pendingRequests) ? detail.pendingRequests : [])
        if (detail?.config) {
          applyConfigSnapshot(detail.config, detail, detail.providerId || effectiveProviderId)
        }
      })
      .catch((err) => {
        if (!alive) return
        setSession(null)
        if (isExistingSession) {
          setError(err?.message || '加载所选会话失败')
        }
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [sessionKey, cwd, isExistingSession, applyConfigSnapshot])

  // Load provider config when session doesn't yet carry its own config or when provider changes
  const providerStatusState = providerMeta?.status?.state || ''
  useEffect(() => {
    if (!effectiveProviderId) return undefined
    let alive = true
    if (configProviderId && configProviderId !== effectiveProviderId) {
      setConfig(null)
      setSelectedModel('')
      setSelectedEffort('')
    }
    const keyForConfig = session?.sessionKey || null
    uawRpc('config.get', { providerId: effectiveProviderId, targetId: 'local', sessionKey: keyForConfig })
      .then((cfg) => {
        if (!alive || !cfg) return
        applyConfigSnapshot(cfg, null, effectiveProviderId)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [effectiveProviderId, session?.sessionKey, providerStatusState, applyConfigSnapshot])

  // Subscribe to shared SSE stream for live session deltas & config updates
  useEffect(() => {
    return subscribeUawStream({
      onEvent(ev) {
        if (!ev) return
        const { type, payload } = ev
        const curKey = activeKeyRef.current || sessionRef.current?.sessionKey
        if (type === 'session.event' && payload?.sessionKey && payload.sessionKey === curKey) {
          setSession((prev) => {
            if (!prev) {
              // Session started externally (e.g. Library structured `paper.note` run) — initialize shell & apply event
              const base = {
                sessionKey: payload.sessionKey,
                providerId: effectiveProviderId,
                targetId: 'local',
                cwd,
                status: 'running',
                turns: [],
                workspaceOrigin,
              }
              return applyLiveEventToSession(base, payload.event)
            }
            return applyLiveEventToSession(prev, payload.event)
          })
          if (payload.event?.type === 'session.config' && payload.event.config) {
            applyConfigSnapshot(payload.event.config)
          }
        } else if (type === 'provider.config' && payload?.config) {
          if (
            (curKey && payload.sessionKey === curKey) ||
            (!payload.sessionKey && payload.providerId === effectiveProviderId)
          ) {
            applyConfigSnapshot(payload.config)
          }
        } else if (type === 'interaction.requested' && payload?.request?.sessionKey === curKey) {
          const req = payload.request
          const nextStatus = req.kind === 'user_input' ? 'waiting_input' : 'waiting_approval'
          setLocalPendingRequests((prev) => [...prev.filter((r) => r.requestId !== req.requestId), req])
          setSession((prev) => (prev ? { ...prev, status: nextStatus } : prev))
        } else if (type === 'interaction.resolved' && payload?.requestId) {
          setLocalPendingRequests((prev) => prev.filter((r) => r.requestId !== payload.requestId))
          if (payload.sessionKey === curKey && payload.nextStatus) {
            setSession((prev) => (prev ? { ...prev, status: payload.nextStatus } : prev))
          }
        } else if (type === 'session.updated' && payload?.sessionKey === curKey && payload.patch) {
          setSession((prev) => (prev ? { ...prev, ...payload.patch } : prev))
        } else if (type === 'preferences.updated' && payload?.preferences?.defaultPermissionProfile && !sessionRef.current?.sessionKey) {
          uawRpc('config.get', { providerId: effectiveProviderId, targetId: 'local', sessionKey: null })
            .then((cfg) => {
              if (cfg) applyConfigSnapshot(cfg)
            })
            .catch(() => {})
        }
      },
    })
  }, [effectiveProviderId, cwd, workspaceOrigin])

  const handleConfigPatch = useCallback(
    async (patch) => {
      if (patch.model !== undefined) setSelectedModel(patch.model)
      if (patch.effort !== undefined) setSelectedEffort(patch.effort)
      if (patch.mode !== undefined) setSelectedMode(patch.mode)
      if (patch.sandbox !== undefined) setSelectedSandbox(patch.sandbox)
      try {
        const updated = await uawRpc('config.update', {
          providerId: effectiveProviderId,
          targetId: 'local',
          sessionKey: sessionRef.current?.sessionKey || null,
          patch,
        })
        if (updated) {
          applyConfigSnapshot(updated)
        }
      } catch (err) {
        setError(err?.message || '更新配置失败')
      }
    },
    [effectiveProviderId],
  )

  const ensureSessionForSend = useCallback(async () => {
    const existing = sessionRef.current
    if (existing?.sessionKey) return existing
    const targetProvider = effectiveProviderId || 'dsh'
    const explicitNativeId = targetProvider === 'dsh' && nativeSessionId ? nativeSessionId : undefined
    const created = await uawRpc('sessions.create', {
      providerId: targetProvider,
      targetId: 'local',
      sessionId: explicitNativeId,
      cwd,
      model: selectedModel || undefined,
      effort: selectedEffort || undefined,
      mode: selectedMode || undefined,
      sandbox: selectedSandbox || undefined,
      workspaceOrigin: workspaceOrigin || { workspace: workspaceId },
    })
    setSession(created)
    activeKeyRef.current = created.sessionKey
    onSessionResolved?.(created)
    return created
  }, [
    effectiveProviderId,
    nativeSessionId,
    cwd,
    selectedModel,
    selectedEffort,
    selectedMode,
    selectedSandbox,
    workspaceOrigin,
    workspaceId,
    onSessionResolved,
  ])

  const sendMessage = useCallback(
    async ({ text = '', attachments = [], references = [] } = {}) => {
      const clean = String(text || '').trim()
      if (!clean && !attachments.length) return
      setError('')
      try {
        const active = await ensureSessionForSend()
        if (onBeforeSend) {
          await onBeforeSend(active)
        }
        const mergedContext =
          workspaceContext || (excerpts.length > 0 ? { workspace: workspaceId, excerpts } : null)
        await uawRpc('turns.send', {
          sessionKey: active.sessionKey,
          text: clean,
          attachments,
          references,
          model: selectedModel || undefined,
          effort: selectedEffort || undefined,
          mode: selectedMode || undefined,
          sandbox: selectedSandbox || undefined,
          workspaceOrigin: workspaceOrigin || active.workspaceOrigin || { workspace: workspaceId },
          workspaceContext: mergedContext
            ? {
                ...mergedContext,
                ...(excerpts.length > 0 ? { excerpts } : {}),
              }
            : undefined,
        })
      } catch (err) {
        setError(err?.message || '发送失败')
        throw err
      }
    },
    [
      ensureSessionForSend,
      onBeforeSend,
      workspaceContext,
      excerpts,
      workspaceId,
      selectedModel,
      selectedEffort,
      selectedMode,
      selectedSandbox,
      workspaceOrigin,
    ],
  )

  const handleSteer = useCallback(
    async ({ text = '', attachments = [], references = [] } = {}) => {
      const key = sessionRef.current?.sessionKey || activeKeyRef.current
      if (!key) return
      await uawRpc('turns.steer', { sessionKey: key, text, attachments, references })
    },
    [],
  )

  const handleInterrupt = useCallback(async () => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    await uawRpc('turns.interrupt', { sessionKey: key }).catch(() => {})
  }, [])

  const handleRespondApproval = useCallback(async (requestId, decision) => {
    await uawRpc('approvals.respond', { requestId, decision })
  }, [])

  const handleRespondUserInput = useCallback(async (requestId, answers) => {
    await uawRpc('userInput.respond', { requestId, answers })
  }, [])

  const prefill = useCallback((text) => {
    setDraft(String(text || ''))
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      try {
        const len = el.value.length
        el.setSelectionRange(len, len)
      } catch {}
    })
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      sendPrompt: (text, extra = {}) => sendMessage({ text, ...extra }),
      prefillComposer: prefill,
      interrupt: handleInterrupt,
      focusComposer: () => inputRef.current?.focus?.(),
      getSessionKey: () => sessionRef.current?.sessionKey || activeKeyRef.current || '',
    }),
    [sendMessage, prefill, handleInterrupt],
  )

  const originBadge = formatWorkspaceOriginBadge(workspaceOrigin || session?.workspaceOrigin)
  const displaySession = session || {
    sessionKey: sessionKey || '',
    providerId: effectiveProviderId,
    title: sessionTitle || '',
    cwd,
    status: 'idle',
    turns: [],
    commands: config?.commands || [],
    workspaceOrigin,
  }

  return (
    <div className="acw-chat-core" data-acw-chat-core="" data-acw-provider={effectiveProviderId}>
      {/* Compact unified runtime + base jump strip */}
      <div className="acw-runtime-strip">
        <div className="acw-runtime-pills" role="group" aria-label="切换 Agent 运行时">
          {runnableProviders.map((p) => {
            const active = p.id === effectiveProviderId
            const offline = p.status?.state === 'unavailable'
            return (
              <button
                key={p.id}
                type="button"
                className={
                  'acw-rt-pill' + (active ? ' is-active' : '') + (offline ? ' is-offline' : '')
                }
                data-acw-runtime={p.id}
                disabled={!allowRuntimeSwitch && !active}
                title={`${p.name || p.id}${p.status?.message ? ` · ${p.status.message}` : ''}`}
                onClick={() => {
                  if (!active && allowRuntimeSwitch) onProviderChange?.(p.id)
                }}
              >
                <RuntimeMark providerId={p.id} size={12} />
                <span>{p.shortName || p.name || p.id}</span>
              </button>
            )
          })}
        </div>

        <div className="acw-runtime-actions">
          {originBadge && (
            <span className={`acw-origin-tag is-${originBadge.tone}`} title={`归属来源：${originBadge.label}`}>
              {originBadge.label}
            </span>
          )}
          <button
            type="button"
            className="acw-strip-btn"
            data-acw-action="new-session"
            aria-label="新建会话"
            title="新建当前工作区会话"
            onClick={() => onNewSession?.()}
          >
            <PlusIcon size={12} />
          </button>
          <button
            type="button"
            className="acw-strip-btn"
            data-acw-action="open-in-agent-base"
            title="在 Agent 工作台底座中打开此会话"
            onClick={() => onOpenInAgentBase?.(session?.sessionKey || sessionKey || '')}
          >
            <ExternalLinkIcon size={12} />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              className="acw-strip-btn"
              data-acw-action="open-settings"
              title="统一 Agent 与模型设置"
              onClick={onOpenSettings}
            >
              <SettingsGearIcon size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Optional workspace context strip (PromptPin, sync notice, etc.) */}
      {contextStrip ? <div className="acw-context-strip">{contextStrip}</div> : null}

      {/* Optional pinned excerpts from current workspace (Paper / Journal / Mail) */}
      {Array.isArray(excerpts) && excerpts.length > 0 && (
        <div className="acw-excerpts-bar" aria-label="已引用选区">
          <span className="acw-excerpts-count">已引用 {excerpts.length} 段</span>
          <div className="acw-excerpts-chips">
            {excerpts.map((ex, idx) => (
              <span key={ex.id || idx} className="acw-excerpt-chip" title={ex.text}>
                <span className="acw-excerpt-text">{ex.label || String(ex.text || '').slice(0, 32)}</span>
                {onRemoveExcerpt && (
                  <button
                    type="button"
                    aria-label="移除引用"
                    onClick={() => onRemoveExcerpt(ex.id ?? idx)}
                  >
                    <CloseIcon size={10} />
                  </button>
                )}
              </span>
            ))}
          </div>
          {onClearExcerpts && (
            <button type="button" className="acw-excerpts-clear" onClick={onClearExcerpts}>
              清空
            </button>
          )}
        </div>
      )}

      {effectiveProviderId === 'dsh' && config && configProviderId === 'dsh' && (!config.models || config.models.length === 0) && (
        <div className="acw-config-hint" role="note">
          <span>DSH 尚未配置模型 / API Key，可点击右侧配置或切换 Codex / Antigravity</span>
          {onOpenSettings && (
            <button type="button" className="acw-config-hint-btn" onClick={onOpenSettings}>
              配置模型 ↗
            </button>
          )}
        </div>
      )}

      {error && (
        <div className="acw-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')}>
            <CloseIcon size={11} />
          </button>
        </div>
      )}

      {/* Shared UAW Timeline */}
      <div className="acw-timeline-area">
        {loading && !session ? (
          <div className="acw-loading">正在加载会话…</div>
        ) : (
          <UawTimeline
            compact
            session={displaySession}
            providerMeta={providerMeta}
            detailMode={detailMode}
            pendingRequests={sessionPendingRequests}
            onLinkClick={onTimelineLinkClick}
            onOpenFile={(_, line) => {
              onOpenInAgentBase?.(session?.sessionKey || sessionKey || '')
            }}
            onJumpSession={(key) => onOpenInAgentBase?.(key)}
            onRespondApproval={handleRespondApproval}
            onRespondUserInput={handleRespondUserInput}
          />
        )}
      </div>

      {/* Per-workspace declarative quick action buttons + Shared UAW Composer */}
      <div className="acw-composer-dock">
        <QuickActionsBar
          actions={quickActions}
          disabled={false}
          onSend={(prompt) => void sendMessage({ text: prompt })}
          onPrefill={(prompt) => prefill(prompt)}
        />
        <UawComposer
          variant="docked"
          compact
          inputRef={inputRef}
          providerMeta={providerMeta}
          session={displaySession}
          config={config}
          selectedModel={selectedModel}
          selectedEffort={selectedEffort}
          selectedMode={selectedMode}
          selectedSandbox={selectedSandbox}
          onSelectModel={(m) => void handleConfigPatch({ model: m })}
          onSelectEffort={(ef) => void handleConfigPatch({ effort: ef })}
          onSelectMode={(md) => void handleConfigPatch({ mode: md })}
          onSelectSandbox={(sb) => void handleConfigPatch({ sandbox: sb })}
          onPermissionChange={(patch) => void handleConfigPatch(patch)}
          draftText={draft}
          onDraftChange={setDraft}
          allowReplyWhileWaiting={hasOnlyNextTurnInput}
          onSend={sendMessage}
          onSteer={handleSteer}
          onInterrupt={handleInterrupt}
          placeholder={placeholder || `与 ${providerMeta?.name || 'Agent'} 对话…（会话将自动同步至 Agent 工作台）`}
        />
      </div>
    </div>
  )
})
