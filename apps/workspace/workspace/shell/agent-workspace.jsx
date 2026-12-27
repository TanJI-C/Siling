/**
 * Library & Personal Manager adapter over the unified `AgentChatWindowPlugin`.
 *
 * Zero duplicate window chrome or DSH `conversation.content` embeds:
 * - Window shell (floating / move / 8-edge resize / right-edge snap-to-dock /
 *   minimize / maximize / cross-workspace persistence) comes directly from
 *   `../agent-chat-window/window-frame.jsx`.
 * - Scoped session drawer comes directly from
 *   `../agent-chat-window/workspace-session-drawer.jsx`.
 * - Embedded chat engine (UawTimeline + UawComposer + ModelEffortPicker +
 *   PermissionPicker + Runtime Switcher `DSH / Codex / Antigravity`) comes
 *   directly from `../agent-chat-window/chat-session-view.jsx`.
 * - Every session automatically appends to `Agent 工作台` under the `Library`
 *   project with its `workspaceOrigin` badge.
 */

import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { inferWorkspaceOrigin } from '../../agent-hub/contract.mjs'
import {
  ChatSessionView,
  readSharedRuntime,
  subscribeSharedRuntime,
  useChatWindowLayout,
  WindowFrame,
  WorkspaceSessionDrawer,
  writeSharedRuntime,
} from '../../agent-chat-window/index.mjs'
import { PromptPin } from '../library/prompt-inspector.jsx'
import { routeChatFiles, taskTitles } from '../library/queue-view.jsx'
import {
  getCachedBootstrap,
  prefetchUawBootstrap,
  subscribeUawStream,
  uawRpc,
} from '../agents/uaw-api.mjs'
import { FlatListIcon } from '../agents/uaw-icons.jsx'
import {
  MAX_SHARED_SCOPE_BINDINGS,
  normalizePrimaryHistoryUpdate,
  readActiveByWorkspace,
  readPrimaryHistoryByWorkspace,
  readRuntimeScopeMap,
  readSharedSessions,
  shouldApplyHistoryChat,
  shouldRetainPrimaryHistory,
  writeActiveByWorkspace,
  writePrimaryHistoryByWorkspace,
  writeRuntimeScopeMap,
  writeSharedSessions,
} from './agent-workspace-state.mjs'

const Agent = createContext(null)
const InsidePrimaryContext = createContext(false)

export const libraryChatKind = (id) => /^siling-(catalog|general|add|organize|search)-[a-f0-9-]{36}$/.exec(id)?.[1]

const TAB_QUICK_ACTIONS = {
  catalog: [
    {
      id: 'catalog-search',
      label: '检索相关论文',
      mode: 'prefill',
      prompt: '在论文库中检索与以下主题最相关的论文并对比核心思路：\n',
    },
    {
      id: 'catalog-add-queue',
      label: '加入待读清单',
      mode: 'prefill',
      prompt: '把以下论文/链接直接加入待读清单：\n',
    },
    {
      id: 'catalog-create-note',
      label: '总结并建新笔记',
      mode: 'prefill',
      prompt: '把刚才的讨论整理成一篇结构化笔记，直接新建保存到普通笔记「专题笔记」。',
    },
  ],
  add: [
    {
      id: 'queue-add-list',
      label: '查看待读清单',
      mode: 'send',
      prompt: '列出当前待读清单中的未读条目，帮我查重。',
    },
  ],
  organize: [
    {
      id: 'queue-org-list',
      label: '核对待读条目',
      mode: 'send',
      prompt: '先查看待读清单和当前会话上传的文件，列出待整理的论文。',
    },
  ],
}

const TAB_CONTEXT_META = {
  catalog: {
    tag: '论文库',
    text: '检索、比较与管理全部馆藏论文',
  },
  general: {
    tag: '自由对话',
    text: '不附带当前页面上下文',
  },
  'personal-general': {
    tag: '自由对话',
    text: '不附带个人管家数据上下文',
  },
  search: {
    tag: '检索对话',
    text: '围绕当前语义检索结果追问与核验',
  },
  add: {
    tag: '新增待读',
    text: '发送论文链接、附件或文件路径，自动归入待读清单',
    promptId: 'queue.add',
    promptLabel: '新增待读 Prompt',
  },
  organize: {
    tag: '整理笔记',
    text: '发送笔记与论文，自动核对检索字段并标记已读',
    promptId: 'queue.organize',
    promptLabel: '整理笔记 Prompt',
  },
}

// Persisted across panel unmounts (`Agent 工作台` ↔ `Library`) and reloads via bounded sessionStorage
// so returning to Library always resumes the exact session the user was last viewing.
let sharedActiveByWorkspace = readActiveByWorkspace()
let sharedAgentSessions = readSharedSessions()
let sharedPrimaryHistoryByWorkspace = readPrimaryHistoryByWorkspace()
const sharedLastAppliedHistoryChat = { library: '', personal: '' }
// Preserves resolved non-DSH (`antigravity` / `codex`) session keys per scope so
// switching pages (e.g. Clip -> Notes -> Clip), workspaces, or reloading resumes
// the exact live conversation instead of resetting to a blank thread, while
// isolating different entities/baskets.
const sharedRuntimeSessionByScope = readRuntimeScopeMap(undefined, MAX_SHARED_SCOPE_BINDINGS)

