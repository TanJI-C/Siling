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
import { formatRelativeTime, prefetchSessionDetail, uawRpc } from './uaw-api.mjs'
import { AddWorkspaceDialog } from './uaw-add-workspace-dialog.jsx'
import { WorkspaceCleanupModal } from './uaw-workspace-cleanup-modal.jsx'
import { createImeCompositionTracker, isImeComposingEvent } from '../shared/ime-guard.mjs'
import { UawContextMenu } from './uaw-context-menu.jsx'
import { SettingsIcon, WorkspaceSettingsButton } from '../shell/workbench.jsx'
import { formatWorkspaceOriginBadge } from '../../agent-chat-window/contract.mjs'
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
  hasActiveSubtopicDescendant,
  isSessionInExplicitWorkspaces,
  normalizePosixPath,
  pathBasename,
  remoteWorkspaceKey,
  requiredWatermark,
  resolveSessionFeature,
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
const BOTS_OPEN_STORAGE_KEY = 'uaw.sidebar.botsOpen.v1'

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

function countTreeSessions(node, seen = new Set()) {
  for (const s of node?.sessions || []) {
    if (s?.sessionKey) seen.add(s.sessionKey)
  }
  for (const child of node?.children || []) countTreeSessions(child, seen)
  return seen.size
}

