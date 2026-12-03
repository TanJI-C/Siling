import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Markdown } from './markdown.jsx'
import { PrimaryConversation } from './agent-workspace.jsx'
import { IntakeConversation } from './queue-view.jsx'
import { diffLines } from 'diff'

const groups = ['每日日志', '专题笔记', '外部资料']
const append = (body, text) =>
  (body ? body + (body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n') : '') + text.trim() + '\n'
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
  const [draft, setDraft] = useState(() => stored(key + '.draft')),
    [saving, setSaving] = useState(false)
  const [selection, setSelection] = useState(''),
    [topic, setTopic] = useState(''),
    [linking, setLinking] = useState(false)
  const [note, setNote] = useState(null),
    [review, setReview] = useState(false)
  const reader = useRef(null),
    anchor = useRef(''),
    sequence = useRef(0),
    busy = useRef(false)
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
    const n = ++sequence.current
    try {
      const result = await call('view', { id, query })
      if (n === sequence.current) {
        setView(result)
        setError('')
      }
    } catch (e) {
      if (n === sequence.current) setError(e.message)
    }
  }, [call, id, query])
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
  const doc = view?.doc
  useEffect(() => {
    if (!doc) return
    const abort = new AbortController()
    call('context', { id: doc.id, selection }, abort.signal).catch((e) => {
      if (!abort.signal.aborted) setError(e.message)
    })
    return () => abort.abort()
  }, [call, doc?.id, selection])
  useEffect(() => {
    if (draft) sessionStorage.setItem(key + '.draft', JSON.stringify(draft))
    else sessionStorage.removeItem(key + '.draft')
  }, [key, draft])
  useEffect(() => {
    if (doc && (!id || doc.id === id) && anchor.current) {
      const target = [...(reader.current?.querySelectorAll('h1,h2,h3,h4,h5,h6') || [])].find(
        (e) => e.textContent.trim() === anchor.current,
      )
      target?.scrollIntoView({ block: 'center' })
      anchor.current = ''
    }
  }, [doc, id])
  function navigate(next, heading = '') {
    anchor.current = heading
    if (next === doc?.id && heading) {
      const target = [...reader.current.querySelectorAll('h1,h2,h3,h4,h5,h6')].find(
        (e) => e.textContent.trim() === heading,
      )
      target?.scrollIntoView({ block: 'center' })
      anchor.current = ''
    }
    sessionStorage.setItem(key + '.id', next)
    setId(next)
    setGroup(next.split('/')[0])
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
  async function start(target, mode, initial = '', proposal = null) {
    if (busy.current || draft) return
    busy.current = true
    setSaving(true)
    try {
      const fresh = (await call('view', { id: target })).doc
      const stale = proposal && proposal.revision !== fresh.revision
      navigate(target)
      setDraft({
        id: target,
        base: fresh.body,
        revision: fresh.revision,
        mode,
        text: mode === 'edit' ? fresh.body : initial,
        proposalId: proposal?.key,
      })
      setReview(!!proposal)
      if (stale) setNotice('原文在提议后有更新，请对照最新正文审阅。')
    } catch (e) {
      setNotice(e.message)
    } finally {
      busy.current = false
      setSaving(false)
    }
  }
  async function save() {
    if (busy.current || !draft) return
    busy.current = true
    setSaving(true)
    try {
      await call('save', {
        id: draft.id,
        revision: draft.revision,
        body: nextBody,
        proposalId: draft.proposalId,
      })
      setDraft(null)
      setReview(false)
      navigate(draft.id)
      setNotice('已保存到原 Markdown 文件')
      await refresh()
    } catch (e) {
      setNotice(e.message)
      await refresh()
    } finally {
      busy.current = false
      setSaving(false)
    }
  }
  function discard() {
    setDraft(null)
    setReview(false)
    setNotice('')
  }
  function capture() {
    const range = window.getSelection()
    setSelection(
      range?.rangeCount && reader.current?.contains(range.getRangeAt(0).commonAncestorContainer)
        ? range.toString().trim().slice(0, 4000)
        : '',
    )
  }
  const editing = draft && doc?.id === draft.id
  const nextBody = draft ? (draft.mode === 'edit' ? draft.text : append(draft.base, draft.text)) : ''
  const related = new Set(
    Object.values(doc?.links || {})
      .filter((x) => x?.kind === 'web')
      .map((x) => x.paper),
  )
  const visible = (view?.rows || []).filter((r) => query.trim() || r.group === group)
  const controlsDisabled = !!draft || saving
  const task = useMemo(() => ({ id: chat, root: view?.root }), [chat, view?.root])
  return (
    <>
      <main className="lw-main jr-main" aria-label="具身学习日志">
        <div className="jr-heading">
          <h1>具身学习日志</h1>
          <button
            className="lw-primary"
            disabled={!view || controlsDisabled}
            onClick={() => start(view.today, 'append')}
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
        {view?.proposal && !draft && (
          <section className="jr-proposal">
            <b>助手有一份追加草稿</b> · {view.proposal.id}
            <button onClick={() => start(view.proposal.id, 'append', view.proposal.text, view.proposal)}>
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
              {draft && !editing && (
                <button onClick={() => navigate(draft.id)}>
                  继续未保存草稿 · {draft.id.split('/').at(-1)}
                </button>
              )}
              {editing ? (
                <>
                  <label>
                    {draft.mode === 'edit' ? '编辑 Markdown' : '追加内容'}
                    <textarea
                      aria-label="日志草稿"
                      value={draft.text}
                      onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                    />
                  </label>
                  {doc.revision !== draft.revision && (
                    <p className="lw-error">
                      原文件已变化，当前草稿仍保留。
                      <button
                        onClick={() => {
                          setDraft({ ...draft, base: doc.body, revision: doc.revision })
                          setReview(true)
                        }}
                      >
                        对照最新原文
                      </button>
                    </p>
                  )}
                  <div className="jr-actions">
                    <button
                      className="lw-primary"
                      disabled={
                        saving ||
                        doc.revision !== draft.revision ||
                        nextBody === draft.base ||
                        (draft.mode !== 'edit' && !draft.text.trim())
                      }
                      onClick={save}
                    >
                      确认保存
                    </button>
                    <button onClick={() => setReview(!review)}>{review ? '收起差异' : '查看差异'}</button>
                    <button disabled={saving} onClick={discard}>
                      取消编辑
                    </button>
                  </div>
                  {review && (
                    <div className="lw-diff">
                      {diffLines(draft.base, nextBody).map((line, i) => (
                        <pre key={i} className={line.added ? 'added' : line.removed ? 'removed' : ''}>
                          {line.value}
                        </pre>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <div className="jr-actions">
                  <button disabled={controlsDisabled} onClick={() => start(doc.id, 'edit')}>
                    编辑正文
                  </button>
                  {doc.group !== '专题笔记' && (
                    <button disabled={controlsDisabled || !doc.exists} onClick={() => setLinking(!linking)}>
                      补到专题
                    </button>
                  )}
                </div>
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
                      start(
                        topic,
                        'append',
                        (selection ? selection + '\n\n' : '') +
                          '来源：[[' +
                          doc.id.slice(0, -3) +
                          '|' +
                          doc.title +
                          ']]',
                      )
                    }
                  >
                    起草补充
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
              <div ref={reader} onMouseUp={capture} onKeyUp={capture}>
                <Markdown text={doc.body} journal={markdown} />
              </div>
              {!doc.body && !editing && <p className="lw-empty">这篇记录还没有正文。</p>}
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
