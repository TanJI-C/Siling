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
import { WorkspaceSwitcher, WorkspaceToolbarActions, openWorkspaceSettings } from '../shell/workbench.jsx'
import { SilingMark } from '../shell/siling-brand.jsx'
import { createImeCompositionTracker } from '../shell/ime-guard.mjs'
import {
  applyLiveEventToSession,
  formatTokens,
  getCachedBootstrap,
  patchCachedBootstrap,
  prefetchUawBootstrap,
  shortCwd,
  subscribeUawStream,
  uawGetCompanionInfo,
  uawGetConsultLog,
  uawImportChatGpt,
  uawRpc,
} from './uaw-api.mjs'
import {
  formatWorkspaceOriginBadge,
  readSharedDetailMode,
  readSharedRuntime,
  subscribeSharedDetailMode,
  subscribeSharedRuntime,
  writeSharedDetailMode,
  writeSharedRuntime,
} from '../../agent-chat-window/contract.mjs'
import { UawSidebar } from './uaw-sidebar.jsx'
import { UawTimeline } from './uaw-timeline.jsx'
import { UawComposer } from './uaw-composer.jsx'
import { UawConsultModal } from './uaw-consult-modal.jsx'
import { UawInspector } from './uaw-inspector.jsx'
import { HandoffModal, TargetsModal } from './uaw-modals.jsx'
import { CreateWorktreeModal, DeleteWorktreeModal } from './uaw-worktree-modals.jsx'
import { CreateSubtopicModal } from './uaw-subtopic-modal.jsx'
import { BotAvatar, BotStudioView, CreateBotModal } from './uaw-bot-studio.jsx'
import { UawAutomationView } from './uaw-automation-view.jsx'
import { DshMenuSelect } from './uaw-menu-select.jsx'
import { DETAIL_MODES } from './uaw-timeline-groups.mjs'
import {
  ArrowLeftIcon,
  CalendarClockIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CornerDownRightIcon,
  FolderIcon,
  ForkIcon,
  GitBranchIcon,
  GlobeIcon,
  ListChecksIcon,
  MessageSquareIcon,
  PanelLeftIcon,
  PanelRightIcon,
  RuntimeMark,
  ServerIcon,
  SwapIcon,
  WandIcon,
} from './uaw-icons.jsx'

const SIDEBAR_WIDTH_KEY = 'uaw.sidebar.width.v1'
const INSPECTOR_WIDTH_KEY = 'uaw.inspector.width.v1'
const INSPECTOR_TAB_KEY = 'uaw.inspector.tab.v1'
const DETAIL_MODE_KEY = 'uaw.timeline.detailMode.v1'
const DEFAULT_SIDEBAR_WIDTH = 272
const MIN_SIDEBAR_WIDTH = 210
const MAX_SIDEBAR_WIDTH = 460
const DEFAULT_INSPECTOR_WIDTH = 400
const EXPANDED_INSPECTOR_WIDTH = 580
const MIN_INSPECTOR_WIDTH = 320
const MAX_INSPECTOR_WIDTH = 720

function readStoredNumber(key, fallback, min, max) {
  try {
    const val = Number(localStorage.getItem(key))
    if (Number.isFinite(val) && val >= min && val <= max) return val
  } catch {
    // ignore
  }
  return fallback
}

function readStoredDetailMode() {
  return readSharedDetailMode()
}

