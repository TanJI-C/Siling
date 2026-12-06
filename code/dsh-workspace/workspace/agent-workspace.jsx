import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChatPanel, useChatWindow } from './chat-panel.jsx'
import { routeChatFiles, taskTitles } from './queue-view.jsx'
import { PromptPin } from './prompt-inspector.jsx'
import { SessionDrawer } from './session-drawer.jsx'

const Agent = createContext(null)

export const libraryChatKind = (id) => /^library-(catalog|general|add|organize|search)-[a-f0-9-]{36}$/.exec(id)?.[1]

const sessionHints = {
  general: '不附带当前页面上下文',
  add: '发送论文链接、附件或文件路径。',
  organize: '发送笔记与论文。整理后会列出缺少的检索字段，并将匹配的论文标为已读。',
}

const TAB_NEW_LABELS = {
  catalog: '新建论文库对话',
  general: '新建自由对话',
  'personal-general': '新建自由对话',
  add: '新建待读任务',
  organize: '新建整理任务',
  search: '新建论文库对话',
}

const TAB_SCOPE_LABELS = {
  catalog: '仅论文库对话',
  general: '仅自由对话',
  'personal-general': '仅自由对话',
  add: '仅新增待读',
  organize: '仅整理笔记',
  search: '仅检索对话',
}

let sharedActiveByWorkspace = { library: 'main', personal: 'main' }
let sharedAgentSessions = {}

function HeaderGlyph({ kind }) {
  const path =
    kind === 'sessions'
      ? 'M3.5 5h17v14h-17z M9 5v14 M5.8 8.5h1.2 M5.8 11.5h1.2 M5.8 14.5h1.2'
      : 'M12 5v14 M5 12h14'
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  )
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

// Keep the native paper/legacy composer under its owning DSH session context,
// while displaying it in the same persistent window as the task conversations.
export function PrimaryConversation({ children }) {
  const { primaryHost } = useContext(Agent)
  return primaryHost && createPortal(children, primaryHost)
}

