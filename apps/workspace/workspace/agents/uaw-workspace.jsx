/**
 * Unified Agent Workspace — Top-Level Independent Workspace Component.
 *
 * Layout & UX highlights:
 * - Fixed full-width 44px top bar matching Library's `.rd-catalog-bar.lw-top` pixel-for-pixel
 *   so switching between `Library` and `Agent 工作台` keeps the `WorkspaceSwitcher` completely stationary
 * - Resizable left sidebar (`210px–460px` drag handle, persisted) + collapsible project tree
 * - Centered DSH Hero with frosted-glass custom popover menus (zero OS-native `<select>` popups)
 * - Clean single-column conversation stage with consecutive tool-call folding & 4-level verbosity selector
 * - Right Inspector Drawer hidden by default, opens on `[|]`, sidebar quota trigger, or clicking `file:line`
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { openWorkspaceSettings } from '../shell/workbench.jsx'
import { WorkspaceErrorBoundary } from '../shared/error-boundary.jsx'
import {
  appendOptimisticTurn,
  applyLiveEventToSession,
  createOptimisticTurn,
  formatTokens,
  getCachedBootstrap,
  getCachedGitInfo,
  getCachedSessionDetail,
  getInFlightSessionPrefetch,
  mergeOptimisticTurnsIntoSession,
  mergeSessionSnapshotSafely,
  patchCachedBootstrap,
  prefetchUawBootstrap,
  removeOptimisticTurn,
  setCachedGitInfo,
  setCachedSessionDetail,
  shortCwd,
  subscribeUawStream,
  uawGetCompanionInfo,
  uawGetConsultLog,
  uawImportChatGpt,
  uawRpc,
} from './uaw-api.mjs'
import {
  readSharedRuntime,
  subscribeSharedRuntime,
  writeSharedRuntime,
} from '../../agent-chat-window/contract.mjs'
import { UawSidebar } from './uaw-sidebar.jsx'
import { UawTopbar } from './uaw-topbar.jsx'
import { UawHero } from './uaw-hero.jsx'
import { useUawPanelLayout } from './use-uaw-panel-layout.mjs'
import { UawTimeline } from './uaw-timeline.jsx'
import { UawFindBar } from './uaw-find-bar.jsx'
import { appendUniqueQuote, removeQuoteByIdOrIndex } from './uaw-chat-session-core.mjs'
import { useUawFind } from './use-uaw-find.mjs'
import { UawComposer } from './uaw-composer.jsx'
import { UawFileDropOverlay, useFileDropZone } from './uaw-file-drop-zone.jsx'
import { UawConsultModal } from './uaw-consult-modal.jsx'
import { UawInspector } from './uaw-inspector.jsx'
import { UawQuickOpenModal } from './uaw-quick-open.jsx'
import { INSPECTOR_WIDE_THRESHOLD } from './uaw-inspector-helpers.mjs'
import { HandoffModal } from './uaw-modals.jsx'
import { CreateWorktreeModal, DeleteWorktreeModal } from './uaw-worktree-modals.jsx'
import { CreateSubtopicModal } from './uaw-subtopic-modal.jsx'
import { BotStudioView, CreateBotModal } from './uaw-bot-studio.jsx'
import { UawAutomationView } from './uaw-automation-view.jsx'
import { CloseIcon, GitBranchIcon } from './uaw-icons.jsx'

const EMPTY_ATTACHMENTS = Object.freeze([])

function baseFolderName(p = '') {
  const parts = String(p || '').split('/').filter(Boolean)
  return parts[parts.length - 1] || p || '无工作区'
}

const PROVIDER_DISPLAY_RANK = { codex: 0, antigravity: 1, dsh: 2, 'chatgpt-web': 90 }
function sortProvidersForDisplay(list = []) {
  return [...(list || [])].sort((a, b) => {
    const ra = Object.prototype.hasOwnProperty.call(PROVIDER_DISPLAY_RANK, a?.id)
      ? PROVIDER_DISPLAY_RANK[a.id]
      : 50
    const rb = Object.prototype.hasOwnProperty.call(PROVIDER_DISPLAY_RANK, b?.id)
      ? PROVIDER_DISPLAY_RANK[b.id]
      : 50
    if (ra !== rb) return ra - rb
    return String(a?.name || a?.id || '').localeCompare(String(b?.name || b?.id || ''))
  })
}

function providerSupportsTargetObj(provider, target) {
  if (!provider) return false
  if (!target || target.id === 'local' || target.kind === 'local') return true
  if (target.kind === 'ssh') return Boolean(provider.capabilities?.remoteSsh)
  if (target.kind === 'ws') return Boolean(provider.capabilities?.remoteWs)
  return false
}

function pickBestRemoteProvider(providers = [], target = null, targetRuntimes = {}) {
  const supported = (providers || []).filter((p) => providerSupportsTargetObj(p, target))
  if (!supported.length) return ''
  const rtMap = (target?.id && targetRuntimes?.[target.id]) || {}
  const ready = supported.find((p) => rtMap[p.id]?.status?.state === 'ready')
  if (ready) return ready.id
  return (
    supported.find((p) => p.id === 'codex')?.id ||
    supported.find((p) => p.id === 'antigravity')?.id ||
    supported[0].id
  )
}

export function UnifiedAgentWorkspace({ ctx: _ctx, isActive: _isActive = true, onOrdinary, onLibrary, onMail, onPersonal }) {
  const initialBootRef = useRef(undefined)
  if (initialBootRef.current === undefined) {
    initialBootRef.current = getCachedBootstrap()
  }
  const initialBoot = initialBootRef.current

  const [bootLoading, setBootLoading] = useState(!initialBoot)
  const [bootError, setBootError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [sseStatus, setSseStatus] = useState('connecting')

  const [providers, setProviders] = useState(() => initialBoot?.providers || [])
  const [targets, setTargets] = useState(() => initialBoot?.targets || [])
  const [targetRuntimes, setTargetRuntimes] = useState(() => initialBoot?.targetRuntimes || {})
  const [sessions, setSessions] = useState(() => initialBoot?.sessions || [])
  const [recentCwds, setRecentCwds] = useState(() => initialBoot?.recentCwds || [])
  const [customWorkspaces, setCustomWorkspaces] = useState(() => initialBoot?.customWorkspaces || [])
  const [hiddenWorkspaces, setHiddenWorkspaces] = useState(() => initialBoot?.hiddenWorkspaces || [])
  const [customRemoteWorkspaces, setCustomRemoteWorkspaces] = useState(
    () => initialBoot?.customRemoteWorkspaces || [],
  )
  const [hiddenRemoteWorkspaces, setHiddenRemoteWorkspaces] = useState(
    () => initialBoot?.hiddenRemoteWorkspaces || [],
  )
  const [defaultCwd, setDefaultCwd] = useState(() => initialBoot?.defaultCwd || '')
  const [homeDir, setHomeDir] = useState(() => initialBoot?.homeDir || '')
  const [pendingRequests, setPendingRequests] = useState(() => initialBoot?.pendingRequests || [])
  const [worktreeMeta, setWorktreeMeta] = useState(() => initialBoot?.worktreeMeta || {})
  const [bots, setBots] = useState(() => initialBoot?.bots || [])
  const [automations, setAutomations] = useState(() => initialBoot?.automations || [])
  const [botTemplates, setBotTemplates] = useState(() => initialBoot?.botTemplates || [])
  const [botAccents, setBotAccents] = useState(() => initialBoot?.botAccents || [])
  const [items, setItems] = useState(() => initialBoot?.items || [])
  const [activeBotStudioId, setActiveBotStudioId] = useState('')
  const [automationsOpen, setAutomationsOpen] = useState(false)
  const [companionInfo, setCompanionInfo] = useState(() => initialBoot?.companion || null)
  const [consultLog, setConsultLog] = useState(() => initialBoot?.consultLog || [])

  const [activeSessionKey, setActiveSessionKey] = useState(() => {
    try {
      return sessionStorage.getItem('uaw.activeSession') || ''
    } catch {
      return ''
    }
  })
  const [activeSession, setActiveSession] = useState(null)
  const [sessionLoading, setSessionLoading] = useState(false)
  const [sessionError, setSessionError] = useState('')

  // Launchpad state (for new sessions on the centered Hero)
  const [launchProviderId, setLaunchProviderId] = useState(() => {
    const runnable = (initialBoot?.providers || []).filter(
      (p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web',
    )
    const fallback = initialBoot?.preferences?.defaultProviderId || runnable[0]?.id || 'dsh'
    const shared = readSharedRuntime(fallback)
    if (shared && (!runnable.length || runnable.some((p) => p.id === shared))) return shared
    return runnable[0]?.id || 'dsh'
  })
  const [launchTargetId, setLaunchTargetId] = useState('local')
  const launchProviderIdRef = useRef(launchProviderId)
  launchProviderIdRef.current = launchProviderId
  const launchTargetIdRef = useRef(launchTargetId)
  launchTargetIdRef.current = launchTargetId
  const launchConfigSeqRef = useRef(0)
  const launchConfigQueueRef = useRef(Promise.resolve())
  const launchConfigPendingRef = useRef(0)
  const sessionConfigSeqRef = useRef(new Map())
  const sessionConfigQueueRef = useRef(new Map())
  const sessionConfigPendingRef = useRef(new Map())
  const [launchCwd, setLaunchCwd] = useState(() => initialBoot?.defaultCwd || '')
  const launchCwdClearedRef = useRef(false)
  const [webDraftConfig, setWebDraftConfig] = useState(null)
  const [launchConfig, setLaunchConfig] = useState(null)
  const [launchModel, setLaunchModel] = useState('')
  const [launchEffort, setLaunchEffort] = useState('')
  const [launchMode, setLaunchMode] = useState('')
  const [launchSandbox, setLaunchSandbox] = useState('')
  const [launchPrompt, setLaunchPrompt] = useState('')
  const [launchAttachments, setLaunchAttachments] = useState([])
  const [creating, setCreating] = useState(false)

  // Drafts & unsent attachments per sessionKey so switching sessions never loses work or leaks across sessions
  const [drafts, setDrafts] = useState({})
  const [attachmentsBySession, setAttachmentsBySession] = useState({})
  const [quotesBySession, setQuotesBySession] = useState({})
  const heroComposerRef = useRef(null)
  const sessionComposerRef = useRef(null)
  const stageRef = useRef(null)
  const bodyRef = useRef(null)

  const {
    sidebarOpen,
    setSidebarOpen,
    closeDrawerOnMobile,
    sidebarWidth,
    resizingSidebar,
    startSidebarResize,
    resetSidebarWidth,
    detailMode,
    updateDetailMode,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    handleInspectorTabChange,
    inspectorWidth,
    inspectorFocusMode,
    setInspectorFocusMode,
    resizingInspector,
    startInspectorResize,
    resetInspectorWidth,
    handleToggleInspectorExpand,
    handleToggleInspectorFocus,
  } = useUawPanelLayout({ bodyRef })

  const [sideQuestion, setSideQuestion] = useState({ quote: '', turnId: '', nonce: 0 })
  const sideQuestionReturnRef = useRef(null)
  const [gitInfo, setGitInfo] = useState(null)
  const [gitLoading, setGitLoading] = useState(false)
  const [gitRefreshTick, setGitRefreshTick] = useState(0)
  const [filePreview, setFilePreview] = useState(null)
  const [filePreviewLoading, setFilePreviewLoading] = useState(false)
  const [filePreviewError, setFilePreviewError] = useState('')
  const [inspectorOpenTabs, setInspectorOpenTabs] = useState([])
  const [inspectorFindTrigger, setInspectorFindTrigger] = useState({ nonce: 0, initialQuery: '' })
  const [globalSearchTrigger, setGlobalSearchTrigger] = useState({ nonce: 0, initialQuery: '' })
  const [inspectorTabCommand, setInspectorTabCommand] = useState({ nonce: 0, action: '' })
  const [goToLineTrigger, setGoToLineTrigger] = useState({ nonce: 0, line: null })
  const [quickOpenState, setQuickOpenState] = useState({ open: false, initialQuery: '' })
  const lastActiveRegionRef = useRef('stage') // 'stage' | 'inspector'

  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const deleteDialog = useRef(null)
  useEffect(() => { if (deleteTarget) deleteDialog.current?.showModal() }, [deleteTarget])
  const [consultModalOpen, setConsultModalOpen] = useState(false)
  const [handoffSource, setHandoffSource] = useState(null)
  const [handoffTargetProvider, setHandoffTargetProvider] = useState('')
  const [createWorktreeRepo, setCreateWorktreeRepo] = useState('')
  const [deleteWorktreeTarget, setDeleteWorktreeTarget] = useState(null)
  const [subtopicModalState, setSubtopicModalState] = useState(null) // { parentSession, bot }
  const [createBotOpen, setCreateBotOpen] = useState(false)

  const activeSessionKeyRef = useRef(activeSessionKey)
  activeSessionKeyRef.current = activeSessionKey
  const activeSessionRef = useRef(activeSession)
  activeSessionRef.current = activeSession
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const sessionLoadAbortRef = useRef(null)
  const lastGitRefreshTickRef = useRef(0)
  const streamRef = useRef(null)

  const orderedProviders = useMemo(() => sortProvidersForDisplay(providers), [providers])
  const providerMap = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers])
  const targetMap = useMemo(() => new Map(targets.map((t) => [t.id, t])), [targets])
  const runnableProviders = useMemo(
    () => providers.filter((p) => !p.capabilities?.readOnly || p.capabilities?.bidirectionalWebBridge || p.id === 'chatgpt-web'),
    [providers],
  )
  const chatgptSessions = useMemo(
    () => sessions.filter((s) => (s.providerId === 'chatgpt-web' || s.capabilities?.webCompanion || s.readOnly) && !s.archived),
    [sessions],
  )
  const activeProviderForReadOnly = activeSession ? providerMap.get(activeSession.providerId) : null
  const isActiveReadOnly = Boolean(
    activeSession &&
      activeSession.readOnly &&
      activeSession.providerId !== 'chatgpt-web' &&
      !activeProviderForReadOnly?.capabilities?.streaming,
  )

  const openSettings = useCallback((tab = 'general', section = '') => {
    openWorkspaceSettings({ workspace: 'agents', tab: tab || 'general', section })
  }, [])

  const openHandoffFor = useCallback((sessionObj, preferredTargetId = '') => {
    setHandoffTargetProvider(preferredTargetId || '')
    setHandoffSource(sessionObj || null)
  }, [])

  const applyBootstrapData = useCallback((data) => {
    if (!data) return
    if (Array.isArray(data.providers)) setProviders(data.providers)
    if (Array.isArray(data.targets)) setTargets(data.targets)
    if (data.targetRuntimes && typeof data.targetRuntimes === 'object') {
      setTargetRuntimes(data.targetRuntimes)
    }
    if (Array.isArray(data.sessions)) setSessions(data.sessions)
    if (Array.isArray(data.recentCwds)) setRecentCwds(data.recentCwds)
    if (Array.isArray(data.customWorkspaces)) setCustomWorkspaces(data.customWorkspaces)
    if (Array.isArray(data.hiddenWorkspaces)) setHiddenWorkspaces(data.hiddenWorkspaces)
    if (Array.isArray(data.customRemoteWorkspaces)) {
      setCustomRemoteWorkspaces(data.customRemoteWorkspaces)
    }
    if (Array.isArray(data.hiddenRemoteWorkspaces)) {
      setHiddenRemoteWorkspaces(data.hiddenRemoteWorkspaces)
    }
    if (data.defaultCwd) setDefaultCwd(data.defaultCwd)
    if (data.homeDir) setHomeDir(data.homeDir)
    if (Array.isArray(data.pendingRequests)) setPendingRequests(data.pendingRequests)
    if (data.worktreeMeta && typeof data.worktreeMeta === 'object') setWorktreeMeta(data.worktreeMeta)
    if (Array.isArray(data.bots)) setBots(data.bots)
    if (Array.isArray(data.automations)) setAutomations(data.automations)
    if (Array.isArray(data.botTemplates)) setBotTemplates(data.botTemplates)
    if (Array.isArray(data.botAccents)) setBotAccents(data.botAccents)
    if (Array.isArray(data.items)) setItems(data.items)
    if (data.companion && typeof data.companion === 'object') {
      setCompanionInfo((prev) => ({ ...(prev || {}), ...data.companion }))
    }
    if (Array.isArray(data.consultLog)) setConsultLog(data.consultLog)
    setLaunchCwd((prev) => {
      if (launchCwdClearedRef.current) return prev
      return prev || data.defaultCwd || ''
    })
    setLaunchProviderId((prev) => {
      const list = data.providers || []
      if (prev && list.some((p) => p.id === prev)) return prev
      const primary = list.filter((p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web')
      const pref = data.preferences?.defaultProviderId
      if (pref && primary.some((p) => p.id === pref)) return pref
      return primary[0]?.id || list[0]?.id || 'codex'
    })
  }, [])

  const loadBootstrap = useCallback(
    async ({ refresh = false, silent = false } = {}) => {
      if (refresh) setRefreshing(true)
      else if (!silent && !getCachedBootstrap()) setBootLoading(true)
      setBootError('')
      try {
        if (refresh) {
          const [bootData, synced] = await Promise.all([
            uawRpc('bootstrap', { refresh: true }),
            uawRpc('sessions.sync', { force: true }).catch(() => null),
          ])
          const merged =
            synced && Array.isArray(synced.sessions)
              ? { ...bootData, sessions: synced.sessions }
              : bootData
          applyBootstrapData(merged)
          const remoteTargets = (merged?.targets || []).filter((t) => t.id !== 'local')
          if (remoteTargets.length > 0) {
            void Promise.allSettled(
              remoteTargets.map((t) =>
                uawRpc('targets.sync', { targetId: t.id, force: true })
                  .then((res) => {
                    if (res?.runtimes && typeof res.runtimes === 'object') {
                      setTargetRuntimes((prev) => ({ ...prev, [t.id]: res.runtimes }))
                    }
                    if (Array.isArray(res?.sessions)) {
                      setSessions(res.sessions)
                    }
                  })
                  .catch(() => {}),
              ),
            )
          }
          return merged
        }
        const data = await prefetchUawBootstrap()
        applyBootstrapData(data)
        return data
      } catch (err) {
        if (!silent || !getCachedBootstrap()) setBootError(err.message)
        return null
      } finally {
        setBootLoading(false)
        setRefreshing(false)
      }
    },
    [applyBootstrapData],
  )

  useEffect(() => {
    return subscribeSharedRuntime((nextRuntime) => {
      setLaunchProviderId(nextRuntime)
    })
  }, [])

  // Lightweight focus/visibility sync so external Codex/Antigravity updates appear promptly
  // even after OS sleep or coalesced FSEvents (fast local SQLite path, throttled to 4s).
  useEffect(() => {
    let lastSyncAt = 0
    const triggerQuickSync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastSyncAt < 4000) return
      lastSyncAt = now
      void uawRpc('sessions.sync', { onlyIfChanged: true }).catch(() => {})
    }
    const onVis = () => {
      if (document.visibilityState === 'visible') triggerQuickSync()
    }
    window.addEventListener('focus', triggerQuickSync)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('focus', triggerQuickSync)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  const openSession = useCallback(async (sessionKey) => {
    setActiveBotStudioId('')
    setAutomationsOpen(false)
    try { sessionLoadAbortRef.current?.abort() } catch {}
    sessionLoadAbortRef.current = null
    if (!sessionKey) {
      activeSessionKeyRef.current = ''
      setActiveSessionKey('')
      setActiveSession(null)
      setSessionLoading(false)
      setSessionError('')
      try { sessionStorage.removeItem('uaw.activeSession') } catch {}
      return
    }
    activeSessionKeyRef.current = sessionKey
    setActiveSessionKey(sessionKey)
    try { sessionStorage.setItem('uaw.activeSession', sessionKey) } catch {}
    setSessionError('')

    const summary = (sessionsRef.current || []).find((s) => s.sessionKey === sessionKey) || null
    const cachedEntry = getCachedSessionDetail(sessionKey)
    const hasCachedDetail = Boolean(cachedEntry?.data && Array.isArray(cachedEntry.data.turns))

    if (hasCachedDetail) {
      const mergedCached = summary
        ? {
            ...cachedEntry.data,
            ...(summary.title ? { title: summary.title } : {}),
            ...(typeof summary.pinned === 'boolean' ? { pinned: summary.pinned } : {}),
            ...(typeof summary.archived === 'boolean' ? { archived: summary.archived } : {}),
            ...(summary.worktreePath !== undefined ? { worktreePath: summary.worktreePath } : {}),
            ...(summary.worktreeBranch !== undefined ? { worktreeBranch: summary.worktreeBranch } : {}),
            ...(summary.status && cachedEntry.data.status !== 'running' ? { status: summary.status } : {}),
          }
        : cachedEntry.data
      setActiveSession(mergedCached)
      setSessionLoading(false)

      // Skip background round-trip if cache is very fresh and sidebar summary hasn't moved
      const summaryMoved = Boolean(
        summary?.updatedAt && cachedEntry.data.updatedAt && summary.updatedAt !== cachedEntry.data.updatedAt,
      )
      const cacheAgeMs = Date.now() - (cachedEntry.cachedAt || 0)
      if (!summaryMoved && cacheAgeMs < 5_000) {
        return
      }
    } else {
      // Immediately switch stage chrome to the clicked session shell instead of leaving the old session frozen on screen
      setActiveSession(summary ? { ...summary, turns: [], __optimistic: true } : null)
      setSessionLoading(true)
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null
    sessionLoadAbortRef.current = controller
    try {
      const inFlightPrefetch = !hasCachedDetail ? getInFlightSessionPrefetch(sessionKey) : null
      const detail =
        (inFlightPrefetch ? await inFlightPrefetch : null) ||
        (await uawRpc('sessions.load', { sessionKey, fast: true }, controller?.signal || null))
      if (controller?.signal?.aborted) return
      if (detail?.sessionKey && Array.isArray(detail?.turns)) {
        setCachedSessionDetail(detail.sessionKey, detail)
      }
      if (Array.isArray(detail?.pendingRequests)) {
        setPendingRequests((prev) => [
          ...prev.filter((r) => r.sessionKey !== sessionKey),
          ...detail.pendingRequests,
        ])
      }
      if (activeSessionKeyRef.current === sessionKey) {
        setActiveSession((prev) => {
          // If a live turn started streaming locally while background revalidation was in flight, keep the live turns
          if (
            hasCachedDetail &&
            prev &&
            prev.sessionKey === sessionKey &&
            prev.status === 'running' &&
            detail?.status !== 'running'
          ) {
            return prev
          }
          if (prev && prev.sessionKey === sessionKey) {
            return mergeOptimisticTurnsIntoSession(detail, prev)
          }
          return detail
        })
      }
    } catch (err) {
      if (err?.name === 'AbortError' || controller?.signal?.aborted) return
      if (activeSessionKeyRef.current === sessionKey && !hasCachedDetail) {
        setSessionError(err.message)
      }
    } finally {
      if (sessionLoadAbortRef.current === controller) {
        sessionLoadAbortRef.current = null
      }
      if (activeSessionKeyRef.current === sessionKey) {
        setSessionLoading(false)
      }
    }
  }, [])

  useEffect(
    () => () => {
      try { sessionLoadAbortRef.current?.abort() } catch {}
      sessionLoadAbortRef.current = null
    },
    [],
  )

  // Initial bootstrap (instant from cache when available) + SSE live connection
  useEffect(() => {
    let alive = true

    const startStream = () => {
      if (!alive || streamRef.current) return
      const unsub = subscribeUawStream({
        onStatus: (st) => alive && setSseStatus(st),
        onEvent: (ev) => {
          if (!alive || !ev) return
          const { type, payload } = ev
          if (type === 'provider.status') {
            const evTargetId = payload.targetId || 'local'
            if (evTargetId === 'local') {
              setProviders((prev) =>
                prev.map((p) => (p.id === payload.providerId ? { ...p, status: payload.status } : p)),
              )
              patchCachedBootstrap((prev) => ({
                ...prev,
                providers: (prev.providers || []).map((p) =>
                  p.id === payload.providerId ? { ...p, status: payload.status } : p,
                ),
              }))
              if (payload.providerId === 'chatgpt-web' && payload.status) {
                const st = payload.status
                const bridgePatch = {
                  ...(typeof st.bridgeConnected === 'boolean' ? { bridgeConnected: st.bridgeConnected } : {}),
                  ...(typeof st.openTabCount === 'number' ? { openTabCount: st.openTabCount } : {}),
                  ...(typeof st.extensionVersion === 'string' && st.extensionVersion
                    ? { extensionVersion: st.extensionVersion }
                    : {}),
                  ...(typeof st.syncedCount === 'number' ? { chatgptSyncedCount: st.syncedCount } : {}),
                }
                if (Object.keys(bridgePatch).length > 0) {
                  setCompanionInfo((prev) => ({ ...(prev || {}), ...bridgePatch }))
                  patchCachedBootstrap((prev) => ({
                    ...prev,
                    companion: { ...(prev.companion || {}), ...bridgePatch },
                  }))
                }
              }
            } else {
              setTargetRuntimes((prev) => ({
                ...prev,
                [evTargetId]: {
                  ...(prev[evTargetId] || {}),
                  [payload.providerId]: {
                    ...(prev[evTargetId]?.[payload.providerId] || {}),
                    status: payload.status,
                  },
                },
              }))
              patchCachedBootstrap((prev) => ({
                ...prev,
                targetRuntimes: {
                  ...(prev.targetRuntimes || {}),
                  [evTargetId]: {
                    ...(prev.targetRuntimes?.[evTargetId] || {}),
                    [payload.providerId]: {
                      ...(prev.targetRuntimes?.[evTargetId]?.[payload.providerId] || {}),
                      status: payload.status,
                    },
                  },
                },
              }))
            }
          } else if (type === 'provider.quota') {
            const evTargetId = payload.targetId || 'local'
            if (evTargetId === 'local') {
              setProviders((prev) =>
                prev.map((p) => (p.id === payload.providerId ? { ...p, quota: payload.quota } : p)),
              )
            } else {
              setTargetRuntimes((prev) => ({
                ...prev,
                [evTargetId]: {
                  ...(prev[evTargetId] || {}),
                  [payload.providerId]: {
                    ...(prev[evTargetId]?.[payload.providerId] || {}),
                    quota: payload.quota,
                  },
                },
              }))
            }
          } else if (type === 'targets.updated') {
            const nextTargets = payload.targets || []
            setTargets(nextTargets)
            patchCachedBootstrap((prev) => ({ ...prev, targets: nextTargets }))
          } else if (type === 'worktrees.updated') {
            if (payload.worktreeMeta && typeof payload.worktreeMeta === 'object') {
              setWorktreeMeta(payload.worktreeMeta)
              patchCachedBootstrap((prev) => ({ ...prev, worktreeMeta: payload.worktreeMeta }))
            }
            setGitRefreshTick((n) => n + 1)
          } else if (type === 'bots.updated') {
            if (Array.isArray(payload.bots)) {
              setBots(payload.bots)
              patchCachedBootstrap((prev) => ({ ...prev, bots: payload.bots }))
            }
          } else if (type === 'automations.updated') {
            if (Array.isArray(payload.automations)) {
              setAutomations(payload.automations)
              patchCachedBootstrap((prev) => ({ ...prev, automations: payload.automations }))
            }
          } else if (type === 'items.updated') {
            if (Array.isArray(payload.items)) {
              setItems(payload.items)
              patchCachedBootstrap((prev) => ({ ...prev, items: payload.items }))
            }
          } else if (type === 'workspaces.updated') {
            if (Array.isArray(payload.customWorkspaces)) setCustomWorkspaces(payload.customWorkspaces)
            if (Array.isArray(payload.hiddenWorkspaces)) setHiddenWorkspaces(payload.hiddenWorkspaces)
            if (Array.isArray(payload.customRemoteWorkspaces)) {
              setCustomRemoteWorkspaces(payload.customRemoteWorkspaces)
            }
            if (Array.isArray(payload.hiddenRemoteWorkspaces)) {
              setHiddenRemoteWorkspaces(payload.hiddenRemoteWorkspaces)
            }
            if (Array.isArray(payload.recentCwds)) setRecentCwds(payload.recentCwds)
            patchCachedBootstrap((prev) => ({
              ...prev,
              customWorkspaces: Array.isArray(payload.customWorkspaces)
                ? payload.customWorkspaces
                : prev.customWorkspaces,
              hiddenWorkspaces: Array.isArray(payload.hiddenWorkspaces)
                ? payload.hiddenWorkspaces
                : prev.hiddenWorkspaces,
              customRemoteWorkspaces: Array.isArray(payload.customRemoteWorkspaces)
                ? payload.customRemoteWorkspaces
                : prev.customRemoteWorkspaces,
              hiddenRemoteWorkspaces: Array.isArray(payload.hiddenRemoteWorkspaces)
                ? payload.hiddenRemoteWorkspaces
                : prev.hiddenRemoteWorkspaces,
              recentCwds: Array.isArray(payload.recentCwds) ? payload.recentCwds : prev.recentCwds,
            }))
          } else if (type === 'sessions.synced') {
            if (Array.isArray(payload.sessions)) {
              setSessions(payload.sessions)
              patchCachedBootstrap((prev) => ({ ...prev, sessions: payload.sessions }))
              const syncedChatGptCount = payload.sessions.filter(
                (s) => (s.providerId === 'chatgpt-web' || s.readOnly) && !s.archived,
              ).length
              setCompanionInfo((prev) =>
                prev ? { ...prev, chatgptSyncedCount: syncedChatGptCount } : prev,
              )
              if (
                activeSessionKeyRef.current &&
                !activeSessionRef.current &&
                payload.sessions.some((s) => s.sessionKey === activeSessionKeyRef.current)
              ) {
                void openSession(activeSessionKeyRef.current)
              }
            }
          } else if ((type === 'consult.started' || type === 'consult.completed') && payload?.record) {
            const rec = payload.record
            setConsultLog((prev) => [rec, ...prev.filter((item) => item.id !== rec.id)].slice(0, 50))
            patchCachedBootstrap((prev) => ({
              ...prev,
              consultLog: [rec, ...(prev.consultLog || []).filter((item) => item.id !== rec.id)].slice(0, 20),
            }))
          } else if (type === 'session.created' && payload.session) {
            setSessions((prev) => [
              payload.session,
              ...prev.filter((s) => s.sessionKey !== payload.session.sessionKey),
            ])
            patchCachedBootstrap((prev) => ({
              ...prev,
              sessions: [
                payload.session,
                ...(prev.sessions || []).filter((s) => s.sessionKey !== payload.session.sessionKey),
              ],
            }))
          } else if (type === 'session.replaced' && payload.session?.sessionKey) {
            const prevKey = payload.previousSessionKey
            const nextSession = payload.session
            const nextKey = nextSession.sessionKey
            setSessions((prev) => {
              const prevIdx = prevKey ? prev.findIndex((s) => s.sessionKey === prevKey) : -1
              const filtered = prev.filter((s) => s.sessionKey !== prevKey && s.sessionKey !== nextKey)
              if (prevIdx >= 0) {
                filtered.splice(Math.min(prevIdx, filtered.length), 0, nextSession)
                return filtered
              }
              return [nextSession, ...filtered]
            })
            if (prevKey) {
              setPendingRequests((prev) => prev.filter((r) => r.sessionKey !== prevKey))
              setDrafts((prev) => {
                if (!(prevKey in prev)) return prev
                const next = { ...prev }
                if (!(nextKey in next)) next[nextKey] = next[prevKey]
                delete next[prevKey]
                return next
              })
              setAttachmentsBySession((prev) => {
                if (!(prevKey in prev)) return prev
                const next = { ...prev }
                if (!(nextKey in next)) next[nextKey] = next[prevKey]
                delete next[prevKey]
                return next
              })
            }
            if (prevKey && activeSessionKeyRef.current === prevKey) {
              activeSessionKeyRef.current = nextKey
              setActiveSessionKey(nextKey)
              setActiveSession(nextSession)
              try { sessionStorage.setItem('uaw.activeSession', nextKey) } catch {}
            }
          } else if (type === 'session.reloaded' && payload.session) {
            if (Array.isArray(payload.session?.pendingRequests)) {
              setPendingRequests((prev) => [
                ...prev.filter((r) => r.sessionKey !== payload.sessionKey),
                ...payload.session.pendingRequests,
              ])
            }
            if (activeSessionKeyRef.current === payload.sessionKey) {
              setActiveSession((prev) =>
                prev && prev.sessionKey === payload.sessionKey
                  ? mergeSessionSnapshotSafely(prev, payload.session, { allowCompletion: true })
                  : payload.session,
              )
            }
          } else if (type === 'stream.gap') {
            void loadBootstrap({ silent: true })
            const curKey = activeSessionKeyRef.current
            if (curKey && !curKey.startsWith('__creating__:')) {
              void uawRpc('sessions.load', { sessionKey: curKey, fast: false })
                .then((fresh) => {
                  if (!fresh) return
                  if (Array.isArray(fresh.pendingRequests)) {
                    setPendingRequests((prev) => [
                      ...prev.filter((r) => r.sessionKey !== curKey),
                      ...fresh.pendingRequests,
                    ])
                  }
                  if (activeSessionKeyRef.current === curKey) {
                    setActiveSession((prev) =>
                      prev && prev.sessionKey === curKey
                        ? mergeSessionSnapshotSafely(prev, fresh, { allowCompletion: true })
                        : fresh,
                    )
                  }
                })
                .catch(() => {})
            }
          } else if (type === 'session.updated') {
            setSessions((prev) =>
              prev.map((s) => (s.sessionKey === payload.sessionKey ? { ...s, ...payload.patch } : s)),
            )
            if (activeSessionKeyRef.current === payload.sessionKey) {
              setActiveSession((prev) => (prev ? { ...prev, ...payload.patch } : prev))
            }
          } else if (type === 'interaction.requested' && payload.request) {
            const nextStatus = payload.request.kind === 'user_input' ? 'waiting_input' : 'waiting_approval'
            setPendingRequests((prev) => [
              ...prev.filter((r) => r.requestId !== payload.request.requestId),
              payload.request,
            ])
            setSessions((prev) =>
              prev.map((s) =>
                s.sessionKey === payload.request.sessionKey
                  ? { ...s, status: nextStatus }
                  : s,
              ),
            )
            if (activeSessionKeyRef.current === payload.request.sessionKey) {
              setActiveSession((prev) => (prev ? { ...prev, status: nextStatus } : prev))
            }
          } else if (type === 'interaction.resolved') {
            setPendingRequests((prev) => prev.filter((r) => r.requestId !== payload.requestId))
            if (payload.sessionKey && payload.nextStatus) {
              setSessions((prev) =>
                prev.map((s) => (s.sessionKey === payload.sessionKey ? { ...s, status: payload.nextStatus } : s)),
              )
              if (activeSessionKeyRef.current === payload.sessionKey) {
                setActiveSession((prev) => (prev ? { ...prev, status: payload.nextStatus } : prev))
              }
            }
          } else if (type === 'session.queue' && payload?.sessionKey && Array.isArray(payload?.queue)) {
            setSessions((prev) =>
              prev.map((s) =>
                s.sessionKey === payload.sessionKey ? { ...s, queuedCount: payload.queue.length } : s,
              ),
            )
            if (activeSessionKeyRef.current === payload.sessionKey) {
              setActiveSession((prev) =>
                prev
                  ? {
                      ...prev,
                      queuedMessages: payload.queue,
                      queuedCount: payload.queue.length,
                    }
                  : prev,
              )
              if (payload.error) {
                setSessionError(`待发队列消息发送失败：${payload.error}`)
              }
            }
          } else if (type === 'provider.config' && payload?.config) {
            const cfg = payload.config
            if (payload.sessionKey) {
              const pending = sessionConfigPendingRef.current.get(payload.sessionKey) || 0
              if (pending === 0) {
                setSessions((prev) =>
                  prev.map((s) =>
                    s.sessionKey === payload.sessionKey
                      ? {
                          ...s,
                          model: cfg?.current?.model ?? s.model,
                          effort: cfg?.current?.effort ?? s.effort,
                        }
                      : s,
                  ),
                )
                if (activeSessionKeyRef.current === payload.sessionKey) {
                  setActiveSession((prev) =>
                    prev && prev.sessionKey === payload.sessionKey
                      ? {
                          ...prev,
                          config: cfg,
                          model: cfg?.current?.model ?? prev.model,
                          effort: cfg?.current?.effort ?? prev.effort,
                          mode: cfg?.current?.mode ?? prev.mode,
                          sandbox: cfg?.current?.sandbox ?? prev.sandbox,
                        }
                      : prev,
                  )
                }
              }
            } else if (
              !activeSessionKeyRef.current &&
              launchConfigPendingRef.current === 0 &&
              payload.providerId === launchProviderIdRef.current &&
              (payload.targetId || 'local') === (launchTargetIdRef.current || 'local')
            ) {
              setLaunchConfig(cfg)
              setLaunchModel(cfg?.current?.model || '')
              setLaunchEffort(cfg?.current?.effort || '')
              setLaunchMode(cfg?.current?.mode || '')
              setLaunchSandbox(cfg?.current?.sandbox || '')
            }
          } else if (type === 'session.event') {
            const { sessionKey, event } = payload
            if (
              event.type === 'turn.started' ||
              event.type === 'turn.completed' ||
              event.type === 'session.status' ||
              event.type === 'session.meta'
            ) {
              setSessions((prev) =>
                prev.map((s) => {
                  if (s.sessionKey !== sessionKey) return s
                  const next = { ...s }
                  if (event.type === 'turn.started') next.status = 'running'
                  else if (event.type === 'turn.completed') {
                    next.status = event.status === 'failed' ? 'error' : 'idle'
                    next.updatedAt = new Date().toISOString()
                  } else if (event.type === 'session.status') next.status = event.status
                  else if (event.type === 'session.meta') {
                    if (event.title) next.title = event.title
                    if (event.externalUrl) next.externalUrl = event.externalUrl
                    if (event.model) next.model = event.model
                  }
                  return next
                }),
              )
            }
            if (activeSessionKeyRef.current === sessionKey) {
              setActiveSession((prev) => applyLiveEventToSession(prev, event))
              if (event.type === 'turn.completed') {
                setGitRefreshTick((n) => n + 1)
              }
            }
          }
        },
      })
      streamRef.current = {
        close: unsub,
        reconnect: () => {
          void loadBootstrap({ silent: true, refresh: true })
        },
      }
    }

    const restoreSavedSession = (data) => {
      if (!activeSessionKeyRef.current) return
      if (data.sessions?.some((s) => s.sessionKey === activeSessionKeyRef.current)) {
        if (!activeSessionRef.current) void openSession(activeSessionKeyRef.current)
      } else if (!data.warming) {
        setActiveSessionKey('')
        setActiveSession(null)
      }
    }

    const cached = getCachedBootstrap()
    if (cached) {
      applyBootstrapData(cached)
      setBootLoading(false)
      restoreSavedSession(cached)
      startStream(cached.seq || 0)
      void loadBootstrap({ silent: true }).then((fresh) => {
        if (alive && fresh) restoreSavedSession(fresh)
      })
    } else {
      loadBootstrap().then((data) => {
        if (!alive || !data) return
        restoreSavedSession(data)
        startStream(data.seq || 0)
      })
    }

    return () => {
      alive = false
      streamRef.current?.close()
      streamRef.current = null
    }
  }, [applyBootstrapData, loadBootstrap, openSession])

  // Listen for cross-workspace jumps ("在 Agent 工作台打开 ↗") and sub-modal actions from UnifiedSettingsHost
  useEffect(() => {
    const onFocusSession = (e) => {
      const key = e?.detail?.sessionKey
      if (key) void openSession(key)
    }
    const onOpenConsultEvent = () => setConsultModalOpen(true)
    const onTargetsChanged = () => void loadBootstrap({ refresh: true })
    window.addEventListener('uaw:focus-session', onFocusSession)
    window.addEventListener('uaw:open-consult', onOpenConsultEvent)
    window.addEventListener('siling:uaw-targets-changed', onTargetsChanged)
    return () => {
      window.removeEventListener('uaw:focus-session', onFocusSession)
      window.removeEventListener('uaw:open-consult', onOpenConsultEvent)
      window.removeEventListener('siling:uaw-targets-changed', onTargetsChanged)
    }
  }, [openSession, loadBootstrap])

  // Load launchpad native config whenever launchProviderId / launchTargetId changes (or becomes ready)
  const launchProviderState =
    launchTargetId !== 'local'
      ? targetRuntimes?.[launchTargetId]?.[launchProviderId]?.status?.state || ''
      : providerMap.get(launchProviderId)?.status?.state || ''
  useEffect(() => {
    if (!launchProviderId || activeSessionKey) return
    setLaunchConfig(null)
    setLaunchModel('')
    setLaunchEffort('')
    setLaunchMode('')
    setLaunchSandbox('')
    if (launchProviderId === 'chatgpt-web') return
    let alive = true
    const seqBeforeFetch = launchConfigSeqRef.current
    uawRpc('config.get', { providerId: launchProviderId, targetId: launchTargetId })
      .then((cfg) => {
        if (!alive || launchConfigSeqRef.current !== seqBeforeFetch) return
        setLaunchConfig(cfg)
        setLaunchModel(cfg?.current?.model || '')
        setLaunchEffort(cfg?.current?.effort || '')
        setLaunchMode(cfg?.current?.mode || '')
        setLaunchSandbox(cfg?.current?.sandbox || '')
      })
      .catch(() => {
        if (alive) setLaunchConfig(null)
      })
    return () => {
      alive = false
    }
  }, [launchProviderId, launchTargetId, activeSessionKey])

  // If launchpad provider finishes warming after initial mount, hydrate config without wiping existing choices
  useEffect(() => {
    if (!launchProviderId || launchProviderId === 'chatgpt-web' || activeSessionKey || launchProviderState !== 'ready') {
      return
    }
    if (launchConfig?.models?.length || launchConfig?.modes?.length) return
    let alive = true
    const seqBeforeFetch = launchConfigSeqRef.current
    uawRpc('config.get', { providerId: launchProviderId, targetId: launchTargetId })
      .then((cfg) => {
        if (!alive || !cfg || launchConfigSeqRef.current !== seqBeforeFetch) return
        setLaunchConfig(cfg)
        setLaunchModel((prev) => prev || cfg?.current?.model || '')
        setLaunchEffort((prev) => prev || cfg?.current?.effort || '')
        setLaunchMode((prev) => prev || cfg?.current?.mode || '')
        setLaunchSandbox((prev) => prev || cfg?.current?.sandbox || '')
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [launchProviderId, launchTargetId, activeSessionKey, launchProviderState, launchConfig])

  // Inspect Git workspace for active session (prefer dynamically bound worktreePath!) or launchpad cwd
  const currentCwd = activeSession ? (activeSession.worktreePath || activeSession.cwd || '') : launchCwd
  const currentTargetId = activeSession?.targetId || launchTargetId || 'local'
  const handleRefreshGit = useCallback(() => {
    setGitRefreshTick((n) => n + 1)
  }, [])
  const handleBindSessionWorktree = useCallback(
    async (sessionKey, worktreePath = '', { source = 'manual', dismissPath = '' } = {}) => {
      if (!sessionKey) return
      const res = await uawRpc('sessions.bindWorktree', {
        sessionKey,
        worktreePath: worktreePath || '',
        source,
        dismissPath,
      })
      const patch = {
        worktreePath: res?.worktreePath || '',
        worktreeBindSource: res?.worktreeBindSource || '',
        worktreeBindReason: res?.worktreeBindReason || '',
        worktreeBranch: res?.worktreeBranch || '',
        worktreeDismissedPaths: res?.worktreeDismissedPaths || [],
      }
      setSessions((prev) => prev.map((s) => (s.sessionKey === sessionKey ? { ...s, ...patch } : s)))
      if (activeSessionKeyRef.current === sessionKey) {
        setActiveSession((prev) => (prev ? { ...prev, ...patch } : prev))
      }
    },
    [],
  )
  const isOptimisticSession = Boolean(activeSession?.__optimistic)
  useEffect(() => {
    if (!currentCwd) {
      setGitInfo(null)
      setGitLoading(false)
      return
    }
    const forceRefresh = gitRefreshTick !== lastGitRefreshTickRef.current
    if (!forceRefresh) {
      const cached = getCachedGitInfo(currentTargetId, currentCwd, 30_000)
      if (cached !== undefined) {
        setGitInfo(cached)
        setGitLoading(false)
        return
      }
      // Do not fire a slow remote SSH `git.inspect` while `sessions.load` is still in flight
      if (sessionLoading || isOptimisticSession) {
        return
      }
    }
    lastGitRefreshTickRef.current = gitRefreshTick
    let alive = true
    setGitLoading(true)
    uawRpc('git.inspect', { cwd: currentCwd, targetId: currentTargetId })
      .then((info) => {
        setCachedGitInfo(currentTargetId, currentCwd, info || null)
        if (alive) setGitInfo(info)
      })
      .catch(() => {
        if (alive) setGitInfo(null)
      })
      .finally(() => {
        if (alive) setGitLoading(false)
      })
    return () => {
      alive = false
    }
  }, [currentCwd, currentTargetId, gitRefreshTick, sessionLoading, isOptimisticSession])

  const handleJumpSession = useCallback((key) => {
    void openSession(key)
  }, [openSession])
  const handleTimelineOpenHandoff = useCallback((s, preferredTarget) => {
    openHandoffFor(s, preferredTarget || '')
  }, [openHandoffFor])
  const handleRespondApproval = useCallback(async (requestId, decision) => {
    await uawRpc('approvals.respond', { requestId, decision })
  }, [])
  const handleRespondUserInput = useCallback(async (requestId, answers) => {
    await uawRpc('userInput.respond', { requestId, answers })
  }, [])

  const rawActiveProviderMeta = activeSession
    ? providerMap.get(activeSession.providerId)
    : providerMap.get(launchProviderId)

  const activeProviderMeta = useMemo(() => {
    if (!rawActiveProviderMeta) return null
    const tId = activeSession ? activeSession.targetId || 'local' : launchTargetId || 'local'
    if (tId === 'local') return rawActiveProviderMeta
    const rt = targetRuntimes?.[tId]?.[rawActiveProviderMeta.id]
    return {
      ...rawActiveProviderMeta,
      status: rt?.status || { state: 'unknown', detail: '远程待探测' },
      quota: rt?.quota !== undefined ? rt.quota : null,
    }
  }, [rawActiveProviderMeta, activeSession, launchTargetId, targetRuntimes])

  const sessionPendingRequests = useMemo(
    () => pendingRequests.filter((r) => r.sessionKey === activeSessionKey),
    [pendingRequests, activeSessionKey],
  )

  const parallelActiveSessions = useMemo(
    () =>
      sessions.filter(
        (s) =>
          !s.archived &&
          (s.status === 'running' || s.status === 'waiting_approval' || s.status === 'waiting_input'),
      ),
    [sessions],
  )

  useEffect(() => {
    setSideQuestion({ quote: '', turnId: '', nonce: 0 })
    sideQuestionReturnRef.current = null
  }, [activeSessionKey])

  const handleOpenSideQuestion = useCallback(
    (sel) => {
      const clean = String(sel?.text || '').trim()
      if (!clean) return
      if (!inspectorOpen || inspectorTab !== 'side-question') {
        sideQuestionReturnRef.current = {
          wasOpen: inspectorOpen,
          prevTab: inspectorTab === 'side-question' ? 'git' : inspectorTab,
        }
      }
      setSideQuestion((prev) => ({
        quote: clean,
        turnId: sel?.turnId || '',
        nonce: prev.nonce + 1,
      }))
      setInspectorOpen(true)
      handleInspectorTabChange('side-question')
    },
    [handleInspectorTabChange, inspectorOpen, inspectorTab],
  )

  const handleCloseSideQuestion = useCallback(() => {
    const ret = sideQuestionReturnRef.current
    sideQuestionReturnRef.current = null
    if (ret) {
      if (!ret.wasOpen) {
        setInspectorOpen(false)
        if (ret.prevTab && ret.prevTab !== 'side-question') {
          handleInspectorTabChange(ret.prevTab)
        }
        return
      }
      if (ret.prevTab && ret.prevTab !== 'side-question') {
        handleInspectorTabChange(ret.prevTab)
        return
      }
    }
    setInspectorOpen(false)
  }, [handleInspectorTabChange])

  const handleClearSideQuestionQuote = useCallback(() => {
    setSideQuestion((prev) => ({ ...prev, quote: '', turnId: '' }))
  }, [])

  const handleInsertToComposer = useCallback(
    (snippet) => {
      const text = String(snippet || '')
      if (!text) return
      const joinSnippet = (prev) => {
        const base = String(prev || '')
        if (!base) return text
        const needsNewline = text.includes('\n') || base.includes('\n')
        const sep = needsNewline ? (base.endsWith('\n') ? '' : '\n') : base.endsWith(' ') ? '' : ' '
        return `${base}${sep}${text}`
      }
      if (activeSessionKey && !isActiveReadOnly) {
        setDrafts((prev) => ({
          ...prev,
          [activeSessionKey]: joinSnippet(prev[activeSessionKey] || ''),
        }))
      } else {
        setLaunchPrompt((prev) => joinSnippet(prev))
      }
      requestAnimationFrame(() => {
        const el = document.querySelector('.uaw-composer-input')
        if (el && typeof el.focus === 'function') {
          el.focus()
        }
      })
    },
    [activeSessionKey, isActiveReadOnly],
  )

  const handleOpenFile = useCallback(
    async ({ filePath, cwd: overrideCwd = '', line = null, endLine = null, preferRender = false }) => {
      setInspectorOpen(true)
      handleInspectorTabChange('files')
      setFilePreviewLoading(true)
      setFilePreviewError('')
      try {
        const res = await uawRpc('files.preview', {
          filePath,
          cwd: overrideCwd || currentCwd,
          line,
          endLine,
          targetId: currentTargetId,
        })
        setFilePreview(res ? { ...res, preferRender: Boolean(preferRender) } : null)
      } catch (err) {
        setFilePreviewError(err.message)
      } finally {
        setFilePreviewLoading(false)
      }
    },
    [currentCwd, currentTargetId, handleInspectorTabChange],
  )

  const handleLaunchNewSession = async (initialPayload = null) => {
    if (creating) return
    setCreating(true)
    setSessionError('')

    const pid = launchProviderId
    const isWebBridge = pid === 'chatgpt-web'
    const tid = isWebBridge ? 'local' : launchTargetId
    const cwd = isWebBridge ? '' : launchCwd
    const model = isWebBridge ? webDraftConfig?.current?.model : launchModel || undefined
    const effort = isWebBridge ? webDraftConfig?.current?.effort : launchEffort || undefined
    const mode = isWebBridge ? undefined : launchMode || undefined
    const sandbox = isWebBridge ? undefined : launchSandbox || undefined
    const hasInitial = Boolean(
      initialPayload &&
        (initialPayload.text ||
          initialPayload.attachments?.length ||
          initialPayload.references?.length ||
          initialPayload.quotes?.length),
    )

    let tempKey = ''
    let optTurn = null
    if (hasInitial) {
      optTurn = createOptimisticTurn({ ...initialPayload, stage: 'creating' })
      tempKey = `__creating__:${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const firstLine = String(initialPayload.text || '')
        .trim()
        .split(/\r?\n/)[0]
        .slice(0, 60)
      const pendingSession = {
        sessionKey: tempKey,
        providerId: pid,
        targetId: tid,
        cwd,
        title: firstLine || '新会话',
        status: 'running',
        model: model || '',
        effort: effort || '',
        mode: mode || '',
        sandbox: sandbox || '',
        config: isWebBridge ? webDraftConfig : launchConfig,
        turns: [optTurn],
        commands: [],
        __optimisticCreate: true,
      }
      activeSessionKeyRef.current = tempKey
      setActiveSessionKey(tempKey)
      setActiveSession(pendingSession)
      setLaunchPrompt('')
      setLaunchAttachments([])
    }

    let created = null
    try {
      created = await uawRpc('sessions.create', {
        providerId: pid,
        targetId: tid,
        cwd,
        model,
        effort,
        mode,
        sandbox,
        rememberAsInitial: !isWebBridge,
      })

      const sendingOptTurn = optTurn ? { ...optTurn, __optimisticStage: 'sending' } : null
      const nextSession = sendingOptTurn ? appendOptimisticTurn(created, sendingOptTurn) : created

      if (tempKey) {
        setDrafts((prev) => {
          if (!(tempKey in prev)) return prev
          const next = { ...prev }
          if (!(created.sessionKey in next) && next[tempKey]) next[created.sessionKey] = next[tempKey]
          delete next[tempKey]
          return next
        })
        setAttachmentsBySession((prev) => {
          if (!(tempKey in prev)) return prev
          const next = { ...prev }
          if (!(created.sessionKey in next) && next[tempKey]?.length) next[created.sessionKey] = next[tempKey]
          delete next[tempKey]
          return next
        })
        setQuotesBySession((prev) => {
          if (!(tempKey in prev)) return prev
          const next = { ...prev }
          if (!(created.sessionKey in next) && next[tempKey]?.length) next[created.sessionKey] = next[tempKey]
          delete next[tempKey]
          return next
        })
      }

      if (!tempKey || activeSessionKeyRef.current === tempKey) {
        activeSessionKeyRef.current = created.sessionKey
        setActiveSessionKey(created.sessionKey)
        setActiveSession(nextSession)
        try { sessionStorage.setItem('uaw.activeSession', created.sessionKey) } catch {}
      }
      if (hasInitial) {
        setSessions((prev) =>
          prev.map((s) => (s.sessionKey === created.sessionKey ? { ...s, status: 'running' } : s)),
        )
        const res = await uawRpc('turns.send', {
          sessionKey: created.sessionKey,
          ...initialPayload,
          model,
          effort,
          mode,
        })
        if (res?.command && !res?.turnId && optTurn) {
          setActiveSession((prev) =>
            prev && prev.sessionKey === created.sessionKey ? removeOptimisticTurn(prev, optTurn.id) : prev,
          )
        }
      } else {
        setLaunchPrompt('')
        setLaunchAttachments([])
      }
    } catch (err) {
      setSessionError(err?.message || '发送失败')
      if (!created) {
        if (tempKey && activeSessionKeyRef.current === tempKey) {
          activeSessionKeyRef.current = ''
          setActiveSessionKey('')
          setActiveSession(null)
          if (hasInitial) {
            setLaunchPrompt((prev) => (prev ? prev : initialPayload.text || ''))
            if (Array.isArray(initialPayload.attachments) && initialPayload.attachments.length > 0) {
              setLaunchAttachments((prev) => (prev.length ? prev : initialPayload.attachments))
            }
          }
        }
      } else if (optTurn) {
        setActiveSession((prev) =>
          prev && prev.sessionKey === created.sessionKey ? removeOptimisticTurn(prev, optTurn.id) : prev,
        )
        setSessions((prev) =>
          prev.map((s) => (s.sessionKey === created.sessionKey && s.status === 'running' ? { ...s, status: 'idle' } : s)),
        )
        if (hasInitial) {
          setDrafts((prev) => (prev[created.sessionKey] ? prev : { ...prev, [created.sessionKey]: initialPayload.text || '' }))
          if (Array.isArray(initialPayload.attachments) && initialPayload.attachments.length > 0) {
            setAttachmentsBySession((prev) =>
              prev[created.sessionKey]?.length ? prev : { ...prev, [created.sessionKey]: initialPayload.attachments },
            )
          }
          if (Array.isArray(initialPayload.quotes) && initialPayload.quotes.length > 0) {
            setQuotesBySession((prev) =>
              prev[created.sessionKey]?.length ? prev : { ...prev, [created.sessionKey]: initialPayload.quotes },
            )
          }
        }
      }
    } finally {
      setCreating(false)
    }
  }

  const handleLaunchConfigChange = useCallback((patch) => {
    if (!patch || typeof patch !== 'object') return
    const targetProvider = launchProviderIdRef.current
    const targetHost = launchTargetIdRef.current || 'local'
    if (patch.model !== undefined) setLaunchModel(patch.model)
    if (patch.effort !== undefined) setLaunchEffort(patch.effort)
    if (patch.mode !== undefined) setLaunchMode(patch.mode)
    if (patch.sandbox !== undefined) setLaunchSandbox(patch.sandbox)
    if (patch.permissionProfile !== undefined && patch.mode === undefined) {
      setLaunchMode(patch.permissionProfile)
    }
    setLaunchConfig((prev) =>
      prev
        ? {
            ...prev,
            current: {
              ...(prev.current || {}),
              ...(patch.model !== undefined ? { model: patch.model } : {}),
              ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
              ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
              ...(patch.sandbox !== undefined ? { sandbox: patch.sandbox } : {}),
            },
          }
        : prev,
    )
    if (!targetProvider || targetProvider === 'chatgpt-web') return
    const seq = ++launchConfigSeqRef.current
    launchConfigPendingRef.current += 1
    launchConfigQueueRef.current = launchConfigQueueRef.current
      .catch(() => {})
      .then(async () => {
        try {
          const updated = await uawRpc('config.update', {
            providerId: targetProvider,
            targetId: targetHost,
            patch,
          })
          if (
            updated &&
            launchConfigSeqRef.current === seq &&
            launchProviderIdRef.current === targetProvider &&
            (launchTargetIdRef.current || 'local') === targetHost
          ) {
            setLaunchConfig(updated)
            setLaunchModel(updated?.current?.model ?? '')
            setLaunchEffort(updated?.current?.effort ?? '')
            setLaunchMode(updated?.current?.mode ?? '')
            setLaunchSandbox(updated?.current?.sandbox ?? '')
          }
        } catch (err) {
          if (launchConfigSeqRef.current === seq) {
            setSessionError(err?.message || '更新初始会话模型配置失败')
          }
        } finally {
          launchConfigPendingRef.current = Math.max(0, launchConfigPendingRef.current - 1)
        }
      })
  }, [])

  const handleSessionConfigChange = (patch) => {
    if (!activeSession || !patch || typeof patch !== 'object') return
    const targetKey = activeSession.sessionKey
    const targetProvider = activeSession.providerId
    const targetHost = activeSession.targetId || 'local'
    const nextSeq = (sessionConfigSeqRef.current.get(targetKey) || 0) + 1
    sessionConfigSeqRef.current.set(targetKey, nextSeq)
    sessionConfigPendingRef.current.set(targetKey, (sessionConfigPendingRef.current.get(targetKey) || 0) + 1)

    // Optimistic update so model/effort selection responds immediately without flicker
    setActiveSession((prev) =>
      prev && prev.sessionKey === targetKey
        ? {
            ...prev,
            model: patch.model !== undefined ? patch.model : prev.model,
            effort: patch.effort !== undefined ? patch.effort : prev.effort,
            mode: patch.mode !== undefined ? patch.mode : prev.mode,
            sandbox: patch.sandbox !== undefined ? patch.sandbox : prev.sandbox,
            config: prev.config
              ? {
                  ...prev.config,
                  current: {
                    ...(prev.config.current || {}),
                    ...(patch.model !== undefined ? { model: patch.model } : {}),
                    ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
                    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
                    ...(patch.sandbox !== undefined ? { sandbox: patch.sandbox } : {}),
                  },
                }
              : prev.config,
          }
        : prev,
    )
    if (patch.model !== undefined || patch.effort !== undefined) {
      setSessions((prev) =>
        prev.map((s) =>
          s.sessionKey === targetKey
            ? {
                ...s,
                ...(patch.model !== undefined ? { model: patch.model } : {}),
                ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
              }
            : s,
        ),
      )
    }

    const prevQueue = sessionConfigQueueRef.current.get(targetKey) || Promise.resolve()
    const nextQueue = prevQueue
      .catch(() => {})
      .then(async () => {
        try {
          const updated = await uawRpc('config.update', {
            providerId: targetProvider,
            targetId: targetHost,
            sessionKey: targetKey,
            patch,
          })
          if (sessionConfigSeqRef.current.get(targetKey) !== nextSeq) return
          if (activeSessionKeyRef.current === targetKey) {
            setActiveSession((prev) =>
              prev && prev.sessionKey === targetKey
                ? {
                    ...prev,
                    config: updated,
                    model: updated?.current?.model ?? prev.model,
                    effort: updated?.current?.effort ?? prev.effort,
                    mode: updated?.current?.mode ?? prev.mode,
                    sandbox: updated?.current?.sandbox ?? prev.sandbox,
                  }
                : prev,
            )
          }
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionKey === targetKey
                ? {
                    ...s,
                    model: updated?.current?.model ?? s.model,
                    effort: updated?.current?.effort ?? s.effort,
                  }
                : s,
            ),
          )
        } catch (err) {
          if (sessionConfigSeqRef.current.get(targetKey) === nextSeq) {
            setSessionError(err.message)
          }
        } finally {
          const left = Math.max(0, (sessionConfigPendingRef.current.get(targetKey) || 1) - 1)
          if (left === 0) sessionConfigPendingRef.current.delete(targetKey)
          else sessionConfigPendingRef.current.set(targetKey, left)
        }
      })
    sessionConfigQueueRef.current.set(targetKey, nextQueue)
    return nextQueue
  }

  const handlePinSession = useCallback(async (sessionKey, pinned) => {
    const nextPinned = Boolean(pinned)
    const prevPinned = !nextPinned
    setSessions((prev) =>
      prev.map((s) => (s.sessionKey === sessionKey ? { ...s, pinned: nextPinned } : s)),
    )
    setActiveSession((prev) =>
      prev && prev.sessionKey === sessionKey ? { ...prev, pinned: nextPinned } : prev,
    )
    try {
      await uawRpc('sessions.updateMeta', { sessionKey, pinned: nextPinned })
    } catch (err) {
      setSessions((prev) =>
        prev.map((s) => (s.sessionKey === sessionKey ? { ...s, pinned: prevPinned } : s)),
      )
      setActiveSession((prev) =>
        prev && prev.sessionKey === sessionKey ? { ...prev, pinned: prevPinned } : prev,
      )
      setSessionError(err.message)
      throw err
    }
  }, [])

  const handleRenameSession = useCallback(async (sessionKey, title) => {
    const clean = String(title || '').trim()
    if (!clean) return
    setSessions((prev) =>
      prev.map((s) => (s.sessionKey === sessionKey ? { ...s, title: clean } : s)),
    )
    setActiveSession((prev) =>
      prev && prev.sessionKey === sessionKey ? { ...prev, title: clean } : prev,
    )
    await uawRpc('sessions.updateMeta', { sessionKey, title: clean })
  }, [])

  const handleArchiveSession = useCallback(
    async (sessionKey, archived) => {
      const nextArchived = Boolean(archived)
      try {
        await uawRpc('sessions.updateMeta', { sessionKey, archived: nextArchived })
      } catch (err) { setSessionError(err.message); return }
      setSessions((prev) =>
        prev.map((s) => (s.sessionKey === sessionKey ? { ...s, archived: nextArchived } : s)),
      )
      if (nextArchived && activeSessionKeyRef.current === sessionKey) {
        setActiveSessionKey('')
        setActiveSession(null)
        try { sessionStorage.removeItem('uaw.activeSession') } catch {}
      }
    },
    [],
  )

  const handleDeleteChat = useCallback(async session => {
    setDeleting(true)
    try {
      await uawRpc('chatgpt.delete', { sessionKey: session.sessionKey })
      setSessions(prev => prev.filter(s => s.sessionKey !== session.sessionKey))
      if (activeSessionKeyRef.current === session.sessionKey) {
        setActiveSessionKey('')
        setActiveSession(null)
        try { sessionStorage.removeItem('uaw.activeSession') } catch {}
      }
    } catch (err) { setSessionError(err.message) }
    finally { setDeleting(false); setDeleteTarget(null) }
  }, [])

  const handleAddWorkspace = useCallback(async (path, targetId = 'local') => {
    const res = await uawRpc('workspaces.add', { path, targetId: targetId || 'local' })
    if (Array.isArray(res?.customWorkspaces)) setCustomWorkspaces(res.customWorkspaces)
    if (Array.isArray(res?.hiddenWorkspaces)) setHiddenWorkspaces(res.hiddenWorkspaces)
    if (Array.isArray(res?.customRemoteWorkspaces)) setCustomRemoteWorkspaces(res.customRemoteWorkspaces)
    if (Array.isArray(res?.hiddenRemoteWorkspaces)) setHiddenRemoteWorkspaces(res.hiddenRemoteWorkspaces)
    if (Array.isArray(res?.recentCwds)) setRecentCwds(res.recentCwds)
    return res
  }, [])

  const handleRemoveWorkspace = useCallback(async (path, opts = {}) => {
    const res = await uawRpc('workspaces.remove', {
      path,
      targetId: opts?.targetId || 'local',
      archiveSessions: Boolean(opts?.archiveSessions),
    })
    if (Array.isArray(res?.customWorkspaces)) setCustomWorkspaces(res.customWorkspaces)
    if (Array.isArray(res?.hiddenWorkspaces)) setHiddenWorkspaces(res.hiddenWorkspaces)
    if (Array.isArray(res?.customRemoteWorkspaces)) setCustomRemoteWorkspaces(res.customRemoteWorkspaces)
    if (Array.isArray(res?.hiddenRemoteWorkspaces)) setHiddenRemoteWorkspaces(res.hiddenRemoteWorkspaces)
    if (Array.isArray(res?.recentCwds)) setRecentCwds(res.recentCwds)
    return res
  }, [])

  const handleRestoreWorkspace = useCallback(async (path, opts = {}) => {
    const res = await uawRpc('workspaces.restore', {
      path,
      targetId: opts?.targetId || 'local',
      unarchiveSessions: Boolean(opts?.unarchiveSessions),
    })
    if (Array.isArray(res?.customWorkspaces)) setCustomWorkspaces(res.customWorkspaces)
    if (Array.isArray(res?.hiddenWorkspaces)) setHiddenWorkspaces(res.hiddenWorkspaces)
    if (Array.isArray(res?.customRemoteWorkspaces)) setCustomRemoteWorkspaces(res.customRemoteWorkspaces)
    if (Array.isArray(res?.hiddenRemoteWorkspaces)) setHiddenRemoteWorkspaces(res.hiddenRemoteWorkspaces)
    if (Array.isArray(res?.recentCwds)) setRecentCwds(res.recentCwds)
    return res
  }, [])

  const handleSyncTarget = useCallback(async (targetId) => {
    if (!targetId || targetId === 'local') return null
    const res = await uawRpc('targets.sync', { targetId, force: true })
    if (res?.runtimes && typeof res.runtimes === 'object') {
      setTargetRuntimes((prev) => ({ ...prev, [targetId]: res.runtimes }))
    }
    if (Array.isArray(res?.sessions)) {
      setSessions(res.sessions)
    }
    return res
  }, [])

  const handleTargetSaved = useCallback(async () => {
    const res = await uawRpc('targets.list')
    const nextTargets = Array.isArray(res?.targets) ? res.targets : []
    setTargets(nextTargets)
    patchCachedBootstrap((prev) => ({ ...prev, targets: nextTargets }))
    return nextTargets
  }, [])

  const handleBranchTurn = useCallback(async ({ turnId = null, turnIndex = null } = {}) => {
    const current = activeSessionRef.current
    if (!current?.sessionKey) return null
    setSessionError('')
    try {
      const forked = await uawRpc('sessions.fork', {
        sessionKey: current.sessionKey,
        turnId,
        turnIndex,
      })
      setActiveBotStudioId('')
      setAutomationsOpen(false)
      setActiveSessionKey(forked.sessionKey)
      setActiveSession(forked)
      setSessions((prev) => [forked, ...prev.filter((s) => s.sessionKey !== forked.sessionKey)])
      try { sessionStorage.setItem('uaw.activeSession', forked.sessionKey) } catch {}
      return forked
    } catch (err) {
      setSessionError(err.message)
      throw err
    }
  }, [])

  const handleEditResendTurn = useCallback(async ({ turnId = null, turnIndex = null, turnSource = null, text = '', attachments = [], quotes = [] } = {}) => {
    const current = activeSessionRef.current
    if (!current?.sessionKey) return null
    setSessionError('')
    try {
      const res = await uawRpc('turns.editResend', {
        sessionKey: current.sessionKey,
        turnId,
        turnIndex,
        turnSource,
        text,
        attachments,
        quotes,
      })
      if (res?.session) {
        const prevKey = res.previousSessionKey || current.sessionKey
        const nextKey = res.session.sessionKey
        setActiveBotStudioId('')
        setAutomationsOpen(false)
        if (nextKey !== prevKey) {
          const alreadySwitched = activeSessionKeyRef.current === nextKey
          activeSessionKeyRef.current = nextKey
          setActiveSessionKey(nextKey)
          if (!alreadySwitched) {
            setActiveSession(res.session)
          }
          try { sessionStorage.setItem('uaw.activeSession', nextKey) } catch {}
          setSessions((prev) => {
            const prevIdx = prev.findIndex((s) => s.sessionKey === prevKey)
            const filtered = prev.filter((s) => s.sessionKey !== prevKey && s.sessionKey !== nextKey)
            if (prevIdx >= 0) {
              filtered.splice(Math.min(prevIdx, filtered.length), 0, res.session)
              return filtered
            }
            return [res.session, ...filtered]
          })
        } else {
          if (res.mode !== 'resend_in_place') {
            setActiveSession(res.session)
          }
          setSessions((prev) => [
            res.session,
            ...prev.filter((s) => s.sessionKey !== nextKey),
          ])
        }
      }
      return res
    } catch (err) {
      setSessionError(err.message)
      throw err
    }
  }, [])

  const focusComposerInput = useCallback(() => {
    setTimeout(() => {
      const el = document.querySelector('.uaw-composer-input')
      if (el && typeof el.focus === 'function') {
        el.focus()
        try {
          el.selectionStart = el.value.length
          el.selectionEnd = el.value.length
        } catch {}
      }
    }, 40)
  }, [])

  const handleQuoteSelection = useCallback(
    (sel) => {
      const key = activeSessionKeyRef.current
      const text = String(sel?.text || '').trim()
      if (!key || !text) return
      setQuotesBySession((prev) => {
        const list = Array.isArray(prev[key]) ? prev[key] : []
        const nextList = appendUniqueQuote(list, sel)
        if (nextList === list) return prev
        return { ...prev, [key]: nextList }
      })
      focusComposerInput()
    },
    [focusComposerInput],
  )

  const handleApplyConsultPrompt = useCallback(
    (text) => {
      const next = String(text || '')
      setConsultModalOpen(false)
      if (activeSessionKeyRef.current && !isActiveReadOnly) {
        setDrafts((prev) => ({ ...prev, [activeSessionKeyRef.current]: next }))
      } else {
        if (isActiveReadOnly) {
          setActiveSessionKey('')
          setActiveSession(null)
          try { sessionStorage.removeItem('uaw.activeSession') } catch {}
        }
        setLaunchPrompt(next)
      }
      focusComposerInput()
    },
    [isActiveReadOnly, focusComposerInput],
  )

  const handleSendConsultPrompt = async (text) => {
    const clean = String(text || '').trim()
    setConsultModalOpen(false)
    if (!clean) return
    if (activeSessionKeyRef.current && !activeSessionKeyRef.current.startsWith('__creating__:') && !isActiveReadOnly) {
      const key = activeSessionKeyRef.current
      const runningNow =
        activeSessionRef.current?.status === 'running' ||
        activeSessionRef.current?.status === 'waiting_approval'
      setDrafts((prev) => ({ ...prev, [key]: '' }))
      if (runningNow) {
        await uawRpc('turns.enqueue', { sessionKey: key, text: clean })
      } else {
        const optTurn = createOptimisticTurn({ text: clean, stage: 'sending' })
        setActiveSession((prev) =>
          prev && prev.sessionKey === key ? appendOptimisticTurn(prev, optTurn) : prev,
        )
        setSessions((prev) => prev.map((s) => (s.sessionKey === key ? { ...s, status: 'running' } : s)))
        try {
          await uawRpc('turns.send', { sessionKey: key, text: clean })
        } catch (err) {
          setActiveSession((prev) =>
            prev && prev.sessionKey === key ? removeOptimisticTurn(prev, optTurn.id) : prev,
          )
          setSessions((prev) =>
            prev.map((s) => (s.sessionKey === key && s.status === 'running' ? { ...s, status: 'idle' } : s)),
          )
          setSessionError(err?.message || '发送失败')
          setDrafts((prev) => (prev[key] ? prev : { ...prev, [key]: clean }))
        }
      }
    } else {
      if (isActiveReadOnly) {
        setActiveSessionKey('')
        setActiveSession(null)
        try { sessionStorage.removeItem('uaw.activeSession') } catch {}
      }
      await handleLaunchNewSession({ text: clean })
    }
  }

  const activeTarget = targetMap.get(currentTargetId)
  const activeTargetName = activeTarget?.name || currentTargetId
  const heroTarget = targetMap.get(launchTargetId)
  const isHeroChatGptWeb = launchProviderId === 'chatgpt-web'
  const heroChatGptOnline = Boolean(
    activeProviderMeta?.status?.bridgeConnected ?? companionInfo?.bridgeConnected,
  )
  const heroChatGptTabs =
    typeof activeProviderMeta?.status?.openTabCount === 'number'
      ? activeProviderMeta.status.openTabCount
      : typeof companionInfo?.openTabCount === 'number'
        ? companionInfo.openTabCount
        : 0
  const isHeroRemote = launchTargetId !== 'local' && !isHeroChatGptWeb
  const heroBadgeText = isHeroChatGptWeb
    ? heroChatGptOnline
      ? '双向桥接在线'
      : '等待扩展连接'
    : isHeroRemote
      ? activeProviderMeta?.status?.state === 'ready'
        ? `远程就绪 · ${heroTarget?.name || launchTargetId}`
        : activeProviderMeta?.status?.state === 'unavailable'
          ? `远程未就绪 · ${heroTarget?.name || launchTargetId}`
          : `SSH 远程 · ${heroTarget?.name || launchTargetId}`
      : activeProviderMeta?.status?.account?.planType ||
        (activeProviderMeta?.status?.state === 'ready' ? '原生就绪' : activeProviderMeta?.protocol || '原生接入')

  const launchCwdChoices = useMemo(() => {
    const norm = (p) => String(p || '').trim().replace(/\/+$/, '') || (String(p || '').trim() === '/' ? '/' : '')
    if (launchTargetId && launchTargetId !== 'local') {
      const hiddenSet = new Set(
        (hiddenRemoteWorkspaces || [])
          .filter((item) => item.targetId === launchTargetId)
          .map((item) => norm(item.path))
          .filter(Boolean),
      )
      const seen = new Set()
      const list = []
      const pushRemote = (rawPath, subLabel) => {
        const np = norm(rawPath)
        if (!np || seen.has(np) || hiddenSet.has(np)) return
        seen.add(np)
        list.push({ path: np, label: shortCwd(np), sub: subLabel || np, isWorktree: false, isRemote: true })
      }
      for (const r of customRemoteWorkspaces || []) {
        if (r.targetId === launchTargetId) pushRemote(r.path, r.path)
      }
      if (heroTarget?.remoteCwd) pushRemote(heroTarget.remoteCwd, `${heroTarget.remoteCwd} · 默认目录`)
      for (const s of sessions || []) {
        if ((s.targetId || 'local') === launchTargetId && !s.archived && s.cwd) {
          pushRemote(s.cwd, s.cwd)
        }
      }
      return list
    }
    const hiddenSet = new Set((hiddenWorkspaces || []).map(norm).filter(Boolean))
    const seen = new Set()
    const list = []
    for (const c of customWorkspaces || []) {
      const nc = norm(c)
      if (nc && !seen.has(nc) && !hiddenSet.has(nc)) {
        seen.add(nc)
        list.push({ path: nc, label: shortCwd(nc), sub: nc, isWorktree: false })
      }
    }
    for (const w of gitInfo?.worktrees || []) {
      const nw = norm(w.path)
      if (nw && !seen.has(nw) && !hiddenSet.has(nw)) {
        seen.add(nw)
        list.push({ path: nw, label: shortCwd(nw), sub: w.branch || 'worktree', isWorktree: true })
      }
    }
    for (const c of recentCwds) {
      const nc = norm(c)
      if (nc && !seen.has(nc) && !hiddenSet.has(nc)) {
        seen.add(nc)
        list.push({ path: nc, label: shortCwd(nc), sub: nc, isWorktree: false })
      }
    }
    return list
  }, [
    launchTargetId,
    heroTarget?.remoteCwd,
    customRemoteWorkspaces,
    hiddenRemoteWorkspaces,
    sessions,
    customWorkspaces,
    hiddenWorkspaces,
    gitInfo?.worktrees,
    recentCwds,
  ])

  const handleSessionAttachmentsChange = useCallback((updater) => {
    const key = activeSessionKeyRef.current
    if (!key) return
    setAttachmentsBySession((prev) => {
      const cur = Array.isArray(prev[key]) ? prev[key] : []
      const next = typeof updater === 'function' ? updater(cur) : updater
      return { ...prev, [key]: Array.isArray(next) ? next : [] }
    })
  }, [])

  const heroComposerDisabled =
    creating ||
    (launchTargetId !== 'local'
      ? !providerSupportsTargetObj(rawActiveProviderMeta, heroTarget) ||
        targetRuntimes?.[launchTargetId]?.[launchProviderId]?.status?.state === 'unavailable'
      : activeProviderMeta?.status?.state === 'unavailable')
  const sessionComposerDisabled = !activeSession || activeSession.__optimistic || sessionLoading
  const hasComposerVisible = !bootLoading && !bootError && !automationsOpen && !activeBotStudioId
  const isAnyLocalModalOpen = Boolean(
    consultModalOpen ||
      handoffSource ||
      createWorktreeRepo ||
      deleteWorktreeTarget ||
      subtopicModalState ||
      createBotOpen ||
      deleteTarget ||
      quickOpenState.open,
  )
  const activeComposerIsChatGptWeb = activeSessionKey
    ? activeSession?.providerId === 'chatgpt-web'
    : isHeroChatGptWeb
  const activeComposerDisabled = activeSessionKey ? sessionComposerDisabled : heroComposerDisabled
  const canAcceptWorkspaceFileDrop = Boolean(
    _isActive &&
      hasComposerVisible &&
      !isAnyLocalModalOpen &&
      !activeComposerDisabled &&
      !activeComposerIsChatGptWeb,
  )
  const workspaceUnsupportedDropReason =
    _isActive &&
    hasComposerVisible &&
    !isAnyLocalModalOpen &&
    !activeComposerDisabled &&
    activeComposerIsChatGptWeb
      ? '请切换至 DSH / Codex / Antigravity，或在 ChatGPT 网页中直接上传'
      : ''

  const { isDragActive: isWorkspaceFileDrag, dropZoneProps: workspaceDropProps } = useFileDropZone({
    enabled: canAcceptWorkspaceFileDrop,
    preventNavigation: Boolean(_isActive),
    stopPropagation: false,
    unsupportedReason: workspaceUnsupportedDropReason,
    onDropFiles: (dropRes) => {
      const targetComposer = activeSessionKeyRef.current
        ? sessionComposerRef.current
        : heroComposerRef.current
      void targetComposer?.addFiles?.(dropRes)
    },
  })

  // In-page keyword search (`⌘F` / `Ctrl+F`) via shared `useUawFind` hook
  const hasBlockingModalOpen = useCallback(() => {
    if (isAnyLocalModalOpen) return true
    if (typeof document === 'undefined') return false
    return Boolean(
      document.querySelector(
        '.uaw-modal-backdrop, .siling-settings-backdrop, .uaw-img-lightbox, dialog[open], [role="dialog"][aria-modal="true"]',
      ),
    )
  }, [isAnyLocalModalOpen])

  const {
    findOpen,
    findCaseSensitive,
    activeFindQuery,
    openFindBar,
    closeFindBar,
    stepFindMatch,
    findBarProps,
  } = useUawFind({
    containerRef: stageRef,
    active: _isActive,
    scopeKey: `${activeSessionKey}|${automationsOpen ? '1' : '0'}|${activeBotStudioId}`,
    contentDeps: [activeSession, sessionLoading, detailMode, bootLoading],
    isBlocked: hasBlockingModalOpen,
    enableShortcut: false,
  })

  const handleOpenGlobalSearch = useCallback(
    (prefill = '') => {
      let seed = typeof prefill === 'string' ? prefill.trim() : ''
      if (!seed && typeof window !== 'undefined') {
        const sel = window.getSelection?.()
        const rawSel = sel && !sel.isCollapsed ? String(sel.toString() || '').trim() : ''
        if (rawSel && rawSel.length <= 120 && !/[\r\n]/.test(rawSel)) {
          seed = rawSel
        }
      }
      setInspectorOpen(true)
      handleInspectorTabChange('files')
      lastActiveRegionRef.current = 'inspector'
      setGlobalSearchTrigger((prev) => ({ nonce: prev.nonce + 1, initialQuery: seed }))
    },
    [handleInspectorTabChange],
  )

  const handleOpenQuickOpen = useCallback((initialQuery = '') => {
    setQuickOpenState({ open: true, initialQuery: typeof initialQuery === 'string' ? initialQuery : '' })
  }, [])

  const handleTriggerInspectorFind = useCallback(() => {
    let seed = ''
    if (typeof window !== 'undefined') {
      const sel = window.getSelection?.()
      const rawSel = sel && !sel.isCollapsed ? String(sel.toString() || '').trim() : ''
      if (rawSel && rawSel.length <= 120 && !/[\r\n]/.test(rawSel)) {
        const anchorNode = sel.anchorNode
        const anchorEl = anchorNode?.nodeType === 1 ? anchorNode : anchorNode?.parentElement
        if (anchorEl?.closest?.('[data-uaw-inspector]') && !anchorEl.closest('input, textarea')) {
          seed = rawSel
        }
      }
    }
    setInspectorFindTrigger((prev) => ({ nonce: prev.nonce + 1, initialQuery: seed }))
  }, [])

  useEffect(() => {
    if (!_isActive) return undefined
    const onKeyDown = (e) => {
      if (e.defaultPrevented) return
      const keyLower = String(e.key || '').toLowerCase()
      const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement
      const inInspector =
        Boolean(inspectorOpen) &&
        (Boolean(inspectorFocusMode) ||
          Boolean(targetEl?.closest?.('[data-uaw-inspector]')) ||
          lastActiveRegionRef.current === 'inspector')

      // 1. Global Workspace Search (`⇧⌘F` / `Ctrl+Shift+F`)
      const isGlobalSearchShortcut = (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && keyLower === 'f'
      if (isGlobalSearchShortcut) {
        if (hasBlockingModalOpen()) return
        e.preventDefault()
        handleOpenGlobalSearch('')
        return
      }

      // 2. Quick Open File Palette (`⌘P` / `Ctrl+P`)
      const isQuickOpenShortcut = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && keyLower === 'p'
      if (isQuickOpenShortcut) {
        if (hasBlockingModalOpen()) return
        if (e.ctrlKey && !e.metaKey && targetEl?.closest?.('.xterm')) return
        e.preventDefault()
        handleOpenQuickOpen('')
        return
      }

      // 3. Go to Line (`⌃G` when reading code in Files tab)
      const isGoToLineShortcut = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && keyLower === 'g'
      if (isGoToLineShortcut && inspectorOpen && inspectorTab === 'files' && filePreview && !targetEl?.closest?.('.xterm')) {
        if (hasBlockingModalOpen()) return
        e.preventDefault()
        handleOpenQuickOpen(':')
        return
      }

      // 4. Toggle Full-Canvas Code Focus Mode (`⇧⌘\` / `Ctrl+Shift+\`)
      const isFocusToggleShortcut =
        (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && (e.code === 'Backslash' || e.key === '\\' || e.key === '|')
      if (isFocusToggleShortcut) {
        if (hasBlockingModalOpen()) return
        e.preventDefault()
        setInspectorOpen(true)
        setInspectorFocusMode((v) => !v)
        return
      }

      // 5. Inspector Open-Tab Navigation (`⌥[` prev, `⌥]` next, `⌥W` close active tab)
      if (inInspector && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        const isEditable = Boolean(targetEl?.closest?.('input, textarea, [contenteditable="true"], .xterm'))
        if (!isEditable && (inspectorTab === 'files' || inspectorTab === 'git')) {
          if (e.code === 'BracketLeft') {
            e.preventDefault()
            setInspectorTabCommand((prev) => ({ nonce: prev.nonce + 1, action: 'prevTab' }))
            return
          }
          if (e.code === 'BracketRight') {
            e.preventDefault()
            setInspectorTabCommand((prev) => ({ nonce: prev.nonce + 1, action: 'nextTab' }))
            return
          }
          if (e.code === 'KeyW') {
            e.preventDefault()
            setInspectorTabCommand((prev) => ({ nonce: prev.nonce + 1, action: 'closeTab' }))
            return
          }
        }
      }

      // 6. Context-Aware In-Tab Find (`⌘F` / `Ctrl+F`):
      //    Inside Inspector (`files` / `git`) or Focus Mode -> searches active code/diff tab;
      //    Otherwise -> searches conversation timeline stage.
      const isFindShortcut = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && keyLower === 'f'
      if (isFindShortcut) {
        if (hasBlockingModalOpen()) return
        if (e.ctrlKey && !e.metaKey && targetEl?.closest?.('.xterm')) return
        e.preventDefault()
        if (inInspector && (inspectorTab === 'files' || inspectorTab === 'git')) {
          handleTriggerInspectorFind()
        } else {
          openFindBar()
        }
        return
      }

      if (!findOpen) return

      const isStepShortcut =
        ((e.metaKey || e.ctrlKey) && !e.altKey && keyLower === 'g') ||
        (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'F3')
      if (isStepShortcut) {
        if (hasBlockingModalOpen()) return
        e.preventDefault()
        stepFindMatch(e.shiftKey ? -1 : 1)
        return
      }

      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (hasBlockingModalOpen()) return
        const activeEl = document.activeElement
        if (
          activeEl &&
          !activeEl.closest?.('[data-uaw-find-bar]') &&
          activeEl.closest?.('.uaw-msg-user.is-editing, .uaw-sq-panel, .uaw-menu-pop')
        ) {
          return
        }
        e.preventDefault()
        closeFindBar()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    _isActive,
    findOpen,
    inspectorOpen,
    inspectorFocusMode,
    inspectorTab,
    filePreview,
    hasBlockingModalOpen,
    openFindBar,
    closeFindBar,
    stepFindMatch,
    handleOpenGlobalSearch,
    handleOpenQuickOpen,
    handleTriggerInspectorFind,
  ])

  return (
    <div
      className={
        'uaw-root' +
        (resizingSidebar || resizingInspector ? ' is-resizing' : '') +
        (isWorkspaceFileDrag ? ' is-file-dragging' : '')
      }
      data-uaw-workspace
      {...workspaceDropProps}
    >
      {/* Fixed Full-Width 44px Top Bar */}
      <UawTopbar
        onOrdinary={onOrdinary}
        onLibrary={onLibrary}
        onMail={onMail}
        onPersonal={onPersonal}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        automationsOpen={automationsOpen}
        activeBotStudioId={activeBotStudioId}
        bots={bots}
        onOpenBotStudio={setActiveBotStudioId}
        activeSession={activeSession}
        activeProviderMeta={activeProviderMeta}
        gitInfo={gitInfo}
        onOpenSession={(key) => void openSession(key)}
        onOpenGitInspector={() => {
          setInspectorTab('git')
          setInspectorOpen(true)
        }}
        sseStatus={sseStatus}
        onReconnectStream={() => streamRef.current?.reconnect()}
        parallelActiveSessions={parallelActiveSessions}
        detailMode={detailMode}
        onDetailModeChange={updateDetailMode}
        findOpen={findOpen}
        onToggleFind={() => (findOpen ? closeFindBar() : openFindBar())}
        runnableProvidersCount={runnableProviders.length}
        onOpenConsult={() => setConsultModalOpen(true)}
        onForkSession={async () => {
          if (!activeSession) return
          try {
            setSessionError('')
            const forked = await uawRpc('sessions.fork', { sessionKey: activeSession.sessionKey })
            setActiveSessionKey(forked.sessionKey)
            setActiveSession(forked)
            setSessions((prev) => [forked, ...prev.filter((s) => s.sessionKey !== forked.sessionKey)])
            try { sessionStorage.setItem('uaw.activeSession', forked.sessionKey) } catch {}
          } catch (err) {
            setSessionError(err.message)
          }
        }}
        onOpenSubtopic={() => {
          if (!activeSession) return
          setSubtopicModalState({
            parentSession: activeSession,
            bot: activeSession.botId ? bots.find((b) => b.id === activeSession.botId) || null : null,
          })
        }}
        onOpenHandoff={() => openHandoffFor(activeSession, '')}
        inspectorOpen={inspectorOpen}
        inspectorFocusMode={inspectorFocusMode}
        onRestoreChat={() => setInspectorFocusMode(false)}
        onToggleInspector={() =>
          setInspectorOpen((v) => {
            if (v) setInspectorFocusMode(false)
            return !v
          })
        }
      />

      {/* Main Horizontal Workspace Body: Resizable Sidebar + Stage + Optional Inspector */}
      <div
        className={'uaw-body' + (inspectorOpen && inspectorFocusMode ? ' is-inspector-focus' : '')}
        ref={bodyRef}
        onPointerDownCapture={(e) => {
          const el = e.target?.nodeType === 1 ? e.target : e.target?.parentElement
          if (el?.closest?.('[data-uaw-inspector]')) {
            lastActiveRegionRef.current = 'inspector'
          } else if (el?.closest?.('.uaw-stage')) {
            lastActiveRegionRef.current = 'stage'
          }
        }}
        onFocusCapture={(e) => {
          const el = e.target?.nodeType === 1 ? e.target : e.target?.parentElement
          if (el?.closest?.('[data-uaw-inspector]')) {
            lastActiveRegionRef.current = 'inspector'
          } else if (el?.closest?.('.uaw-stage')) {
            lastActiveRegionRef.current = 'stage'
          }
        }}
      >
        {(sidebarOpen || inspectorOpen) && (
          <div
            className="uaw-mobile-backdrop"
            aria-hidden="true"
            onClick={() => {
              setSidebarOpen(false)
              setInspectorOpen(false)
            }}
          />
        )}
        {sidebarOpen && (
          <>
            <UawSidebar
              width={sidebarWidth}
              providers={orderedProviders}
              sessions={sessions}
              targets={targets}
              targetRuntimes={targetRuntimes}
              homeDir={homeDir}
              defaultCwd={defaultCwd}
              customWorkspaces={customWorkspaces}
              hiddenWorkspaces={hiddenWorkspaces}
              customRemoteWorkspaces={customRemoteWorkspaces}
              hiddenRemoteWorkspaces={hiddenRemoteWorkspaces}
              worktreeMeta={worktreeMeta}
              liveWorktrees={gitInfo?.worktrees || []}
              bots={bots}
              automations={automations}
              items={items}
              activeSessionKey={activeSessionKey}
              activeBotStudioId={activeBotStudioId}
              automationsOpen={automationsOpen}
              selectedNewProviderId={launchProviderId}
              sseStatus={sseStatus}
              refreshing={refreshing}
              onSelectSession={(key) => {
                closeDrawerOnMobile()
                void openSession(key)
              }}
              onOpenAutomations={() => {
                closeDrawerOnMobile()
                setActiveBotStudioId('')
                setAutomationsOpen(true)
              }}
              onStartNew={(pid) => {
                closeDrawerOnMobile()
                setActiveBotStudioId('')
                setAutomationsOpen(false)
                if (pid) {
                  setLaunchProviderId(pid)
                  if (launchTargetId !== 'local') {
                    const p = providerMap.get(pid)
                    if (!providerSupportsTargetObj(p, heroTarget)) {
                      setLaunchTargetId('local')
                    }
                  }
                }
                setActiveSessionKey('')
                setActiveSession(null)
                setSessionError('')
                try { sessionStorage.removeItem('uaw.activeSession') } catch {}
              }}
              onStartNewInProject={(cwd, targetId = 'local') => {
                closeDrawerOnMobile()
                setActiveBotStudioId('')
                setAutomationsOpen(false)
                const nextTargetId = targetId || 'local'
                setLaunchTargetId(nextTargetId)
                if (cwd) {
                  launchCwdClearedRef.current = false
                  setLaunchCwd(cwd)
                } else {
                  launchCwdClearedRef.current = true
                  setLaunchCwd('')
                }
                if (nextTargetId !== 'local') {
                  const nextTarget = targetMap.get(nextTargetId)
                  const curProvider = providerMap.get(launchProviderId)
                  if (!providerSupportsTargetObj(curProvider, nextTarget)) {
                    const nextPid = pickBestRemoteProvider(orderedProviders, nextTarget, targetRuntimes)
                    if (nextPid) setLaunchProviderId(nextPid)
                  }
                }
                setActiveSessionKey('')
                setActiveSession(null)
                setSessionError('')
                try { sessionStorage.removeItem('uaw.activeSession') } catch {}
              }}
              onPinSession={handlePinSession}
              onRenameSession={handleRenameSession}
              onArchiveSession={handleArchiveSession}
              onDeleteChat={setDeleteTarget}
              onForkSession={async (key) => {
                setActiveBotStudioId('')
                setAutomationsOpen(false)
                const forked = await uawRpc('sessions.fork', { sessionKey: key })
                setActiveSessionKey(forked.sessionKey)
                setActiveSession(forked)
              }}
              onCreateSubtopic={(parentSession, bot = null) =>
                setSubtopicModalState({
                  parentSession: parentSession || null,
                  bot: bot || (parentSession?.botId ? bots.find((b) => b.id === parentSession.botId) || null : null),
                })
              }
              onCreateWorktree={(repoCwd) => setCreateWorktreeRepo(repoCwd || currentCwd || launchCwd)}
              onDeleteWorktree={(wt) => setDeleteWorktreeTarget(wt)}
              onUpdateWorktreeMeta={async (wtPath, patch) => {
                await uawRpc('git.worktrees.updateMeta', { worktreePath: wtPath, ...patch })
              }}
              onBindSessionWorktree={handleBindSessionWorktree}
              onOpenBotStudio={(botId) => {
                closeDrawerOnMobile()
                setAutomationsOpen(false)
                setActiveBotStudioId(botId)
              }}
              onOpenBotHome={async (botId) => {
                closeDrawerOnMobile()
                const res = await uawRpc('bots.openHome', { botId })
                if (res?.session?.sessionKey) {
                  setActiveBotStudioId('')
                  setAutomationsOpen(false)
                  setActiveSessionKey(res.session.sessionKey)
                  setActiveSession(res.session)
                  try { sessionStorage.setItem('uaw.activeSession', res.session.sessionKey) } catch {}
                }
              }}
              onOpenCreateBot={() => setCreateBotOpen(true)}
              onOpenHandoff={(s) => openHandoffFor(s, '')}
              onHandoffSession={(s) => openHandoffFor(s, '')}
              onAddWorkspace={handleAddWorkspace}
              onRemoveWorkspace={handleRemoveWorkspace}
              onRestoreWorkspace={handleRestoreWorkspace}
              onSyncTarget={handleSyncTarget}
              onTargetSaved={handleTargetSaved}
              onOpenTargets={() => openSettings('ws-agents', 'targets')}
              onOpenBridgeSettings={() => openSettings('bridge')}
              onOpenInspector={() => openSettings('runtimes')}
              onOpenSettings={(tab) => openSettings(typeof tab === 'string' && tab ? tab : 'runtimes')}
              onOpenWorkspace={(wsId) => {
                if (wsId === 'library') onLibrary?.()
                else if (wsId === 'personal') onPersonal?.()
                else if (wsId === 'mail') onMail?.()
              }}
              onRefreshAll={() => void loadBootstrap({ refresh: true })}
            />
            <div
              className={'uaw-resize-handle' + (resizingSidebar ? ' is-active' : '')}
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整侧边栏宽度"
              title="拖拽调整侧边栏宽度（双击恢复默认）"
              onPointerDown={startSidebarResize}
              onDoubleClick={resetSidebarWidth}
            />
          </>
        )}

        {/* Center Main Stage */}
        <main
          className={'uaw-stage' + (inspectorOpen && inspectorFocusMode ? ' is-hidden-for-code' : '')}
          ref={stageRef}
          aria-hidden={inspectorOpen && inspectorFocusMode ? true : undefined}
        >
          <UawFindBar {...findBarProps} />
          <UawFileDropOverlay
            active={isWorkspaceFileDrag}
            unsupportedReason={workspaceUnsupportedDropReason}
          />
          {bootLoading ? (
            <div className="uaw-center-state">
              <span className="uaw-spin-sm" />
              <span>正在连接原生 Agent 运行时…</span>
            </div>
          ) : bootError ? (
            <div className="uaw-center-state">
              <div className="uaw-notice is-error">{bootError}</div>
              <button type="button" className="uaw-btn uaw-btn-primary" onClick={() => void loadBootstrap({ refresh: true })}>
                重试连接
              </button>
            </div>
          ) : automationsOpen ? (
            <UawAutomationView
              automations={automations}
              bots={bots}
              providers={orderedProviders}
              workspaceChoices={launchCwdChoices}
              defaultProviderId={launchProviderId}
              defaultCwd={currentCwd || launchCwd}
              onAutomationsUpdated={(next) => {
                if (Array.isArray(next)) setAutomations(next)
              }}
              onBotsUpdated={(nextBots) => {
                if (Array.isArray(nextBots)) setBots(nextBots)
              }}
              onSelectSession={(key) => void openSession(key)}
              onOpenBotStudio={(botId) => {
                setAutomationsOpen(false)
                setActiveBotStudioId(botId)
              }}
              onClose={() => setAutomationsOpen(false)}
            />
          ) : activeBotStudioId ? (
            <BotStudioView
              bot={bots.find((b) => b.id === activeBotStudioId) || null}
              providers={providers}
              onSelectSession={(key) => void openSession(key)}
              onOpenBotHome={async (botId) => {
                const res = await uawRpc('bots.openHome', { botId })
                if (res?.session?.sessionKey) {
                  setActiveBotStudioId('')
                  setActiveSessionKey(res.session.sessionKey)
                  setActiveSession(res.session)
                  try { sessionStorage.setItem('uaw.activeSession', res.session.sessionKey) } catch {}
                }
              }}
              onOpenSubtopicModal={({ bot, parentSession }) =>
                setSubtopicModalState({ bot, parentSession })
              }
              onBotUpdated={(nextBots) => {
                if (Array.isArray(nextBots)) setBots(nextBots)
              }}
              onBotDeleted={(nextBots, deletedId) => {
                if (Array.isArray(nextBots)) setBots(nextBots)
                if (activeBotStudioId === deletedId) setActiveBotStudioId('')
              }}
              onItemsUpdated={(nextItems) => {
                if (Array.isArray(nextItems)) setItems(nextItems)
              }}
              onCloseStudio={() => setActiveBotStudioId('')}
            />
          ) : !activeSessionKey ? (
            <UawHero
              launchProviderId={launchProviderId}
              setLaunchProviderId={setLaunchProviderId}
              launchTargetId={launchTargetId}
              setLaunchTargetId={setLaunchTargetId}
              launchCwd={launchCwd}
              setLaunchCwd={setLaunchCwd}
              launchCwdClearedRef={launchCwdClearedRef}
              activeProviderMeta={activeProviderMeta}
              heroBadgeText={heroBadgeText}
              orderedProviders={orderedProviders}
              providerMap={providerMap}
              heroTarget={heroTarget}
              targetRuntimes={targetRuntimes}
              targets={targets}
              customWorkspaces={customWorkspaces}
              customRemoteWorkspaces={customRemoteWorkspaces}
              recentCwds={recentCwds}
              defaultCwd={defaultCwd}
              launchCwdChoices={launchCwdChoices}
              providerSupportsTargetObj={providerSupportsTargetObj}
              pickBestRemoteProvider={pickBestRemoteProvider}
              isHeroChatGptWeb={isHeroChatGptWeb}
              heroChatGptOnline={heroChatGptOnline}
              heroChatGptTabs={heroChatGptTabs}
              openSettings={openSettings}
              sessionError={sessionError}
              onClearSessionError={() => setSessionError('')}
              heroComposerRef={heroComposerRef}
              creating={creating}
              launchModel={launchModel}
              launchEffort={launchEffort}
              launchMode={launchMode}
              launchSandbox={launchSandbox}
              launchConfig={launchConfig}
              webDraftConfig={webDraftConfig}
              setWebDraftConfig={setWebDraftConfig}
              onLaunchConfigChange={handleLaunchConfigChange}
              onOpenConsult={() => setConsultModalOpen(true)}
              consultAvailable={runnableProviders.length > 0}
              launchPrompt={launchPrompt}
              setLaunchPrompt={setLaunchPrompt}
              launchAttachments={launchAttachments}
              setLaunchAttachments={setLaunchAttachments}
              isWorkspaceFileDrag={isWorkspaceFileDrag}
              heroComposerDisabled={heroComposerDisabled}
              onLaunchNewSession={handleLaunchNewSession}
            />
          ) : (
            /* Clean Single-Column Conversation Stage */
            <div className="uaw-session-stage">
              {activeSession?.worktreePath &&
                activeSession.worktreeBindSource === 'auto' &&
                activeSession.worktreePath !== activeSession.cwd && (
                  <div className="uaw-wt-autobind-banner" role="status" data-uaw-wt-autobind-banner="">
                    <GitBranchIcon size={13} className="uaw-wt-autobind-ic" />
                    <span className="uaw-wt-autobind-text">
                      已自动关联工作树{' '}
                      <strong>
                        {activeSession.worktreeBranch ||
                          worktreeMeta[activeSession.worktreePath]?.displayName ||
                          baseFolderName(activeSession.worktreePath)}
                      </strong>
                      <small className="uaw-wt-autobind-reason">
                        {activeSession.worktreeBindReason === 'worktree_add'
                          ? '检测到新建 Worktree'
                          : '检测到在此目录开发'}
                      </small>
                    </span>
                    <div className="uaw-wt-autobind-actions">
                      <button
                        type="button"
                        className="uaw-wt-autobind-btn is-keep"
                        onClick={() =>
                          void handleBindSessionWorktree(activeSession.sessionKey, activeSession.worktreePath, {
                            source: 'manual',
                          })
                        }
                      >
                        保留
                      </button>
                      <button
                        type="button"
                        className="uaw-wt-autobind-btn is-undo"
                        data-uaw-wt-autobind-undo=""
                        onClick={() =>
                          void handleBindSessionWorktree(activeSession.sessionKey, '', {
                            source: 'manual',
                            dismissPath: activeSession.worktreePath,
                          })
                        }
                      >
                        撤销
                      </button>
                    </div>
                  </div>
                )}

              {sessionError && (
                <div className="uaw-notice is-error uaw-stage-alert uaw-alert-dismissible" role="alert">
                  <span>{sessionError}</span>
                  <button
                    type="button"
                    className="uaw-alert-close"
                    aria-label="关闭错误提示"
                    onClick={() => setSessionError('')}
                  >
                    <CloseIcon size={12} />
                  </button>
                </div>
              )}

              {sessionLoading && (!activeSession || activeSession.__optimistic) ? (
                <div className="uaw-center-state">
                  <span className="uaw-spin-sm" />
                  <span>正在加载原生会话…</span>
                </div>
              ) : (
                <WorkspaceErrorBoundary title="对话时间线渲染出错" resetKey={activeSessionKey} compact>
                  <UawTimeline
                    session={activeSession}
                    providerMeta={activeProviderMeta}
                    detailMode={detailMode}
                    pendingRequests={sessionPendingRequests}
                    onOpenFile={handleOpenFile}
                    onJumpSession={handleJumpSession}
                    onOpenHandoff={handleTimelineOpenHandoff}
                    onBranchTurn={handleBranchTurn}
                    onEditResendTurn={handleEditResendTurn}
                    onRespondApproval={handleRespondApproval}
                    onRespondUserInput={handleRespondUserInput}
                    onQuoteSelection={handleQuoteSelection}
                    onOpenSideQuestion={handleOpenSideQuestion}
                    findQuery={activeFindQuery}
                    findCaseSensitive={findCaseSensitive}
                  />
                </WorkspaceErrorBoundary>
              )}

              <div className="uaw-stage-composer">
                <div className="uaw-stage-composer-inner">
                  <UawComposer
                    ref={sessionComposerRef}
                    variant="docked"
                    providerMeta={activeProviderMeta}
                    session={activeSession}
                    config={activeSession?.config || null}
                    selectedModel={activeSession?.config?.current?.model || activeSession?.model || ''}
                    selectedEffort={activeSession?.config?.current?.effort || activeSession?.effort || ''}
                    selectedMode={activeSession?.config?.current?.mode || activeSession?.mode || ''}
                    selectedSandbox={activeSession?.config?.current?.sandbox || activeSession?.sandbox || ''}
                    onSelectModel={(model) => void handleSessionConfigChange({ model })}
                    onSelectEffort={(effort) => void handleSessionConfigChange({ effort })}
                    onSelectMode={(mode) => void handleSessionConfigChange({ mode })}
                    onSelectSandbox={(sandbox) => void handleSessionConfigChange({ sandbox })}
                    onPermissionChange={(patch) => {
                      const next = {}
                      if (patch?.sandbox !== undefined) next.sandbox = patch.sandbox
                      if (patch?.mode !== undefined) next.mode = patch.mode
                      if (patch?.permissionProfile !== undefined) next.permissionProfile = patch.permissionProfile
                      if (Object.keys(next).length) void handleSessionConfigChange(next)
                    }}
                    onOpenConsult={() => setConsultModalOpen(true)}
                    onOpenBridgeSettings={() => openSettings('bridge')}
                    consultAvailable={runnableProviders.length > 0}
                    draftText={drafts[activeSessionKey] || ''}
                    onDraftChange={(val) =>
                      setDrafts((prev) => ({ ...prev, [activeSessionKey]: val }))
                    }
                    attachments={attachmentsBySession[activeSessionKey] || EMPTY_ATTACHMENTS}
                    onAttachmentsChange={handleSessionAttachmentsChange}
                    externalDragActive={isWorkspaceFileDrag}
                    quotes={quotesBySession[activeSessionKey] || []}
                    onRemoveQuote={(idOrIdx, idx) =>
                      setQuotesBySession((prev) => {
                        const list = Array.isArray(prev[activeSessionKey]) ? prev[activeSessionKey] : []
                        return { ...prev, [activeSessionKey]: removeQuoteByIdOrIndex(list, idOrIdx, idx) }
                      })
                    }
                    onClearQuotes={() =>
                      setQuotesBySession((prev) => {
                        if (!prev[activeSessionKey]?.length) return prev
                        return { ...prev, [activeSessionKey]: [] }
                      })
                    }
                    onRestoreQuotes={(restored) =>
                      setQuotesBySession((prev) => ({
                        ...prev,
                        [activeSessionKey]: Array.isArray(restored) ? restored : [],
                      }))
                    }
                    disabled={sessionComposerDisabled}
                    submitDisabled={Boolean(activeSession?.__optimisticCreate)}
                    allowReplyWhileWaiting={
                      sessionPendingRequests.length > 0 &&
                      sessionPendingRequests.every((r) => r.nextTurnReply)
                    }
                    onSend={async (payload) => {
                      const targetKey = activeSessionKey
                      if (!targetKey || targetKey.startsWith('__creating__:')) return
                      setSessionError('')
                      const optTurn = createOptimisticTurn({ ...payload, stage: 'sending' })
                      setActiveSession((prev) =>
                        prev && prev.sessionKey === targetKey ? appendOptimisticTurn(prev, optTurn) : prev,
                      )
                      setSessions((prev) =>
                        prev.map((s) => (s.sessionKey === targetKey ? { ...s, status: 'running' } : s)),
                      )
                      try {
                        const res = await uawRpc('turns.send', {
                          sessionKey: targetKey,
                          ...payload,
                        })
                        if (res?.command && !res?.turnId) {
                          setActiveSession((prev) =>
                            prev && prev.sessionKey === targetKey ? removeOptimisticTurn(prev, optTurn.id) : prev,
                          )
                          setSessions((prev) =>
                            prev.map((s) =>
                              s.sessionKey === targetKey && s.status === 'running' ? { ...s, status: 'idle' } : s,
                            ),
                          )
                        }
                      } catch (err) {
                        setActiveSession((prev) =>
                          prev && prev.sessionKey === targetKey ? removeOptimisticTurn(prev, optTurn.id) : prev,
                        )
                        setSessions((prev) =>
                          prev.map((s) =>
                            s.sessionKey === targetKey && s.status === 'running' ? { ...s, status: 'idle' } : s,
                          ),
                        )
                        setSessionError(err.message)
                        if (err && typeof err === 'object') err.__errorDisplayed = true
                        throw err
                      }
                    }}
                    onEnqueue={async (payload) => {
                      setSessionError('')
                      try {
                        const res = await uawRpc('turns.enqueue', {
                          sessionKey: activeSessionKey,
                          ...payload,
                        })
                        if (Array.isArray(res?.queue)) {
                          setActiveSession((prev) =>
                            prev && prev.sessionKey === activeSessionKey
                              ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
                              : prev,
                          )
                        }
                      } catch (err) {
                        setSessionError(err.message)
                        if (err && typeof err === 'object') err.__errorDisplayed = true
                        throw err
                      }
                    }}
                    onPreempt={async (payload) => {
                      setSessionError('')
                      try {
                        const res = await uawRpc('turns.preempt', {
                          sessionKey: activeSessionKey,
                          ...payload,
                        })
                        if (Array.isArray(res?.queue)) {
                          setActiveSession((prev) =>
                            prev && prev.sessionKey === activeSessionKey
                              ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
                              : prev,
                          )
                        }
                      } catch (err) {
                        setSessionError(err.message)
                        if (err && typeof err === 'object') err.__errorDisplayed = true
                        throw err
                      }
                    }}
                    queuedMessages={activeSession?.queuedMessages || []}
                    onRemoveQueued={async (itemId) => {
                      const res = await uawRpc('turns.queue.remove', {
                        sessionKey: activeSessionKey,
                        itemId,
                      })
                      if (Array.isArray(res?.queue)) {
                        setActiveSession((prev) =>
                          prev && prev.sessionKey === activeSessionKey
                            ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
                            : prev,
                        )
                      }
                    }}
                    onUpdateQueued={async (itemId, patch) => {
                      const res = await uawRpc('turns.queue.update', {
                        sessionKey: activeSessionKey,
                        itemId,
                        ...patch,
                      })
                      if (Array.isArray(res?.queue)) {
                        setActiveSession((prev) =>
                          prev && prev.sessionKey === activeSessionKey
                            ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
                            : prev,
                        )
                      }
                    }}
                    onSendQueuedNow={async (itemId, opts = {}) => {
                      setSessionError('')
                      const res = await uawRpc('turns.queue.sendNow', {
                        sessionKey: activeSessionKey,
                        itemId,
                        mode: opts.mode || 'auto',
                      })
                      if (Array.isArray(res?.queue)) {
                        setActiveSession((prev) =>
                          prev && prev.sessionKey === activeSessionKey
                            ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
                            : prev,
                        )
                      }
                    }}
                    onMoveQueued={async (itemId, toIndex) => {
                      const res = await uawRpc('turns.queue.reorder', {
                        sessionKey: activeSessionKey,
                        itemId,
                        toIndex,
                      })
                      if (Array.isArray(res?.queue)) {
                        setActiveSession((prev) =>
                          prev && prev.sessionKey === activeSessionKey
                            ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
                            : prev,
                        )
                      }
                    }}
                    onClearQueue={async () => {
                      await uawRpc('turns.queue.clear', { sessionKey: activeSessionKey })
                      setActiveSession((prev) =>
                        prev && prev.sessionKey === activeSessionKey
                          ? { ...prev, queuedMessages: [], queuedCount: 0 }
                          : prev,
                      )
                    }}
                    onSteer={async (payload) => {
                      await uawRpc('turns.steer', {
                        sessionKey: activeSessionKey,
                        ...payload,
                      })
                    }}
                    onInterrupt={async () => {
                      await uawRpc('turns.interrupt', { sessionKey: activeSessionKey })
                    }}
                  />
                  <button
                    type="button"
                    className="uaw-composer-caption"
                    title="点击打开工作台设置查看运行时、配额与扩展桥接"
                    onClick={() => openSettings(activeSession?.providerId === 'chatgpt-web' ? 'bridge' : 'runtimes')}
                  >
                    <span>{activeProviderMeta?.name || activeSession?.providerId}</span>
                    <span>·</span>
                    <span>
                      {activeSession?.providerId === 'chatgpt-web'
                        ? activeProviderMeta?.status?.bridgeConnected
                          ? 'Chrome 双向桥接在线'
                          : 'Chrome 扩展未连接'
                        : activeTargetName}
                    </span>
                    {activeSession?.providerId !== 'chatgpt-web' && (
                      activeSession?.worktreePath || activeSession?.cwd ? (
                        <>
                          <span>·</span>
                          <span>{shortCwd(activeSession.worktreePath || activeSession.cwd)}</span>
                        </>
                      ) : (
                        <>
                          <span>·</span>
                          <span>无工作区</span>
                        </>
                      )
                    )}
                    {activeSession?.usage?.totalTokens > 0 && (
                      <>
                        <span>·</span>
                        <span>{formatTokens(activeSession.usage.totalTokens)} tokens</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          )}
        </main>

        {/* Collapsible & Resizable Coding-Agent Right Inspector Drawer (Git & Files) */}
        {inspectorOpen && (
          <>
            <div
              className={
                'uaw-resize-handle is-right' +
                (resizingInspector ? ' is-active' : '') +
                (inspectorFocusMode ? ' is-focus-edge' : '')
              }
              data-uaw-inspector-resize
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整右侧检视器宽度"
              title={
                inspectorFocusMode
                  ? '向右拖拽恢复对话区域（双击恢复默认宽度）'
                  : '向左拖拽加宽至左右分栏，拉至最左自动隐藏对话（双击恢复默认）'
              }
              onPointerDown={startInspectorResize}
              onDoubleClick={resetInspectorWidth}
            />
            <WorkspaceErrorBoundary title="右侧检视器渲染出错" resetKey={[inspectorTab, activeSessionKey]} compact>
              <UawInspector
                width={inspectorFocusMode ? null : inspectorWidth}
                isExpandedWidth={inspectorFocusMode || inspectorWidth >= INSPECTOR_WIDE_THRESHOLD}
                isFocusMode={inspectorFocusMode}
                onToggleExpandWidth={handleToggleInspectorExpand}
                onToggleFocusMode={handleToggleInspectorFocus}
                findTrigger={inspectorFindTrigger}
                globalSearchTrigger={globalSearchTrigger}
                tabCommand={inspectorTabCommand}
                goToLineTrigger={goToLineTrigger}
                onOpenGlobalSearch={handleOpenGlobalSearch}
                onOpenQuickOpen={handleOpenQuickOpen}
                onOpenTabsChange={setInspectorOpenTabs}
                tab={inspectorTab}
                onTabChange={handleInspectorTabChange}
                session={activeSession}
                providerMeta={activeProviderMeta}
                sessions={sessions}
                parallelActiveSessions={parallelActiveSessions}
                pendingRequests={pendingRequests}
                items={items}
                cwd={currentCwd}
                targetId={currentTargetId}
                gitInfo={gitInfo}
                gitLoading={gitLoading}
                onRefreshGit={handleRefreshGit}
                filePreview={filePreview}
                filePreviewLoading={filePreviewLoading}
                filePreviewError={filePreviewError}
                onOpenFile={handleOpenFile}
                onInsertToComposer={handleInsertToComposer}
                onQuoteToComposer={handleQuoteSelection}
                sideQuestion={sideQuestion}
                onClearSideQuestionQuote={handleClearSideQuestionQuote}
                onCloseSideQuestion={handleCloseSideQuestion}
                onSelectSession={(key) => void openSession(key)}
                onCreateSubtopic={(parentSession) =>
                  setSubtopicModalState({
                    parentSession: parentSession || null,
                    bot: parentSession?.botId ? bots.find((b) => b.id === parentSession.botId) || null : null,
                  })
                }
                onNewSessionInCwd={(cwd) => {
                  setActiveBotStudioId('')
                  setAutomationsOpen(false)
                  setInspectorFocusMode(false)
                  launchCwdClearedRef.current = !cwd
                  setLaunchCwd(cwd || '')
                  setActiveSessionKey('')
                  setActiveSession(null)
                  try { sessionStorage.removeItem('uaw.activeSession') } catch {}
                }}
                onCreateWorktree={(repoCwd) => setCreateWorktreeRepo(repoCwd || currentCwd || launchCwd)}
                onDeleteWorktree={(wt) => setDeleteWorktreeTarget(wt)}
                onUpdateWorktreeMeta={async (wtPath, patch) => {
                  await uawRpc('git.worktrees.updateMeta', { worktreePath: wtPath, ...patch })
                }}
                onClose={() => {
                  setInspectorFocusMode(false)
                  setInspectorOpen(false)
                }}
              />
            </WorkspaceErrorBoundary>
          </>
        )}
      </div>

      {/* Quick Open File (`⌘P`) & Go-to-Line (`⌃G`) Palette */}
      <UawQuickOpenModal
        open={quickOpenState.open}
        initialQuery={quickOpenState.initialQuery}
        cwd={currentCwd}
        repoRoot={gitInfo?.repoRoot || currentCwd}
        targetId={currentTargetId}
        openTabs={inspectorOpenTabs}
        activeFilePreview={filePreview}
        onSelectFile={(payload) => {
          lastActiveRegionRef.current = 'inspector'
          void handleOpenFile(payload)
        }}
        onJumpLine={(lineNo) => {
          setInspectorOpen(true)
          handleInspectorTabChange('files')
          lastActiveRegionRef.current = 'inspector'
          setGoToLineTrigger((prev) => ({ nonce: prev.nonce + 1, line: lineNo }))
        }}
        onOpenGlobalSearch={(q) => handleOpenGlobalSearch(q)}
        onClose={() => setQuickOpenState((prev) => ({ ...prev, open: false }))}
      />

      {/* Dedicated Workspace Settings Modal (Runtimes, Quotas, Display, Sync, Capabilities, Diagnostics, Bridge) */}
      {deleteTarget && <dialog ref={deleteDialog} className="uaw-delete-dialog" aria-labelledby="uaw-delete-title"
        onCancel={e => { e.preventDefault(); if (!deleting) setDeleteTarget(null) }}>
        <h3 id="uaw-delete-title">删除「{deleteTarget.title}」？</h3>
        <p>{deleteTarget.externalUrl?.includes('/c/')
          ? '将同时从 ChatGPT 网页和工作台永久删除此对话。关联的定时任务会暂停。'
          : '将从工作台永久删除此对话。'}此操作无法撤销。</p>
        <div className="uaw-delete-actions">
          <button type="button" className="uaw-btn" autoFocus disabled={deleting} onClick={() => setDeleteTarget(null)}>取消</button>
          <button type="button" className="uaw-btn uaw-btn-danger" disabled={deleting}
            onClick={() => void handleDeleteChat(deleteTarget)}>{deleting ? '正在删除…' : '永久删除'}</button>
        </div>
      </dialog>}
      {/* Cross-Agent Prompt Optimizer & Consultation Modal */}
      <UawConsultModal
        open={consultModalOpen}
        draftText={activeSessionKey && !isActiveReadOnly ? (drafts[activeSessionKey] || '') : launchPrompt}
        currentProviderId={activeSession && !isActiveReadOnly ? activeSession.providerId : launchProviderId}
        currentSessionKey={activeSessionKey && !isActiveReadOnly ? activeSessionKey : ''}
        cwd={currentCwd}
        providers={providers}
        chatgptSessions={chatgptSessions}
        onApplyPrompt={handleApplyConsultPrompt}
        onSendPrompt={handleSendConsultPrompt}
        onClose={() => setConsultModalOpen(false)}
      />

      {/* Modals */}
      <HandoffModal
        open={Boolean(handoffSource)}
        sourceSession={handoffSource}
        initialTargetProviderId={handoffTargetProvider}
        providers={providers}
        targets={targets}
        onClose={() => {
          setHandoffSource(null)
          setHandoffTargetProvider('')
        }}
        onCompleted={(res) => {
          if (res?.session) {
            setActiveSessionKey(res.session.sessionKey)
            setActiveSession(res.session)
            try { sessionStorage.setItem('uaw.activeSession', res.session.sessionKey) } catch {}
            if (!res.autoSent && res.handoffPrompt) {
              setDrafts((prev) => ({ ...prev, [res.session.sessionKey]: res.handoffPrompt }))
            }
          }
        }}
      />

      <CreateWorktreeModal
        open={Boolean(createWorktreeRepo)}
        repoPath={createWorktreeRepo}
        providers={providers}
        defaultProviderId={launchProviderId}
        onClose={() => setCreateWorktreeRepo('')}
        onCreated={(res) => {
          setGitRefreshTick((n) => n + 1)
          if (res?.session?.sessionKey) {
            setActiveBotStudioId('')
            setAutomationsOpen(false)
            setActiveSessionKey(res.session.sessionKey)
            setActiveSession(res.session)
            try { sessionStorage.setItem('uaw.activeSession', res.session.sessionKey) } catch {}
          }
        }}
      />

      <DeleteWorktreeModal
        open={Boolean(deleteWorktreeTarget)}
        repoPath={deleteWorktreeTarget?.repoRoot || currentCwd}
        worktree={deleteWorktreeTarget}
        onClose={() => setDeleteWorktreeTarget(null)}
        onDeleted={(res) => {
          setGitRefreshTick((n) => n + 1)
          if (res?.worktreePath && activeSession?.cwd?.startsWith(res.worktreePath)) {
            setActiveSessionKey('')
            setActiveSession(null)
          }
        }}
      />

      <CreateSubtopicModal
        open={Boolean(subtopicModalState)}
        parentSession={subtopicModalState?.parentSession || null}
        bot={subtopicModalState?.bot || null}
        providers={providers}
        items={items}
        defaultCwd={currentCwd || launchCwd}
        onClose={() => setSubtopicModalState(null)}
        onCreated={(res) => {
          if (res?.session?.sessionKey) {
            setActiveBotStudioId('')
            setAutomationsOpen(false)
            setActiveSessionKey(res.session.sessionKey)
            setActiveSession(res.session)
            try { sessionStorage.setItem('uaw.activeSession', res.session.sessionKey) } catch {}
            if (!res.autoSent && res.draftPrompt) {
              setDrafts((prev) => ({ ...prev, [res.session.sessionKey]: res.draftPrompt }))
            }
          }
        }}
      />

      <CreateBotModal
        open={createBotOpen}
        templates={botTemplates}
        accents={botAccents}
        providers={providers}
        workspaceChoices={launchCwdChoices}
        defaultProviderId={launchProviderId}
        defaultCwd={currentCwd || launchCwd}
        onClose={() => setCreateBotOpen(false)}
        onCreated={(res) => {
          if (Array.isArray(res?.bots)) setBots(res.bots)
          if (res?.bot?.id) {
            setAutomationsOpen(false)
            setActiveBotStudioId(res.bot.id)
          }
        }}
      />
    </div>
  )
}
