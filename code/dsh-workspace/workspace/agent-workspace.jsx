import React, { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChatPanel, ChatToggle, useChatWindow } from './chat-panel.jsx'
import { IntakeConversation, routeChatFiles, taskKind, taskTitles } from './queue-view.jsx'

const Agent = createContext(null)

export function useAgentPage(root, primaryLabel) {
  const agent = useContext(Agent)
  const { setPage } = agent
  useLayoutEffect(() => { setPage({ root, primaryLabel }) }, [root, primaryLabel, setPage])
  return agent
}

// Keep the native paper/legacy composer under its owning DSH session context,
// while displaying it in the same persistent window as the task conversations.
export function PrimaryConversation({ children }) {
  const { primaryHost } = useContext(Agent)
  return primaryHost && createPortal(children, primaryHost)
}

export function AgentToggle() {
  const { chat, available } = useContext(Agent)
  return available && <ChatToggle chat={chat} />
}

export function AgentWorkspace({ legacy, ctx, SessionProvider, renderSlot, historyTask, children }) {
  const chat = useChatWindow()
  const [page, setPage] = useState({ root: '', primaryLabel: '' })
  const [primaryHost, setPrimaryHost] = useState(null)
  const [active, setActive] = useState('main')
  const [tasks, setTasks] = useState({})
  const [fileError, setFileError] = useState('')
  const previousHistory = useRef('')
  useLayoutEffect(() => {
    if (historyTask && historyTask !== previousHistory.current) {
      const kind = taskKind(historyTask)
      setTasks((old) => ({ ...old, [kind]: { id: historyTask, existing: true } }))
      setActive(kind)
      chat.show()
    }
    previousHistory.current = historyTask
  }, [historyTask])
  const available = Boolean(page.primaryLabel || tasks[active])

  function select(kind, fresh = false) {
    if (kind !== 'main' && (fresh || !tasks[kind])) {
      if (!page.root) return
      const id = 'library-' + kind + '-' + crypto.randomUUID()
      setTasks((old) => ({ ...old, [kind]: { id, root: page.root } }))
    }
    setFileError('')
    setActive(kind)
    chat.show()
  }
  const route = (e) => routeChatFiles(e, setFileError)
  return (
    <Agent.Provider value={{ chat, available, setPage, primaryHost, select }}>
      <div className={'lw-root' + (legacy ? '' : ' rd-root')} data-library-workspace data-research-desk={legacy ? undefined : true}
        data-agent-docked={available && chat.docked || undefined}
        style={{ '--lw-chat': chat.width + 'px' }}
        onDragEnterCapture={route} onDragOverCapture={route} onDropCapture={route} onPasteCapture={route}>
        {children}
        <div className="lw-agent-surface" hidden={!available}>
          <ChatPanel chat={chat}>
            <div className="lw-agent-tabs" role="group" aria-label="助手会话">
              {Object.entries({ ...(page.primaryLabel ? { main: page.primaryLabel } : {}), ...taskTitles }).map(([kind, label]) =>
                <button key={kind} type="button" aria-pressed={active === kind} disabled={kind !== 'main' && !page.root}
                  onClick={() => select(kind)}>{label}</button>
              )}
            </div>
            {fileError && <p className="lw-error" role="alert">{fileError}</p>}
            <div ref={setPrimaryHost} className="lw-conversation-pane" data-conversation-kind="main" hidden={active !== 'main'} />
            {Object.entries(tasks).map(([kind, task]) =>
              <div key={task.id} className="lw-conversation-pane" data-conversation-kind={kind} hidden={active !== kind}>
                <div className="lw-task-context">
                  <span>{kind === 'add' ? '发送论文链接、附件或文件路径。' : '发送笔记与论文，匹配后会标为已读。'}</span>
                  <button type="button" disabled={!page.root} onClick={() => select(kind, true)}>新建会话</button>
                </div>
                <IntakeConversation {...{ ctx, SessionProvider, renderSlot }} task={task} />
              </div>
            )}
          </ChatPanel>
        </div>
      </div>
    </Agent.Provider>
  )
}