function readScopedRuntimeSession(scopeKey, providerId) {
  if (!scopeKey || !providerId || providerId === 'dsh') return ''
  const key = `${scopeKey}::${providerId}`
  const found = sharedRuntimeSessionByScope.get(key) || ''
  return found && found.startsWith(`${providerId}:`) ? found : ''
}

function writeScopedRuntimeSession(scopeKey, providerId, sessionKey) {
  if (!scopeKey || !providerId || providerId === 'dsh') return
  const key = `${scopeKey}::${providerId}`
  if (!sessionKey) {
    sharedRuntimeSessionByScope.delete(key)
    writeRuntimeScopeMap(sharedRuntimeSessionByScope, undefined, MAX_SHARED_SCOPE_BINDINGS)
    return
  }
  if (sharedRuntimeSessionByScope.has(key)) sharedRuntimeSessionByScope.delete(key)
  sharedRuntimeSessionByScope.set(key, sessionKey)
  writeRuntimeScopeMap(sharedRuntimeSessionByScope, undefined, MAX_SHARED_SCOPE_BINDINGS)
}

function useSharedHubSnapshot() {
  const cached = getCachedBootstrap()
  const [providers, setProviders] = useState(() => cached?.providers || [])
  const [sessions, setSessions] = useState(() => cached?.sessions || [])
  const [pendingRequests, setPendingRequests] = useState(() => cached?.pendingRequests || [])
  const [defaultCwd, setDefaultCwd] = useState(() => cached?.defaultCwd || '')

  useEffect(() => {
    let alive = true
    const apply = (data) => {
      if (!alive || !data) return
      if (Array.isArray(data.providers)) setProviders(data.providers)
      if (Array.isArray(data.sessions)) setSessions(data.sessions)
      if (Array.isArray(data.pendingRequests)) setPendingRequests(data.pendingRequests)
      if (typeof data.defaultCwd === 'string' && data.defaultCwd) setDefaultCwd(data.defaultCwd)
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

  return { providers, sessions, pendingRequests, defaultCwd }
}

export function useAgentPage(root, primaryLabel, defaultOpen, defaultMode) {
  const agent = useContext(Agent)
  const { setPage } = agent
  useLayoutEffect(() => {
    setPage((previous) => ({
      root,
      primaryLabel,
      defaultOpen: defaultOpen ?? previous.defaultOpen,
      defaultMode: defaultMode ?? previous.defaultMode,
    }))
  }, [root, primaryLabel, defaultOpen, defaultMode, setPage])
  return agent
}

export function PrimaryConversation({ children }) {
  const { primaryHost } = useContext(Agent)
  return (
    <InsidePrimaryContext.Provider value={true}>
      {primaryHost && createPortal(children, primaryHost)}
    </InsidePrimaryContext.Provider>
  )
}

export function AgentWorkspace({
  workspaceKind = 'library',
  historyChat,
  onOpenInAgentBase,
  onOpenSettings,
  children,
}) {
  const isPersonal = workspaceKind === 'personal'
  const hostRef = useRef(null)
  const [page, setPage] = useState({ root: '', primaryLabel: '', defaultOpen: false, defaultMode: 'floating' })
  const catalogPage = !page.primaryLabel
  const layout = useChatWindowLayout({ defaultOpen: page.defaultOpen, defaultMode: page.defaultMode })
  const { providers, sessions: hubSessions, pendingRequests, defaultCwd: hubDefaultCwd } = useSharedHubSnapshot()
  const effectiveRoot = page.root || hubDefaultCwd || ''

  const [primaryHost, setPrimaryHost] = useState(null)
  const [activeByWorkspace, setActiveByWorkspaceState] = useState(() => sharedActiveByWorkspace)
  const active = activeByWorkspace[workspaceKind] || 'main'
  const setActive = useCallback(
    (next) => {
      setActiveByWorkspaceState((prev) => {
        if (prev[workspaceKind] === next) return prev
        const updated = writeActiveByWorkspace({ ...prev, [workspaceKind]: next })
        sharedActiveByWorkspace = updated
        return updated
      })
    },
    [workspaceKind],
  )
  const [sessions, setSessionsState] = useState(() => sharedAgentSessions)
  const setSessions = useCallback((updater) => {
    setSessionsState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      sharedAgentSessions = writeSharedSessions(next)
      return sharedAgentSessions
    })
  }, [])
  const drawerOpen = layout.drawerOpen
  const [liveSessionKey, setLiveSessionKey] = useState('')
  const [primaryHistoryByWorkspace, setPrimaryHistoryByWorkspaceState] = useState(
    () => sharedPrimaryHistoryByWorkspace,
  )
  const primaryHistoryOverride = primaryHistoryByWorkspace[workspaceKind] || null
  const setPrimaryHistoryOverride = useCallback(
    (nextOrFn) => {
      setPrimaryHistoryByWorkspaceState((prev) => {
        const cur = prev[workspaceKind] || null
        const resolved = typeof nextOrFn === 'function' ? nextOrFn(cur) : nextOrFn
        if (resolved === cur) return prev
        const updated = writePrimaryHistoryByWorkspace({
          ...prev,
          [workspaceKind]: resolved || null,
        })
        sharedPrimaryHistoryByWorkspace = updated
        return updated
      })
    },
    [workspaceKind],
  )
  const [runningCount, setRunningCount] = useState(0)
  const [primaryMeta, setPrimaryMeta] = useState({
    sessionId: '',
    kind: isPersonal ? 'personal' : 'catalog',
    paperId: '',
    scopeLabel: isPersonal ? '仅个人管家对话' : '仅论文库对话',
    newLabel: isPersonal ? '新建个人管家对话' : '新建论文库对话',
    ownerWorkspace: '',
  })
  const primaryHandlersRef = useRef({
    onNewSession: null,
    onOpenSession: null,
    onPersistSession: null,
    paperTitleById: null,
  })
  const activeChatRef = useRef(null)
  const current = !isPersonal && active === 'main' && catalogPage ? 'catalog' : active
  const [fileError, setFileError] = useState('')

  const registerPrimary = useCallback(
    (meta, handlers) => {
      primaryHandlersRef.current = {
        onNewSession: handlers?.onNewSession || null,
        onOpenSession: handlers?.onOpenSession || null,
        onPersistSession: handlers?.onPersistSession || null,
        paperTitleById: handlers?.paperTitleById || null,
      }
      setPrimaryMeta((prev) => {
        const nextKind = meta?.kind || (isPersonal ? 'personal' : 'catalog')
        const nextPaperId = meta?.paperId || ''
        if (
          prev.ownerWorkspace === workspaceKind &&
          prev.sessionId === (meta?.sessionId || '') &&
          prev.kind === nextKind &&
          prev.paperId === nextPaperId &&
          prev.scopeLabel === (meta?.scopeLabel || '') &&
          prev.newLabel === (meta?.newLabel || '')
        ) {
          return prev
        }
        return {
          sessionId: meta?.sessionId || '',
          kind: nextKind,
          paperId: nextPaperId,
          scopeLabel: meta?.scopeLabel || '',
          newLabel: meta?.newLabel || '',
          ownerWorkspace: workspaceKind,
        }
      })
    },
    [workspaceKind, isPersonal],
  )

  useLayoutEffect(() => {
    if (shouldApplyHistoryChat(historyChat, sharedLastAppliedHistoryChat, workspaceKind)) {
      const kind = libraryChatKind(historyChat)
      if (kind) {
        setSessions((old) => ({ ...old, [kind]: { id: historyChat, existing: true, root: effectiveRoot } }))
        setActive(kind === 'catalog' ? 'main' : kind)
        layout.show()
      }
    }
  }, [historyChat, workspaceKind, effectiveRoot, setSessions, setActive, layout])

  useEffect(() => {
    if (!layout.open || current !== 'catalog' || !effectiveRoot || sessions.catalog) return
    const catalog = { id: 'siling-catalog-' + crypto.randomUUID(), draft: true, root: effectiveRoot }
    setSessions((old) => (old.catalog ? old : { ...old, catalog }))
  }, [layout.open, current, effectiveRoot, sessions.catalog, setSessions])

  const select = useCallback(
    (kind, fresh = false) => {
      const storageKind = isPersonal && kind === 'general' ? 'personal-general' : kind
      if (storageKind !== 'main' && (fresh || !sessions[storageKind])) {
        if (!effectiveRoot) return
        const id = 'library-' + storageKind + '-' + crypto.randomUUID()
        setSessions((old) => ({ ...old, [storageKind]: { id, draft: true, root: effectiveRoot } }))
      }
      setFileError('')
      setActive(storageKind)
      layout.show()
    },
    [isPersonal, effectiveRoot, sessions, setActive, setSessions, layout],
  )

  const registerSearchChat = useCallback(
    (id, existing = true) => {
      setSessions((old) => ({ ...old, search: { id, existing, root: effectiveRoot } }))
    },
    [effectiveRoot, setSessions],
  )

  const activeNativeId = current === 'main' ? primaryMeta.sessionId : sessions[current]?.id || ''
  const activeSessionKey =
    (current === 'main' && primaryHistoryOverride?.sessionKey) ||
    (current !== 'main' && sessions[current]?.sessionKey) ||
    liveSessionKey ||
    (activeNativeId ? `dsh:local:${activeNativeId}` : '')

  // Clear primary history override only after the active desk has registered
  // its primaryMeta for this workspace and the user navigated to a different module/paper.
  useEffect(() => {
    setPrimaryHistoryOverride((prev) =>
      shouldRetainPrimaryHistory(prev, primaryMeta, workspaceKind) ? prev : null,
    )
  }, [primaryMeta, workspaceKind, setPrimaryHistoryOverride])

  const clearPrimaryHistoryOverride = useCallback(() => {
    setPrimaryHistoryOverride(null)
  }, [setPrimaryHistoryOverride])

  const updatePrimaryHistoryOverride = useCallback(
    (created, fallbackProviderId) => {
      setPrimaryHistoryOverride((prev) =>
        normalizePrimaryHistoryUpdate(prev, created, fallbackProviderId),
      )
    },
    [setPrimaryHistoryOverride],
  )

  const persistPrimaryDshSession = useCallback((nativeId, kind, entityId) => {
    if (!nativeId || !primaryHandlersRef.current.onPersistSession) return false
    return Boolean(primaryHandlersRef.current.onPersistSession(nativeId, { kind, entityId }))
  }, [])

  const handleNewCurrent = useCallback(() => {
    if (!effectiveRoot) return
    setFileError('')
    setPrimaryHistoryOverride(null)
    if (activeChatRef.current?.createNewSession) {
      void activeChatRef.current.createNewSession()
      layout.show()
      return
    }
    const curRuntime = readSharedRuntime('dsh')
    if (current === 'main') {
      if (primaryHandlersRef.current.onNewSession && curRuntime === 'dsh') {
        primaryHandlersRef.current.onNewSession({ providerId: curRuntime })
        layout.show()
        return
      }
      select('catalog', true)
      return
    }
    const targetKind = current === 'search' || current === 'history' ? 'catalog' : current
    const id = 'library-' + targetKind + '-' + crypto.randomUUID()
    setSessions((old) => ({ ...old, [targetKind]: { id, draft: true, root: effectiveRoot } }))
    setActive(targetKind === 'catalog' && catalogPage ? 'main' : targetKind)
    layout.show()
  }, [effectiveRoot, current, catalogPage, select, setSessions, setActive, layout])

  const handleSelectHistoryRow = useCallback(
    (row) => {
      if (!row?.sessionKey) return
      setFileError('')
      const providerId = row.providerId || row.sessionKey.split(':')[0] || 'dsh'
      const nativeId = row.nativeSessionId || row.sessionKey.split(':').slice(2).join(':')
      const mod = row.workspaceOrigin?.module || ''
      const entityId = row.workspaceOrigin?.entityId || ''
      const rowCwd = row.cwd || effectiveRoot
      const sessionPayload = {
        id: nativeId,
        sessionKey: row.sessionKey,
        providerId,
        existing: true,
        root: rowCwd,
        workspaceOrigin: row.workspaceOrigin || null,
        title: row.title || '',
        module: mod,
        entityId,
      }

      // 1. Built-in tab modules (works identically for DSH, Codex, and Antigravity)
      if (['catalog', 'general', 'personal-general', 'search', 'add', 'organize'].includes(mod)) {
        setPrimaryHistoryOverride(null)
        setSessions((old) => ({
          ...old,
          [mod]: sessionPayload,
        }))
        setLiveSessionKey(row.sessionKey)
        setActive(mod === 'catalog' && catalogPage ? 'main' : mod)
        layout.show()
        return
      }

      // 2. Same module as the current primary pane (e.g., Clip on Clip page, Journal on Journal page, Personal on Personal page)
      const samePrimaryModule =
        !catalogPage &&
        ((mod && mod === primaryMeta.kind && (!primaryMeta.paperId || !entityId || entityId === primaryMeta.paperId)) ||
          (isPersonal && mod === 'personal'))
      if (samePrimaryModule) {
        setPrimaryHistoryOverride(sessionPayload)
        if (primaryHandlersRef.current.onOpenSession && (providerId === 'dsh' || isPersonal)) {
          primaryHandlersRef.current.onOpenSession(nativeId, {
            kind: mod || (isPersonal ? 'personal' : 'catalog'),
            paperId: entityId,
            surveyId: mod === 'survey' ? entityId || nativeId.replace(/^siling-survey-/, '') : '',
            sessionKey: row.sessionKey,
            providerId,
          })
        }
        setLiveSessionKey(row.sessionKey)
        setActive('main')
        layout.show()
        return
      }

      // 3. Cross-module or workspace-root history session: display directly in a dedicated history pane
      //    so the user immediately sees the clicked session without losing their current page or faking a "论文库对话" label.
      setPrimaryHistoryOverride(null)
      setSessions((old) => ({
        ...old,
        history: sessionPayload,
      }))
      setLiveSessionKey(row.sessionKey)
      setActive('history')
      layout.show()
    },
    [effectiveRoot, catalogPage, isPersonal, primaryMeta.kind, primaryMeta.paperId, setSessions, setActive, layout],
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

  const route = (e) => routeChatFiles(e, setFileError)

  const historyTabLabel = useMemo(() => {
    const h = sessions.history
    if (!h) return '历史会话'
    const rawLabel = String(h.workspaceOrigin?.label || '').trim()
    const shortMod = rawLabel
      .replace(/^Library\s*·\s*/i, '')
      .replace(/^个人管家\s*·\s*/i, '')
      .trim()
    return shortMod ? `${shortMod}对话` : '历史会话'
  }, [sessions.history])

  const tabEntries = isPersonal
    ? {
        main: page.primaryLabel || '个人管家',
        ...(active === 'history' && sessions.history ? { history: historyTabLabel } : {}),
        'personal-general': '自由对话',
      }
    : {
        main: page.primaryLabel || '论文库对话',
        ...(!catalogPage && active === 'catalog' && sessions.catalog ? { catalog: '论文库对话' } : {}),
        ...(active === 'history' && sessions.history ? { history: historyTabLabel } : {}),
        ...(sessions.search ? { search: '检索对话' } : {}),
        general: '自由对话',
        ...taskTitles,
      }

  const contextValue = useMemo(
    () => ({
      workspaceKind,
      cwd: effectiveRoot,
      providers,
      pendingRequests,
      setPage,
      registerPrimary,
      primaryHost,
      primaryHistoryOverride,
      clearPrimaryHistoryOverride,
      updatePrimaryHistoryOverride,
      persistPrimaryDshSession,
      select,
      registerSearchChat,
      primaryVisible: layout.open && current === 'main',
      openInAgentBase: (key) => onOpenInAgentBase?.(key || activeSessionKey),
      openSettings: () => onOpenSettings?.(),
      registerActiveChatRef: (refObj, expectedHandle = null) => {
        if (refObj === null && expectedHandle && activeChatRef.current !== expectedHandle) {
          return
        }
        activeChatRef.current = refObj
      },
      reportActiveSessionKey: (key) => {
        setLiveSessionKey((prev) => (prev === key ? prev : key || ''))
      },
      sendPrompt: (text, opts) => {
        layout.show()
        return activeChatRef.current?.sendPrompt?.(text, opts)
      },
      prefillComposer: (text) => {
        layout.show()
        activeChatRef.current?.prefillComposer?.(text)
      },
      interruptChat: () => activeChatRef.current?.interrupt?.(),
      onRunningDelta: (delta) => setRunningCount((c) => Math.max(0, c + delta)),
    }),
    [
      workspaceKind,
      effectiveRoot,
      providers,
      pendingRequests,
      registerPrimary,
      primaryHost,
      primaryHistoryOverride,
      clearPrimaryHistoryOverride,
      updatePrimaryHistoryOverride,
      persistPrimaryDshSession,
      select,
      registerSearchChat,
      layout,
      current,
      onOpenInAgentBase,
      activeSessionKey,
      onOpenSettings,
    ],
  )

  const titleLabel = isPersonal ? '个人管家' : '研究助手'

  return (
    <Agent.Provider value={contextValue}>
      <div
        ref={hostRef}
        className={'lw-root rd-root' + (isPersonal ? ' pmw-root' : '')}
        data-library-workspace
        data-personal-workspace={isPersonal || undefined}
        data-research-desk={isPersonal ? undefined : true}
        data-agent-docked={layout.docked || undefined}
        data-acw-docked={layout.docked ? 'true' : undefined}
        style={{
          '--lw-chat': layout.dockWidth + 'px',
          '--acw-dock-width': layout.dockWidth + 'px',
        }}
        onDragEnterCapture={route}
        onDragOverCapture={route}
        onDropCapture={route}
        onPasteCapture={route}
      >
        {children}
        <WindowFrame
          hostRef={hostRef}
          layout={layout}
          workspaceId={workspaceKind}
          titleLabel={titleLabel}
          running={runningCount > 0}
          leading={
            <button
              type="button"
              className={'acw-icon-btn' + (drawerOpen ? ' is-active' : '')}
              data-acw-action="toggle-drawer"
              aria-label="会话列表"
              aria-expanded={drawerOpen}
              aria-pressed={drawerOpen}
              title={drawerOpen ? '收起会话子窗口' : `打开${titleLabel}会话子窗口`}
              onClick={() => layout.toggleDrawer()}
            >
              <FlatListIcon size={14} />
            </button>
          }
          tabs={
            <div className="acw-tabs" role="tablist" aria-label="助手对话模式">
              {Object.entries(tabEntries).map(([kind, label]) => (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  className={'acw-tab' + (active === kind ? ' is-active' : '')}
                  aria-selected={active === kind}
                  aria-pressed={active === kind}
                  title={TAB_CONTEXT_META[kind]?.text || label}
                  disabled={kind !== 'main' && !effectiveRoot}
                  onClick={() => select(kind)}
                >
                  {label}
                </button>
              ))}
            </div>
          }
          drawerOpen={drawerOpen}
          drawer={
            <WorkspaceSessionDrawer
              workspaceId={workspaceKind}
              workspaceLabel={titleLabel}
              currentModule={current === 'main' ? primaryMeta.kind : current}
              currentEntityId={current === 'main' ? primaryMeta.paperId : ''}
              sessions={hubSessions}
              providers={providers}
              activeSessionKey={activeSessionKey}
              onSelectSession={handleSelectHistoryRow}
              onNewSession={handleNewCurrent}
              onPinSession={handlePin}
              onRenameSession={handleRename}
              onArchiveSession={handleArchive}
              onOpenInAgentBase={(key) => onOpenInAgentBase?.(key || activeSessionKey)}
              onClose={() => layout.setDrawerOpen(false)}
            />
          }
        >
          {fileError && (
            <p className="lw-error" role="alert">
              {fileError}
            </p>
          )}
          <div
            ref={setPrimaryHost}
            className="lw-conversation-pane"
            data-conversation-kind="main"
            hidden={current !== 'main'}
          />
          {current === 'catalog' && !sessions.catalog && layout.open && (
            <p className="acw-loading" role="status">正在连接论文库对话…</p>
          )}
          {Object.entries(sessions).map(([kind, session]) => {
            const tabOrigin =
              session.workspaceOrigin ||
              inferWorkspaceOrigin(session.id) || {
                workspace: workspaceKind,
                module: kind === 'history' ? '' : kind,
              }
            const ctxMeta =
              kind === 'history'
                ? {
                    tag: tabOrigin?.label || '历史会话',
                    text: session.title || '继续之前的会话',
                  }
                : TAB_CONTEXT_META[kind] || { tag: '助手', text: '与 Agent 持续协作' }
            const contextNode = (
              <div className="acw-ctx-row">
                <span className="acw-ctx-tag">{ctxMeta.tag}</span>
                <span className="acw-ctx-text" title={ctxMeta.text}>
                  {ctxMeta.text}
                </span>
                {ctxMeta.promptId && (
                  <div className="acw-ctx-tools">
                    <PromptPin id={ctxMeta.promptId} label={ctxMeta.promptLabel} />
                  </div>
                )}
              </div>
            )
            return (
              <div
                key={kind}
                className="lw-conversation-pane"
                data-conversation-kind={kind}
                hidden={current !== kind}
              >
                <AgentConversation
                  active={current === kind}
                  session={session}
                  workspaceOrigin={tabOrigin}
                  workspaceContext={{
                    workspace: tabOrigin?.workspace || workspaceKind,
                    module: tabOrigin?.module || (kind === 'history' ? '' : kind),
                    entityId: tabOrigin?.entityId || '',
                    entityTitle: tabOrigin?.entityTitle || '',
                  }}
                  quickActions={TAB_QUICK_ACTIONS[kind] || []}
                  contextStrip={contextNode}
                  onNewSession={({ providerId: nextProv }) => {
                    const targetKind = kind === 'search' || kind === 'history' ? 'catalog' : kind
                    const nextNativeId =
                      nextProv === 'dsh' ? 'library-' + targetKind + '-' + crypto.randomUUID() : ''
                    if (kind !== 'history') {
                      setSessions((old) => ({
                        ...old,
                        [targetKind]: {
                          id: nextNativeId || old[targetKind]?.id || 'library-' + targetKind + '-' + crypto.randomUUID(),
                          providerId: nextProv,
                          draft: true,
                          root: effectiveRoot,
                          workspaceOrigin: tabOrigin,
                        },
                      }))
                    } else if (targetKind !== kind) {
                      setSessions((old) => ({
                        ...old,
                        [targetKind]: {
                          id: nextNativeId || 'library-' + targetKind + '-' + crypto.randomUUID(),
                          providerId: nextProv,
                          draft: true,
                          root: effectiveRoot,
                          workspaceOrigin: tabOrigin,
                        },
                      }))
                      setActive(targetKind === 'catalog' && catalogPage ? 'main' : targetKind)
                    }
                    return nextProv === 'dsh'
                      ? { handled: true, draft: true, nativeSessionId: nextNativeId }
                      : { handled: true, draft: true }
                  }}
                  onTabSessionResolved={(created) => {
                    if (!created?.sessionKey) return
                    const resolvedProv = created.providerId || created.sessionKey.split(':')[0] || 'dsh'
                    if (kind === 'history') return
                    setSessions((old) => ({
                      ...old,
                      [kind]: {
                        ...(old[kind] || {}),
                        id: created.nativeSessionId || old[kind]?.id || '',
                        sessionKey: created.sessionKey,
                        providerId: resolvedProv,
                        draft: false,
                        root: created.cwd || effectiveRoot,
                        workspaceOrigin: created.workspaceOrigin || tabOrigin,
                      },
                    }))
                  }}
                />
              </div>
            )
          })}
        </WindowFrame>
      </div>
    </Agent.Provider>
  )
}

/**
 * Unified embedded Agent conversation used inside every Library & Personal view.
 * Backed 100% by `ChatSessionView` (`AgentHub` + `UawTimeline` + `UawComposer` +
 * Runtime Picker `DSH / Codex / Antigravity` + `ModelEffortPicker` + `PermissionPicker`).
 */
export function AgentConversation({
  active = true,
  session,
  pendingContext = false,
  quickActions = [],
  contextStrip = null,
  excerpts = [],
  onRemoveExcerpt,
  onClearExcerpts,
  workspaceOrigin = null,
  workspaceContext = null,
  placeholder = '',
  onBeforeSend,
  onNewSession,
  onTabSessionResolved,
  onTimelineLinkClick,
  onRunningChange,
}) {
  const agent = useContext(Agent)
  const isInsidePrimary = useContext(InsidePrimaryContext)
  const primaryOverride = isInsidePrimary ? agent?.primaryHistoryOverride || null : null
  const effectiveSession = primaryOverride?.sessionKey ? primaryOverride : session || {}
  const effectiveActive = isInsidePrimary ? Boolean(agent?.primaryVisible) : active

  const {
    id = '',
    root = '',
    sessionKey: initialKey = '',
    providerId: initialProvider = '',
    existing: isExistingSession = false,
    draft: isInitialDraft = false,
    title: sessionTitle = '',
  } = effectiveSession
  const effectiveCwd = root || agent?.cwd || ''
  const resolvedOrigin = useMemo(
    () =>
      primaryOverride?.workspaceOrigin ||
      workspaceOrigin ||
      session?.workspaceOrigin ||
      inferWorkspaceOrigin(id) || {
        workspace: agent?.workspaceKind || 'library',
      },
    [primaryOverride?.workspaceOrigin, workspaceOrigin, session?.workspaceOrigin, id, agent?.workspaceKind],
  )

  const scopeBindingKey = useMemo(() => {
    if (id) return `id:${id}`
    const ws = resolvedOrigin?.workspace || agent?.workspaceKind || 'library'
    const mod = resolvedOrigin?.module || ''
    const ent = resolvedOrigin?.entityId || ''
    return `origin:${ws}:${mod}:${ent}`
  }, [id, resolvedOrigin?.workspace, resolvedOrigin?.module, resolvedOrigin?.entityId, agent?.workspaceKind])

  const [sharedRuntime, setSharedRuntime] = useState(() =>
    readSharedRuntime(getCachedBootstrap()?.preferences?.defaultProviderId || 'dsh'),
  )
  const [pinnedProvider, setPinnedProvider] = useState(() =>
    initialKey ? initialProvider || initialKey.split(':')[0] || '' : '',
  )
  const providerId = pinnedProvider || sharedRuntime || 'dsh'
  const [boundSessionKey, setBoundSessionKey] = useState(() => {
    const startProv = initialKey
      ? initialProvider || initialKey.split(':')[0] || 'dsh'
      : readSharedRuntime(getCachedBootstrap()?.preferences?.defaultProviderId || 'dsh')
    if (initialKey) return initialKey
    if (isInitialDraft) return ''
    if (startProv === 'dsh') return id ? `dsh:local:${id}` : ''
    return readScopedRuntimeSession(scopeBindingKey, startProv)
  })
  const [draftNativeId, setDraftNativeId] = useState('')
  const chatViewRef = useRef(null)
  const wasRunningRef = useRef(false)

  // Keep global preferred Agent runtime in sync across ALL workspaces & tabs
  useEffect(() => {
    return subscribeSharedRuntime((nextRuntime) => {
      setSharedRuntime(nextRuntime)
      setPinnedProvider('')
      setDraftNativeId('')
      setBoundSessionKey((prev) => {
        if (prev && prev.startsWith(`${nextRuntime}:`)) return prev
        if (nextRuntime === 'dsh') return isInitialDraft ? '' : id ? `dsh:local:${id}` : ''
        return readScopedRuntimeSession(scopeBindingKey, nextRuntime)
      })
    })
  }, [id, scopeBindingKey, isInitialDraft])

  useEffect(() => {
    setDraftNativeId('')
    if (initialKey) {
      const explicitProv = initialProvider || initialKey.split(':')[0] || readSharedRuntime('dsh')
      setPinnedProvider(explicitProv)
      setBoundSessionKey(initialKey)
      return
    }
    setPinnedProvider('')
    const currentProv = readSharedRuntime(getCachedBootstrap()?.preferences?.defaultProviderId || 'dsh')
    setSharedRuntime(currentProv)
    if (isInitialDraft) {
      setBoundSessionKey('')
      return
    }
    if (currentProv === 'dsh') {
      setBoundSessionKey(id ? `dsh:local:${id}` : '')
      return
    }
    setBoundSessionKey(readScopedRuntimeSession(scopeBindingKey, currentProv))
  }, [id, initialKey, initialProvider, scopeBindingKey, isInitialDraft])

  const handleRunningChange = useCallback(
    (isRun) => {
      onRunningChange?.(isRun)
      if (isRun === wasRunningRef.current) return
      wasRunningRef.current = isRun
      agent?.onRunningDelta?.(isRun ? 1 : -1)
    },
    [agent, onRunningChange],
  )

  useEffect(() => {
    return () => {
      if (wasRunningRef.current) {
        wasRunningRef.current = false
        agent?.onRunningDelta?.(-1)
      }
    }
  }, [agent])

  const handleProviderChange = useCallback(
    (nextProvider) => {
      if (isInsidePrimary) agent?.clearPrimaryHistoryOverride?.()
      const clean = writeSharedRuntime(nextProvider)
      setPinnedProvider('')
      setDraftNativeId('')
      setSharedRuntime(clean)
      setBoundSessionKey(
        clean === 'dsh' ? (isInitialDraft ? '' : id ? `dsh:local:${id}` : '') : readScopedRuntimeSession(scopeBindingKey, clean),
      )
      uawRpc('preferences.update', { patch: { defaultProviderId: clean } }).catch(() => {})
    },
    [id, scopeBindingKey, isInsidePrimary, agent, isInitialDraft],
  )

  const handleNew = useCallback(() => {
    const targetProv = sharedRuntime || providerId || 'dsh'
    const hasActiveSession = Boolean(
      boundSessionKey ||
        chatViewRef.current?.getSessionKey?.() ||
        primaryOverride?.sessionKey,
    )
    if (!hasActiveSession) {
      chatViewRef.current?.clearError?.()
      requestAnimationFrame(() => chatViewRef.current?.focusComposer?.())
      return
    }
    chatViewRef.current?.resetSession?.()
    if (isInsidePrimary) agent?.clearPrimaryHistoryOverride?.()
    setPinnedProvider('')
    writeScopedRuntimeSession(scopeBindingKey, targetProv, '')
    if (onNewSession) {
      const res = onNewSession({ providerId: targetProv })
      if (res && typeof res.then === 'function') {
        void res.then((resolved) => {
          if (resolved?.sessionKey) {
            writeScopedRuntimeSession(scopeBindingKey, targetProv, resolved.sessionKey)
            setDraftNativeId('')
            setBoundSessionKey(resolved.sessionKey)
          }
        })
        setBoundSessionKey('')
        requestAnimationFrame(() => chatViewRef.current?.focusComposer?.())
        return
      }
      if (res?.sessionKey) {
        writeScopedRuntimeSession(scopeBindingKey, targetProv, res.sessionKey)
        setDraftNativeId('')
        setBoundSessionKey(res.sessionKey)
        requestAnimationFrame(() => chatViewRef.current?.focusComposer?.())
        return
      }
      if (res?.nativeSessionId) {
        setDraftNativeId(res.nativeSessionId)
        setBoundSessionKey('')
        requestAnimationFrame(() => chatViewRef.current?.focusComposer?.())
        return
      }
      if (res?.handled) {
        setDraftNativeId('')
        setBoundSessionKey('')
        requestAnimationFrame(() => chatViewRef.current?.focusComposer?.())
        return
      }
    }
    setDraftNativeId(
      targetProv === 'dsh'
        ? `library-${resolvedOrigin.module || resolvedOrigin.workspace || 'general'}-${crypto.randomUUID()}`
        : '',
    )
    setBoundSessionKey('')
    requestAnimationFrame(() => chatViewRef.current?.focusComposer?.())
  }, [
    isInsidePrimary,
    agent,
    onNewSession,
    sharedRuntime,
    providerId,
    resolvedOrigin,
    scopeBindingKey,
    boundSessionKey,
    primaryOverride?.sessionKey,
  ])

  useEffect(() => {
    if (!effectiveActive) return undefined
    let handle = null
    if (agent?.registerActiveChatRef && chatViewRef.current) {
      handle = {
        sendPrompt: (text, opts) => chatViewRef.current?.sendPrompt?.(text, opts),
        prefillComposer: (text) => chatViewRef.current?.prefillComposer?.(text),
        interrupt: () => chatViewRef.current?.interrupt?.(),
        createNewSession: handleNew,
      }
      agent.registerActiveChatRef(handle)
    }
    agent?.reportActiveSessionKey?.(boundSessionKey)
    return () => {
      if (handle) agent?.registerActiveChatRef?.(null, handle)
    }
  }, [effectiveActive, agent, handleNew, boundSessionKey])

  return (
    <div className="lw-chat-body" inert={pendingContext ? '' : undefined}>
      <ChatSessionView
        ref={chatViewRef}
        workspaceId={resolvedOrigin.workspace || agent?.workspaceKind || 'library'}
        cwd={effectiveCwd}
        sessionKey={boundSessionKey}
        nativeSessionId={providerId === 'dsh' ? draftNativeId || id : ''}
        providerId={providerId}
        isExistingSession={Boolean(isExistingSession || primaryOverride?.sessionKey)}
        sessionTitle={sessionTitle}
        workspaceOrigin={resolvedOrigin}
        workspaceContext={workspaceContext}
        quickActions={quickActions}
        contextStrip={contextStrip}
        excerpts={excerpts}
        onRemoveExcerpt={onRemoveExcerpt}
        onClearExcerpts={onClearExcerpts}
        placeholder={placeholder}
        providers={agent?.providers || []}
        pendingRequests={agent?.pendingRequests || []}
        onSessionResolved={(created) => {
          if (!created?.sessionKey) return
          const resolvedProv = created.providerId || created.sessionKey.split(':')[0] || providerId
          setDraftNativeId('')
          if (primaryOverride?.sessionKey) {
            agent?.updatePrimaryHistoryOverride?.(created, resolvedProv)
          } else {
            writeScopedRuntimeSession(scopeBindingKey, resolvedProv, created.sessionKey)
            if (resolvedProv === 'dsh' && isInsidePrimary && created.nativeSessionId) {
              agent?.persistPrimaryDshSession?.(
                created.nativeSessionId,
                resolvedOrigin?.module || '',
                resolvedOrigin?.entityId || '',
              )
            }
          }
          onTabSessionResolved?.(created)
          setBoundSessionKey(created.sessionKey)
        }}
        onProviderChange={handleProviderChange}
        onBeforeSend={onBeforeSend}
        onNewSession={handleNew}
        onOpenInAgentBase={(key) => agent?.openInAgentBase?.(key || boundSessionKey)}
        onOpenSettings={() => agent?.openSettings?.()}
        onTimelineLinkClick={onTimelineLinkClick}
        onRunningChange={handleRunningChange}
      />
    </div>
  )
}
