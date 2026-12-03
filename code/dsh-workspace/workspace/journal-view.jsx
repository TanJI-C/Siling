import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Markdown } from './markdown.jsx'
import { PrimaryConversation } from './agent-workspace.jsx'
import { IntakeConversation } from './queue-view.jsx'
import { JournalEditor } from './journal-editor.jsx'
import { journalBuffer } from './journal-buffer.mjs'

const groups = ['每日日志', '专题笔记', '外部资料']
function stored(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key))
  } catch {
    return null
  }
}
export function JournalView({ binding, chat, ctx, SessionProvider, renderSlot, cards, openPaper }) {
  const key = 'library.journal.' + chat
  const [id, setId] = useState(() => sessionStorage.getItem(key + '.id') || '')
  const [query, setQuery] = useState(''),
    [group, setGroup] = useState(() => id.split('/')[0] || groups[0])
  const [view, setView] = useState(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('')
  const [legacyDraft, setLegacyDraft] = useState(() => stored(key + '.draft'))
  const [suggestion, setSuggestion] = useState(null),
    [intent, setIntent] = useState(null)
  const [preview, setPreview] = useState(() => localStorage.getItem('library.journal.preview') === 'true')
  const [selection, setSelection] = useState(''),
    [topic, setTopic] = useState(''),
    [linking, setLinking] = useState(false)
  const [note, setNote] = useState(null)
  const sequence = useRef(0)
  const call = useCallback(
    async (op, data = {}, signal) => {
      const res = await fetch('api/library.journal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, session: binding, chat, ...data }),
        signal,
      })
      const value = await res.json()
      if (!res.ok) throw Error(value.error || '日志暂时无法打开')
      return value
    },
    [binding, chat],
  )
  const refresh = useCallback(async () => {
    const n = ++sequence.current,
      started = performance.now()
    try {
      const result = await call('view', { id, query })
      if (n === sequence.current) {
        const buffer = journalBuffer(key, result.doc, call)
        buffer.observe(result.doc, started)
        setView({ ...result, buffer })
        if (!id) {
          setId(result.doc.id)
          sessionStorage.setItem(key + '.id', result.doc.id)
        }
        setError('')
      }
    } catch (e) {
      if (n === sequence.current) setError(e.message)
    }
  }, [call, id, query, key])
  useEffect(() => {
    refresh()
    const timer = setInterval(() => {
      if (!document.hidden) refresh()
    }, 5000)
    return () => {
      clearInterval(timer)
      sequence.current++
    }
  }, [refresh])
  const doc = view && (!id || view.doc.id === id) ? view.doc : null
  useEffect(() => {
    if (!doc) return
    const abort = new AbortController()
    const timer = setTimeout(
      () =>
        call('context', { id: doc.id, selection }, abort.signal).catch((e) => {
          if (!abort.signal.aborted) setError(e.message)
        }),
      selection ? 100 : 0,
    )
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [call, doc?.id, selection])
  function navigate(next, heading = '', action = {}) {
    sessionStorage.setItem(key + '.id', next)
    setIntent({ id: next, heading, ...action })
    setId(next)
    setGroup(next.split('/')[0] || groups[0])
    setSelection('')
    setNote(null)
    setLinking(false)
    setNotice('')
  }
  const openLink = useCallback(
    async (link) => {
      if (link.kind === 'doc') navigate(link.id, link.anchor)
      if (link.kind === 'note') {
        try {
          setNote(await call('note', { id: link.id }))
        } catch (e) {
          setNotice(e.message)
        }
      }
    },
    [call, doc?.id],
  )
  const markdown = useMemo(
    () =>
      doc && {
        links: doc.links,
        open: openLink,
        asset: (id) => 'api/library.journal-asset?' + new URLSearchParams({ session: binding, id }),
      },
    [doc, binding, openLink],
  )
  function review(item) {
    navigate(item.id)
    setSuggestion(item)
  }
  function dismiss(accepted) {
    if (accepted && suggestion?.legacy) {
      sessionStorage.removeItem(key + '.draft')
      setLegacyDraft(null)
    }
    setSuggestion(null)
  }
  const related = new Set(
    Object.values(doc?.links || {})
      .filter((x) => x?.kind === 'web')
      .map((x) => x.paper),
  )
  const visible = (view?.rows || []).filter((r) => query.trim() || r.group === group)
  const task = useMemo(() => ({ id: chat, root: view?.root }), [chat, view?.root])
  return (
    <>
      <main className="lw-main jr-main" aria-label="具身学习日志">
        <div className="jr-heading">
          <h1>具身学习日志</h1>
          <button
            className="lw-primary"
            disabled={!view}
            onClick={() => navigate(view.today, '', { kind: 'end' })}
          >
            写今天
          </button>
        </div>
        {error && (
          <p role="alert" className="lw-error">
            {error}{' '}
            <button
              onClick={() => {
                navigate('')
                refresh()
              }}
            >
              重新打开最近日志
            </button>
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        {legacyDraft && !suggestion && (
          <section className="jr-proposal">
            上次有一份未提交的草稿{' '}
            <button onClick={() => review({ ...legacyDraft, legacy: true })}>查看草稿</button>
            <button
              onClick={() => {
                sessionStorage.removeItem(key + '.draft')
                setLegacyDraft(null)
              }}
            >
              忽略草稿
            </button>
          </section>
        )}
        {view?.proposal &&
          suggestion?.proposalId !== view.proposal.key &&
          view.buffer.proposalId !== view.proposal.key &&
          view.buffer.lastAcceptedProposal !== view.proposal.key && (
            <section className="jr-proposal">
              <b>助手有一份追加草稿</b> · {view.proposal.id}
              <button onClick={() => review({ ...view.proposal, proposalId: view.proposal.key })}>
                审阅草稿
              </button>
              <button
                onClick={async () => {
                  try {
                    await call('dismiss', { proposalId: view.proposal.key })
                    await refresh()
                  } catch (e) {
                    setNotice(e.message)
                  }
                }}
              >
                忽略
              </button>
            </section>
          )}
        <div className="jr-layout">
          <section className="jr-index" aria-label="日志目录">
            <input
              className="lw-input"
              type="search"
              aria-label="搜索学习日志"
              placeholder="搜索标题或正文"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="rd-tabs jr-groups">
              {groups.map((g) => (
                <button
                  key={g}
                  aria-current={!query && g === group ? 'page' : undefined}
                  onClick={() => {
                    setQuery('')
                    setGroup(g)
                  }}
                >
                  {g}
                </button>
              ))}
            </div>
            {!view && !error && <p role="status">正在读取日志…</p>}
            {view && !visible.length && <p className="lw-empty">没有匹配的记录</p>}
            <div className="jr-list">
              {visible.map((r) => (
                <button
                  key={r.id}
                  aria-current={r.id === doc?.id ? 'page' : undefined}
                  onClick={() => navigate(r.id, r.heading)}
                >
                  <strong>{r.title}</strong>
                  {query && (
                    <small>
                      {r.group} · {r.snippet}
                    </small>
                  )}
                </button>
              ))}
            </div>
          </section>
          {doc && (
            <section className="jr-reader" aria-label="日志正文">
              <small>{doc.group}</small>
              <h2>{doc.title}</h2>
              <JournalEditor
                key={doc.id}
                buffer={view.buffer}
                journal={markdown}
                afterSave={refresh}
                selectionChanged={setSelection}
                intent={intent}
                suggestion={suggestion?.id === doc.id ? suggestion : null}
                dismiss={dismiss}
                preview={preview}
                togglePreview={() => {
                  localStorage.setItem('library.journal.preview', String(!preview))
                  setPreview(!preview)
                }}
              />
              {doc.group !== '专题笔记' && doc.exists && (
                <button onClick={() => setLinking(!linking)}>补到专题</button>
              )}
              {linking && (
                <div className="jr-actions">
                  <select aria-label="选择已有专题" value={topic} onChange={(e) => setTopic(e.target.value)}>
                    <option value="">选择已有专题</option>
                    {view.topics.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                  <button
                    disabled={!topic}
                    onClick={() =>
                      navigate(topic, '', {
                        kind: 'append',
                        text:
                          (selection ? selection + '\n\n' : '') +
                          '来源：[[' +
                          doc.id.slice(0, -3) +
                          '|' +
                          doc.title +
                          ']]',
                      })
                    }
                  >
                    插入到专题
                  </button>
                </div>
              )}
              {note && (
                <section className="jr-note">
                  <button onClick={() => setNote(null)}>关闭研究笔记</button>
                  <h3>{note.title}</h3>
                  <Markdown text={note.body} />
                </section>
              )}
              {!!doc.backlinks.length && (
                <section className="jr-related">
                  <h3>引用这篇记录</h3>
                  {doc.backlinks.map((r) => (
                    <button key={r.id} onClick={() => navigate(r.id)}>
                      {r.title}
                    </button>
                  ))}
                </section>
              )}
              {cards?.some((c) => related.has(c.paperId)) && (
                <section className="jr-related">
                  <h3>文中引用的馆藏论文</h3>
                  {cards
                    .filter((c) => related.has(c.paperId))
                    .map((c) => (
                      <button key={c.id} onClick={() => openPaper(c.id, '速览')}>
                        {c.title}
                      </button>
                    ))}
                </section>
              )}
            </section>
          )}
        </div>
      </main>
      <PrimaryConversation>
        <div className="lw-context">
          <small>学习日志 · {doc?.group}</small>
          <div>{doc?.title}</div>
          {selection && <small>已选 {selection.length} 字</small>}
        </div>
        {view?.root && <IntakeConversation {...{ task, ctx, SessionProvider, renderSlot }} />}
      </PrimaryConversation>
    </>
  )
}

export function PaperJournalLinks({ binding, paper, open }) {
  const [rows, setRows] = useState([])
  useEffect(() => {
    setRows([])
    if (!paper) return
    const controller = new AbortController()
    fetch('api/library.journal', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: binding, op: 'paperLinks', paper }),
    })
      .then(async (r) => {
        if (r.ok && !controller.signal.aborted) setRows(await r.json())
      })
      .catch(() => {})
    return () => controller.abort()
  }, [binding, paper])
  return rows.length ? (
    <section className="jr-related">
      <h3>引用这篇论文的学习记录</h3>
      {rows.map((r) => (
        <button key={r.id} onClick={() => open(r.id)}>
          {r.title}
        </button>
      ))}
    </section>
  ) : null
}