function primaryQuotaPct(provider) {
  const b = provider?.quota?.buckets?.[0]
  return typeof b?.remainingPercent === 'number' ? Math.round(b.remainingPercent) : null
}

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
  const [launchCwd, setLaunchCwd] = useState(() => initialBoot?.defaultCwd || '')
  const launchCwdClearedRef = useRef(false)
  const launchCwdImeRef = useRef(null)
  if (!launchCwdImeRef.current) launchCwdImeRef.current = createImeCompositionTracker()
  const launchCwdIme = launchCwdImeRef.current
  const [webDraftConfig, setWebDraftConfig] = useState(null)
  const [launchConfig, setLaunchConfig] = useState(null)
  const [launchModel, setLaunchModel] = useState('')
  const [launchEffort, setLaunchEffort] = useState('')
  const [launchMode, setLaunchMode] = useState('')
  const [launchSandbox, setLaunchSandbox] = useState('')
  const [launchPrompt, setLaunchPrompt] = useState('')
  const [creating, setCreating] = useState(false)

  // Hero ghost picker popovers
  const [heroPicker, setHeroPicker] = useState('') // '' | 'agent' | 'workspace'
  const heroPickerRef = useRef(null)

  // Drafts per sessionKey so switching sessions never loses typed input
  const [drafts, setDrafts] = useState({})

  // Panels, resizable sidebar/inspector widths, and timeline verbosity mode
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredNumber(SIDEBAR_WIDTH_KEY, DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH),
  )
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const [detailMode, setDetailMode] = useState(() => readStoredDetailMode())

  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [inspectorTab, setInspectorTab] = useState(() => {
    try {
      const saved = localStorage.getItem(INSPECTOR_TAB_KEY)
      if (saved === 'git' || saved === 'files' || saved === 'terminal' || saved === 'artifacts') return saved
    } catch {}
    return 'git'
  })
  const [inspectorWidth, setInspectorWidth] = useState(() =>
    readStoredNumber(INSPECTOR_WIDTH_KEY, DEFAULT_INSPECTOR_WIDTH, MIN_INSPECTOR_WIDTH, MAX_INSPECTOR_WIDTH),
  )
  const [resizingInspector, setResizingInspector] = useState(false)
  const [gitInfo, setGitInfo] = useState(null)
  const [gitLoading, setGitLoading] = useState(false)
  const [gitRefreshTick, setGitRefreshTick] = useState(0)
  const [filePreview, setFilePreview] = useState(null)
  const [filePreviewLoading, setFilePreviewLoading] = useState(false)
  const [filePreviewError, setFilePreviewError] = useState('')

  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const deleteDialog = useRef(null)
  useEffect(() => { if (deleteTarget) deleteDialog.current?.showModal() }, [deleteTarget])
  const [consultModalOpen, setConsultModalOpen] = useState(false)
  const [handoffSource, setHandoffSource] = useState(null)
  const [handoffTargetProvider, setHandoffTargetProvider] = useState('')
  const [targetsModalOpen, setTargetsModalOpen] = useState(false)
  const [createWorktreeRepo, setCreateWorktreeRepo] = useState('')
  const [deleteWorktreeTarget, setDeleteWorktreeTarget] = useState(null)
  const [subtopicModalState, setSubtopicModalState] = useState(null) // { parentSession, bot }
  const [createBotOpen, setCreateBotOpen] = useState(false)

  const activeSessionKeyRef = useRef(activeSessionKey)
  activeSessionKeyRef.current = activeSessionKey
  const activeSessionRef = useRef(activeSession)
  activeSessionRef.current = activeSession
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

  const openSettings = useCallback((tab = 'general') => {
    openWorkspaceSettings({ workspace: 'agents', tab: tab || 'general' })
  }, [])

  const openHandoffFor = useCallback((sessionObj, preferredTargetId = '') => {
    setHandoffTargetProvider(preferredTargetId || '')
    setHandoffSource(sessionObj || null)
  }, [])

  const updateDetailMode = useCallback((nextMode) => {
    const clean = writeSharedDetailMode(nextMode)
    setDetailMode(clean)
  }, [])

  useEffect(() => subscribeSharedDetailMode(setDetailMode), [])

  // Sidebar width pointer-drag handler
  const startSidebarResize = useCallback(
    (event) => {
      event.preventDefault()
      const startX = event.clientX
      const startWidth = sidebarWidth
      setResizingSidebar(true)
      let latest = startWidth

      const onMove = (e) => {
        latest = Math.round(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, startWidth + (e.clientX - startX))))
        setSidebarWidth(latest)
      }
      const onUp = () => {
        setResizingSidebar(false)
        try {
          localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latest))
        } catch {
          // ignore
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [sidebarWidth],
  )

  // Right Inspector width pointer-drag handler (dragging left widens inspector)
  const startInspectorResize = useCallback(
    (event) => {
      event.preventDefault()
      const startX = event.clientX
      const startWidth = inspectorWidth
      setResizingInspector(true)
      let latest = startWidth

      const onMove = (e) => {
        latest = Math.round(
          Math.min(MAX_INSPECTOR_WIDTH, Math.max(MIN_INSPECTOR_WIDTH, startWidth + (startX - e.clientX))),
        )
        setInspectorWidth(latest)
      }
      const onUp = () => {
        setResizingInspector(false)
        try {
          localStorage.setItem(INSPECTOR_WIDTH_KEY, String(latest))
        } catch {
          // ignore
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [inspectorWidth],
  )

  // Close hero popovers on outside click / Esc
  useEffect(() => {
    if (!heroPicker) return
    const onDown = (e) => {
      if (heroPickerRef.current && !heroPickerRef.current.contains(e.target)) {
        setHeroPicker('')
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setHeroPicker('')
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [heroPicker])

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
    if (!sessionKey) {
      setActiveSessionKey('')
      setActiveSession(null)
      try { sessionStorage.removeItem('uaw.activeSession') } catch {}
      return
    }
    setActiveSessionKey(sessionKey)
    try { sessionStorage.setItem('uaw.activeSession', sessionKey) } catch {}
    setSessionLoading(true)
    setSessionError('')
    try {
      const detail = await uawRpc('sessions.load', { sessionKey })
      if (Array.isArray(detail?.pendingRequests)) {
        setPendingRequests((prev) => [
          ...prev.filter((r) => r.sessionKey !== sessionKey),
          ...detail.pendingRequests,
        ])
      }
      if (activeSessionKeyRef.current === sessionKey) {
        setActiveSession(detail)
      }
    } catch (err) {
      if (activeSessionKeyRef.current === sessionKey) {
        setSessionError(err.message)
      }
    } finally {
      if (activeSessionKeyRef.current === sessionKey) {
        setSessionLoading(false)
      }
    }
  }, [])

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
          } else if (type === 'session.reloaded' && payload.session) {
            if (activeSessionKeyRef.current === payload.sessionKey) {
              setActiveSession(payload.session)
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
    const onOpenTargetsEvent = () => setTargetsModalOpen(true)
    const onOpenConsultEvent = () => setConsultModalOpen(true)
    window.addEventListener('uaw:focus-session', onFocusSession)
    window.addEventListener('uaw:open-targets', onOpenTargetsEvent)
    window.addEventListener('uaw:open-consult', onOpenConsultEvent)
    return () => {
      window.removeEventListener('uaw:focus-session', onFocusSession)
      window.removeEventListener('uaw:open-targets', onOpenTargetsEvent)
      window.removeEventListener('uaw:open-consult', onOpenConsultEvent)
    }
  }, [openSession])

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
    uawRpc('config.get', { providerId: launchProviderId, targetId: launchTargetId })
      .then((cfg) => {
        if (!alive) return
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
    uawRpc('config.get', { providerId: launchProviderId, targetId: launchTargetId })
      .then((cfg) => {
        if (!alive || !cfg) return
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
  useEffect(() => {
    if (!currentCwd) {
      setGitInfo(null)
      setGitLoading(false)
      return
    }
    let alive = true
    setGitLoading(true)
    uawRpc('git.inspect', { cwd: currentCwd, targetId: currentTargetId })
      .then((info) => {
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
  }, [currentCwd, currentTargetId, gitRefreshTick])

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

  const handleInspectorTabChange = useCallback((nextTab) => {
    setInspectorTab(nextTab)
    try { localStorage.setItem(INSPECTOR_TAB_KEY, nextTab) } catch {}
  }, [])

  const handleToggleInspectorExpand = useCallback(() => {
    setInspectorWidth((cur) => {
      const next = cur >= EXPANDED_INSPECTOR_WIDTH - 20 ? DEFAULT_INSPECTOR_WIDTH : EXPANDED_INSPECTOR_WIDTH
      try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(next)) } catch {}
      return next
    })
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
    async ({ filePath, line = null, endLine = null, preferRender = false }) => {
      setInspectorOpen(true)
      handleInspectorTabChange('files')
      setFilePreviewLoading(true)
      setFilePreviewError('')
      try {
        const res = await uawRpc('files.preview', {
          filePath,
          cwd: currentCwd,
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
    const isWebBridge = launchProviderId === 'chatgpt-web'
    try {
      const created = await uawRpc('sessions.create', {
        providerId: launchProviderId,
        targetId: isWebBridge ? 'local' : launchTargetId,
        cwd: isWebBridge ? '' : launchCwd,
        model: isWebBridge ? webDraftConfig?.current?.model : launchModel || undefined,
        effort: isWebBridge ? webDraftConfig?.current?.effort : launchEffort || undefined,
        mode: isWebBridge ? undefined : launchMode || undefined,
        sandbox: isWebBridge ? undefined : launchSandbox || undefined,
      })
      setActiveSessionKey(created.sessionKey)
      setActiveSession(created)
      try { sessionStorage.setItem('uaw.activeSession', created.sessionKey) } catch {}
      setLaunchPrompt('')
      if (initialPayload && (initialPayload.text || initialPayload.attachments?.length || initialPayload.references?.length)) {
        await uawRpc('turns.send', {
          sessionKey: created.sessionKey,
          ...initialPayload,
          model: isWebBridge ? webDraftConfig?.current?.model : launchModel || undefined,
          effort: isWebBridge ? webDraftConfig?.current?.effort : launchEffort || undefined,
          mode: isWebBridge ? undefined : launchMode || undefined,
        })
      }
    } catch (err) {
      setSessionError(err.message)
    } finally {
      setCreating(false)
    }
  }

  const handleSessionConfigChange = async (patch) => {
    if (!activeSession) return
    try {
      const updated = await uawRpc('config.update', {
        providerId: activeSession.providerId,
        targetId: activeSession.targetId || 'local',
        sessionKey: activeSession.sessionKey,
        patch,
      })
      setActiveSession((prev) =>
        prev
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
    } catch (err) {
      setSessionError(err.message)
    }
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

  const handleEditResendTurn = useCallback(async ({ turnId = null, turnIndex = null, text = '', attachments = [] } = {}) => {
    const current = activeSessionRef.current
    if (!current?.sessionKey) return null
    setSessionError('')
    try {
      const res = await uawRpc('turns.editResend', {
        sessionKey: current.sessionKey,
        turnId,
        turnIndex,
        text,
        attachments,
      })
      if (res?.session) {
        setActiveBotStudioId('')
        setAutomationsOpen(false)
        if (res.session.sessionKey !== current.sessionKey) {
          setActiveSessionKey(res.session.sessionKey)
          setActiveSession(res.session)
          try { sessionStorage.setItem('uaw.activeSession', res.session.sessionKey) } catch {}
        } else if (res.mode !== 'resend_in_place') {
          setActiveSession(res.session)
        }
        setSessions((prev) => [
          res.session,
          ...prev.filter((s) => s.sessionKey !== res.session.sessionKey),
        ])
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
    if (activeSessionKeyRef.current && !isActiveReadOnly) {
      const key = activeSessionKeyRef.current
      setDrafts((prev) => ({ ...prev, [key]: '' }))
      await uawRpc('turns.send', { sessionKey: key, text: clean })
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

  return (
    <div
      className={'uaw-root' + (resizingSidebar || resizingInspector ? ' is-resizing' : '')}
      data-uaw-workspace
    >
      {/* Fixed Full-Width 44px Top Bar — Matches Library's `.rd-catalog-bar.lw-top` Pixel-for-Pixel! */}
      <header className="uaw-topbar">
        <div className="uaw-topbar-left">
          <WorkspaceSwitcher
            active="agents"
            onOrdinary={onOrdinary}
            onLibrary={onLibrary}
            onAgents={() => {}}
            onMail={onMail}
            onPersonal={onPersonal}
            compact
          />
          <span className="uaw-topbar-sep" aria-hidden="true" />
          <button
            type="button"
            className={'uaw-ghost-icon' + (sidebarOpen ? ' is-active' : '')}
            title={sidebarOpen ? '收起左侧工作区栏' : '展开左侧工作区栏'}
            aria-label={sidebarOpen ? '收起左侧工作区栏' : '展开左侧工作区栏'}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <PanelLeftIcon size={16} />
          </button>
        </div>

        <div className="uaw-topbar-center">
          {automationsOpen ? (
            <div className="uaw-chat-heading">
              <CalendarClockIcon size={16} className="uaw-chat-heading-ic" />
              <span className="uaw-topbar-title">自动化</span>
              <span className="uaw-branch-pill">跨 Agent 定时任务</span>
            </div>
          ) : activeBotStudioId ? (
            (() => {
              const studioBot = bots.find((b) => b.id === activeBotStudioId)
              return studioBot ? (
                <div className="uaw-chat-heading">
                  <BotAvatar icon={studioBot.icon} accent={studioBot.accent} size={18} paused={studioBot.paused} />
                  <span className="uaw-topbar-title">{studioBot.name}</span>
                  <span className="uaw-branch-pill">常驻 Bot 工作室</span>
                </div>
              ) : null
            })()
          ) : activeSession ? (
            <div className="uaw-chat-heading">
              {activeSession.botId && (() => {
                const ownerBot = bots.find((b) => b.id === activeSession.botId)
                return ownerBot ? (
                  <button
                    type="button"
                    className="uaw-ctx-crumb-btn"
                    title={`返回 Bot「${ownerBot.name}」工作室`}
                    onClick={() => setActiveBotStudioId(ownerBot.id)}
                  >
                    <BotAvatar icon={ownerBot.icon} accent={ownerBot.accent} size={15} paused={ownerBot.paused} />
                    <span>{ownerBot.name}</span>
                  </button>
                ) : null
              })()}
              {activeSession.parentSessionKey && (
                <button
                  type="button"
                  className="uaw-ctx-crumb-btn"
                  title={activeSession.topicKind === 'branch' ? '返回原会话' : '返回父话题'}
                  onClick={() => void openSession(activeSession.parentSessionKey)}
                >
                  <ArrowLeftIcon size={11} />
                  <span>{activeSession.topicKind === 'branch' ? '原会话' : '父话题'}</span>
                </button>
              )}
              <RuntimeMark providerId={activeSession.providerId} size={15} className="uaw-chat-heading-ic" />
              <span className="uaw-topbar-title" title={activeSession.title}>
                {activeSession.title}
              </span>
              {activeSession.workspaceOrigin && (() => {
                const ob = formatWorkspaceOriginBadge(activeSession.workspaceOrigin)
                return ob ? (
                  <span className={`uaw-origin-badge is-${ob.tone}`} title={`来自工作区：${ob.label}`}>
                    {ob.label}
                  </span>
                ) : null
              })()}
              {gitInfo?.branch && (
                <button
                  type="button"
                  className={
                    'uaw-branch-pill is-clickable' +
                    (activeSession.worktreePath && activeSession.worktreePath !== activeSession.cwd ? ' is-bound-wt' : '')
                  }
                  title={
                    activeSession.worktreePath && activeSession.worktreePath !== activeSession.cwd
                      ? `已关联工作树 ${gitInfo.branch} (${activeSession.worktreePath}) — 点击打开 Git 与 Worktree 面板`
                      : `Git 分支 ${gitInfo.branch} — 点击打开 Git 与 Worktree 面板`
                  }
                  onClick={() => {
                    setInspectorTab('git')
                    setInspectorOpen(true)
                  }}
                >
                  <GitBranchIcon size={11} />
                  <span>{gitInfo.branch}</span>
                </button>
              )}
            </div>
          ) : null}
        </div>

        <div className="uaw-topbar-right">
          {sseStatus !== 'connected' && (
            <button
              type="button"
              className="uaw-sse-pill"
              onClick={() => streamRef.current?.reconnect()}
              title="点击重新建立实时事件流连接"
            >
              <span className="uaw-dot is-auth_required" />
              <span>{sseStatus === 'reconnecting' ? '重连中' : '连接中'}</span>
            </button>
          )}

          {parallelActiveSessions.length > 0 && (
            <label className="uaw-parallel-pill" title="跳转到正在运行的会话">
              <span className="uaw-spin-xs" aria-hidden="true" />
              <span>{parallelActiveSessions.length} 运行中</span>
              <select
                aria-label="跳转到运行中会话"
                value=""
                onChange={(e) => {
                  if (e.target.value) void openSession(e.target.value)
                }}
              >
                <option value="">跳转…</option>
                {parallelActiveSessions.map((s) => (
                  <option key={s.sessionKey} value={s.sessionKey}>
                    [{s.providerId}] {s.title}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Timeline Tool-Step Verbosity Control (Compact / Standard / Detailed / Verbose) */}
          <DshMenuSelect
            icon={<ListChecksIcon size={14} className="uaw-ghost-select-ic" />}
            ariaLabel="工具与步骤展示详细程度"
            dataKey="detail-mode"
            heading="工作细节展示"
            title="设置思考过程与连续工具调用的折叠详略"
            placement="bottom"
            align="end"
            compact={false}
            value={detailMode}
            options={DETAIL_MODES}
            onChange={updateDetailMode}
          />

          {runnableProviders.length > 0 && (
            <button
              type="button"
              className="uaw-ghost-icon"
              data-uaw-topbar-consult
              title="跨 Agent 优化 Prompt / 咨询（支持引用 ChatGPT 网页讨论）"
              aria-label="跨 Agent 优化 Prompt / 咨询"
              onClick={() => setConsultModalOpen(true)}
            >
              <WandIcon size={15} />
            </button>
          )}

          {activeSession && !activeBotStudioId && !automationsOpen && activeProviderMeta?.capabilities?.sessionFork && (
            <button
              type="button"
              className="uaw-ghost-icon"
              title="在当前 Agent 中原生 Fork 此会话"
              aria-label="Fork 会话"
              onClick={async () => {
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
            >
              <ForkIcon size={15} />
            </button>
          )}

          {activeSession && !activeBotStudioId && !automationsOpen && (
            <button
              type="button"
              className="uaw-ghost-btn"
              data-uaw-new-subtopic-btn=""
              title="从当前会话开启子话题或派发独立 Worktree 子任务"
              onClick={() =>
                setSubtopicModalState({
                  parentSession: activeSession,
                  bot: activeSession.botId ? bots.find((b) => b.id === activeSession.botId) || null : null,
                })
              }
            >
              <CornerDownRightIcon size={13} />
              <span>子话题</span>
            </button>
          )}

          {activeSession && !activeBotStudioId && !automationsOpen && (
            <button
              type="button"
              className="uaw-ghost-btn"
              title="保持原会话不变，将上下文交接到另一个 Agent 运行时"
              onClick={() => openHandoffFor(activeSession, '')}
            >
              <SwapIcon size={14} />
              <span>迁移 Agent</span>
            </button>
          )}

          <button
            type="button"
            className={'uaw-ghost-icon' + (inspectorOpen ? ' is-active' : '')}
            data-uaw-inspector-toggle
            title={inspectorOpen ? '收起右侧检视器' : '打开右侧检视器（Git · 文件 · 终端 · 产出）'}
            aria-label="切换右侧检视器"
            aria-pressed={inspectorOpen}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            <PanelRightIcon size={16} />
          </button>

          <WorkspaceToolbarActions workspace="agents" className="uaw-ghost-icon" />
        </div>
      </header>

      {/* Main Horizontal Workspace Body: Resizable Sidebar + Stage + Optional Inspector */}
      <div className="uaw-body">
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
              onSelectSession={(key) => void openSession(key)}
              onOpenAutomations={() => {
                setActiveBotStudioId('')
                setAutomationsOpen(true)
              }}
              onStartNew={(pid) => {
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
                setAutomationsOpen(false)
                setActiveBotStudioId(botId)
              }}
              onOpenBotHome={async (botId) => {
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
              onOpenTargets={() => setTargetsModalOpen(true)}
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
              onDoubleClick={() => {
                setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)
                try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(DEFAULT_SIDEBAR_WIDTH)) } catch {}
              }}
            />
          </>
        )}

        {/* Center Main Stage */}
        <main className="uaw-stage">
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
            /* Exact DeepSeek Harness Centered Hero */
            <div className="uaw-hero">
              <div className="uaw-hero-inner">
                <div className="uaw-hero-heading">
                  {launchProviderId === 'dsh' ? (
                    <SilingMark size={30} className="uaw-hero-mark is-siling" />
                  ) : (
                    <RuntimeMark providerId={launchProviderId} size={30} className="uaw-hero-mark" />
                  )}
                  <h1 className="uaw-hero-title">{activeProviderMeta?.name || 'Unified Agent'}</h1>
                  <span className="uaw-hero-badge">{heroBadgeText}</span>
                </div>

                {/* First-Class Horizontal Coding Agent Switcher (replaces cluttered sidebar agent chips) */}
                {orderedProviders.length > 0 && (
                  <div
                    className="uaw-hero-agent-bar"
                    role="radiogroup"
                    aria-label="选择 Coding Agent"
                    data-uaw-hero-agent-switcher=""
                  >
                    {orderedProviders.map((p, idx) => {
                      const selected = launchProviderId === p.id
                      const isRemoteTarget = launchTargetId !== 'local'
                      const supportedOnTarget = !isRemoteTarget || providerSupportsTargetObj(p, heroTarget)
                      const remoteRt = isRemoteTarget ? targetRuntimes?.[launchTargetId]?.[p.id] : null
                      const effectiveMeta = isRemoteTarget && remoteRt ? { ...p, ...remoteRt } : p
                      const pct = primaryQuotaPct(effectiveMeta)
                      const st = isRemoteTarget
                        ? supportedOnTarget
                          ? remoteRt?.status?.state || 'unknown'
                          : 'local_only'
                        : p.status?.state || 'unavailable'
                      const isWeb = p.id === 'chatgpt-web'
                      const webOnline = Boolean(p.status?.bridgeConnected)
                      const shortName = String(p.name || p.id).replace(/\s+CLI$/i, '')
                      const selectAgent = (pid) => {
                        const clean = writeSharedRuntime(pid)
                        setLaunchProviderId(clean)
                        const chosen = providerMap.get(clean)
                        if (launchTargetId !== 'local' && !providerSupportsTargetObj(chosen, heroTarget)) {
                          setLaunchTargetId('local')
                          const isLocalKnown =
                            !launchCwd ||
                            customWorkspaces.includes(launchCwd) ||
                            recentCwds.includes(launchCwd) ||
                            launchCwd === defaultCwd
                          if (!isLocalKnown) {
                            launchCwdClearedRef.current = !defaultCwd
                            setLaunchCwd(defaultCwd || '')
                          }
                        }
                        setHeroPicker('')
                        uawRpc('preferences.update', { patch: { defaultProviderId: clean } }).catch(() => {})
                      }
                      const tooltip = isRemoteTarget
                        ? !supportedOnTarget
                          ? `${p.name} · 仅支持本机运行（点击将切回本机）`
                          : `${p.name}（${heroTarget?.name || launchTargetId}）· ${
                              st === 'ready' ? '远程已就绪' : st === 'unavailable' ? '远程未检测到 CLI' : '点击可连接远程探测'
                            }${pct !== null ? ` · 剩余配额 ${pct}%` : ''}`
                        : isWeb
                          ? webOnline
                            ? `${p.name} · Chrome 双向桥接在线`
                            : `${p.name} · 等待 Chrome 伴随扩展连接`
                          : `${p.name} · ${p.status?.account?.planType || (st === 'ready' ? '已就绪' : '未连接')}${pct !== null ? ` · 剩余配额 ${pct}%` : ''}`
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-agent-option={p.id}
                          data-runtime-id={p.id}
                          tabIndex={selected ? 0 : -1}
                          title={tooltip}
                          className={
                            'uaw-hero-agent-pill uaw-agent-option' +
                            (selected ? ' is-active' : '') +
                            (isWeb ? ' is-web-companion' : '') +
                            ((st === 'unavailable' && !isWeb) || st === 'local_only' ? ' is-offline' : '')
                          }
                          onClick={() => selectAgent(p.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                              e.preventDefault()
                              const next = orderedProviders[(idx + 1) % orderedProviders.length]
                              if (next) {
                                selectAgent(next.id)
                                e.currentTarget.parentElement
                                  ?.querySelector(`[data-agent-option="${next.id}"]`)
                                  ?.focus()
                              }
                            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                              e.preventDefault()
                              const prev = orderedProviders[(idx - 1 + orderedProviders.length) % orderedProviders.length]
                              if (prev) {
                                selectAgent(prev.id)
                                e.currentTarget.parentElement
                                  ?.querySelector(`[data-agent-option="${prev.id}"]`)
                                  ?.focus()
                              }
                            }
                          }}
                        >
                          <RuntimeMark providerId={p.id} size={14} className="uaw-hero-agent-ic" />
                          <span className="uaw-hero-agent-name">{shortName}</span>
                          <span className="uaw-hero-agent-meta">
                            {isRemoteTarget ? (
                              !supportedOnTarget ? (
                                <span>仅本机</span>
                              ) : (
                                <>
                                  <span
                                    className={
                                      'uaw-dot is-' +
                                      (st === 'ready' ? 'ready' : st === 'unavailable' ? 'unavailable' : 'degraded')
                                    }
                                    aria-hidden="true"
                                  />
                                  {pct !== null ? (
                                    <span>{pct}%</span>
                                  ) : st === 'unavailable' ? (
                                    <span>离线</span>
                                  ) : st === 'unknown' ? (
                                    <span>远程</span>
                                  ) : null}
                                </>
                              )
                            ) : (
                              <>
                                <span
                                  className={'uaw-dot is-' + (isWeb ? (webOnline ? 'ready' : 'degraded') : st)}
                                  aria-hidden="true"
                                />
                                {isWeb ? (
                                  <span>{webOnline ? '在线' : '未连'}</span>
                                ) : pct !== null ? (
                                  <span>{pct}%</span>
                                ) : st !== 'ready' ? (
                                  <span>离线</span>
                                ) : null}
                              </>
                            )}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}

                {/* Borderless Ghost Control Row directly above Composer (Workspace / Bridge Context) */}
                <div className="uaw-hero-controls" ref={heroPickerRef}>
                  {/* Workspace Directory Picker OR Chrome Web Bridge Status Pill for ChatGPT Web */}
                  {isHeroChatGptWeb ? (
                    <>
                      <span className="uaw-hero-web-pill" data-uaw-hero-web-context>
                        <GlobeIcon size={13} />
                        <span>Chrome 网页会话（无需本地目录）</span>
                      </span>
                      <button
                        type="button"
                        className={
                          'uaw-hero-web-pill is-clickable ' +
                          (heroChatGptOnline ? 'is-online' : 'is-offline')
                        }
                        data-uaw-hero-bridge-status={heroChatGptOnline ? 'online' : 'offline'}
                        title="点击打开「协作与扩展」设置查看连接状态与配置"
                        onClick={() => openSettings('bridge')}
                      >
                        <span className={'uaw-dot ' + (heroChatGptOnline ? 'is-ready' : 'is-degraded')} />
                        <span>
                          {heroChatGptOnline
                            ? heroChatGptTabs > 0
                              ? `扩展已在线 · ${heroChatGptTabs} 个标签页`
                              : '扩展已在线 · 发送时自动打开'
                            : '扩展未连接 · 点此配置'}
                        </span>
                      </button>
                    </>
                  ) : (
                  <div className="uaw-picker-wrap uaw-hero-ws-group">
                    <button
                      type="button"
                      className={
                        'uaw-hero-trigger' +
                        (heroPicker === 'workspace' ? ' is-open' : '') +
                        (!launchCwd ? ' is-empty-ws' : '')
                      }
                      data-uaw-picker="workspace"
                      title={launchCwd || '无工作区（通用对话）— 点击选择目录'}
                      onClick={() => setHeroPicker((p) => (p === 'workspace' ? '' : 'workspace'))}
                    >
                      {launchTargetId !== 'local' ? (
                        <ServerIcon size={14} />
                      ) : launchCwd ? (
                        <FolderIcon size={14} />
                      ) : (
                        <MessageSquareIcon size={14} />
                      )}
                      <span className="uaw-trigger-trunc">
                        {launchCwd ? baseFolderName(launchCwd) : '无工作区'}
                      </span>
                      {launchTargetId !== 'local' && (
                        <span className="uaw-project-host-pill">
                          {heroTarget?.name || launchTargetId}
                        </span>
                      )}
                      <ChevronDownIcon size={13} className="uaw-chev" />
                    </button>

                    {launchCwd && (
                      <button
                        type="button"
                        className="uaw-hero-ws-clear"
                        data-uaw-clear-workspace
                        title="移除工作区，开启无工作区通用对话"
                        aria-label="清除工作区目录"
                        onClick={(e) => {
                          e.stopPropagation()
                          launchCwdClearedRef.current = true
                          setLaunchCwd('')
                          setHeroPicker('')
                        }}
                      >
                        <CloseIcon size={12} />
                      </button>
                    )}

                    {heroPicker === 'workspace' && (
                      <div className="uaw-menu-pop uaw-picker-pop is-wide" role="dialog" aria-label="工作目录与执行主机">
                        <div className="uaw-menu-group-label">工作目录</div>
                        <button
                          type="button"
                          className={'uaw-menu-item uaw-ws-none-opt' + (!launchCwd ? ' is-selected' : '')}
                          data-uaw-workspace-none
                          onClick={() => {
                            launchCwdClearedRef.current = true
                            setLaunchCwd('')
                            setHeroPicker('')
                          }}
                        >
                          <MessageSquareIcon size={14} />
                          <div className="uaw-menu-item-copy">
                            <strong>无工作区（通用对话）</strong>
                            <small>不绑定项目目录，适合日常问答与通用对话</small>
                          </div>
                          {!launchCwd && <CheckIcon size={14} className="uaw-menu-check" />}
                        </button>

                        <div className="uaw-picker-input-row">
                          <input
                            className="uaw-input"
                            value={launchCwd}
                            placeholder="/path/to/workspace（留空为无工作区）"
                            onChange={(e) => {
                              const next = e.target.value
                              launchCwdClearedRef.current = !next.trim()
                              setLaunchCwd(next)
                            }}
                            onCompositionStart={launchCwdIme.onCompositionStart}
                            onCompositionUpdate={launchCwdIme.onCompositionUpdate}
                            onCompositionEnd={launchCwdIme.onCompositionEnd}
                            onBlur={launchCwdIme.reset}
                            onKeyDown={(e) => {
                              if (launchCwdIme.shouldIgnoreKeyDown(e)) return
                              if (e.key === 'Enter') setHeroPicker('')
                            }}
                          />
                        </div>

                        {launchCwdChoices.length > 0 && (
                          <div className="uaw-picker-scroll">
                            {launchCwdChoices.slice(0, 8).map((c) => (
                              <button
                                key={c.path}
                                type="button"
                                className={'uaw-menu-item' + (launchCwd === c.path ? ' is-selected' : '')}
                                onClick={() => {
                                  launchCwdClearedRef.current = false
                                  setLaunchCwd(c.path)
                                  setHeroPicker('')
                                }}
                              >
                                {c.isWorktree ? <GitBranchIcon size={14} /> : <FolderIcon size={14} />}
                                <div className="uaw-menu-item-copy">
                                  <strong>{c.label}</strong>
                                  <small>{c.sub}</small>
                                </div>
                                {launchCwd === c.path && <CheckIcon size={14} className="uaw-menu-check" />}
                              </button>
                            ))}
                          </div>
                        )}

                        <div className="uaw-menu-sep" />
                        <div className="uaw-menu-group-label">执行主机</div>
                        {targets.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            className={'uaw-menu-item' + (launchTargetId === t.id ? ' is-selected' : '')}
                            onClick={() => {
                              setLaunchTargetId(t.id)
                              if (t.id !== 'local') {
                                const currentP = providerMap.get(launchProviderId)
                                if (!providerSupportsTargetObj(currentP, t)) {
                                  const nextPid = pickBestRemoteProvider(orderedProviders, t, targetRuntimes)
                                  if (nextPid) setLaunchProviderId(nextPid)
                                }
                                const firstRemoteWs = customRemoteWorkspaces.find((r) => r.targetId === t.id)?.path
                                const nextCwd = t.remoteCwd || firstRemoteWs || ''
                                launchCwdClearedRef.current = !nextCwd
                                setLaunchCwd(nextCwd)
                              } else {
                                const isLocalKnown =
                                  !launchCwd ||
                                  customWorkspaces.includes(launchCwd) ||
                                  recentCwds.includes(launchCwd) ||
                                  launchCwd === defaultCwd
                                if (!isLocalKnown) {
                                  launchCwdClearedRef.current = !defaultCwd
                                  setLaunchCwd(defaultCwd || '')
                                }
                              }
                              setHeroPicker('')
                            }}
                          >
                            <ServerIcon size={14} />
                            <div className="uaw-menu-item-copy">
                              <strong>{t.name}</strong>
                              <small>{t.kind === 'local' ? '本机原生进程' : `${t.kind} · ${t.host || t.wsUrl || ''}`}</small>
                            </div>
                            {launchTargetId === t.id && <CheckIcon size={14} className="uaw-menu-check" />}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="uaw-menu-item uaw-menu-action"
                          onClick={() => {
                            setHeroPicker('')
                            setTargetsModalOpen(true)
                          }}
                        >
                          <span>管理远程服务器 CLI…</span>
                        </button>
                      </div>
                    )}
                  </div>
                  )}
                </div>

                {sessionError && <div className="uaw-notice is-error uaw-hero-alert">{sessionError}</div>}

                {/* Exact DSH Rounded-28px Elevated Composer Card */}
                <UawComposer
                  variant="hero"
                  providerMeta={activeProviderMeta}
                  session={{
                    providerId: launchProviderId,
                    cwd: isHeroChatGptWeb ? '' : launchCwd,
                    targetId: isHeroChatGptWeb ? 'local' : launchTargetId,
                    status: creating ? 'running' : 'idle',
                    model: launchModel,
                    effort: launchEffort,
                    mode: launchMode,
                    commands: [],
                  }}
                  config={isHeroChatGptWeb ? webDraftConfig : launchConfig}
                  onWebConfigApplied={setWebDraftConfig}
                  selectedModel={launchModel}
                  selectedEffort={launchEffort}
                  selectedMode={launchMode}
                  selectedSandbox={launchSandbox}
                  onSelectModel={setLaunchModel}
                  onSelectEffort={setLaunchEffort}
                  onSelectMode={(nextMode) => {
                    setLaunchMode(nextMode)
                    if (launchProviderId && launchProviderId !== 'chatgpt-web') {
                      uawRpc('config.update', {
                        providerId: launchProviderId,
                        targetId: launchTargetId,
                        patch: { mode: nextMode, permissionProfile: nextMode },
                      })
                        .then((updated) => {
                          if (updated) {
                            setLaunchConfig(updated)
                            setLaunchMode(updated?.current?.mode || nextMode)
                            setLaunchSandbox(updated?.current?.sandbox || '')
                          }
                        })
                        .catch(() => {})
                    }
                  }}
                  onSelectSandbox={setLaunchSandbox}
                  onPermissionChange={({ sandbox, mode, permissionProfile } = {}) => {
                    const nextProfile = permissionProfile || mode
                    if (sandbox !== undefined) setLaunchSandbox(sandbox)
                    if (nextProfile !== undefined) setLaunchMode(nextProfile)
                    if (launchProviderId && launchProviderId !== 'chatgpt-web') {
                      uawRpc('config.update', {
                        providerId: launchProviderId,
                        targetId: launchTargetId,
                        patch: {
                          ...(sandbox !== undefined ? { sandbox } : {}),
                          ...(nextProfile !== undefined ? { mode: nextProfile, permissionProfile: nextProfile } : {}),
                        },
                      })
                        .then((updated) => {
                          if (updated) {
                            setLaunchConfig(updated)
                            setLaunchMode(updated?.current?.mode || nextProfile || '')
                            setLaunchSandbox(updated?.current?.sandbox || '')
                          }
                        })
                        .catch(() => {})
                    }
                  }}
                  onOpenConsult={() => setConsultModalOpen(true)}
                  onOpenBridgeSettings={() => openSettings('bridge')}
                  consultAvailable={runnableProviders.length > 0}
                  draftText={launchPrompt}
                  onDraftChange={setLaunchPrompt}
                  disabled={
                    creating ||
                    (launchTargetId !== 'local'
                      ? !providerSupportsTargetObj(rawActiveProviderMeta, heroTarget) ||
                        targetRuntimes?.[launchTargetId]?.[launchProviderId]?.status?.state === 'unavailable'
                      : activeProviderMeta?.status?.state === 'unavailable')
                  }
                  onSend={(payload) => handleLaunchNewSession(payload)}
                />
              </div>
            </div>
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
                <div className="uaw-notice is-error uaw-stage-alert" role="alert">
                  {sessionError}
                </div>
              )}

              {sessionLoading && !activeSession ? (
                <div className="uaw-center-state">
                  <span className="uaw-spin-sm" />
                  <span>正在加载原生会话…</span>
                </div>
              ) : (
                <UawTimeline
                  session={activeSession}
                  providerMeta={activeProviderMeta}
                  detailMode={detailMode}
                  pendingRequests={sessionPendingRequests}
                  onOpenFile={handleOpenFile}
                  onJumpSession={(key) => void openSession(key)}
                  onOpenHandoff={(s, preferredTarget) => openHandoffFor(s, preferredTarget || '')}
                  onBranchTurn={handleBranchTurn}
                  onEditResendTurn={handleEditResendTurn}
                  onRespondApproval={async (requestId, decision) => {
                    await uawRpc('approvals.respond', { requestId, decision })
                  }}
                  onRespondUserInput={async (requestId, answers) => {
                    await uawRpc('userInput.respond', { requestId, answers })
                  }}
                />
              )}

              <div className="uaw-stage-composer">
                <div className="uaw-stage-composer-inner">
                  <UawComposer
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
                    disabled={!activeSession || sessionLoading}
                    allowReplyWhileWaiting={
                      sessionPendingRequests.length > 0 &&
                      sessionPendingRequests.every((r) => r.nextTurnReply)
                    }
                    onSend={async (payload) => {
                      setSessionError('')
                      try {
                        await uawRpc('turns.send', {
                          sessionKey: activeSessionKey,
                          ...payload,
                        })
                      } catch (err) {
                        setSessionError(err.message)
                        throw err
                      }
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
              className={'uaw-resize-handle is-right' + (resizingInspector ? ' is-active' : '')}
              data-uaw-inspector-resize
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整右侧检视器宽度"
              title="拖拽调整右侧检视器宽度（双击恢复默认）"
              onPointerDown={startInspectorResize}
              onDoubleClick={() => {
                setInspectorWidth(DEFAULT_INSPECTOR_WIDTH)
                try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(DEFAULT_INSPECTOR_WIDTH)) } catch {}
              }}
            />
            <UawInspector
              width={inspectorWidth}
              isExpandedWidth={inspectorWidth >= EXPANDED_INSPECTOR_WIDTH - 20}
              onToggleExpandWidth={handleToggleInspectorExpand}
              tab={inspectorTab}
              onTabChange={handleInspectorTabChange}
              session={activeSession}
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
              onClose={() => setInspectorOpen(false)}
            />
          </>
        )}
      </div>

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

      <TargetsModal
        open={targetsModalOpen}
        targets={targets}
        targetRuntimes={targetRuntimes}
        onSyncTarget={handleSyncTarget}
        onClose={() => setTargetsModalOpen(false)}
        onSaved={handleTargetSaved}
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
