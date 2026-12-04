import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { SearchField } from './workbench.jsx'
import { Markdown } from './markdown.jsx'
import { AgentConversation, PrimaryConversation } from './agent-workspace.jsx'
import { JournalEditor } from './journal-editor.jsx'
import { journalBuffer } from './journal-buffer.mjs'
import { validateExcerpts, excerptLimit } from './journal-excerpts.mjs'

const groups = ['每日日志', '专题笔记', '外部资料']
function stored(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key))
  } catch {
    return null
  }
}
const modeKey = 'library.journal.quoteMode'
let lastVersion = 0
function QuoteControls({ mode, change }) {
  return (
    <div className="jr-quote-controls">
      <label>划词
        <select aria-label="划词引用模式" value={mode} onChange={(e) => change(e.target.value)}>
          <option value="auto">自动跟随（1 段）</option>
          <option value="manual">手动追加</option>
        </select>
      </label>
    </div>
  )
}
export function JournalView({ binding, chat, ctx, SessionProvider, renderSlot, cards, openPaper, openAssistant }) {
  const key = 'library.journal.' + chat
  const [id, setId] = useState(() => sessionStorage.getItem(key + '.id') || '')
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const directoryId = useId()
  const directoryToggle = useRef(null)
  const showDirectory = useCallback(() => setDirectoryOpen(true), [])
  const [query, setQuery] = useState(''),
    [group, setGroup] = useState(() => id.split('/')[0] || groups[0])
  const [view, setView] = useState(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('')
  const [legacyDraft, setLegacyDraft] = useState(() => stored(key + '.draft'))
  const [suggestion, setSuggestion] = useState(null),
    [intent, setIntent] = useState(null)
  const [selection, setSelection] = useState(''),
    [topic, setTopic] = useState(''),
    [linking, setLinking] = useState(false)
  const [note, setNote] = useState(null)
  const [mode, setMode] = useState(() => localStorage.getItem(modeKey) === 'manual' ? 'manual' : 'auto')
  const [picked, setPicked] = useState('')
  const [excerpts, setExcerpts] = useState(() => {
    const items = stored(key + '.pinnedExcerpts')
    try { validateExcerpts(items); return items } catch { return [] }
  })
  const [synced, setSynced] = useState(null)
  const [syncError, setSyncError] = useState('')
  const [syncAttempt, setSyncAttempt] = useState(0)
  const [quoteError, setQuoteError] = useState('')
  const [quotesOpen, setQuotesOpen] = useState(false)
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
  const docId = doc?.id
  const added = excerpts.some((item) => item.id === docId && item.text === picked)
  const followed = mode === 'auto' && !added && picked.length <= excerptLimit ? picked : ''
  const contextReady = docId && synced?.id === docId && synced.excerpts === excerpts && synced.selection === followed
  function changeMode(value) {
    setMode(value)
    localStorage.setItem(modeKey, value)
    setQuoteError('')
  }
  function updateExcerpts(items) {
    try {
      validateExcerpts(items)
      sessionStorage.setItem(key + '.pinnedExcerpts', JSON.stringify(items))
      setExcerpts(items)
      setQuoteError('')
    } catch (e) { setQuoteError(e.message) }
  }
  function append(text) {
    if (!docId || !text.trim() || excerpts.some((item) => item.id === docId && item.text === text)) return
    updateExcerpts([...excerpts, { id: docId, text }])
  }
  function finishPick(text) {
    setPicked(text)
    setQuoteError(text.length > excerptLimit ? '每段引用最多 4000 字，请缩短选区' : '')
  }
  const controls = { mode, change: changeMode }
  useEffect(() => {
    if (!docId) return
    const abort = new AbortController()
    lastVersion = Math.max(lastVersion + 1, Math.round((performance.timeOrigin + performance.now()) * 1000))
    setSyncError('')
    call('context', { id: docId, selection: followed, excerpts, version: lastVersion }, abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return
        if (result.superseded) throw Error('另一窗口更新了这次对话的引用')
        setSynced({ id: docId, selection: followed, excerpts })
      })
      .catch((e) => { if (!abort.signal.aborted) setSyncError(e.message) })
    return () => abort.abort()
  }, [call, docId, followed, excerpts, syncAttempt])
  function navigate(next, heading = '', action = {}) {
    if (directoryToggle.current?.offsetWidth && document.activeElement?.closest('.jr-index')) {
      directoryToggle.current.focus()
    }
    setDirectoryOpen(false)
    sessionStorage.setItem(key + '.id', next)
    setIntent({ id: next, heading, ...action })
    setId(next)
    setGroup(next.split('/')[0] || groups[0])
    setSelection('')
    setPicked('')
    setQuoteError('')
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
  const directoryVisible = directoryOpen || !view
  const visible = (view?.rows || []).filter((r) => query.trim() || r.group === group)
  const session = useMemo(() => ({ id: chat, root: view?.root }), [chat, view?.root])
  return (
    <>
      <main className="lw-main jr-main" aria-label="具身学习日志">
        <div className="lw-heading jr-heading">
          <h1>具身学习日志</h1>
          <button type="button" className="jr-directory-toggle" ref={directoryToggle}
            aria-controls={directoryId} aria-expanded={directoryVisible}
            aria-label={directoryVisible ? '收起日志目录' : '浏览日志目录'}
            disabled={!view} onClick={() => setDirectoryOpen((open) => !open)}>目录</button>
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
        <div className="jr-layout" data-directory-open={directoryVisible}>
          <section className="jr-index" id={directoryId} aria-label="日志目录">
            <SearchField label="搜索学习日志" placeholder="搜索标题或正文" value={query} onChange={setQuery} onReveal={showDirectory} />
            <div className="rd-tabs jr-groups" role="group" aria-label="日志分类">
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
            {!view && !error && <p className="lw-loading" role="status">正在读取日志…</p>}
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
                selectionFinished={finishPick}
                appendQuote={append}
                quoteAdded={added}
                intent={intent}
                suggestion={suggestion?.id === doc.id ? suggestion : null}
                dismiss={dismiss}
              >
                <QuoteControls {...controls} />
                {excerpts.length > 0 && <button type="button" className="jr-quote-count"
                  title="在日志对话中查看引用" onClick={() => { setQuotesOpen(true); openAssistant() }}>引用 {excerpts.length}</button>}
                {quoteError && <span role="alert" className="lw-error">{quoteError}</span>}
              </JournalEditor>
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
                          (selection ? selection.slice(0, excerptLimit) + '\n\n' : '') +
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
        <div className="lw-context jr-chat-context">
          <div className="jr-context-top">
            <span><small>学习日志 · {doc?.group}</small><strong>{doc?.title}</strong></span>
            <QuoteControls {...controls} />
          </div>
          {followed && <div className="jr-live-quote"><small>当前选区 · {followed.length} 字</small>
            <span title={followed}>{followed}</span></div>}
          {excerpts.length > 0 && <details className="jr-quotes" open={quotesOpen} onToggle={(e) => setQuotesOpen(e.currentTarget.open)}>
            <summary>手动引用 {excerpts.length} 段 · {excerpts.reduce((n, item) => n + item.text.length, 0)} 字</summary>
            <ol>
              {excerpts.map((item, i) => <li key={item.id + '\n' + item.text}>
                <div><small>{item.id.replace(/\.md$/, '')}</small>
                  <button type="button" aria-label={'移除第 ' + (i + 1) + ' 段引用'}
                    onClick={() => updateExcerpts(excerpts.filter((_, index) => index !== i))}>移除</button></div>
                <blockquote>{item.text}</blockquote>
              </li>)}
            </ol>
            <button type="button" onClick={() => updateExcerpts([])}>清空引用</button>
          </details>}
          {quoteError && <small role="alert">{quoteError}</small>}
          {syncError ? <small role="alert">引用同步失败 · {syncError}{' '}
            <button type="button" onClick={() => setSyncAttempt((n) => n + 1)}>重试同步</button></small>
            : docId && !contextReady && <small role="status">正在同步上下文…</small>}
        </div>
        {view?.root && <AgentConversation {...{ session, ctx, SessionProvider, renderSlot }} pendingContext={!contextReady || !!syncError} />}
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
