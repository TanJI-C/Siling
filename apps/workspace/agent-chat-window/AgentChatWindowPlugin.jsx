/**
 * Agent Chat Window Plugin (`AgentChatWindowPlugin`).
 *
 * The SINGLE reusable floating/docked/minimizable/snap-to-dock Agent Chat plugin
 * mounted by every extra workspace (`Library`, `个人管家`, `邮件`, and future
 * workspaces) on top of the `Agent 工作台` (`AgentHub`) base.
 *
 * Provides both:
 * 1. Direct declarative `<AgentChatWindow ... />` component (used by Personal
 *    Manager, Mail Workspace, or any standalone workspace).
 * 2. `<AgentChatWindowProvider>` + `useAgentChatWindow()` hook so complex multi-view
 *    workspaces (like Library's 9 modules) can register tabs, quick buttons,
 *    excerpts, and context strips dynamically from nested sub-views.
 */

import React, { createContext, forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import {
  getCachedBootstrap,
  prefetchUawBootstrap,
  subscribeUawStream,
  uawRpc,
} from '../workspace/agents/uaw-api.mjs'
import { FlatListIcon } from '../workspace/agents/uaw-icons.jsx'
import { ChatSessionView } from './chat-session-view.jsx'
import {
  normalizeQuickAction,
  normalizeWorkspaceChatConfig,
  readSharedRuntime,
  subscribeSharedRuntime,
  writeSharedRuntime,
} from './contract.mjs'
import { useChatWindowLayout, WindowFrame } from './window-frame.jsx'
import { WorkspaceSessionDrawer } from './workspace-session-drawer.jsx'

const AgentChatWindowContext = createContext(null)

export function useAgentChatWindow() {
  return useContext(AgentChatWindowContext)
}

function useSharedAgentHubData() {
  const cached = getCachedBootstrap()
  const [providers, setProviders] = useState(() => cached?.providers || [])
  const [sessions, setSessions] = useState(() => cached?.sessions || [])
  const [pendingRequests, setPendingRequests] = useState(() => cached?.pendingRequests || [])

  useEffect(() => {
    let alive = true
    const apply = (data) => {
      if (!alive || !data) return
      if (Array.isArray(data.providers)) setProviders(data.providers)
      if (Array.isArray(data.sessions)) setSessions(data.sessions)
      if (Array.isArray(data.pendingRequests)) setPendingRequests(data.pendingRequests)
    }
    const cur = getCachedBootstrap()
    if (cur) apply(cur)
    else {
      prefetchUawBootstrap()
        .then(apply)
        .catch(() => {})
    }
    const unsub = subscribeUawStream({
      onEvent() {
        apply(getCachedBootstrap())
      },
    })
    return () => {
      alive = false
      unsub()
    }
  }, [])

  return { providers, sessions, pendingRequests }
}

export const AgentChatWindow = forwardRef(function AgentChatWindow(
  {
    hostRef,
    workspaceId = 'library',
    titleLabel = 'Agent 助手',
    cwd = '',
    defaultOpen = false,
    defaultMode = 'floating',
    defaultProviderId = 'dsh',
    tabs = [],
    activeTabId = '',
    onTabChange,
    quickActions = [],
    contextStrip = null,
    excerpts = [],
    onRemoveExcerpt,
    onClearExcerpts,
    workspaceOrigin = null,
    workspaceContext = null,
    placeholder = '',
    onBeforeSend,
    onSessionResolved,
    onNewSession,
    onSelectHistorySession,
    onOpenInAgentBase,
    onOpenSettings,
    onTimelineLinkClick,
    onLayoutChange,
  },
  ref,
) {
  const layout = useChatWindowLayout({ defaultOpen, defaultMode })
  const { providers, sessions, pendingRequests } = useSharedAgentHubData()
  const [running, setRunning] = useState(false)
  const [internalTabId, setInternalTabId] = useState(() => activeTabId || tabs[0]?.id || 'main')
  const [sharedRuntime, setSharedRuntime] = useState(() =>
    readSharedRuntime(getCachedBootstrap()?.preferences?.defaultProviderId || defaultProviderId || 'dsh'),
  )
  const [historySelectionByTab, setHistorySelectionByTab] = useState({})
  const [overrideSessionByTab, setOverrideSessionByTab] = useState({})
  const [draftNativeIdByTab, setDraftNativeIdByTab] = useState({})
  const chatRef = useRef(null)
  const drawerOpen = layout.drawerOpen

  const config = useMemo(
    () =>
      normalizeWorkspaceChatConfig({
        workspaceId,
        titleLabel,
        cwd,
        defaultProviderId,
        tabs,
        activeTabId: activeTabId || internalTabId,
        quickActions,
        excerpts,
        contextStrip,
        placeholder,
      }),
    [workspaceId, titleLabel, cwd, defaultProviderId, tabs, activeTabId, internalTabId, quickActions, excerpts, contextStrip, placeholder],
  )

  const resolvedTabId = activeTabId || internalTabId
  const activeTab = useMemo(
    () => config.tabs.find((t) => t.id === resolvedTabId) || config.tabs[0] || null,
    [config.tabs, resolvedTabId],
  )

  useEffect(() => {
    onLayoutChange?.({ open: layout.open, mode: layout.mode, docked: layout.docked, dockWidth: layout.dockWidth })
  }, [layout.open, layout.mode, layout.docked, layout.dockWidth, onLayoutChange])

  // Keep selected Agent runtime synchronized globally across Library / 个人管家 / 邮件
  useEffect(() => {
    return subscribeSharedRuntime((nextRuntime) => {
      setSharedRuntime(nextRuntime)
      setHistorySelectionByTab({})
      setOverrideSessionByTab((prev) => {
        const next = {}
        for (const [k, v] of Object.entries(prev)) {
          if (v && v.startsWith(`${nextRuntime}:`)) next[k] = v
        }
        return next
      })
    })
  }, [])

  const tabKey = activeTab?.id || 'main'
  const effectiveOrigin = activeTab?.workspaceOrigin || workspaceOrigin || { workspace: workspaceId }
  const tabScopeKey = effectiveOrigin?.entityId ? `${tabKey}:${effectiveOrigin.entityId}` : tabKey
  const historySelection = historySelectionByTab[tabScopeKey] || null
  const activeProviderId =
    historySelection?.providerId || sharedRuntime || activeTab?.defaultProviderId || config.defaultProviderId || 'dsh'

  const effectiveQuickActions = activeTab?.quickActions || config.quickActions
  const effectiveContextStrip = activeTab?.contextStrip !== null && activeTab?.contextStrip !== undefined
    ? activeTab.contextStrip
    : config.contextStrip
  const effectiveExcerpts = activeTab?.excerpts || config.excerpts
  const effectivePlaceholder = activeTab?.placeholder || config.placeholder

  // Determine sessionKey for the active tab (scoped per entityId so switching mail threads
  // or documents never leaks another entity's Antigravity/Codex session):
  // 1) Explicit history session clicked from the left sub-window
  // 2) Newly-created or resolved session matching the active runtime
  // 3) Tab's explicit sessionKey (only if matching activeProviderId)
  // 4) Tab's nativeSessionId under `dsh:local:<id>` (only when activeProviderId === 'dsh')
  const effectiveSessionKey = useMemo(() => {
    if (historySelection?.sessionKey) return historySelection.sessionKey
    if (Object.prototype.hasOwnProperty.call(overrideSessionByTab, tabScopeKey)) {
      const ov = overrideSessionByTab[tabScopeKey]
      if (!ov) return ''
      if (ov.startsWith(`${activeProviderId}:`)) return ov
    }
    if (activeTab?.sessionKey && activeTab.sessionKey.startsWith(`${activeProviderId}:`)) {
      return activeTab.sessionKey
    }
    if (activeProviderId === 'dsh' && activeTab?.nativeSessionId) {
      return `dsh:local:${activeTab.nativeSessionId}`
    }
    return ''
  }, [historySelection, overrideSessionByTab, tabScopeKey, activeTab?.sessionKey, activeTab?.nativeSessionId, activeProviderId])

  const selectTab = useCallback(
    (nextId) => {
      setInternalTabId(nextId)
      onTabChange?.(nextId)
    },
    [onTabChange],
  )

  const handleProviderChange = useCallback(
    (nextProviderId) => {
      const clean = writeSharedRuntime(nextProviderId)
      setSharedRuntime(clean)
      setHistorySelectionByTab({})
      setOverrideSessionByTab((prev) => {
        const next = { ...prev }
        delete next[tabScopeKey]
        return next
      })
      setDraftNativeIdByTab((prev) => {
        if (!(tabScopeKey in prev)) return prev
        const next = { ...prev }
        delete next[tabScopeKey]
        return next
      })
      uawRpc('preferences.update', { patch: { defaultProviderId: clean } }).catch(() => {})
    },
    [tabScopeKey],
  )

  const handleNewSession = useCallback(() => {
    const targetProvider = sharedRuntime || activeProviderId || 'dsh'
    const hasActiveSession = Boolean(
      effectiveSessionKey ||
        chatRef.current?.getSessionKey?.() ||
        historySelection?.sessionKey,
    )
    if (!hasActiveSession) {
      chatRef.current?.clearError?.()
      requestAnimationFrame(() => chatRef.current?.focusComposer?.())
      return null
    }
    chatRef.current?.resetSession?.()
    setHistorySelectionByTab((prev) => {
      if (!(tabScopeKey in prev)) return prev
      const next = { ...prev }
      delete next[tabScopeKey]
      return next
    })
    setOverrideSessionByTab((prev) => ({ ...prev, [tabScopeKey]: '' }))
    if (onNewSession) {
      const custom = onNewSession({ tabId: tabKey, providerId: targetProvider })
      if (custom && typeof custom.then === 'function') {
        void custom.then((resolved) => {
          if (resolved?.sessionKey) {
            setDraftNativeIdByTab((prev) => {
              if (!(tabScopeKey in prev)) return prev
              const next = { ...prev }
              delete next[tabScopeKey]
              return next
            })
            setOverrideSessionByTab((prev) => ({ ...prev, [tabScopeKey]: resolved.sessionKey }))
          } else if (resolved?.nativeSessionId) {
            setDraftNativeIdByTab((prev) => ({ ...prev, [tabScopeKey]: resolved.nativeSessionId }))
          }
        })
        requestAnimationFrame(() => chatRef.current?.focusComposer?.())
        return null
      }
      if (custom?.sessionKey) {
        setDraftNativeIdByTab((prev) => {
          if (!(tabScopeKey in prev)) return prev
          const next = { ...prev }
          delete next[tabScopeKey]
          return next
        })
        setOverrideSessionByTab((prev) => ({ ...prev, [tabScopeKey]: custom.sessionKey }))
        requestAnimationFrame(() => chatRef.current?.focusComposer?.())
        return custom
      }
      if (custom?.nativeSessionId) {
        setDraftNativeIdByTab((prev) => ({ ...prev, [tabScopeKey]: custom.nativeSessionId }))
        requestAnimationFrame(() => chatRef.current?.focusComposer?.())
        return custom
      }
      if (custom?.handled) {
        requestAnimationFrame(() => chatRef.current?.focusComposer?.())
        return custom
      }
    }
    const nextNativeId =
      targetProvider === 'dsh'
        ? `library-${effectiveOrigin.module || workspaceId}-${crypto.randomUUID()}`
        : ''
    setDraftNativeIdByTab((prev) => {
      if (!nextNativeId && !(tabScopeKey in prev)) return prev
      const next = { ...prev }
      if (nextNativeId) next[tabScopeKey] = nextNativeId
      else delete next[tabScopeKey]
      return next
    })
    requestAnimationFrame(() => chatRef.current?.focusComposer?.())
    return null
  }, [
    onNewSession,
    tabKey,
    tabScopeKey,
    sharedRuntime,
    activeProviderId,
    effectiveSessionKey,
    historySelection?.sessionKey,
    effectiveOrigin,
    workspaceId,
  ])

  const handleSelectHistory = useCallback(
    (sessionRow) => {
      if (!sessionRow?.sessionKey) return
      const resolvedProvider = sessionRow.providerId || sessionRow.sessionKey.split(':')[0] || activeProviderId
      setHistorySelectionByTab((prev) => ({
        ...prev,
        [tabScopeKey]: {
          sessionKey: sessionRow.sessionKey,
          providerId: resolvedProvider,
          cwd: sessionRow.cwd || cwd,
          title: sessionRow.title || '',
          workspaceOrigin: sessionRow.workspaceOrigin || null,
        },
      }))
      setOverrideSessionByTab((prev) => ({ ...prev, [tabScopeKey]: sessionRow.sessionKey }))
      onSelectHistorySession?.(sessionRow, tabKey)
    },
    [tabKey, tabScopeKey, activeProviderId, cwd, onSelectHistorySession],
  )

  const handlePin = useCallback(async (key, pinned) => {
    await uawRpc('sessions.updateMeta', { sessionKey: key, pinned })
  }, [])

  const handleRename = useCallback(async (key, title) => {
    await uawRpc('sessions.updateMeta', { sessionKey: key, title })
  }, [])

  const handleArchive = useCallback(async (key, archived) => {
    await uawRpc('sessions.updateMeta', { sessionKey: key, archived })
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      open: () => layout.show(),
      close: () => layout.close(),
      toggleDock: () => layout.toggleDock(),
      setMode: (m) => layout.setMode(m),
      selectTab,
      sendPrompt: async (text, opts = {}) => {
        layout.show()
        if (opts.tabId) {
          selectTab(opts.tabId)
          await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
        }
        return chatRef.current?.sendPrompt(text, opts)
      },
      prefillComposer: (text, opts = {}) => {
        layout.show()
        if (opts.tabId) selectTab(opts.tabId)
        requestAnimationFrame(() => chatRef.current?.prefillComposer(text))
      },
      focusComposer: () => {
        layout.show()
        requestAnimationFrame(() => chatRef.current?.focusComposer())
      },
      createNewSession: handleNewSession,
      setSessionKey: (key, targetTab = tabScopeKey) => {
        setOverrideSessionByTab((prev) => ({ ...prev, [targetTab]: key }))
      },
      getLayout: () => layout,
    }),
    [layout, selectTab, handleNewSession, tabScopeKey],
  )

  const tabBar =
    config.tabs.length > 1 ? (
      <div className="acw-tabs" role="tablist" aria-label="助手对话模式">
        {config.tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={tab.id === tabKey}
            disabled={tab.disabled}
            title={tab.title || tab.label}
            className={'acw-tab' + (tab.id === tabKey ? ' is-active' : '')}
            data-acw-tab={tab.id}
            onClick={() => selectTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
    ) : null

  return (
    <WindowFrame
      hostRef={hostRef}
      layout={layout}
      workspaceId={workspaceId}
      titleLabel={config.titleLabel}
      running={running}
      badgeText={effectiveExcerpts.length > 0 ? `引用 ${effectiveExcerpts.length}` : ''}
      leading={
        <button
          type="button"
          className={'acw-icon-btn' + (drawerOpen ? ' is-active' : '')}
          data-acw-action="toggle-drawer"
          title={drawerOpen ? '收起会话子窗口' : `打开${config.titleLabel}会话子窗口`}
          aria-label={`${config.titleLabel}会话列表`}
          aria-expanded={drawerOpen}
          aria-pressed={drawerOpen}
          onClick={() => layout.toggleDrawer()}
        >
          <FlatListIcon size={14} />
        </button>
      }
      tabs={tabBar}
      drawerOpen={drawerOpen}
      drawer={
        <WorkspaceSessionDrawer
          workspaceId={workspaceId}
          workspaceLabel={config.titleLabel}
          currentModule={effectiveOrigin?.module || ''}
          currentEntityId={effectiveOrigin?.entityId || ''}
          sessions={sessions}
          providers={providers}
          activeSessionKey={effectiveSessionKey}
          onSelectSession={handleSelectHistory}
          onNewSession={() => void handleNewSession()}
          onPinSession={handlePin}
          onRenameSession={handleRename}
          onArchiveSession={handleArchive}
          onOpenInAgentBase={onOpenInAgentBase}
          onClose={() => layout.setDrawerOpen(false)}
        />
      }
    >
      <ChatSessionView
        ref={chatRef}
        workspaceId={workspaceId}
        cwd={historySelection?.cwd || cwd}
        sessionKey={effectiveSessionKey}
        nativeSessionId={draftNativeIdByTab[tabScopeKey] || activeTab?.nativeSessionId || ''}
        providerId={activeProviderId}
        isExistingSession={Boolean(historySelection?.sessionKey)}
        sessionTitle={historySelection?.title || ''}
        allowRuntimeSwitch={activeTab?.allowRuntimeSwitch !== false}
        workspaceOrigin={historySelection?.workspaceOrigin || effectiveOrigin}
        workspaceContext={workspaceContext}
        quickActions={effectiveQuickActions}
        contextStrip={effectiveContextStrip}
        excerpts={effectiveExcerpts}
        onRemoveExcerpt={onRemoveExcerpt}
        onClearExcerpts={onClearExcerpts}
        placeholder={effectivePlaceholder}
        providers={providers}
        pendingRequests={pendingRequests}
        onSessionResolved={(created, meta) => {
          if (created?.sessionKey) {
            setDraftNativeIdByTab((prev) => {
              if (!(tabScopeKey in prev)) return prev
              const next = { ...prev }
              delete next[tabScopeKey]
              return next
            })
            setOverrideSessionByTab((prev) => ({ ...prev, [tabScopeKey]: created.sessionKey }))
            setHistorySelectionByTab((prev) => {
              if (!(tabScopeKey in prev) && meta?.reason !== 'branch' && meta?.reason !== 'edit_resend') {
                return prev
              }
              return {
                ...prev,
                [tabScopeKey]: {
                  sessionKey: created.sessionKey,
                  providerId: created.providerId || activeProviderId,
                  cwd: created.cwd || cwd,
                  title: created.title || '',
                  workspaceOrigin: created.workspaceOrigin || effectiveOrigin,
                },
              }
            })
          }
          onSessionResolved?.(created, tabKey)
        }}
        onJumpSession={(key) => {
          if (!key) return
          const match = sessions.find((s) => s.sessionKey === key)
          if (match) {
            handleSelectHistory(match)
            return
          }
          const resolvedProvider = key.split(':')[0] || activeProviderId
          handleSelectHistory({ sessionKey: key, providerId: resolvedProvider, cwd })
        }}
        onProviderChange={handleProviderChange}
        onBeforeSend={onBeforeSend}
        onNewSession={() => void handleNewSession()}
        onOpenInAgentBase={onOpenInAgentBase}
        onOpenSettings={onOpenSettings}
        onTimelineLinkClick={onTimelineLinkClick}
        onRunningChange={setRunning}
      />
    </WindowFrame>
  )
})

/**
 * Context-driven provider wrapper for multi-module workspaces (like Library)
 * where deep child pages dynamically register their primary session, quick actions,
 * excerpts, context strip, and timeline link handlers.
 */
export function AgentChatWindowProvider({
  workspaceId = 'library',
  titleLabel = '研究助手',
  cwd = '',
  defaultOpen = false,
  defaultMode = 'floating',
  extraTabs = [],
  onOpenInAgentBase,
  onOpenSettings,
  children,
}) {
  const hostRef = useRef(null)
  const winRef = useRef(null)
  const [layoutMeta, setLayoutMeta] = useState({ open: defaultOpen, mode: defaultMode, docked: false, dockWidth: 440 })
  const [activeTabId, setActiveTabId] = useState('main')
  const [pageReg, setPageReg] = useState({
    primaryLabel: titleLabel,
    nativeSessionId: '',
    sessionKey: '',
    workspaceOrigin: { workspace: workspaceId },
    workspaceContext: null,
    quickActions: [],
    contextStrip: null,
    excerpts: [],
    onRemoveExcerpt: null,
    onClearExcerpts: null,
    onBeforeSend: null,
    onNewSession: null,
    onTimelineLinkClick: null,
    placeholder: '',
  })
  const [dynamicTabs, setDynamicTabs] = useState({})

  const registerPage = useCallback((next) => {
    setPageReg((prev) => ({ ...prev, ...next }))
  }, [])

  const registerTab = useCallback((tabDef) => {
    if (!tabDef?.id) return
    setDynamicTabs((prev) => ({ ...prev, [tabDef.id]: tabDef }))
  }, [])

  const unregisterTab = useCallback((id) => {
    setDynamicTabs((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  const tabs = useMemo(() => {
    const mainTab = {
      id: 'main',
      label: pageReg.primaryLabel || titleLabel,
      nativeSessionId: pageReg.nativeSessionId || '',
      sessionKey: pageReg.sessionKey || '',
      workspaceOrigin: pageReg.workspaceOrigin || { workspace: workspaceId },
      quickActions: (pageReg.quickActions || []).map(normalizeQuickAction).filter(Boolean),
      contextStrip: pageReg.contextStrip ?? null,
      excerpts: pageReg.excerpts || [],
      placeholder: pageReg.placeholder || '',
    }
    return [mainTab, ...Object.values(dynamicTabs), ...extraTabs]
  }, [pageReg, titleLabel, workspaceId, dynamicTabs, extraTabs])

  const api = useMemo(
    () => ({
      workspaceId,
      activeTabId,
      layout: layoutMeta,
      registerPage,
      registerTab,
      unregisterTab,
      open: (tabId) => {
        if (tabId) setActiveTabId(tabId)
        winRef.current?.open()
      },
      close: () => winRef.current?.close(),
      selectTab: (tabId) => setActiveTabId(tabId),
      setMode: (mode) => winRef.current?.setMode(mode),
      sendPrompt: (text, opts) => winRef.current?.sendPrompt(text, opts),
      prefillComposer: (text, opts) => winRef.current?.prefillComposer(text, opts),
      focusComposer: () => winRef.current?.focusComposer(),
      createNewSession: () => winRef.current?.createNewSession(),
      setSessionKey: (key, tabId = 'main') => winRef.current?.setSessionKey(key, tabId),
      openInAgentBase: (key) => onOpenInAgentBase?.(key),
    }),
    [workspaceId, activeTabId, layoutMeta, registerPage, registerTab, unregisterTab, onOpenInAgentBase],
  )

  return (
    <AgentChatWindowContext.Provider value={api}>
      <div
        ref={hostRef}
        className="acw-host"
        data-acw-host={workspaceId}
        data-acw-docked={layoutMeta.docked ? 'true' : undefined}
        style={layoutMeta.docked ? { '--acw-dock-width': `${layoutMeta.dockWidth}px` } : undefined}
      >
        <div className="acw-host-main">{children}</div>
        <AgentChatWindow
          ref={winRef}
          hostRef={hostRef}
          workspaceId={workspaceId}
          titleLabel={titleLabel}
          cwd={cwd}
          defaultOpen={defaultOpen}
          defaultMode={defaultMode}
          tabs={tabs}
          activeTabId={activeTabId}
          onTabChange={setActiveTabId}
          workspaceOrigin={pageReg.workspaceOrigin}
          workspaceContext={pageReg.workspaceContext}
          onRemoveExcerpt={pageReg.onRemoveExcerpt}
          onClearExcerpts={pageReg.onClearExcerpts}
          onBeforeSend={pageReg.onBeforeSend}
          onNewSession={pageReg.onNewSession}
          onOpenInAgentBase={onOpenInAgentBase}
          onOpenSettings={onOpenSettings}
          onTimelineLinkClick={pageReg.onTimelineLinkClick}
          onLayoutChange={setLayoutMeta}
        />
      </div>
    </AgentChatWindowContext.Provider>
  )
}
