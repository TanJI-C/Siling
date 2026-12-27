/**
 * Unified Chat Session Engine Hook (`useUawChatSession`).
 *
 * Single source of truth for live UAW chat sessions mounted in:
 * - Floating / Docked `AgentChatWindow` (`agent-chat-window/chat-session-view.jsx`)
 * - Standalone Quick Chat「随心聊」(`workspace/shell/quick-chat-view.jsx`)
 *
 * Guarantees 100% behavioral parity with Main `Agent 工作台` for:
 * - Optimistic send + lazy session creation + safe snapshot merge & failure rollback
 * - Full message queue lifecycle (enqueue, preempt, update, remove, reorder, sendNow, clear)
 * - Steer, interrupt, live approvals & ask-user-question resolution
 * - Edit & Resend (`turns.editResend`) and Branch/Fork from reply (`sessions.fork`)
 * - Text selection Quote (`⌘L`) + per-session draft/attachments/quotes preservation
 * - Serialized config updates (`model`, `effort`, `mode`, `sandbox`) with SSE race guard
 * - Synchronized `detailMode` (`compact` / `standard` / `detailed` / `verbose`)
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  readSharedDetailMode,
  subscribeSharedDetailMode,
  writeSharedDetailMode,
} from '../../agent-chat-window/contract.mjs'
import {
  appendOptimisticTurn,
  createOptimisticTurn,
  getCachedBootstrap,
  getCachedSessionDetail,
  mergeOptimisticTurnsIntoSession,
  mergeSessionSnapshotSafely,
  mergeSessionSummaryIntoDetail,
  removeOptimisticTurn,
  shouldSkipFreshSessionLoad,
  subscribeUawStream,
  uawRpc,
} from './uaw-api.mjs'
import {
  appendUniqueQuote,
  applyChatSessionSseEvent,
  applyConfigPatchOptimistically,
  buildTurnRpcPayload,
  computeSessionRunningState,
  cycleDetailMode,
  normalizePendingRequestsForSession,
  removeQuoteByIdOrIndex,
} from './uaw-chat-session-core.mjs'

const EMPTY_LIST = Object.freeze([])
const MAX_SCOPED_INPUT_ENTRIES = 24

function updateBoundedScopeMap(prev, scope, nextVal, isEmpty) {
  if (isEmpty) {
    if (!(scope in prev)) return prev
    const next = { ...prev }
    delete next[scope]
    return next
  }
  const next = { ...prev }
  delete next[scope]
  next[scope] = nextVal
  const keys = Object.keys(next)
  while (keys.length > MAX_SCOPED_INPUT_ENTRIES) {
    delete next[keys.shift()]
  }
  return next
}

export function useUawChatSession({
  workspaceId = 'library',
  cwd = '',
  sessionKey = '',
  nativeSessionId = '',
  makeNativeSessionId = null,
  providerId = 'dsh',
  targetId = 'local',
  isExistingSession = false,
  sessionTitle = '',
  defaultTitle = '',
  workspaceOrigin = null,
  workspaceContext = null,
  excerpts = [],
  providers = [],
  externalPendingRequests = [],
  initialLoading = false,
  preparePayload = null,
  onBeforeSend = null,
  onSessionResolved = null,
  onProviderDetected = null,
  onRunningChange = null,
  inputRef = null,
} = {}) {
  const [session, setSession] = useState(null)
  const [loading, setLoading] = useState(Boolean(initialLoading))
  const [error, setError] = useState('')
  const [localPendingRequests, setLocalPendingRequests] = useState([])

  // Per-session drafts, attachments, and quotes so switching tabs/sessions preserves unsent input
  const [draftsByScope, setDraftsByScope] = useState({})
  const [attachmentsByScope, setAttachmentsByScope] = useState({})
  const [quotesByScope, setQuotesByScope] = useState({})

  // Provider/session runtime config state
  const [config, setConfig] = useState(null)
  const [configProviderId, setConfigProviderId] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedEffort, setSelectedEffort] = useState('')
  const [selectedMode, setSelectedMode] = useState('')
  const [selectedSandbox, setSelectedSandbox] = useState('')
  const [detailMode, setDetailModeState] = useState(() => readSharedDetailMode())

  const sessionRef = useRef(session)
  sessionRef.current = session
  const localPendingRef = useRef(localPendingRequests)
  localPendingRef.current = localPendingRequests
  const errorRef = useRef(error)
  errorRef.current = error
  const activeKeyRef = useRef(sessionKey)
  activeKeyRef.current = sessionKey || sessionRef.current?.sessionKey || ''

  const loadSeqRef = useRef(0)
  const loadAbortRef = useRef(null)
  const creatingSessionRef = useRef(null)
  const configPatchSeqRef = useRef(0)
  const configPatchPendingRef = useRef(0)
  const configPatchQueueRef = useRef(Promise.resolve())

  const runnableProviders = useMemo(() => {
    const filtered = (Array.isArray(providers) ? providers : []).filter(
      (p) => p && !p.capabilities?.readOnly && p.id !== 'chatgpt-web',
    )
    return filtered.length ? filtered : [{ id: 'dsh', shortName: 'DSH', name: 'DSH 内置' }]
  }, [providers])

  const effectiveProviderId = session?.providerId || providerId || runnableProviders[0]?.id || 'dsh'
  const effectiveTargetId = session?.targetId || targetId || 'local'
  const providerMeta = useMemo(
    () =>
      (Array.isArray(providers) ? providers : []).find((p) => p.id === effectiveProviderId) ||
      runnableProviders[0] ||
      { id: 'dsh', shortName: 'DSH', name: 'DSH 内置' },
    [providers, runnableProviders, effectiveProviderId],
  )

  const resolvedSessionKey = session?.sessionKey || sessionKey || ''
  const draftScopeKey = resolvedSessionKey || `__draft__:${workspaceId}:${effectiveProviderId}`

  const draft = draftsByScope[draftScopeKey] || ''
  const attachments = attachmentsByScope[draftScopeKey] || EMPTY_LIST
  const quotes = quotesByScope[draftScopeKey] || EMPTY_LIST

  const draftScopeKeyRef = useRef(draftScopeKey)
  draftScopeKeyRef.current = draftScopeKey

  const setDraft = useCallback((updater) => {
    const scope = draftScopeKeyRef.current
    setDraftsByScope((prev) => {
      const cur = prev[scope] || ''
      const next = typeof updater === 'function' ? updater(cur) : String(updater ?? '')
      if (next === cur) return prev
      return updateBoundedScopeMap(prev, scope, next, !next)
    })
  }, [])

  const setAttachments = useCallback((updater) => {
    const scope = draftScopeKeyRef.current
    setAttachmentsByScope((prev) => {
      const cur = Array.isArray(prev[scope]) ? prev[scope] : []
      const next = typeof updater === 'function' ? updater(cur) : updater
      const clean = Array.isArray(next) ? next : []
      return updateBoundedScopeMap(prev, scope, clean, clean.length === 0)
    })
  }, [])

  const setQuotes = useCallback((updater) => {
    const scope = draftScopeKeyRef.current
    setQuotesByScope((prev) => {
      const cur = Array.isArray(prev[scope]) ? prev[scope] : []
      const next = typeof updater === 'function' ? updater(cur) : updater
      const clean = Array.isArray(next) ? next : []
      return updateBoundedScopeMap(prev, scope, clean, clean.length === 0)
    })
  }, [])

  const migrateScopeInput = useCallback((fromScope, toScope) => {
    if (!fromScope || !toScope || fromScope === toScope) return
    setDraftsByScope((prev) => {
      if (!(fromScope in prev)) return prev
      const next = { ...prev }
      if (!(toScope in next) && next[fromScope]) next[toScope] = next[fromScope]
      delete next[fromScope]
      return next
    })
    setAttachmentsByScope((prev) => {
      if (!(fromScope in prev)) return prev
      const next = { ...prev }
      if (!(toScope in next) && next[fromScope]?.length) next[toScope] = next[fromScope]
      delete next[fromScope]
      return next
    })
    setQuotesByScope((prev) => {
      if (!(fromScope in prev)) return prev
      const next = { ...prev }
      if (!(toScope in next) && next[fromScope]?.length) next[toScope] = next[fromScope]
      delete next[fromScope]
      return next
    })
  }, [])

  const sessionPendingRequests = useMemo(
    () => normalizePendingRequestsForSession(resolvedSessionKey, externalPendingRequests, localPendingRequests),
    [resolvedSessionKey, externalPendingRequests, localPendingRequests],
  )

  const { hasOnlyNextTurnInput, isRunning } = useMemo(
    () => computeSessionRunningState(session, sessionPendingRequests),
    [session, sessionPendingRequests],
  )

  useEffect(() => {
    onRunningChange?.(isRunning)
  }, [isRunning, onRunningChange])

  // Sync shared timeline detailMode globally across Main Base, Floating Chat & Quick Chat
  useEffect(() => subscribeSharedDetailMode(setDetailModeState), [])

  const setDetailMode = useCallback((nextMode) => {
    const clean = writeSharedDetailMode(nextMode)
    setDetailModeState(clean)
    return clean
  }, [])

  const handleCycleDetailMode = useCallback(() => {
    return setDetailMode(cycleDetailMode(detailMode))
  }, [detailMode, setDetailMode])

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

  // Stable refs for SSE listener so parent prop changes never tear down EventSource
  const effectiveProviderIdRef = useRef(effectiveProviderId)
  effectiveProviderIdRef.current = effectiveProviderId
  const effectiveTargetIdRef = useRef(effectiveTargetId)
  effectiveTargetIdRef.current = effectiveTargetId
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd
  const workspaceOriginRef = useRef(workspaceOrigin)
  workspaceOriginRef.current = workspaceOrigin
  const applyConfigSnapshotRef = useRef(applyConfigSnapshot)
  applyConfigSnapshotRef.current = applyConfigSnapshot
  const onSessionResolvedRef = useRef(onSessionResolved)
  onSessionResolvedRef.current = onSessionResolved
  const onProviderDetectedRef = useRef(onProviderDetected)
  onProviderDetectedRef.current = onProviderDetected
  const preparePayloadRef = useRef(preparePayload)
  preparePayloadRef.current = preparePayload
  const onBeforeSendRef = useRef(onBeforeSend)
  onBeforeSendRef.current = onBeforeSend

  // Load session detail whenever sessionKey changes
  useEffect(() => {
    let alive = true
    const seq = ++loadSeqRef.current
    try {
      loadAbortRef.current?.abort()
    } catch {}
    loadAbortRef.current = null
    setError('')

    if (!sessionKey) {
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

    const summary =
      (getCachedBootstrap()?.sessions || []).find((s) => s.sessionKey === sessionKey) || null
    const cachedEntry = getCachedSessionDetail(sessionKey)
    const hasCached = Boolean(cachedEntry?.data && cachedEntry.data.sessionKey === sessionKey)
    if (hasCached) {
      const mergedCached = mergeSessionSummaryIntoDetail(cachedEntry.data, summary)
      setSession((prev) => {
        const next = mergeSessionSnapshotSafely(prev, mergedCached)
        sessionRef.current = next
        return next
      })
      setLocalPendingRequests(Array.isArray(cachedEntry.data?.pendingRequests) ? cachedEntry.data.pendingRequests : [])
      setLoading(false)
      if (shouldSkipFreshSessionLoad(cachedEntry, summary, 5_000)) {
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
    uawRpc(
      'sessions.load',
      { sessionKey, cwd: cwd || undefined, optional: !isExistingSession, fast: true },
      controller?.signal || null,
    )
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
        if (detail?.providerId) {
          onProviderDetectedRef.current?.(detail.providerId)
        }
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
      try {
        controller?.abort()
      } catch {}
      if (loadAbortRef.current === controller) loadAbortRef.current = null
    }
  }, [sessionKey, cwd, isExistingSession, providerId, applyConfigSnapshot])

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
    const seqBeforeFetch = configPatchSeqRef.current
    uawRpc('config.get', { providerId: effectiveProviderId, targetId: effectiveTargetId, sessionKey: keyForConfig })
      .then((cfg) => {
        if (!alive || !cfg || configPatchSeqRef.current !== seqBeforeFetch) return
        applyConfigSnapshot(cfg, null, effectiveProviderId)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [
    effectiveProviderId,
    effectiveTargetId,
    session?.sessionKey,
    session?.__optimisticCreate,
    providerStatusState,
    configProviderId,
    applyConfigSnapshot,
  ])

  // Subscribe once per mount to shared UAW SSE stream
  useEffect(() => {
    return subscribeUawStream({
      onEvent(ev) {
        if (!ev) return
        const curKey = activeKeyRef.current || sessionRef.current?.sessionKey || ''
        const curProviderId = effectiveProviderIdRef.current
        const curTargetId = effectiveTargetIdRef.current
        const next = applyChatSessionSseEvent(
          {
            session: sessionRef.current,
            localPendingRequests: localPendingRef.current,
            error: errorRef.current,
          },
          ev,
          {
            activeKey: curKey,
            providerId: curProviderId,
            targetId: curTargetId,
            cwd: cwdRef.current,
            workspaceOrigin: workspaceOriginRef.current,
            configPendingCount: configPatchPendingRef.current,
          },
        )

        if (next.changed) {
          if (next.session !== sessionRef.current) {
            sessionRef.current = next.session
            setSession(next.session)
          }
          if (next.localPendingRequests !== localPendingRef.current) {
            localPendingRef.current = next.localPendingRequests
            setLocalPendingRequests(next.localPendingRequests)
          }
          if (next.error !== errorRef.current) {
            errorRef.current = next.error
            setError(next.error)
          }
        }

        if (next.configSnapshot) {
          applyConfigSnapshotRef.current(next.configSnapshot, null, curProviderId)
        }

        if (next.replacedSession?.sessionKey) {
          const prevScope = curKey
          activeKeyRef.current = next.replacedSession.sessionKey
          migrateScopeInput(prevScope, next.replacedSession.sessionKey)
          onSessionResolvedRef.current?.(next.replacedSession, {
            reason: 'replaced',
            previousSessionKey: curKey,
          })
        }

        if (next.needsReload && curKey) {
          void uawRpc(
            'sessions.load',
            { sessionKey: curKey, fast: false },
            null,
            { cacheMerge: { allowCompletion: true, authoritative: true } },
          )
            .then((fresh) => {
              if (fresh && (activeKeyRef.current || sessionRef.current?.sessionKey) === curKey) {
                setSession((prev) => {
                  const merged = mergeSessionSnapshotSafely(prev, fresh, {
                    allowCompletion: true,
                    authoritative: true,
                  })
                  sessionRef.current = merged
                  return merged
                })
                if (Array.isArray(fresh.pendingRequests)) {
                  localPendingRef.current = fresh.pendingRequests
                  setLocalPendingRequests(fresh.pendingRequests)
                }
              }
            })
            .catch(() => {})
        }

        if (next.needsConfigRefresh) {
          uawRpc('config.get', { providerId: curProviderId, targetId: curTargetId, sessionKey: null })
            .then((cfg) => {
              if (cfg && configPatchPendingRef.current === 0) {
                applyConfigSnapshotRef.current(cfg, null, curProviderId)
              }
            })
            .catch(() => {})
        }
      },
    })
  }, [migrateScopeInput])

  // Serialized optimistic config update with SSE race guard
  const handleConfigPatch = useCallback(
    (patch) => {
      if (!patch || typeof patch !== 'object') return Promise.resolve()
      const opt = applyConfigPatchOptimistically(config, patch)
      if (opt.model !== undefined) setSelectedModel(opt.model)
      if (opt.effort !== undefined) setSelectedEffort(opt.effort)
      if (opt.mode !== undefined) setSelectedMode(opt.mode)
      if (opt.sandbox !== undefined) setSelectedSandbox(opt.sandbox)
      if (opt.config) setConfig(opt.config)

      const targetProvider = effectiveProviderId
      const targetHost = effectiveTargetId
      const targetSessionKey = sessionRef.current?.sessionKey || null
      const seq = ++configPatchSeqRef.current
      configPatchPendingRef.current += 1
      configPatchQueueRef.current = configPatchQueueRef.current
        .catch(() => {})
        .then(async () => {
          try {
            const updated = await uawRpc('config.update', {
              providerId: targetProvider,
              targetId: targetHost,
              sessionKey: targetSessionKey,
              patch,
            })
            if (updated && configPatchSeqRef.current === seq) {
              applyConfigSnapshot(updated, null, targetProvider)
            }
          } catch (err) {
            if (configPatchSeqRef.current === seq) {
              setError(err?.message || '更新配置失败')
            }
          } finally {
            configPatchPendingRef.current = Math.max(0, configPatchPendingRef.current - 1)
          }
        })
      return configPatchQueueRef.current
    },
    [config, effectiveProviderId, effectiveTargetId, applyConfigSnapshot],
  )

  const resetSession = useCallback(() => {
    loadSeqRef.current += 1
    try {
      loadAbortRef.current?.abort()
    } catch {}
    loadAbortRef.current = null
    creatingSessionRef.current = null
    setError('')
    setSession(null)
    setLocalPendingRequests([])
    activeKeyRef.current = ''
    sessionRef.current = null
    localPendingRef.current = []
  }, [])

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
    loadSeqRef.current += 1
    try {
      loadAbortRef.current?.abort()
    } catch {}
    loadAbortRef.current = null
    const explicitNativeId =
      targetProvider === 'dsh'
        ? nativeSessionId || (typeof makeNativeSessionId === 'function' ? makeNativeSessionId() : undefined)
        : undefined
    const prevScope = draftScopeKeyRef.current
    const createPromise = uawRpc('sessions.create', {
      providerId: targetProvider,
      targetId: effectiveTargetId,
      sessionId: explicitNativeId,
      cwd: cwd || undefined,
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
        migrateScopeInput(prevScope, created.sessionKey)
        onSessionResolvedRef.current?.(created, { reason: 'create' })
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
    effectiveTargetId,
    nativeSessionId,
    makeNativeSessionId,
    cwd,
    selectedModel,
    selectedEffort,
    selectedMode,
    selectedSandbox,
    workspaceOrigin,
    workspaceId,
    migrateScopeInput,
  ])

  const handleQuoteSelection = useCallback(
    (sel) => {
      const text = String(sel?.text || '').trim()
      if (!text) return
      setQuotes((prev) => appendUniqueQuote(prev, sel))
      requestAnimationFrame(() => inputRef?.current?.focus?.())
    },
    [setQuotes, inputRef],
  )

  const handleRemoveQuote = useCallback(
    (idOrIdx, idx) => {
      setQuotes((prev) => removeQuoteByIdOrIndex(prev, idOrIdx, idx))
    },
    [setQuotes],
  )

  const handleClearQuotes = useCallback(() => {
    setQuotes([])
  }, [setQuotes])

  const handleRestoreQuotes = useCallback(
    (restored) => {
      setQuotes(Array.isArray(restored) ? restored : [])
    },
    [setQuotes],
  )

  const runPreparedPayload = useCallback(async (rawInput, mode) => {
    const base = {
      text: String(rawInput?.text || '').trim(),
      attachments: Array.isArray(rawInput?.attachments) ? rawInput.attachments : [],
      references: Array.isArray(rawInput?.references) ? rawInput.references : [],
      quotes: Array.isArray(rawInput?.quotes) ? rawInput.quotes : [],
    }
    if (typeof preparePayloadRef.current === 'function') {
      return await preparePayloadRef.current(base, { mode })
    }
    const isEmpty =
      !base.text && !base.attachments.length && !base.references.length && !base.quotes.length
    if (isEmpty) return null
    return {
      ...base,
      optimisticAttachments: base.attachments,
      resolveAttachments: async () => base.attachments,
      rollback: null,
    }
  }, [])

  const sendMessage = useCallback(
    async (rawInput = {}) => {
      const prepared = await runPreparedPayload(rawInput, 'send')
      if (!prepared) return
      setError('')
      loadSeqRef.current += 1
      try {
        loadAbortRef.current?.abort()
      } catch {}
      loadAbortRef.current = null

      const hasRealSession = Boolean(sessionRef.current?.sessionKey && !sessionRef.current?.__optimisticCreate)
      const optTurn = createOptimisticTurn({
        text: prepared.text,
        attachments: prepared.optimisticAttachments || prepared.attachments,
        references: prepared.references,
        quotes: prepared.quotes,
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
          targetId: effectiveTargetId,
          title:
            sessionTitle ||
            String(prepared.text || '')
              .split(/\r?\n/)[0]
              .slice(0, 60) ||
            defaultTitle,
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
        const finalAttachments =
          typeof prepared.resolveAttachments === 'function'
            ? await prepared.resolveAttachments()
            : prepared.attachments
        const active = await ensureSessionForSend()
        if (typeof onBeforeSendRef.current === 'function') {
          await onBeforeSendRef.current(active)
        }
        const rpcPayload = buildTurnRpcPayload({
          sessionKey: active.sessionKey,
          text: prepared.text,
          attachments: finalAttachments,
          references: prepared.references,
          quotes: prepared.quotes,
          model: selectedModel,
          effort: selectedEffort,
          mode: selectedMode,
          sandbox: selectedSandbox,
          workspaceOrigin: workspaceOrigin || active.workspaceOrigin || { workspace: workspaceId },
          workspaceContext,
          excerpts,
        })
        const res = await uawRpc('turns.send', rpcPayload)
        if (res?.command && !res?.turnId) {
          setSession((prev) => {
            const next = removeOptimisticTurn(prev, optTurn.id)
            sessionRef.current = next
            return next
          })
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
        try {
          prepared.rollback?.()
        } catch {}
        setError(err?.message || '发送失败')
        if (err && typeof err === 'object') err.__errorDisplayed = true
        throw err
      }
    },
    [
      runPreparedPayload,
      effectiveProviderId,
      effectiveTargetId,
      sessionTitle,
      defaultTitle,
      cwd,
      config?.commands,
      workspaceOrigin,
      workspaceId,
      ensureSessionForSend,
      selectedModel,
      selectedEffort,
      selectedMode,
      selectedSandbox,
      workspaceContext,
      excerpts,
    ],
  )

  const enqueueMessage = useCallback(
    async (rawInput = {}) => {
      const prepared = await runPreparedPayload(rawInput, 'enqueue')
      if (!prepared) return
      setError('')
      try {
        const finalAttachments =
          typeof prepared.resolveAttachments === 'function'
            ? await prepared.resolveAttachments()
            : prepared.attachments
        const active = await ensureSessionForSend()
        const rpcPayload = buildTurnRpcPayload({
          sessionKey: active.sessionKey,
          text: prepared.text,
          attachments: finalAttachments,
          references: prepared.references,
          quotes: prepared.quotes,
          model: selectedModel,
          effort: selectedEffort,
          mode: selectedMode,
          sandbox: selectedSandbox,
          workspaceOrigin: workspaceOrigin || active.workspaceOrigin || { workspace: workspaceId },
          workspaceContext,
          excerpts,
        })
        const res = await uawRpc('turns.enqueue', rpcPayload)
        if (Array.isArray(res?.queue)) {
          setSession((prev) => {
            const next =
              prev && prev.sessionKey === active.sessionKey
                ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
                : prev
            sessionRef.current = next
            return next
          })
        }
      } catch (err) {
        try {
          prepared.rollback?.()
        } catch {}
        setError(err?.message || '加入队列失败')
        if (err && typeof err === 'object') err.__errorDisplayed = true
        throw err
      }
    },
    [
      runPreparedPayload,
      ensureSessionForSend,
      selectedModel,
      selectedEffort,
      selectedMode,
      selectedSandbox,
      workspaceOrigin,
      workspaceId,
      workspaceContext,
      excerpts,
    ],
  )

  const preemptMessage = useCallback(
    async (rawInput = {}) => {
      const prepared = await runPreparedPayload(rawInput, 'preempt')
      if (!prepared) return
      setError('')
      try {
        const finalAttachments =
          typeof prepared.resolveAttachments === 'function'
            ? await prepared.resolveAttachments()
            : prepared.attachments
        const active = await ensureSessionForSend()
        const rpcPayload = buildTurnRpcPayload({
          sessionKey: active.sessionKey,
          text: prepared.text,
          attachments: finalAttachments,
          references: prepared.references,
          quotes: prepared.quotes,
          model: selectedModel,
          effort: selectedEffort,
          mode: selectedMode,
          sandbox: selectedSandbox,
          workspaceOrigin: workspaceOrigin || active.workspaceOrigin || { workspace: workspaceId },
          workspaceContext,
          excerpts,
        })
        const res = await uawRpc('turns.preempt', rpcPayload)
        if (Array.isArray(res?.queue)) {
          setSession((prev) => {
            const next =
              prev && prev.sessionKey === active.sessionKey
                ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
                : prev
            sessionRef.current = next
            return next
          })
        }
      } catch (err) {
        try {
          prepared.rollback?.()
        } catch {}
        setError(err?.message || '插队发送失败')
        if (err && typeof err === 'object') err.__errorDisplayed = true
        throw err
      }
    },
    [
      runPreparedPayload,
      ensureSessionForSend,
      selectedModel,
      selectedEffort,
      selectedMode,
      selectedSandbox,
      workspaceOrigin,
      workspaceId,
      workspaceContext,
      excerpts,
    ],
  )

  const handleRemoveQueued = useCallback(async (itemId) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.remove', { sessionKey: key, itemId })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => {
        const next = prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev
        sessionRef.current = next
        return next
      })
    }
  }, [])

  const handleUpdateQueued = useCallback(async (itemId, patch) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.update', { sessionKey: key, itemId, ...patch })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => {
        const next = prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev
        sessionRef.current = next
        return next
      })
    }
  }, [])

  const handleSendQueuedNow = useCallback(async (itemId, opts = {}) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    setError('')
    const res = await uawRpc('turns.queue.sendNow', { sessionKey: key, itemId, mode: opts.mode || 'auto' })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => {
        const next = prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev
        sessionRef.current = next
        return next
      })
    }
  }, [])

  const handleMoveQueued = useCallback(async (itemId, toIndex) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.reorder', { sessionKey: key, itemId, toIndex })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => {
        const next = prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev
        sessionRef.current = next
        return next
      })
    }
  }, [])

  const handleClearQueue = useCallback(async () => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    await uawRpc('turns.queue.clear', { sessionKey: key })
    setSession((prev) => {
      const next = prev ? { ...prev, queuedMessages: [], queuedCount: 0 } : prev
      sessionRef.current = next
      return next
    })
  }, [])

  const handleSteer = useCallback(async ({ text = '', attachments: atts = [], references = [], quotes: q = [] } = {}) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const payload = buildTurnRpcPayload({
      sessionKey: key,
      text,
      attachments: atts,
      references,
      quotes: q,
      includeRuntimeConfig: false,
      includeWorkspaceMeta: false,
    })
    await uawRpc('turns.steer', payload)
  }, [])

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

  const handleEditResendTurn = useCallback(
    async ({ turnId = null, turnIndex = null, turnSource = null, text = '', attachments: atts = [], quotes: q = [] } = {}) => {
      const current = sessionRef.current
      const key = current?.sessionKey || activeKeyRef.current
      if (!key) return null
      setError('')
      try {
        const res = await uawRpc('turns.editResend', {
          sessionKey: key,
          turnId,
          turnIndex,
          turnSource,
          text,
          attachments: atts,
          quotes: q,
        })
        if (res?.session) {
          const prevKey = res.previousSessionKey || key
          const nextKey = res.session.sessionKey
          if (nextKey !== prevKey) {
            const alreadySwitched = activeKeyRef.current === nextKey
            activeKeyRef.current = nextKey
            if (!alreadySwitched) {
              sessionRef.current = res.session
              setSession(res.session)
            }
            localPendingRef.current = Array.isArray(res.session.pendingRequests) ? res.session.pendingRequests : []
            setLocalPendingRequests(localPendingRef.current)
            migrateScopeInput(prevKey, nextKey)
            onSessionResolvedRef.current?.(res.session, {
              reason: 'edit_resend',
              previousSessionKey: prevKey,
            })
          } else if (res.mode !== 'resend_in_place') {
            sessionRef.current = res.session
            setSession(res.session)
          }
        }
        return res
      } catch (err) {
        setError(err?.message || '编辑重发失败')
        throw err
      }
    },
    [migrateScopeInput],
  )

  const handleBranchTurn = useCallback(async ({ turnId = null, turnIndex = null } = {}) => {
    const current = sessionRef.current
    const key = current?.sessionKey || activeKeyRef.current
    if (!key) return null
    setError('')
    try {
      const forked = await uawRpc('sessions.fork', {
        sessionKey: key,
        turnId,
        turnIndex,
      })
      if (forked?.sessionKey) {
        activeKeyRef.current = forked.sessionKey
        sessionRef.current = forked
        setSession(forked)
        localPendingRef.current = []
        setLocalPendingRequests([])
        onSessionResolvedRef.current?.(forked, {
          reason: 'branch',
          previousSessionKey: key,
        })
      }
      return forked
    } catch (err) {
      setError(err?.message || '分支创建失败')
      throw err
    }
  }, [])

  const prefill = useCallback(
    (text) => {
      setDraft(String(text || ''))
      requestAnimationFrame(() => {
        const el = inputRef?.current
        if (!el) return
        el.focus()
        try {
          const len = el.value.length
          el.setSelectionRange(len, len)
        } catch {}
      })
    },
    [setDraft, inputRef],
  )

  const displaySession = useMemo(
    () =>
      session || {
        sessionKey: sessionKey || '',
        providerId: effectiveProviderId,
        targetId: effectiveTargetId,
        title: sessionTitle || '',
        cwd,
        status: 'idle',
        turns: [],
        commands: config?.commands || [],
        workspaceOrigin,
      },
    [session, sessionKey, effectiveProviderId, effectiveTargetId, sessionTitle, cwd, config?.commands, workspaceOrigin],
  )

  return {
    // State
    session,
    displaySession,
    sessionRef,
    activeKeyRef,
    loading,
    setLoading,
    error,
    setError,
    isRunning,
    hasOnlyNextTurnInput,
    sessionPendingRequests,
    // Providers & config
    runnableProviders,
    effectiveProviderId,
    effectiveTargetId,
    providerMeta,
    config,
    configProviderId,
    selectedModel,
    selectedEffort,
    selectedMode,
    selectedSandbox,
    detailMode,
    setDetailMode,
    cycleDetailMode: handleCycleDetailMode,
    // Per-session composer inputs
    draft,
    setDraft,
    attachments,
    setAttachments,
    quotes,
    setQuotes,
    // Actions
    handleConfigPatch,
    resetSession,
    ensureSessionForSend,
    sendMessage,
    enqueueMessage,
    preemptMessage,
    handleRemoveQueued,
    handleUpdateQueued,
    handleSendQueuedNow,
    handleMoveQueued,
    handleClearQueue,
    handleSteer,
    handleInterrupt,
    handleRespondApproval,
    handleRespondUserInput,
    handleEditResendTurn,
    handleBranchTurn,
    handleQuoteSelection,
    handleRemoveQuote,
    handleClearQuotes,
    handleRestoreQuotes,
    prefill,
  }
}
