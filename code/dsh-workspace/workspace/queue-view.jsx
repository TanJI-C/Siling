import React, { useEffect, useRef, useState } from 'react'

export function ReadingList({ binding, request, Markdown }) {
  const [rows, setRows] = useState(null),
    [filter, setFilter] = useState('全部'),
    [err, setErr] = useState('')
  const [busy, setBusy] = useState(''),
    [note, setNote] = useState(null)
  const version = useRef(0),
    changing = useRef(false),
    refresh = useRef(null)
  useEffect(() => {
    const ac = new AbortController()
    async function pull() {
      const stamp = ++version.current
      try {
        const items = await request(binding, 'queue', {}, ac.signal)
        if (!ac.signal.aborted && stamp === version.current) {
          setRows(items)
          setErr('')
        }
      } catch (e) {
        if (!ac.signal.aborted && stamp === version.current) setErr(e.message)
      }
    }
    refresh.current = pull
    pull()
    const timer = setInterval(() => {
      if (!document.hidden && !changing.current) pull()
    }, 3000)
    return () => {
      ac.abort()
      clearInterval(timer)
      refresh.current = null
    }
  }, [binding, request])
  async function toggle(row) {
    if (changing.current) return
    changing.current = true
    ++version.current
    setBusy(row.id)
    setRows((old) => old.map((r) => (r.id === row.id ? { ...r, done: !row.done } : r)))
    try {
      await request(binding, 'markRead', { id: row.id, done: !row.done })
      await refresh.current?.()
    } catch (e) {
      setRows((old) => old.map((r) => (r.id === row.id ? row : r)))
      setErr(e.message)
    } finally {
      changing.current = false
      setBusy('')
    }
  }
  async function showNote(id) {
    try {
      setNote(await request(binding, 'queueNote', { id }))
      setErr('')
    } catch (e) {
      setErr(e.message)
    }
  }
  const done = rows?.filter((r) => r.done).length || 0
  const filtered = rows?.filter((r) => filter === '全部' || (filter === '已读') === r.done)
  return (
    <>
      <div className="lw-heading">
        <h1>待读清单</h1>
        {rows && (
          <span>
            {rows.length - done} 项待读 · {done} 项已读
          </span>
        )}
      </div>
      <div className="lw-queue-filters" aria-label="阅读状态">
        {['全部', '待读', '已读'].map((f) => (
          <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {f}
          </button>
        ))}
      </div>
      {err && (
        <p role="alert" className="lw-error">
          {err}
        </p>
      )}
      {!rows && !err && <p>正在读取清单…</p>}
      {filtered?.length === 0 && <p className="lw-empty">没有符合此状态的事项。</p>}
      {filtered?.map((row, i) => (
        <React.Fragment key={row.id}>
          {(i === 0 || filtered[i - 1].date !== row.date) && (
            <h2 className="lw-queue-date">{row.date || '清单事项'}</h2>
          )}
          <div className="lw-queue-row">
            <input
              type="checkbox"
              checked={row.done}
              disabled={!!busy}
              aria-label={'已读：' + row.title}
              onChange={() => toggle(row)}
            />
            <details>
              <summary>{row.title}</summary>
              {[
                ['主读材料', row.primary],
                ['关联材料', row.related],
              ].map(
                ([name, items]) =>
                  items.length > 0 && (
                    <section key={name}>
                      <b>{name}</b>
                      <ul>
                        {items.map((s, i) => (
                          <li key={i}>
                            {s.url ? (
                              <a href={s.url} target="_blank" rel="noreferrer">
                                {s.label}
                              </a>
                            ) : (
                              s.file && (
                                <a
                                  href={
                                    'api/library.queue-file?' +
                                    new URLSearchParams({
                                      id: row.id,
                                      group: name === '主读材料' ? 'primary' : 'related',
                                      index: i,
                                    })
                                  }
                                  target="_blank"
                                  rel="noreferrer"
                                  title={s.file}
                                >
                                  {s.label}
                                </a>
                              )
                            )}
                          </li>
                        ))}
                      </ul>
                    </section>
                  ),
              )}
              {row.noteIds.map((id) => (
                <button key={id} className="lw-link" onClick={() => showNote(id)}>
                  查看研究笔记
                </button>
              ))}
            </details>
          </div>
        </React.Fragment>
      ))}
      {note && (
        <section className="lw-queue-note" role="dialog" aria-label="研究笔记">
          <header>
            <strong>{note.title}</strong>
            <button onClick={() => setNote(null)}>关闭笔记</button>
          </header>
          <Markdown text={note.body} />
        </section>
      )}
    </>
  )
}

export const taskTitles = { add: '新增待读', organize: '整理笔记' }

export const taskKind = (id) => /^library-(add|organize)-[a-f0-9-]{36}$/.exec(id)?.[1]

export function IntakeConversation({ task, ctx, SessionProvider, renderSlot }) {
  const { id, existing, root } = task
  const [ref, setRef] = useState(null),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let alive = true,
      hold
    async function connect() {
      if (!existing && !ctx.sessions.list.getSnapshot().byId[id]) {
        const target = await ctx.sessions.create({ sessionId: id, cwd: root })
        if (target !== id) throw new Error('DSH 未能打开指定任务会话')
      }
      if (!alive) return
      hold = ctx.sessions.retain(id, { source: 'libraryIntake', facets: { conversation: true } })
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
    <div className="lw-chat-body">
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
        <p>正在打开独立 Agent 会话…</p>
      )}
    </div>
  )
}

export function routeChatFiles(event, setError) {
  const transfer = event.dataTransfer || event.clipboardData
  if (!transfer || !Array.from(transfer.types).includes('Files')) return
  event.stopPropagation()
  event.preventDefault()
  if (event.type !== 'drop' && event.type !== 'paste') return
  const area = event.currentTarget.querySelector('.lw-agent-surface:not([hidden]) .lw-chat:not([hidden]) .lw-conversation-pane:not([hidden])')
  const picker = area?.querySelector('input[type=file]:enabled')
  if (!picker) {
    setError('请先打开并连接要接收附件的助手会话')
    return
  }
  if ([...transfer.items].some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
    setError('请添加文件，或在消息里粘贴目录下的文件路径')
    return
  }
  picker.files = transfer.files
  picker.dispatchEvent(new Event('change', { bubbles: true }))
}
