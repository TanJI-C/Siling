import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChatPanel, useChatWindow } from './chat-panel.jsx'
import { routeChatFiles, taskTitles } from './queue-view.jsx'
import { PromptPin } from './prompt-inspector.jsx'

const Agent = createContext(null)

export const libraryChatKind = (id) => /^library-(catalog|general|add|organize|search)-[a-f0-9-]{36}$/.exec(id)?.[1]

const sessionHints = {
  general: '不附带当前页面上下文',
  add: '发送论文链接、附件或文件路径。',
  organize: '发送笔记与论文。整理后会列出缺少的检索字段，并将匹配的论文标为已读。',
}

export function useAgentPage(root, primaryLabel, defaultOpen, defaultMode) {
  const agent = useContext(Agent)
  const { setPage } = agent
  useLayoutEffect(() => {
    setPage((previous) => ({
      root,
      primaryLabel,
      defaultOpen: defaultOpen ?? previous.defaultOpen,
      defaultMode: defaultMode ?? 'floating',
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

export function AgentWorkspace({ legacy, ctx, SessionProvider, renderSlot, historyChat, children }) {
  const [page, setPage] = useState({ root: '', primaryLabel: '', defaultOpen: false, defaultMode: 'floating' })
  const catalogPage = !page.primaryLabel
  const chat = useChatWindow(page.defaultOpen, page.defaultMode)
  const [primaryHost, setPrimaryHost] = useState(null)
  const [active, setActive] = useState('main')
  const [sessions, setSessions] = useState({})
  const current = active === 'main' && catalogPage ? 'catalog' : active
  const [fileError, setFileError] = useState('')
  const previousHistory = useRef('')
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

  function select(kind, fresh = false) {
    if (kind !== 'main' && (fresh || !sessions[kind])) {
      if (!page.root) return
      const id = 'library-' + kind + '-' + crypto.randomUUID()
      setSessions((old) => ({ ...old, [kind]: { id, root: page.root } }))
    }
    setFileError('')
    setActive(kind)
    chat.show()
  }
  function registerSearchChat(id, existing = true) {
    setSessions((old) => ({ ...old, search: { id, existing, root: page.root } }))
  }
  const route = (e) => routeChatFiles(e, setFileError)
  return (
    <Agent.Provider value={{ setPage, primaryHost, select, registerSearchChat, primaryVisible: chat.open && current === 'main' }}>
      <div
        className={'lw-root' + (legacy ? '' : ' rd-root')}
        data-library-workspace
        data-research-desk={legacy ? undefined : true}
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
            tabs={
              <div className="lw-agent-tabs" role="group" aria-label="助手会话">
                {Object.entries({
                  main: page.primaryLabel || '论文库对话',
                  ...(sessions.search && { search: '检索对话' }),
                  general: '自由对话',
                  ...taskTitles,
                }).map(([kind, label]) => (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={active === kind}
                    title={kind === 'general' ? sessionHints.general : undefined}
                    disabled={kind !== 'main' && !page.root}
                    onClick={() => select(kind)}
                  >
                    {label}
                  </button>
                ))}
              </div>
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
            {Object.entries(sessions).map(([kind, session]) => (
              <div
                key={session.id}
                className="lw-conversation-pane"
                data-conversation-kind={kind}
                hidden={current !== kind}
              >
                {sessionHints[kind] && (
                  <div className="lw-task-context">
                    <span title={sessionHints[kind]}>{sessionHints[kind]}</span>
                    {kind === 'add' && <PromptPin id="queue.add" label="新增待读 Prompt" />}
                    {kind === 'organize' && <PromptPin id="queue.organize" label="整理笔记 Prompt" />}
                    <button type="button" disabled={!page.root} onClick={() => select(kind, true)}>
                      新建会话
                    </button>
                  </div>
                )}
                <AgentConversation {...{ ctx, SessionProvider, renderSlot, session }} />
              </div>
            ))}
          </ChatPanel>
        </div>
      </div>
    </Agent.Provider>
  )
}

export function AgentConversation({ session, ctx, SessionProvider, renderSlot, pendingContext = false }) {
  const { id, existing, root } = session
  const [ref, setRef] = useState(null),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let alive = true,
      hold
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
        <SessionProvider session={ref}>{renderSlot('library.agent-chat', {})}</SessionProvider>
      ) : (
        <p>正在连接 Agent 会话…</p>
      )}
    </div>
  )
}