function formatOriginBadgeForContext(origin, containerWorkspaceId = '', containerFeatureModule = '') {
  const ob = formatWorkspaceOriginBadge(origin)
  if (!ob) return null
  if (!containerWorkspaceId || containerWorkspaceId !== ob.workspace) {
    return { ...ob, fullLabel: ob.label }
  }
  if (containerFeatureModule) {
    const feat = resolveSessionFeature(containerWorkspaceId, { workspaceOrigin: origin })
    if (feat?.id && feat.id === containerFeatureModule) return null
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


/* ============================================================================
 * Main Sidebar (`UawSidebar`)
 * ============================================================================ */

export const UawSidebar = React.memo(function UawSidebar({
  width = 272,
  providers = [],
  sessions = [],
  targets = [],
  targetRuntimes = {},
  homeDir = '',
  defaultCwd = '',
  customWorkspaces = [],
  hiddenWorkspaces = [],
  customRemoteWorkspaces = [],
  hiddenRemoteWorkspaces = [],
  worktreeMeta = {},
  liveWorktrees = [],
  bots = [],
  automations = [],
  items = [],
  activeSessionKey = '',
  activeBotStudioId = '',
  automationsOpen = false,
  selectedNewProviderId = '',
  sseStatus = 'connected',
  refreshing = false,
  onSelectSession,
  onStartNew,
  onStartNewInProject,
  onOpenAutomations,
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
  onSyncTarget,
  onTargetSaved,
  onOpenTargets,
  onBeforeOpenSettings,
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

  const [botsSectionPref, setBotsSectionPref] = useState(() => {
    const saved = loadStoredJson(BOTS_OPEN_STORAGE_KEY, null)
    return typeof saved === 'boolean' ? saved : null
  })
  const botsSectionOpen = botsSectionPref !== null ? botsSectionPref : bots.length > 0
  const toggleBotsSection = useCallback(() => {
    const next = !botsSectionOpen
    setBotsSectionPref(next)
    saveStoredJson(BOTS_OPEN_STORAGE_KEY, next)
  }, [botsSectionOpen])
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
  const [renamingGroupKey, setRenamingGroupKey] = useState('')
  const renameImeRef = useRef(null)
  if (!renameImeRef.current) renameImeRef.current = createImeCompositionTracker()
  const renameIme = renameImeRef.current
  const [renameDraft, setRenameDraft] = useState('')

  // Optimistic pin map so clicking Pin gives instantaneous visual reordering even before SSE round-trip
  const [optimisticPins, setOptimisticPins] = useState({})

  // Right-click context menu & workspace modals
  const [contextMenu, setContextMenu] = useState(null) // { x, y, targetKey, ariaLabel, items }
  const [addWorkspaceOpen, setAddWorkspaceOpen] = useState(false)
  const [addWorkspaceTab, setAddWorkspaceTab] = useState('local') // 'local' | 'remote'
  const [cleanupModalOpen, setCleanupModalOpen] = useState(false)
  const [syncingTargets, setSyncingTargets] = useState({})

  const openAddWorkspace = useCallback((initialTab = 'local') => {
    setAddWorkspaceTab(initialTab === 'remote' ? 'remote' : 'local')
    setAddWorkspaceOpen(true)
  }, [])

  // Brief non-intrusive toast pill inside sidebar
  const [toastMsg, setToastMsg] = useState('')
  const toastTimerRef = useRef(null)

  // Drag-and-drop state for Projects and Sessions
  const [dragProject, setDragProject] = useState(null) // { key, parentKey, hasPinned, overKey, half }
  const [dragSession, setDragSession] = useState(null) // { sessionKey, groupKey, pinned, overKey, half }

  const searchInputRef = useRef(null)
  const filterMenuRef = useRef(null)
  const filterTriggerRef = useRef(null)
  const filterPopRef = useRef(null)
  const [filterPopPos, setFilterPopPos] = useState(null)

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
    if (!filterMenuOpen) {
      setFilterPopPos(null)
      return
    }
    const updatePos = () => {
      const btn = filterTriggerRef.current
      if (!btn || typeof window === 'undefined') return
      const rect = btn.getBoundingClientRect()
      const menuW = 228
      const vw = window.innerWidth
      const vh = window.innerHeight
      const left = Math.max(8, Math.min(rect.right - menuW, vw - menuW - 8))
      const top = Math.min(rect.bottom + 6, Math.max(8, vh - 240))
      const maxHeight = Math.max(200, Math.min(520, vh - top - 14))
      setFilterPopPos({ left: Math.round(left), top: Math.round(top), maxHeight: Math.round(maxHeight) })
    }
    updatePos()
    const onDocDown = (e) => {
      const inTrigger = filterMenuRef.current && filterMenuRef.current.contains(e.target)
      const inPop = filterPopRef.current && filterPopRef.current.contains(e.target)
      if (!inTrigger && !inPop) {
        setFilterMenuOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setFilterMenuOpen(false)
        filterTriggerRef.current?.focus()
      }
    }
    window.addEventListener('resize', updatePos)
    document.addEventListener('pointerdown', onDocDown)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('resize', updatePos)
      document.removeEventListener('pointerdown', onDocDown)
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
        customRemoteWorkspaces,
        hiddenRemoteWorkspaces,
        targetMap,
        explicitWorkspacesOnly: true,
      }),
    [effectiveSessions, homeDir, customWorkspaces, defaultCwd, hiddenWorkspaces, customRemoteWorkspaces, hiddenRemoteWorkspaces, targetMap],
  )

  const existingWorkspacePaths = useMemo(
    () => new Set(discovered.active.filter((w) => !w.isRemote).map((w) => w.path)),
    [discovered.active],
  )

  const existingRemoteKeys = useMemo(
    () => new Set(discovered.active.filter((w) => w.isRemote).map((w) => w.workspaceKey)),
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
          customRemoteWorkspaces,
          hiddenRemoteWorkspaces,
          includeHidden: statusFilter === 'archived',
          providerMap,
        })
      }),
    [
      effectiveSessions,
      botHomeDirSet,
      homeDir,
      customWorkspaces,
      defaultCwd,
      hiddenWorkspaces,
      customRemoteWorkspaces,
      hiddenRemoteWorkspaces,
      statusFilter,
      providerMap,
    ],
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
        customRemoteWorkspaces,
        hiddenRemoteWorkspaces,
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
      customRemoteWorkspaces,
      hiddenRemoteWorkspaces,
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
      let fallbackKey = ''
      for (const [k, g] of tree.byKey.entries()) {
        if (g.sessions.some((s) => s.sessionKey === sessionKey)) {
          if (!g.isWorkspaceGroup) {
            owningKey = k
            break
          }
          if (!fallbackKey) fallbackKey = k
        }
      }
      const targetKey = owningKey || fallbackKey
      if (targetKey) {
        setExpansionMap((prev) => {
          const next = { ...prev }
          let cur = targetKey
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
      }

      const byKey = new Map(effectiveSessions.map((s) => [s.sessionKey, s]))
      const ancestorParents = []
      const visited = new Set([sessionKey])
      let cur = byKey.get(sessionKey)?.parentSessionKey || ''
      while (cur && !visited.has(cur)) {
        visited.add(cur)
        ancestorParents.push(cur)
        cur = byKey.get(cur)?.parentSessionKey || ''
      }
      if (ancestorParents.length > 0) {
        setExpandedSubtopics((prev) => {
          let changed = false
          const next = { ...prev }
          for (const parentKey of ancestorParents) {
            if (next[parentKey] !== true) {
              next[parentKey] = true
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
    },
    [tree, effectiveSessions],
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
    async (rawPath, targetId = 'local') => {
      const clean = normalizePosixPath(rawPath)
      const tid = String(targetId || 'local').trim() || 'local'
      if (!clean) throw new Error(tid === 'local' ? '请输入有效的本地目录路径' : '请输入有效的远端目录路径')
      let res
      if (onAddWorkspace) {
        res = await onAddWorkspace(clean, tid)
      } else {
        res = await uawRpc('workspaces.add', { path: clean, targetId: tid })
      }
      const resolvedPath = normalizePosixPath(res?.path || clean)
      const expandKey = tid === 'local' ? resolvedPath : `${tid}:${resolvedPath}`
      setExpansionMap((prev) => {
        const next = { ...prev, [workspaceSectionKey(AGENT_WORKSPACE_ID)]: true, [expandKey]: true }
        saveStoredJson(EXPANSION_STORAGE_KEY, next)
        return next
      })
      const targetName = tid !== 'local' ? targetMap.get(tid)?.name || tid : ''
      showToast(
        tid !== 'local'
          ? `已添加远程项目 ${targetName} · ${pathBasename(resolvedPath)}`
          : `已添加工作区 ${pathBasename(resolvedPath)}`,
      )
    },
    [onAddWorkspace, targetMap, showToast],
  )

  const handleRemoveWorkspace = useCallback(
    async (rawPath, { targetId = 'local', archiveSessions = false } = {}) => {
      const clean = normalizePosixPath(rawPath)
      const tid = String(targetId || 'local').trim() || 'local'
      if (!clean) return
      if (onRemoveWorkspace) {
        await onRemoveWorkspace(clean, { targetId: tid, archiveSessions })
      } else {
        await uawRpc('workspaces.remove', { path: clean, targetId: tid, archiveSessions })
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
    async (rawPath, { targetId = 'local', unarchiveSessions = false } = {}) => {
      const clean = normalizePosixPath(rawPath)
      const tid = String(targetId || 'local').trim() || 'local'
      if (!clean) return
      if (onRestoreWorkspace) {
        await onRestoreWorkspace(clean, { targetId: tid, unarchiveSessions })
      } else {
        await uawRpc('workspaces.restore', { path: clean, targetId: tid, unarchiveSessions })
      }
    },
    [onRestoreWorkspace],
  )

  const handleSyncRemoteTarget = useCallback(
    async (targetId) => {
      if (!targetId || targetId === 'local') return null
      setSyncingTargets((prev) => ({ ...prev, [targetId]: true }))
      try {
        const res = onSyncTarget
          ? await onSyncTarget(targetId)
          : await uawRpc('targets.sync', { targetId, force: true })
        const name = targetMap.get(targetId)?.name || targetId
        const count = Array.isArray(res?.targetSessions) ? res.targetSessions.length : 0
        const agyStatus = res?.runtimes?.antigravity?.status
        const agyWarn = Array.isArray(res?.warnings)
          ? res.warnings.find((w) => w?.providerId === 'antigravity')?.error
          : ''
        if (agyWarn) {
          showToast(`「${name}」Antigravity 同步失败：${agyWarn}`)
        } else if (agyStatus?.sharedDirNeedsAuth) {
          showToast(
            `已同步「${name}」（${count} 条）；远端 ~/.gemini/antigravity 未完成 CLI 登录，请运行 ${agyStatus.loginCommand || 'agy acp --app-data-dir antigravity --login'}`,
          )
        } else {
          showToast(`已同步「${name}」远端 CLI（${count} 条会话）`)
        }
        return res
      } catch (err) {
        showToast(err?.message || '同步远端服务器失败')
        throw err
      } finally {
        setSyncingTargets((prev) => {
          const next = { ...prev }
          delete next[targetId]
          return next
        })
      }
    },
    [onSyncTarget, targetMap, showToast],
  )

  const openSessionContextMenu = useCallback(
    (e, s, groupKey = '') => {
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
            setRenamingGroupKey(groupKey)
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

      if (triggerHandoff) {
        items.push({
          id: 'handoff',
          label: '迁移到其他 Agent…',
          icon: <SwapIcon size={14} />,
          onSelect: () => triggerHandoff(s),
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

      items.push({
        id: 'copy-title',
        label: '复制会话标题',
        icon: <CopyIcon size={14} />,
        disabled: !s.title,
        onSelect: async () => {
          const ok = await copyTextToClipboard(s.title)
          if (ok) showToast('已复制会话标题')
        },
      })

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
        targetGroupKey: groupKey,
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
      if (node.isFeatureGroup) {
        const wsMeta = getWorkspaceSectionMeta(node.workspaceId)
        const canJumpWs = Boolean(
          onOpenWorkspace && (node.workspaceId === 'library' || node.workspaceId === 'personal' || node.workspaceId === 'mail'),
        )
        const featItems = [
          {
            id: 'toggle-feature',
            label: expanded ? `收起「${node.label}」` : `展开「${node.label}」`,
            icon: <LayersIcon size={14} />,
            onSelect: () => toggleGroup(node, expanded),
          },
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
        ]
        setContextMenu({
          x: eventOrCoords.clientX,
          y: eventOrCoords.clientY,
          targetKey: node.key,
          ariaLabel: `功能分组操作：${node.label}`,
          items: featItems,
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

      const isRemoteDir = Boolean(node.isRemote || (node.targetId && node.targetId !== 'local'))
      const items = [
        {
          id: 'new-session',
          label: isRemoteDir ? '在此远程目录新建会话' : '在此目录新建会话',
          icon: <NewChatIcon size={14} />,
          onSelect: () => {
            if (!expanded) toggleGroup(node, false)
            onStartNewInProject?.(node.cwd, node.targetId || 'local')
          },
        },
        ...(isRemoteDir
          ? [
              {
                id: 'sync-remote',
                label: '同步远程 Codex / Antigravity 会话',
                icon: <RefreshIcon size={14} />,
                onSelect: () => void handleSyncRemoteTarget(node.targetId),
              },
              {
                id: 'manage-remote',
                label: '管理远程服务器 CLI…',
                icon: <ServerIcon size={14} />,
                onSelect: () => onOpenTargets?.(),
              },
            ]
          : []),
        ...(onCreateWorktree && !isRemoteDir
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
          label: isRemoteDir ? '复制远程目录路径' : '复制目录路径',
          icon: <CopyIcon size={14} />,
          onSelect: async () => {
            const ok = await copyTextToClipboard(node.cwd)
            if (ok) showToast(isRemoteDir ? '已复制远程目录路径' : '已复制目录路径')
          },
        },
        { type: 'divider' },
        {
          id: 'archive-workspace',
          label: isRemoteDir ? '归档此远程目录（归档旗下会话并隐藏）' : '归档此目录（归档旗下会话并隐藏）',
          icon: <ArchiveIcon size={14} />,
          onSelect: () =>
            void handleRemoveWorkspace(node.cwd, { targetId: node.targetId || 'local', archiveSessions: true }),
        },
        {
          id: 'remove-workspace',
          label: isRemoteDir ? '从侧栏移除此远程目录' : '从侧栏移除此目录',
          icon: <TrashMiniIcon size={14} />,
          danger: true,
          onSelect: () =>
            void handleRemoveWorkspace(node.cwd, { targetId: node.targetId || 'local', archiveSessions: false }),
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
    [
      groupBy,
      providerMap,
      toggleGroup,
      onStartNew,
      onStartNewInProject,
      onOpenWorkspace,
      onOpenTargets,
      onCreateWorktree,
      showToast,
      handleRemoveWorkspace,
      handleSyncRemoteTarget,
      openBridgeSettings,
    ],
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
            label: '新增本地项目…',
            icon: <PlusIcon size={14} />,
            onSelect: () => openAddWorkspace('local'),
          },
          {
            id: 'add-remote-ssh',
            label: '新增远程 SSH 项目…',
            icon: <ServerIcon size={14} />,
            onSelect: () => openAddWorkspace('remote'),
          },
          {
            id: 'manage-remote-targets',
            label: '管理远程服务器 CLI…',
            icon: <SlidersIcon size={14} />,
            onSelect: () => onOpenTargets?.(),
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
    [agentFilter, selectedNewProviderId, providers, toggleGroup, onStartNew, onOpenWorkspace, onOpenTargets, openAddWorkspace],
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
    setRenamingGroupKey('')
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
      isWorkspacePin = false,
      subtopicNode = null,
      isChildSubtopic = false,
      containerWorkspaceId = '',
      containerFeatureModule = '',
    } = {},
  ) => {
    const p = providerMap.get(s.providerId)
    const isSelected = s.sessionKey === activeSessionKey && !activeBotStudioId && !automationsOpen
    const isRenaming = renamingKey === s.sessionKey && (!renamingGroupKey || renamingGroupKey === groupKey)
    const isWaiting = s.status === 'waiting_approval' || s.status === 'waiting_input'
    const isRunning = s.status === 'running'
    const isPinned = Boolean(s.pinned) && !s.archived
    const isContextOpen =
      contextMenu?.targetKey === s.sessionKey &&
      (!contextMenu?.targetGroupKey || contextMenu.targetGroupKey === groupKey)
    const isChatGpt = isChatGptSession(s, providerMap)
    const badge = isChatGpt ? 'GPT' : p?.badge || s.providerId.slice(0, 3).toUpperCase()
    const isRemoteSession = Boolean(s.targetId && s.targetId !== 'local')
    const remoteTargetName = isRemoteSession ? targetMap.get(s.targetId)?.name || s.targetId : ''
    const location = isRemoteSession
      ? [remoteTargetName, s.cwd].filter(Boolean).join(' · ')
      : abbreviateHomePath(s.cwd, homeDir)
    const pinProjectLabel = isWorkspacePin && !s.workspaceOrigin
      ? (() => {
          const projPath = canonicalProjectPath(s.cwd, isRemoteSession ? '' : homeDir)
          if (!projPath) return isRemoteSession ? remoteTargetName : ''
          const base = pathBasename(projPath)
          return isRemoteSession ? `${remoteTargetName} · ${base}` : base
        })()
      : ''
    const hasSubtopics = !isChildSubtopic && Boolean(subtopicNode && subtopicNode.children?.length > 0)
    const subtopicsOpen = hasSubtopics
      ? Object.prototype.hasOwnProperty.call(expandedSubtopics, s.sessionKey)
        ? Boolean(expandedSubtopics[s.sessionKey])
        : hasActiveSubtopicDescendant(subtopicNode, activeSessionKey) ||
          (subtopicNode.pinnedChildren || 0) > 0 ||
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
          data-workspace-pin={isWorkspacePin ? 'true' : undefined}
          draggable={!isRenaming}
          onContextMenu={(e) => openSessionContextMenu(e, s, groupKey)}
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
          style={{ '--uaw-indent': `${depth * 14}px` }}
          className={
            'uaw-session-row' +
            (inProject ? ' is-in-project' : '') +
            (hasSubtopics ? ' has-subtopics' : '') +
            (isChildSubtopic ? ' is-subtopic-child' : '') +
            (isSelected ? ' is-active' : '') +
            (isPinned ? ' is-pinned' : '') +
            (isWaiting ? ' is-waiting' : '') +
            (s.archived ? ' is-archived' : '') +
            (isContextOpen ? ' is-context-open' : '') +
            (dragSession?.sessionKey === s.sessionKey && dragSession?.groupKey === groupKey ? ' is-dragging' : '') +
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
            title={`${p?.name || s.providerId} · ${s.title}${location ? `\n${location}` : ''}`}
            onPointerDown={() => prefetchSessionDetail(s.sessionKey)}
            onClick={() => onSelectSession?.(s.sessionKey)}
          >
            <span className="uaw-session-lead" aria-hidden="true">
              {isRunning ? (
                <span className="uaw-spin-xs" />
              ) : isWaiting ? (
                <span className="uaw-dot is-auth_required" />
              ) : isChildSubtopic || (isWorkspacePin && s.topicKind === 'branch') ? (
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
                onCompositionStart={renameIme.onCompositionStart}
                onCompositionUpdate={renameIme.onCompositionUpdate}
                onCompositionEnd={renameIme.onCompositionEnd}
                onBlur={() => {
                  renameIme.reset()
                  void commitRename(s.sessionKey)
                }}
                onKeyUp={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (renameIme.shouldIgnoreKeyDown(e)) return
                  if (e.key === ' ') e.stopPropagation()
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.stopPropagation()
                    void commitRename(s.sessionKey)
                  } else if (e.key === 'Escape') {
                    e.stopPropagation()
                    setRenamingKey('')
                    setRenamingGroupKey('')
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
              {pinProjectLabel && (
                <span className="uaw-pin-project-tag" title={location || pinProjectLabel}>
                  {pinProjectLabel}
                </span>
              )}
              {isPinned && (
                <span className="uaw-pin-persistent" title="已置顶">
                  <PinIcon size={11} className="uaw-pin-ic is-pinned" />
                </span>
              )}
              {s.workspaceOrigin && (() => {
                const ob = formatOriginBadgeForContext(s.workspaceOrigin, containerWorkspaceId, containerFeatureModule)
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
          <div
            className={'uaw-subtopic-children' + (inProject ? ' is-in-project' : '')}
            style={{ '--uaw-indent': `${depth * 14}px` }}
          >
            {subtopicNode.children.map((childNode) =>
              renderSessionRow(childNode.session, {
                depth: depth + 1,
                groupKey,
                groupSessions,
                inProject,
                subtopicNode: childNode,
                isChildSubtopic: true,
                containerWorkspaceId,
                containerFeatureModule,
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
            (node.isRemote ? ' is-remote-project' : '') +
            (node.isFeatureGroup ? ' is-feature-group' : '') +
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
              : node.isFeatureGroup
                ? `${node.label}（共 ${totalCount} 条会话）`
                : node.isRemote
                  ? `远程服务器 ${node.targetName || node.targetId} · ${node.displayPath || node.cwd}（支持远端 Codex / Antigravity CLI）`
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
              (node.isRemote ? ' is-remote' : '') +
              (node.isFeatureGroup ? ` is-feature is-ws-${node.workspaceId || 'default'}` : '') +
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
            ) : node.isFeatureGroup ? (
              <LayersIcon size={14} />
            ) : node.isRemote ? (
              <ServerIcon size={14} />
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
            <span className="uaw-project-name">
              {node.isRemote && node.targetName ? node.projectName || node.label : node.label}
            </span>
            {node.disambiguator && <span className="uaw-project-disambig">{node.disambiguator}</span>}
            {node.isRemote && node.targetName && (
              <span className="uaw-project-host-pill">{node.targetName}</span>
            )}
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
          ) : node.isFeatureGroup ? (
            onOpenWorkspace && (node.workspaceId === 'library' || node.workspaceId === 'personal' || node.workspaceId === 'mail') ? (
              <span className="uaw-project-actions" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="uaw-project-new-btn"
                  title={`前往「${getWorkspaceSectionMeta(node.workspaceId).label}」工作区`}
                  aria-label={`前往 ${getWorkspaceSectionMeta(node.workspaceId).label} 工作区`}
                  onClick={() => onOpenWorkspace?.(node.workspaceId)}
                >
                  <ExternalLinkIcon size={12} />
                </button>
              </span>
            ) : null
          ) : !node.isUngrouped && !isAgentGroup && node.cwd ? (
            <span className="uaw-project-actions" onClick={(e) => e.stopPropagation()}>
              {isAgentBaseDir && (
                <button
                  type="button"
                  className="uaw-project-new-btn"
                  title={node.isRemote ? `在远程目录 ${node.label} 中新建会话` : `在 ${node.label} 中新建会话`}
                  aria-label={`在 ${node.label} 中新建会话`}
                  onClick={() => {
                    if (!expanded) toggleGroup(node, false)
                    onStartNewInProject?.(node.cwd, node.targetId || 'local')
                  }}
                >
                  <NewChatIcon size={14} />
                </button>
              )}
              {isAgentBaseDir && node.isRemote && (
                <button
                  type="button"
                  className={'uaw-project-more-btn' + (syncingTargets[node.targetId] ? ' is-spinning' : '')}
                  disabled={Boolean(syncingTargets[node.targetId])}
                  title={`同步「${node.targetName || node.targetId}」远端 Codex / Antigravity 会话`}
                  aria-label={`同步 ${node.targetName || node.targetId} 远端会话`}
                  onClick={() => void handleSyncRemoteTarget(node.targetId)}
                >
                  <RefreshIcon size={13} />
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
            !node.isUngrouped && !node.isFeatureGroup && !node.isRemote && !isAgentGroup && node.cwd
              ? groupProjectSessionsByWorktree(node.cwd, node.sessions, {
                  worktreeMetaMap: isAgentBaseDir ? worktreeMeta : {},
                  liveWorktrees: isAgentBaseDir ? liveWorktrees : [],
                })
              : { primarySessions: node.sessions, worktrees: [] }

          const primaryForest = buildSessionSubtopicForest(split.primarySessions)
          const autoReq = requiredWatermark(primaryForest, activeSessionKey)
          const effectiveMark = Math.max(baseMark, autoReq)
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
                  containerFeatureModule: node.isFeatureGroup ? node.featureModule : '',
                }),
              )}

              {visibleForest.rows.length === 0 &&
                split.worktrees.length === 0 &&
                (node.children || []).length === 0 &&
                node.cwd &&
                isAgentBaseDir && (
                <div className="uaw-project-empty-actions">
                  <button
                    type="button"
                    className="uaw-project-empty-new"
                    onClick={() => onStartNewInProject?.(node.cwd, node.targetId || 'local')}
                  >
                    <PlusIcon size={12} />
                    <span>{node.isRemote ? '在此远程目录新建会话' : '在此目录新建会话'}</span>
                  </button>
                  {node.isRemote && (
                    <button
                      type="button"
                      className="uaw-project-empty-sync"
                      disabled={Boolean(syncingTargets[node.targetId])}
                      onClick={() => void handleSyncRemoteTarget(node.targetId)}
                    >
                      <RefreshIcon size={11} className={syncingTargets[node.targetId] ? 'is-spinning' : ''} />
                      <span>{syncingTargets[node.targetId] ? '同步中…' : '同步远端会话'}</span>
                    </button>
                  )}
                </div>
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
          (isContextOpen ? ' is-context-open' : '') +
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
          <span className="uaw-ws-section-legend">
            <span className="uaw-ws-section-name">{wsNode.label}</span>
            <span className="uaw-ws-section-chev" aria-hidden="true">
              <TriangleRightIcon size={8} className={'uaw-tri' + (expanded ? ' is-open' : '')} />
            </span>
          </span>

          <span className="uaw-ws-section-trail">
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
                    title="新增本地或远程项目"
                    aria-label="新增项目"
                    onClick={() => openAddWorkspace('local')}
                  >
                    <PlusIcon size={12} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="uaw-project-new-btn"
                    title={`前往「${wsNode.label}」工作区`}
                    aria-label={`前往 ${wsNode.label} 工作区`}
                    onClick={() => onOpenWorkspace?.(wsId)}
                  >
                    <ExternalLinkIcon size={11} />
                  </button>
                )}
              </span>
            )}
          </span>
        </div>

        {expanded && (
          <div className="uaw-ws-section-body" role="group">
            {wsId === AGENT_WORKSPACE_ID && wsNode.sessions.length > 0 && (
              <div className="uaw-workspace-pins" role="group" aria-label="置顶会话">
                {wsNode.sessions.map((s) =>
                  renderSessionRow(s, {
                    groupKey: wsNode.key,
                    groupSessions: wsNode.sessions,
                    isWorkspacePin: true,
                    containerWorkspaceId: wsId,
                  }),
                )}
              </div>
            )}
            {(wsNode.children || []).map((child) =>
              renderProjectGroup(child, 0, wsNode.key, wsNode.children, { containerWorkspaceId: wsId }),
            )}
            {wsNode.isQuickChat && wsNode.sessions.length > 0 && (() => {
              const directForest = buildSessionSubtopicForest(wsNode.sessions)
              const baseMark = watermarks[wsNode.key] ?? SESSION_WATERMARK_BASE
              const autoReq = requiredWatermark(directForest, activeSessionKey)
              const effectiveMark = Math.max(baseMark, autoReq)
              const visibleDirect = watermarkRows(directForest, effectiveMark)
              const hasDirectOverflow =
                watermarkRows(directForest, Math.max(SESSION_WATERMARK_BASE, autoReq)).hiddenCount > 0
              const allDirectShown = visibleDirect.hiddenCount === 0
              return (
                <>
                  {visibleDirect.rows.map((subNode) =>
                    renderSessionRow(subNode.session, {
                      depth: 0,
                      groupKey: wsNode.key,
                      groupSessions: wsNode.sessions,
                      inProject: false,
                      subtopicNode: subNode,
                      containerWorkspaceId: wsId,
                    }),
                  )}
                  {hasDirectOverflow && (
                    <button
                      type="button"
                      className="uaw-overflow-btn"
                      aria-expanded={allDirectShown}
                      onClick={() => {
                        if (allDirectShown) {
                          setWatermarks((prev) => {
                            const next = { ...prev }
                            delete next[wsNode.key]
                            return next
                          })
                        } else {
                          setWatermarks((prev) => ({
                            ...prev,
                            [wsNode.key]:
                              visibleDirect.hiddenCount <= SESSION_WATERMARK_STEP
                                ? Infinity
                                : effectiveMark + SESSION_WATERMARK_STEP,
                          }))
                        }
                      }}
                    >
                      {allDirectShown ? '收起' : `展开其余 ${visibleDirect.hiddenCount} 条`}
                    </button>
                  )}
                </>
              )
            })()}
          </div>
        )}
      </div>
    )
  }

  const enabledAutomationsCount = useMemo(() => {
    let n = (automations || []).filter((a) => a.enabled).length
    for (const b of bots || []) {
      if (b.paused) continue
      n += (b.schedules || []).filter((sch) => sch.enabled).length
    }
    return n
  }, [automations, bots])

  const botsNeedsYouCount = useMemo(() => {
    let n = 0
    for (const b of bots || []) {
      n += (items || []).filter((it) => it.ownerBotId === b.id && it.status === 'needs_you').length
      n += effectiveSessions.filter(
        (s) => s.botId === b.id && !s.archived && (s.status === 'waiting_approval' || s.status === 'waiting_input'),
      ).length
    }
    return n
  }, [bots, items, effectiveSessions])

  const activeAgentMeta = agentFilter !== 'all' ? providerMap.get(agentFilter) : null
  const activeAgentLabel = activeAgentMeta
    ? String(activeAgentMeta.name || activeAgentMeta.id).replace(/\s+CLI$/i, '')
    : agentFilter !== 'all'
      ? agentFilter
      : ''
  const hasActiveFilter = agentFilter !== 'all' || statusFilter !== 'active'

  return (
    <aside
      className="uaw-sidebar"
      style={{ width: `${width}px` }}
      aria-label="多 Agent 运行时与统一项目会话管理"
    >
      {/* Clean Top Action Area: Full-Width New Conversation + Automation Entry */}
      <div className="uaw-side-primary-actions">
        <button
          type="button"
          className="uaw-new-btn"
          data-uaw-new-session=""
          onClick={() => onStartNew?.()}
        >
          <PlusCircleIcon size={15} />
          <span>新会话</span>
        </button>

        <button
          type="button"
          className={'uaw-nav-row uaw-side-automation-btn' + (automationsOpen ? ' is-active' : '')}
          data-uaw-open-automations=""
          aria-current={automationsOpen ? 'page' : undefined}
          title="查看与管理跨 Agent 定时自动化任务"
          onClick={() => onOpenAutomations?.()}
        >
          <CalendarClockIcon size={15} className="uaw-nav-icon" />
          <span className="uaw-nav-label">自动化</span>
          {enabledAutomationsCount > 0 && (
            <span className="uaw-nav-trailing" title={`${enabledAutomationsCount} 个已开启定时任务`}>
              {enabledAutomationsCount}
            </span>
          )}
        </button>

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
      </div>

      {/* Collapsible Persistent Bots Section (always toggleable, persisted) */}
      <div
        className={
          'uaw-side-bots-block' +
          (bots.length === 0 ? ' is-empty' : '') +
          (botsSectionOpen ? ' is-open' : ' is-collapsed')
        }
        data-uaw-bots-section=""
      >
        <div className="uaw-side-sec-head uaw-bots-sec-head">
          <button
            type="button"
            className="uaw-bots-sec-toggle"
            data-uaw-bots-toggle=""
            aria-expanded={botsSectionOpen}
            aria-controls="uaw-bots-panel"
            title={botsSectionOpen ? '收起常驻 Bots' : '展开常驻 Bots'}
            onClick={toggleBotsSection}
          >
            <TriangleRightIcon size={9} className={'uaw-tri' + (botsSectionOpen ? ' is-open' : '')} />
            <BotIcon size={15} className="uaw-bots-sec-ic" />
            <span className="uaw-side-sec-title">
              常驻 Bots{bots.length > 0 ? ` · ${bots.length}` : ''}
            </span>
            {!botsSectionOpen && botsNeedsYouCount > 0 && (
              <span className="uaw-needs-you-mini" title={`${botsNeedsYouCount} 项等你拍板`}>
                {botsNeedsYouCount}
              </span>
            )}
          </button>
          <div className="uaw-side-sec-tools">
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
          </div>
        </div>

        {botsSectionOpen && (
          <div id="uaw-bots-panel" className="uaw-bots-list" data-uaw-bots-list="">
            {bots.length === 0 ? (
              <button
                type="button"
                className="uaw-bots-empty-cta"
                onClick={() => onOpenCreateBot?.()}
              >
                <PlusIcon size={12} />
                <span>新建常驻 Bot</span>
              </button>
            ) : (
              bots.map((bot) => {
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
                              depth: 0,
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
              })
            )}
          </div>
        )}
      </div>

      {/* `工作区` Section Header: Minimal 2-control bar (Search + Unified View & Workspace Menu) */}
      <div className={'uaw-side-sec-head' + (searchOpen ? ' is-search-open' : '')} ref={filterMenuRef}>
        {!searchOpen ? (
          <>
            <span className="uaw-side-sec-title">
              工作区
              {runningCount > 0 ? ` · ${runningCount} 运行中` : ''}
              {statusFilter === 'archived' ? ' · 归档' : ''}
              {refreshing && <span className="uaw-spin-xs uaw-side-sync-spin" aria-label="正在同步" />}
            </span>
            <div className="uaw-side-sec-tools">
              <button
                type="button"
                className="uaw-ghost-icon is-sm"
                title="搜索会话或项目"
                aria-label="搜索会话或项目"
                onClick={() => setSearchOpen(true)}
              >
                <SearchIcon size={14} />
              </button>
              <button
                ref={filterTriggerRef}
                type="button"
                data-uaw-filter-trigger=""
                className={
                  'uaw-ghost-icon is-sm uaw-side-menu-trigger' +
                  (filterMenuOpen || agentFilter !== 'all' || statusFilter !== 'active' || groupBy !== 'workspace' || hasManualOrder
                    ? ' is-active'
                    : '') +
                  (agentFilter !== 'all' || statusFilter !== 'active' || groupBy !== 'workspace' ? ' has-filter-dot' : '')
                }
                title="视图筛选与工作区管理（新增项目 / SSH / 清理 / 刷新）"
                aria-label="视图与工作区选项"
                aria-haspopup="menu"
                aria-expanded={filterMenuOpen}
                onClick={() => setFilterMenuOpen((v) => !v)}
              >
                <SlidersIcon size={14} />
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
                if (isImeComposingEvent(e)) return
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

        {filterMenuOpen &&
          filterPopPos &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={filterPopRef}
              className="uaw-menu-pop uaw-side-filter-pop is-portaled"
              role="menu"
              data-uaw-filter-menu=""
              style={{
                left: `${filterPopPos.left}px`,
                top: `${filterPopPos.top}px`,
                maxHeight: `${filterPopPos.maxHeight}px`,
              }}
            >
              <div className="uaw-menu-group-label">工作区操作</div>
              <button
                type="button"
                role="menuitem"
                data-uaw-add-workspace=""
                className="uaw-menu-item"
                onClick={() => {
                  setFilterMenuOpen(false)
                  openAddWorkspace('local')
                }}
              >
                <PlusIcon size={14} />
                <span>新增本地项目…</span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-uaw-add-remote-ssh=""
                className="uaw-menu-item"
                onClick={() => {
                  setFilterMenuOpen(false)
                  openAddWorkspace('remote')
                }}
              >
                <ServerIcon size={14} />
                <span>新增远程 SSH 项目…</span>
                {remoteCount > 0 && <span className="uaw-menu-pill">{remoteCount}</span>}
              </button>
              <button
                type="button"
                role="menuitem"
                data-uaw-open-cleanup=""
                data-uaw-cleanup-workspaces=""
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
                disabled={refreshing}
                onClick={() => {
                  setFilterMenuOpen(false)
                  onRefreshAll?.()
                }}
              >
                <RefreshIcon size={14} className={refreshing ? 'is-spinning' : ''} />
                <span>{refreshing ? '正在同步会话…' : '同步刷新会话'}</span>
              </button>
              <div className="uaw-menu-sep" />
              <div className="uaw-menu-group-label">按 Coding Agent 筛选</div>
              <button
                type="button"
                role="menuitem"
                data-uaw-filter-agent="all"
                className={'uaw-menu-item' + (agentFilter === 'all' ? ' is-selected' : '')}
                onClick={() => {
                  setAgentFilter('all')
                  setFilterMenuOpen(false)
                }}
              >
                <LayersIcon size={14} />
                <span>全部 Agent</span>
                <span className="uaw-menu-pill">{activeSessionsTotal}</span>
                {agentFilter === 'all' && <CheckIcon size={14} className="uaw-menu-check" />}
              </button>
              {providers.map((p) => {
                const selected = agentFilter === p.id
                const state = p.status?.state || 'unavailable'
                const count = activeCountByProvider.get(p.id) || 0
                const shortName = String(p.name || p.id).replace(/\s+CLI$/i, '')
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="menuitem"
                    data-uaw-filter-agent={p.id}
                    className={'uaw-menu-item' + (selected ? ' is-selected' : '')}
                    onClick={() => {
                      setAgentFilter(selected ? 'all' : p.id)
                      setFilterMenuOpen(false)
                    }}
                  >
                    <RuntimeMark providerId={p.id} size={14} />
                    <span>{shortName}</span>
                    <span className={'uaw-dot is-' + state} aria-hidden="true" />
                    <span className="uaw-menu-pill">{count}</span>
                    {selected && <CheckIcon size={14} className="uaw-menu-check" />}
                  </button>
                )
              })}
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
                  data-uaw-filter-status={id}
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
              <div className="uaw-menu-group-label">分组方式</div>
              {[
                ['workspace', '按工作区（项目 / 功能）', <FolderIcon key="w" size={14} />],
                ['workspace-tree', '按工作区 · 子目录树', <WorkspaceTreeIcon key="wt" size={14} />],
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
            </div>,
            document.body,
          )}
      </div>

      {/* Active Filter Chip Strip (only visible when filtering by Coding Agent or Status) */}
      {hasActiveFilter && (
        <div className="uaw-active-filters" data-uaw-active-filters="">
          {agentFilter !== 'all' && (
            <button
              type="button"
              className="uaw-filter-chip"
              data-uaw-active-agent-filter={agentFilter}
              title={`清除 ${activeAgentLabel} 筛选`}
              onClick={() => setAgentFilter('all')}
            >
              <RuntimeMark providerId={agentFilter} size={12} />
              <span>{activeAgentLabel}</span>
              <span className="uaw-filter-chip-count">{filtered.length}</span>
              <CloseIcon size={11} className="uaw-filter-chip-x" />
            </button>
          )}
          {statusFilter !== 'active' && (
            <button
              type="button"
              className="uaw-filter-chip"
              data-uaw-active-status-filter={statusFilter}
              title="恢复默认会话状态筛选"
              onClick={() => setStatusFilter('active')}
            >
              <span>
                {statusFilter === 'running'
                  ? '仅运行中'
                  : statusFilter === 'archived'
                    ? '仅已归档'
                    : '含已归档'}
              </span>
              <CloseIcon size={11} className="uaw-filter-chip-x" />
            </button>
          )}
          {agentFilter !== 'all' && statusFilter !== 'active' && (
            <button
              type="button"
              className="uaw-filter-reset-btn"
              onClick={() => {
                setAgentFilter('all')
                setStatusFilter('active')
              }}
            >
              重置
            </button>
          )}
        </div>
      )}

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
                const isRenamingRow = renamingKey === s.sessionKey
                const isContextOpenRow = contextMenu?.targetKey === s.sessionKey
                const wsId = resolveSessionWorkspace(s)
                const wsMeta = getWorkspaceSectionMeta(wsId, s)
                const originBadge = s.workspaceOrigin ? formatWorkspaceOriginBadge(s.workspaceOrigin) : null
                return (
                  <button
                    key={s.sessionKey}
                    type="button"
                    className={
                      'uaw-search-result-row' +
                      (isSelected ? ' is-active' : '') +
                      (isContextOpenRow ? ' is-context-open' : '')
                    }
                    onContextMenu={(e) => openSessionContextMenu(e, s)}
                    onPointerDown={() => prefetchSessionDetail(s.sessionKey)}
                    onClick={() => {
                      if (isRenamingRow) return
                      expandPathForSession(s.sessionKey)
                      setQuery('')
                      setSearchOpen(false)
                      onSelectSession?.(s.sessionKey)
                    }}
                  >
                    <span className="uaw-search-result-head">
                      <RuntimeMark providerId={s.providerId} size={14} className="uaw-session-lead" />
                      {isRenamingRow ? (
                        <input
                          type="text"
                          className="uaw-inline-rename"
                          autoFocus
                          value={renameDraft}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onCompositionStart={renameIme.onCompositionStart}
                          onCompositionUpdate={renameIme.onCompositionUpdate}
                          onCompositionEnd={renameIme.onCompositionEnd}
                          onBlur={() => {
                            renameIme.reset()
                            void commitRename(s.sessionKey)
                          }}
                          onKeyDown={(e) => {
                            if (renameIme.shouldIgnoreKeyDown(e)) return
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void commitRename(s.sessionKey)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              setRenamingKey('')
                            }
                          }}
                        />
                      ) : (
                        <span className="uaw-search-result-title">{s.title}</span>
                      )}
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
            <div className="uaw-side-empty">
              <div>{hasActiveFilter ? '当前筛选条件下暂无会话' : '暂无会话'}</div>
              {hasActiveFilter && (
                <button
                  type="button"
                  className="uaw-side-empty-reset"
                  onClick={() => {
                    setAgentFilter('all')
                    setStatusFilter('active')
                  }}
                >
                  清除筛选
                </button>
              )}
            </div>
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
            <div>
              {agentFilter !== 'all'
                ? `${activeAgentLabel} 当前筛选条件下暂无会话`
                : statusFilter === 'running'
                  ? '当前没有运行中的会话'
                  : statusFilter === 'archived'
                    ? '暂无已归档会话'
                    : '暂无会话'}
            </div>
            {hasActiveFilter && (
              <button
                type="button"
                className="uaw-side-empty-reset"
                onClick={() => {
                  setAgentFilter('all')
                  setStatusFilter('active')
                }}
              >
                清除筛选
              </button>
            )}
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

      {/* Unified Bottom-Left Settings Footer (mirrors DSH SidebarRoot footArea) */}
      <div className="uaw-side-footer">
        <WorkspaceSettingsButton
          workspace="agents"
          tab="general"
          className="uaw-nav-row uaw-side-settings-btn"
          title="Siling 设置（外观、工作细节、运行时额度、远程服务器与快捷键 ⌘,）"
          onClick={() => {
            onBeforeOpenSettings?.()
            onOpenSettings?.('general')
          }}
        >
          <SettingsIcon size={15} className="uaw-nav-icon" />
          <span className="uaw-nav-label">设置</span>
          {sseStatus !== 'connected' && (
            <span className="uaw-dot is-auth_required" title="正在重连事件流" />
          )}
        </WorkspaceSettingsButton>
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

      {/* Portaled Add Workspace Dialog (Local + Remote SSH) */}
      <AddWorkspaceDialog
        open={addWorkspaceOpen}
        initialTab={addWorkspaceTab}
        homeDir={homeDir}
        existingPaths={existingWorkspacePaths}
        existingRemoteKeys={existingRemoteKeys}
        targets={targets}
        targetRuntimes={targetRuntimes}
        sessions={effectiveSessions}
        onClose={() => setAddWorkspaceOpen(false)}
        onAdd={handleAddWorkspace}
        onTargetSaved={onTargetSaved}
        onSyncTarget={handleSyncRemoteTarget}
        onOpenTargets={onOpenTargets}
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
})