export function AgentWorkspace({
  legacy,
  workspaceKind = 'library',
  chatSlot = 'library.agent-chat',
  ctx,
  useSessions,
  useWorkspaces,
  SessionProvider,
  renderSlot,
  historyChat,
  children,
}) {
  const isPersonal = workspaceKind === 'personal'
  const [page, setPage] = useState({ root: '', primaryLabel: '', defaultOpen: false, defaultMode: 'floating' })
  const catalogPage = !page.primaryLabel
  const chat = useChatWindow(page.defaultOpen, page.defaultMode)
  const [primaryHost, setPrimaryHost] = useState(null)
  const [activeByWorkspace, setActiveByWorkspaceState] = useState(() => sharedActiveByWorkspace)
  const active = activeByWorkspace[workspaceKind] || 'main'
  const setActive = useCallback(
    (next) => {
      setActiveByWorkspaceState((prev) => {
        if (prev[workspaceKind] === next) return prev
        const updated = { ...prev, [workspaceKind]: next }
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
      sharedAgentSessions = next
      return next
    })
  }, [])
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [primaryMeta, setPrimaryMeta] = useState({
    sessionId: '',
    kind: 'catalog',
    paperId: '',
    scopeLabel: '仅论文库对话',
    newLabel: '新建论文库对话',
  })
  const primaryHandlersRef = useRef({
    onNewSession: null,
    onOpenSession: null,
    paperTitleById: null,
  })
  const drawerToggleRef = useRef(null)
  const current = !isPersonal && active === 'main' && catalogPage ? 'catalog' : active
  const [fileError, setFileError] = useState('')
  const previousHistory = useRef('')

  const registerPrimary = useCallback((meta, handlers) => {
    primaryHandlersRef.current = {
      onNewSession: handlers?.onNewSession || null,
      onOpenSession: handlers?.onOpenSession || null,
      paperTitleById: handlers?.paperTitleById || null,
    }
    setPrimaryMeta((prev) => {
      if (
        prev.sessionId === (meta?.sessionId || '') &&
        prev.kind === (meta?.kind || 'catalog') &&
        prev.paperId === (meta?.paperId || '') &&
        prev.scopeLabel === (meta?.scopeLabel || '') &&
        prev.newLabel === (meta?.newLabel || '')
      ) {
        return prev
      }
      return {
        sessionId: meta?.sessionId || '',
        kind: meta?.kind || 'catalog',
        paperId: meta?.paperId || '',
        scopeLabel: meta?.scopeLabel || '',
        newLabel: meta?.newLabel || '',
      }
    })
  }, [])

  useLayoutEffect(() => {
    if (historyChat && historyChat !== previousHistory.current) {
      const kind = libraryChatKind(historyChat)
      setSessions((old) => ({ ...old, [kind]: { id: historyChat, existing: true } }))
      setActive(kind === 'catalog' ? 'main' : kind)
      chat.show()
    }
    previousHistory.current = historyChat
  }, [historyChat])

  // The catalog entry is available before the list request returns. Connect
  // on demand, keeping the same native composer while other pages are open.
  useEffect(() => {
    if (!chat.open || current !== 'catalog' || !page.root || sessions.catalog) return
    const catalog = { id: 'library-catalog-' + crypto.randomUUID(), root: page.root }
    setSessions((old) => (old.catalog ? old : { ...old, catalog }))
  }, [chat.open, current, page.root, sessions.catalog])

  // Close drawer whenever the chat window itself is minimized or workspace switches.
  useEffect(() => {
    if (!chat.open) setDrawerOpen(false)
  }, [chat.open])
  useEffect(() => {
    setDrawerOpen(false)
  }, [workspaceKind])

  const select = useCallback(
    (kind, fresh = false) => {
      const storageKind = isPersonal && kind === 'general' ? 'personal-general' : kind
      if (storageKind !== 'main' && (fresh || !sessions[storageKind])) {
        if (!page.root) return
        const id = 'library-' + storageKind + '-' + crypto.randomUUID()
        setSessions((old) => ({ ...old, [storageKind]: { id, root: page.root } }))
      }
      setFileError('')
      setActive(storageKind)
      chat.show()
    },
    [isPersonal, page.root, sessions, setActive, chat],
  )

  const registerSearchChat = useCallback(
    (id, existing = true) => {
      setSessions((old) => ({ ...old, search: { id, existing, root: page.root } }))
    },
    [page.root],
  )

  const activeSessionId =
    current === 'main' ? primaryMeta.sessionId : sessions[current]?.id || ''

  const currentScope =
    current === 'main'
      ? {
          kind: primaryMeta.kind || 'catalog',
          paperId: primaryMeta.paperId || '',
          label: primaryMeta.scopeLabel || '',
        }
      : {
          kind: current,
          paperId: '',
          label: TAB_SCOPE_LABELS[current] || '',
        }

  const newActionLabel =
    current === 'main'
      ? primaryMeta.newLabel || '新建当前对话'
      : TAB_NEW_LABELS[current] || '新建对话'

  const handleNewCurrent = useCallback(() => {
    if (!page.root) return
    setFileError('')
    if (current === 'main') {
      if (primaryHandlersRef.current.onNewSession) {
        primaryHandlersRef.current.onNewSession()
        chat.show()
        return
      }
      select('catalog', true)
      return
    }
    const targetKind = current === 'search' ? 'catalog' : current
    const id = 'library-' + targetKind + '-' + crypto.randomUUID()
    setSessions((old) => ({ ...old, [targetKind]: { id, root: page.root } }))
    setActive(targetKind === 'catalog' && catalogPage ? 'main' : targetKind)
    chat.show()
  }, [page.root, current, catalogPage, select, chat])

  const handleNewGeneral = useCallback(() => {
    if (!page.root) return
    const targetKind = isPersonal ? 'personal-general' : 'general'
    const id = 'library-' + targetKind + '-' + crypto.randomUUID()
    setSessions((old) => ({ ...old, [targetKind]: { id, root: page.root } }))
    setFileError('')
    setActive(targetKind)
    chat.show()
  }, [isPersonal, page.root, setActive, chat])

  const handleSelectHistorySession = useCallback(
    (id, meta) => {
      setFileError('')
      if (!meta) return
      if (['catalog', 'general', 'personal-general', 'search', 'add', 'organize'].includes(meta.kind)) {
        setSessions((old) => ({ ...old, [meta.kind]: { id, existing: true, root: page.root } }))
        setActive(meta.kind === 'catalog' && catalogPage ? 'main' : meta.kind)
        chat.show()
        return
      }
      if (primaryHandlersRef.current.onOpenSession) {
        primaryHandlersRef.current.onOpenSession(id, meta)
        setActive('main')
        chat.show()
      }
    },
    [page.root, catalogPage, setActive, chat],
  )

  const handleArchivedCurrent = useCallback(() => {
    handleNewCurrent()
  }, [handleNewCurrent])

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false)
    requestAnimationFrame(() => drawerToggleRef.current?.focus())
  }, [])

  const route = (e) => routeChatFiles(e, setFileError)

  const tabEntries = isPersonal
    ? {
        main: page.primaryLabel || '个人管家',
        'personal-general': '自由对话',
      }
    : {
        main: page.primaryLabel || '论文库对话',
        ...(!catalogPage && active === 'catalog' && sessions.catalog ? { catalog: '论文库对话' } : {}),
        ...(sessions.search ? { search: '检索对话' } : {}),
        general: '自由对话',
        ...taskTitles,
      }

  return (
    <Agent.Provider
      value={{
        setPage,
        registerPrimary,
        primaryHost,
        select,
        registerSearchChat,
        primaryVisible: chat.open && current === 'main',
      }}
    >
      <div
        className={'lw-root' + (legacy ? '' : ' rd-root') + (isPersonal ? ' pmw-root' : '')}
        data-library-workspace
        data-personal-workspace={isPersonal || undefined}
        data-research-desk={legacy || isPersonal ? undefined : true}
        data-agent-docked={chat.docked || undefined}
        style={{ '--lw-chat': chat.width + 'px' }}
        onDragEnterCapture={route}
        onDragOverCapture={route}
        onDropCapture={route}
        onPasteCapture={route}
      >
        {children}
        <div className="lw-agent-surface">
          <ChatPanel
            chat={chat}
            titleLabel={isPersonal ? '个人管家' : '研究助手'}
            drawerOpen={drawerOpen}
            leading={
              <div className="lw-chat-leading">
                <button
                  ref={drawerToggleRef}
                  type="button"
                  className={'lw-window-button lw-session-toggle' + (drawerOpen ? ' is-open' : '')}
                  aria-label="会话列表"
                  aria-expanded={drawerOpen}
                  aria-pressed={drawerOpen}
                  title={drawerOpen ? '收起会话列表' : '打开会话列表'}
                  onClick={() => setDrawerOpen((v) => !v)}
                >
                  <HeaderGlyph kind="sessions" />
                </button>
                <button
                  type="button"
                  className="lw-window-button lw-quick-new"
                  aria-label="新建当前会话"
                  title={newActionLabel}
                  disabled={!page.root}
                  onClick={handleNewCurrent}
                >
                  <HeaderGlyph kind="new" />
                </button>
              </div>
            }
            tabs={
              <div className="lw-agent-tabs" role="group" aria-label="助手会话">
                {Object.entries(tabEntries).map(([kind, label]) => (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={active === kind}
                    title={kind === 'general' || kind === 'personal-general' ? sessionHints.general : undefined}
                    disabled={kind !== 'main' && !page.root}
                    onClick={() => select(kind)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            }
            drawer={
              <SessionDrawer
                open={drawerOpen}
                onClose={closeDrawer}
                workspaceKind={workspaceKind}
                ctx={ctx}
                useSessions={useSessions}
                useWorkspaces={useWorkspaces}
                activeSessionId={activeSessionId}
                currentScope={currentScope}
                newActionLabel={newActionLabel}
                canCreate={Boolean(page.root)}
                onNewCurrent={handleNewCurrent}
                onNewGeneral={handleNewGeneral}
                onSelectSession={handleSelectHistorySession}
                onArchivedCurrent={handleArchivedCurrent}
                paperTitleById={(paperId) => primaryHandlersRef.current.paperTitleById?.(paperId) || ''}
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
            {current === 'catalog' && !sessions.catalog && chat.open && (
              <p role="status">正在连接论文库对话…</p>
            )}
            {Object.entries(sessions).map(([kind, session]) => {
              const hint = sessionHints[kind === 'personal-general' ? 'general' : kind]
              return (
                <div
                  key={session.id}
                  className="lw-conversation-pane"
                  data-conversation-kind={kind}
                  hidden={current !== kind}
                >
                  {hint && (
                    <div className="lw-task-context">
                      <span title={hint}>{hint}</span>
                      {kind === 'add' && <PromptPin id="queue.add" label="新增待读 Prompt" />}
                      {kind === 'organize' && <PromptPin id="queue.organize" label="整理笔记 Prompt" />}
                      <button type="button" disabled={!page.root} onClick={() => select(kind, true)}>
                        新建会话
                      </button>
                    </div>
                  )}
                  <AgentConversation {...{ ctx, SessionProvider, renderSlot, session, chatSlot }} />
                </div>
              )
            })}
          </ChatPanel>
        </div>
      </div>
    </Agent.Provider>
  )
}

export function AgentConversation({
  session,
  ctx,
  SessionProvider,
  renderSlot,
  chatSlot = 'library.agent-chat',
  pendingContext = false,
}) {
  const { id, existing, root } = session
  const [ref, setRef] = useState(null),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let alive = true,
      hold
    setRef(null)
    setError('')
    async function connect() {
      if (!existing && !ctx.sessions.list.getSnapshot().byId[id]) {
        const target = await ctx.sessions.create({ sessionId: id, cwd: root })
        if (target !== id) throw new Error('DSH 未能打开指定会话')
      }
      if (!alive) return
      hold = ctx.sessions.retain(id, { source: 'libraryAgent', facets: { conversation: true } })
      await hold.ready
      if (alive) setRef(hold)
    }
    connect().catch((e) => {
      if (alive) setError(e.message)
    })
    return () => {
      alive = false
      hold?.release()
    }
  }, [ctx, id, existing, root, attempt])
  return (
    <div className="lw-chat-body" inert={pendingContext} aria-busy={pendingContext || undefined}>
      {error ? (
        <div role="alert">
          {error}{' '}
          <button
            onClick={() => {
              setError('')
              setAttempt((v) => v + 1)
            }}
          >
            重试连接
          </button>
        </div>
      ) : ref ? (
        <SessionProvider session={ref}>{renderSlot(chatSlot, {})}</SessionProvider>
      ) : (
        <p>正在连接 Agent 会话…</p>
      )}
    </div>
  )
}
