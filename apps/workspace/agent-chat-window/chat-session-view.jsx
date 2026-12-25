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
  appendOptimisticTurn,
  applyLiveEventToSession,
  createOptimisticTurn,
  getCachedBootstrap,
  getCachedSessionDetail,
  mergeOptimisticTurnsIntoSession,
  mergeSessionSnapshotSafely,
  prefetchUawBootstrap,
  removeOptimisticTurn,
  subscribeUawStream,
  uawRpc,
} from '../workspace/agents/uaw-api.mjs'
import { UawComposer } from '../workspace/agents/uaw-composer.jsx'
import { UawFileDropOverlay, useFileDropZone } from '../workspace/agents/uaw-file-drop-zone.jsx'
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
  const [quotes, setQuotes] = useState([])
  const [config, setConfig] = useState(null)
  const [configProviderId, setConfigProviderId] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedEffort, setSelectedEffort] = useState('')
  const [selectedMode, setSelectedMode] = useState('')
  const [selectedSandbox, setSelectedSandbox] = useState('')
  const [detailMode, setDetailMode] = useState(() => readSharedDetailMode())

  const inputRef = useRef(null)
  const composerRef = useRef(null)
  const sessionRef = useRef(session)
  sessionRef.current = session
  const activeKeyRef = useRef(sessionKey)
  activeKeyRef.current = sessionKey || sessionRef.current?.sessionKey || ''
  const loadSeqRef = useRef(0)
  const loadAbortRef = useRef(null)
  const creatingSessionRef = useRef(null)
  const sendingQuickActionRef = useRef(false)
  const configPatchSeqRef = useRef(0)
  const configPatchQueueRef = useRef(Promise.resolve())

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

  // Stable refs for SSE subscription so parent prop object identities never tear down EventSource
  const effectiveProviderIdRef = useRef(effectiveProviderId)
  effectiveProviderIdRef.current = effectiveProviderId
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd
  const workspaceOriginRef = useRef(workspaceOrigin)
  workspaceOriginRef.current = workspaceOrigin
  const applyConfigSnapshotRef = useRef(applyConfigSnapshot)
  applyConfigSnapshotRef.current = applyConfigSnapshot
  const onSessionResolvedRef = useRef(onSessionResolved)
  onSessionResolvedRef.current = onSessionResolved

  // Load session when sessionKey changes (gracefully handles uncreated lazy nativeSessionId)
  useEffect(() => {
    let alive = true
    const seq = ++loadSeqRef.current
    try { loadAbortRef.current?.abort() } catch {}
    loadAbortRef.current = null
    setError('')
    if (!sessionKey) {
      // Never wipe an in-flight optimistic session creation for the same provider if parent props (e.g. cwd) re-render
      if (sessionRef.current?.__optimisticCreate && sessionRef.current.providerId === providerId) {
        setLoading(false)
        return undefined
      }
      sessionRef.current = null
      activeKeyRef.current = ''
      setSession(null)
      setLocalPendingRequests([])
      setLoading(false)
      return undefined
    }
    if (sessionRef.current?.sessionKey === sessionKey && !sessionRef.current?.__optimisticCreate) {
      setLoading(false)
      return undefined
    }
    const cachedEntry = getCachedSessionDetail(sessionKey)
    const hasCached = Boolean(cachedEntry?.data && cachedEntry.data.sessionKey === sessionKey)
    if (hasCached) {
      setSession((prev) => {
        const next = mergeSessionSnapshotSafely(prev, cachedEntry.data)
        sessionRef.current = next
        return next
      })
      setLocalPendingRequests(Array.isArray(cachedEntry.data?.pendingRequests) ? cachedEntry.data.pendingRequests : [])
      setLoading(false)
      const cacheAgeMs = Date.now() - (cachedEntry.cachedAt || 0)
      if (cacheAgeMs < 5_000) {
        return undefined
      }
    } else {
      if (sessionRef.current?.sessionKey && sessionRef.current.sessionKey !== sessionKey) {
        sessionRef.current = null
        setSession(null)
        setLocalPendingRequests([])
      }
      setLoading(true)
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null
    loadAbortRef.current = controller
    uawRpc('sessions.load', { sessionKey, cwd, optional: !isExistingSession, fast: true }, controller?.signal || null)
      .then((detail) => {
        if (!alive || loadSeqRef.current !== seq || controller?.signal?.aborted) return
        if (!detail || detail.exists === false) {
          if (
            sessionRef.current?.__optimisticCreate ||
            (sessionRef.current?.sessionKey === sessionKey &&
              (sessionRef.current.status === 'running' ||
                (sessionRef.current.turns || []).some((t) => t?.status === 'running' || t?.__optimistic)))
          ) {
            return
          }
          sessionRef.current = null
          setSession(null)
          setLocalPendingRequests([])
          if (isExistingSession) {
            setError('无法加载所选会话，请确认对应运行时已连接')
          }
          return
        }
        setSession((prev) => {
          const next = mergeSessionSnapshotSafely(prev, detail)
          sessionRef.current = next
          return next
        })
        setLocalPendingRequests(Array.isArray(detail?.pendingRequests) ? detail.pendingRequests : [])
        if (detail?.config) {
          applyConfigSnapshot(detail.config, detail, detail.providerId || effectiveProviderIdRef.current)
        }
      })
      .catch((err) => {
        if (!alive || loadSeqRef.current !== seq || controller?.signal?.aborted || err?.name === 'AbortError') return
        if (sessionRef.current?.__optimisticCreate || hasCached) return
        sessionRef.current = null
        setSession(null)
        if (isExistingSession) {
          setError(err?.message || '加载所选会话失败')
        }
      })
      .finally(() => {
        if (loadAbortRef.current === controller) loadAbortRef.current = null
        if (alive && loadSeqRef.current === seq) setLoading(false)
      })
    return () => {
      alive = false
      try { controller?.abort() } catch {}
      if (loadAbortRef.current === controller) loadAbortRef.current = null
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
      setSelectedMode('')
      setSelectedSandbox('')
    }
    const keyForConfig = session?.__optimisticCreate ? null : session?.sessionKey || null
    uawRpc('config.get', { providerId: effectiveProviderId, targetId: 'local', sessionKey: keyForConfig })
      .then((cfg) => {
        if (!alive || !cfg) return
        applyConfigSnapshot(cfg, null, effectiveProviderId)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [effectiveProviderId, session?.sessionKey, session?.__optimisticCreate, providerStatusState, applyConfigSnapshot])

  // Subscribe once per mount to shared SSE stream for live session deltas & config updates
  useEffect(() => {
    return subscribeUawStream({
      onEvent(ev) {
        if (!ev) return
        const { type, payload } = ev
        const curKey = activeKeyRef.current || sessionRef.current?.sessionKey
        const curProviderId = effectiveProviderIdRef.current
        if (type === 'session.event' && payload?.sessionKey && payload.sessionKey === curKey) {
          setSession((prev) => {
            const base = prev || {
              // Session started externally (e.g. Library structured `paper.note` run) — initialize shell & apply event
              sessionKey: payload.sessionKey,
              providerId: curProviderId,
              targetId: 'local',
              cwd: cwdRef.current,
              status: 'running',
              turns: [],
              workspaceOrigin: workspaceOriginRef.current,
            }
            const next = applyLiveEventToSession(base, payload.event)
            sessionRef.current = next
            return next
          })
          if (payload.event?.type === 'session.config' && payload.event.config) {
            applyConfigSnapshotRef.current(payload.event.config)
          }
        } else if (type === 'provider.config' && payload?.config) {
          if (
            (curKey && payload.sessionKey === curKey) ||
            (!payload.sessionKey && payload.providerId === curProviderId)
          ) {
            applyConfigSnapshotRef.current(payload.config)
          }
        } else if (type === 'interaction.requested' && payload?.request?.sessionKey === curKey) {
          const req = payload.request
          const nextStatus = req.kind === 'user_input' ? 'waiting_input' : 'waiting_approval'
          setLocalPendingRequests((prev) => [...prev.filter((r) => r.requestId !== req.requestId), req])
          setSession((prev) => {
            const next = prev ? { ...prev, status: nextStatus } : prev
            sessionRef.current = next
            return next
          })
        } else if (type === 'interaction.resolved' && payload?.requestId) {
          setLocalPendingRequests((prev) => prev.filter((r) => r.requestId !== payload.requestId))
          if (payload.sessionKey === curKey && payload.nextStatus) {
            setSession((prev) => {
              const next = prev ? { ...prev, status: payload.nextStatus } : prev
              sessionRef.current = next
              return next
            })
          }
        } else if (type === 'session.replaced' && payload?.session?.sessionKey && payload.previousSessionKey === curKey) {
          const nextSession = payload.session
          sessionRef.current = nextSession
          activeKeyRef.current = nextSession.sessionKey
          setSession(nextSession)
          setLocalPendingRequests(Array.isArray(nextSession.pendingRequests) ? nextSession.pendingRequests : [])
          onSessionResolvedRef.current?.(nextSession)
        } else if (type === 'session.reloaded' && payload?.sessionKey === curKey && payload.session) {
          setSession((prev) => {
            const next = mergeSessionSnapshotSafely(prev, payload.session, { allowCompletion: true })
            sessionRef.current = next
            return next
          })
          if (Array.isArray(payload.session?.pendingRequests)) {
            setLocalPendingRequests(payload.session.pendingRequests)
          }
        } else if (type === 'stream.gap' && curKey) {
          void uawRpc('sessions.load', { sessionKey: curKey, fast: false })
            .then((fresh) => {
              if (fresh && (activeKeyRef.current || sessionRef.current?.sessionKey) === curKey) {
                setSession((prev) => {
                  const next = mergeSessionSnapshotSafely(prev, fresh, { allowCompletion: true })
                  sessionRef.current = next
                  return next
                })
                setLocalPendingRequests(Array.isArray(fresh.pendingRequests) ? fresh.pendingRequests : [])
              }
            })
            .catch(() => {})
        } else if (type === 'session.updated' && payload?.sessionKey === curKey && payload.patch) {
          setSession((prev) => {
            const next = prev ? { ...prev, ...payload.patch } : prev
            sessionRef.current = next
            return next
          })
        } else if (type === 'session.queue' && payload?.sessionKey === curKey && Array.isArray(payload?.queue)) {
          setSession((prev) => {
            const next = prev ? { ...prev, queuedMessages: payload.queue, queuedCount: payload.queue.length } : prev
            sessionRef.current = next
            return next
          })
          if (payload.error) {
            setError(`待发队列消息发送失败：${payload.error}`)
          }
        } else if (type === 'preferences.updated' && payload?.preferences?.defaultPermissionProfile && !sessionRef.current?.sessionKey) {
          uawRpc('config.get', { providerId: curProviderId, targetId: 'local', sessionKey: null })
            .then((cfg) => {
              if (cfg) applyConfigSnapshotRef.current(cfg)
            })
            .catch(() => {})
        }
      },
    })
  }, [])

  const handleConfigPatch = useCallback(
    (patch) => {
      if (!patch || typeof patch !== 'object') return Promise.resolve()
      if (patch.model !== undefined) setSelectedModel(patch.model)
      if (patch.effort !== undefined) setSelectedEffort(patch.effort)
      if (patch.mode !== undefined) setSelectedMode(patch.mode)
      if (patch.sandbox !== undefined) setSelectedSandbox(patch.sandbox)
      const targetProvider = effectiveProviderId
      const targetSessionKey = sessionRef.current?.sessionKey || null
      const seq = ++configPatchSeqRef.current
      configPatchQueueRef.current = configPatchQueueRef.current
        .catch(() => {})
        .then(async () => {
          try {
            const updated = await uawRpc('config.update', {
              providerId: targetProvider,
              targetId: 'local',
              sessionKey: targetSessionKey,
              patch,
            })
            if (updated && configPatchSeqRef.current === seq) {
              applyConfigSnapshot(updated)
            }
          } catch (err) {
            if (configPatchSeqRef.current === seq) {
              setError(err?.message || '更新配置失败')
            }
          }
        })
      return configPatchQueueRef.current
    },
    [effectiveProviderId, applyConfigSnapshot],
  )

  const ensureSessionForSend = useCallback(async () => {
    const existing = sessionRef.current
    if (existing?.sessionKey && !existing.__optimisticCreate) return existing
    const targetProvider = effectiveProviderId || 'dsh'
    if (
      creatingSessionRef.current &&
      creatingSessionRef.current.providerId === targetProvider &&
      creatingSessionRef.current.promise
    ) {
      return creatingSessionRef.current.promise
    }
    // Cancel any in-flight stale `sessions.load` so it cannot overwrite the new session
    loadSeqRef.current += 1
    try { loadAbortRef.current?.abort() } catch {}
    loadAbortRef.current = null
    const explicitNativeId = targetProvider === 'dsh' && nativeSessionId ? nativeSessionId : undefined
    const createPromise = uawRpc('sessions.create', {
      providerId: targetProvider,
      targetId: 'local',
      sessionId: explicitNativeId,
      cwd,
      model: selectedModel || undefined,
      effort: selectedEffort || undefined,
      mode: selectedMode || undefined,
      sandbox: selectedSandbox || undefined,
      workspaceOrigin: workspaceOrigin || { workspace: workspaceId },
      rememberAsInitial: true,
    })
      .then((created) => {
        const prev = sessionRef.current
        const hydrated = prev
          ? mergeOptimisticTurnsIntoSession(created, {
              ...prev,
              turns: (prev.turns || []).map((t) =>
                t?.__optimistic ? { ...t, __optimisticStage: 'sending' } : t,
              ),
            })
          : created
        sessionRef.current = hydrated
        activeKeyRef.current = created.sessionKey
        setSession(hydrated)
        onSessionResolved?.(created)
        return created
      })
      .finally(() => {
        if (creatingSessionRef.current?.promise === createPromise) {
          creatingSessionRef.current = null
        }
      })
    creatingSessionRef.current = { providerId: targetProvider, promise: createPromise }
    return createPromise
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

  useEffect(() => {
    setQuotes([])
  }, [session?.sessionKey])

  const handleQuoteSelection = useCallback((sel) => {
    const text = String(sel?.text || '').trim()
    if (!text) return
    setQuotes((prev) => {
      if (prev.some((q) => q.text === text)) return prev
      return [
        ...prev,
        {
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text,
          ...(sel?.source ? { source: sel.source } : {}),
          ...(sel?.turnId ? { turnId: sel.turnId } : {}),
        },
      ].slice(-12)
    })
    requestAnimationFrame(() => inputRef.current?.focus?.())
  }, [])

  const sendMessage = useCallback(
    async ({ text = '', attachments = [], references = [], quotes: sendQuotes = [] } = {}) => {
      const clean = String(text || '').trim()
      const hasQuotes = Array.isArray(sendQuotes) && sendQuotes.length > 0
      if (!clean && !attachments.length && !references.length && !hasQuotes) return
      setError('')
      // Invalidate any in-flight `sessions.load` before appending optimistic user message
      loadSeqRef.current += 1
      try { loadAbortRef.current?.abort() } catch {}
      loadAbortRef.current = null

      const hasRealSession = Boolean(sessionRef.current?.sessionKey && !sessionRef.current?.__optimisticCreate)
      const optTurn = createOptimisticTurn({
        text: clean,
        attachments,
        references,
        quotes: sendQuotes,
        stage: hasRealSession ? 'sending' : 'creating',
      })
      if (hasRealSession) {
        setSession((prev) => {
          const next = appendOptimisticTurn(prev, optTurn)
          sessionRef.current = next
          return next
        })
      } else {
        const pendingShell = {
          sessionKey: '',
          providerId: effectiveProviderId,
          targetId: 'local',
          title: sessionTitle || clean.split(/\r?\n/)[0].slice(0, 60) || '',
          cwd,
          status: 'running',
          turns: [optTurn],
          commands: config?.commands || [],
          workspaceOrigin: workspaceOrigin || { workspace: workspaceId },
          __optimisticCreate: true,
        }
        sessionRef.current = pendingShell
        setSession(pendingShell)
      }

      try {
        const active = await ensureSessionForSend()
        if (onBeforeSend) {
          await onBeforeSend(active)
        }
        const mergedContext =
          workspaceContext || (excerpts.length > 0 ? { workspace: workspaceId, excerpts } : null)
        const res = await uawRpc('turns.send', {
          sessionKey: active.sessionKey,
          text: clean,
          attachments,
          references,
          ...(hasQuotes ? { quotes: sendQuotes } : {}),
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
        if (res?.command && !res?.turnId) {
          setSession((prev) => removeOptimisticTurn(prev, optTurn.id))
        }
      } catch (err) {
        setSession((prev) => {
          if (!prev) return null
          if (prev.__optimisticCreate) {
            sessionRef.current = null
            return null
          }
          const rolled = removeOptimisticTurn(prev, optTurn.id)
          sessionRef.current = rolled
          return rolled
        })
        setError(err?.message || '发送失败')
        throw err
      }
    },
    [
      effectiveProviderId,
      sessionTitle,
      cwd,
      config?.commands,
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

  const enqueueMessage = useCallback(
    async ({ text = '', attachments = [], references = [], quotes: sendQuotes = [] } = {}) => {
      const clean = String(text || '').trim()
      const hasQuotes = Array.isArray(sendQuotes) && sendQuotes.length > 0
      if (!clean && !attachments.length && !references.length && !hasQuotes) return
      setError('')
      try {
        const active = await ensureSessionForSend()
        const mergedContext =
          workspaceContext || (excerpts.length > 0 ? { workspace: workspaceId, excerpts } : null)
        const res = await uawRpc('turns.enqueue', {
          sessionKey: active.sessionKey,
          text: clean,
          attachments,
          references,
          ...(hasQuotes ? { quotes: sendQuotes } : {}),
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
        if (Array.isArray(res?.queue)) {
          setSession((prev) =>
            prev && prev.sessionKey === active.sessionKey
              ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
              : prev,
          )
        }
      } catch (err) {
        setError(err?.message || '加入队列失败')
        throw err
      }
    },
    [
      ensureSessionForSend,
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

  const preemptMessage = useCallback(
    async ({ text = '', attachments = [], references = [], quotes: sendQuotes = [] } = {}) => {
      const cleanAsk = String(text || '').trim()
      const cleanQuotes = Array.isArray(sendQuotes) ? sendQuotes : []
      if (!cleanAsk && !attachments.length && !references.length && !cleanQuotes.length) return
      setError('')
      try {
        const active = await ensureSessionForSend()
        const mergedContext = workspaceContext || null
        const res = await uawRpc('turns.preempt', {
          sessionKey: active.sessionKey,
          text: cleanAsk,
          attachments,
          references,
          ...(cleanQuotes.length > 0 ? { quotes: cleanQuotes } : {}),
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
        if (Array.isArray(res?.queue)) {
          setSession((prev) =>
            prev && prev.sessionKey === active.sessionKey
              ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
              : prev,
          )
        }
      } catch (err) {
        setError(err?.message || '插队发送失败')
        throw err
      }
    },
    [
      ensureSessionForSend,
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

  const handleRemoveQueued = useCallback(async (itemId) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.remove', { sessionKey: key, itemId })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => (prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev))
    }
  }, [])

  const handleUpdateQueued = useCallback(async (itemId, patch) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.update', { sessionKey: key, itemId, ...patch })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => (prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev))
    }
  }, [])

  const handleSendQueuedNow = useCallback(async (itemId, opts = {}) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    setError('')
    const res = await uawRpc('turns.queue.sendNow', { sessionKey: key, itemId, mode: opts.mode || 'auto' })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => (prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev))
    }
  }, [])

  const handleMoveQueued = useCallback(async (itemId, toIndex) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.reorder', { sessionKey: key, itemId, toIndex })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => (prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev))
    }
  }, [])

  const handleClearQueue = useCallback(async () => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    await uawRpc('turns.queue.clear', { sessionKey: key })
    setSession((prev) => (prev ? { ...prev, queuedMessages: [], queuedCount: 0 } : prev))
  }, [])

  const handleSteer = useCallback(
    async ({ text = '', attachments = [], references = [], quotes: sendQuotes = [] } = {}) => {
      const key = sessionRef.current?.sessionKey || activeKeyRef.current
      if (!key) return
      await uawRpc('turns.steer', {
        sessionKey: key,
        text,
        attachments,
        references,
        ...(Array.isArray(sendQuotes) && sendQuotes.length > 0 ? { quotes: sendQuotes } : {}),
      })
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

  const { isDragActive: isChatFileDrag, dropZoneProps: chatDropProps } = useFileDropZone({
    enabled: true,
    preventNavigation: true,
    stopPropagation: true,
    onDropFiles: (dropRes) => {
      void composerRef.current?.addFiles?.(dropRes)
    },
  })

  return (
    <div
      className={'acw-chat-core' + (isChatFileDrag ? ' is-file-dragging' : '')}
      data-acw-chat-core=""
      data-acw-provider={effectiveProviderId}
      {...chatDropProps}
    >
      <UawFileDropOverlay active={isChatFileDrag} compact />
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
            onQuoteSelection={handleQuoteSelection}
          />
        )}
      </div>

      {/* Per-workspace declarative quick action buttons + Shared UAW Composer */}
      <div className="acw-composer-dock">
        <QuickActionsBar
          actions={quickActions}
          disabled={false}
          onSend={(prompt) => {
            if (sessionRef.current?.__optimisticCreate || sendingQuickActionRef.current) return
            sendingQuickActionRef.current = true
            const task = isRunning ? enqueueMessage({ text: prompt }) : sendMessage({ text: prompt })
            void Promise.resolve(task)
              .catch(() => {})
              .finally(() => {
                sendingQuickActionRef.current = false
              })
          }}
          onPrefill={(prompt) => prefill(prompt)}
        />
        <UawComposer
          ref={composerRef}
          variant="docked"
          compact
          inputRef={inputRef}
          externalDragActive={isChatFileDrag}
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
          quotes={quotes}
          onRemoveQuote={(idOrIdx, idx) =>
            setQuotes((prev) => prev.filter((q, i) => (q.id ? q.id !== idOrIdx : i !== idx)))
          }
          onClearQuotes={() => setQuotes([])}
          onRestoreQuotes={(restored) => setQuotes(Array.isArray(restored) ? restored : [])}
          submitDisabled={Boolean(session?.__optimisticCreate)}
          allowReplyWhileWaiting={hasOnlyNextTurnInput}
          onSend={sendMessage}
          onEnqueue={enqueueMessage}
          onPreempt={preemptMessage}
          queuedMessages={displaySession?.queuedMessages || []}
          onRemoveQueued={handleRemoveQueued}
          onUpdateQueued={handleUpdateQueued}
          onSendQueuedNow={handleSendQueuedNow}
          onMoveQueued={handleMoveQueued}
          onClearQueue={handleClearQueue}
          onSteer={handleSteer}
          onInterrupt={handleInterrupt}
          placeholder={placeholder || `与 ${providerMeta?.name || 'Agent'} 对话…（会话将自动同步至 Agent 工作台）`}
        />
      </div>
    </div>
  )
})
