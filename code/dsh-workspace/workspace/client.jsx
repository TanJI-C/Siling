import React, { useState, useEffect, useRef, useCallback } from 'react'
import { Markdown } from './markdown.jsx'
import { ClipView } from './clip-view.jsx'
import { QuickChatView } from './quick-chat-view.jsx'
import { PersonalDesk } from './personal-view.jsx'
import { ResearchDesk } from './research-desk.jsx'
import { ReadingList } from './queue-view.jsx'
import { AgentWorkspace, PrimaryConversation, libraryChatKind, useAgentPage } from './agent-workspace.jsx'
import { PromptInspectorProvider } from './prompt-inspector.jsx'
import {
  WorkspaceFrame,
  WorkspaceIcon,
  WorkspaceSettingsButton,
  WorkspaceSwitcher,
  openWorkspaceSettings,
} from './workbench.jsx'
import { UnifiedSettingsHost } from './unified-settings-host.jsx'
import { UnifiedAgentWorkspace } from './uaw-workspace.jsx'
import { prefetchUawBootstrap } from './uaw-api.mjs'
import { MailWorkspace } from './mail-workspace.jsx'
import { prefetchMailBootstrap } from './mail-api.mjs'
import { applySilingAccent, installSilingFavicon, readSilingAccent } from './siling-brand.jsx'
import { diffLines } from 'diff'

async function request(session, op, options = {}, signal) {
  const res = await fetch('api/siling.workspace', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...options }),
    signal,
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || '工作台连接失败')
  return data
}
const date = (v) => v?.slice(0, 10)
const axes = [
  ['Problem', '研究问题'],
  ['Core Idea', '核心机制'],
  ['Research Delta', '技术增量'],
  ['Key Findings', '实验发现'],
  ['Scope & Limitations', '适用边界'],
]
const selectedTitles = (data, cache) =>
  data.state.selected.map((id) => cache.get(id)?.shortTitle || cache.get(id)?.title || id)
function Papers({ data, act, busy }) {
  const [q, setQ] = useState(data.state.query)
  useEffect(() => setQ(data.state.query), [data.state.query])
  return (
    <>
      <div className="lw-heading">
        <div>
          <h1>论文研读</h1>
        </div>
        <span>
          {data.groups} 篇论文 · {data.notes} 份笔记
        </span>
      </div>
      <form
        className="lw-search"
        onSubmit={(e) => {
          e.preventDefault()
          act('search', { query: q })
        }}
      >
        <input
          aria-label="检索阅读笔记"
          placeholder="搜索论文、方法或研究问题"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button disabled={busy}>检索</button>
      </form>
      <div className="lw-listhead">
        <b>
          {data.state.query ? '检索结果' : '阅读档案'} <small>{data.items.length}</small>
        </b>
        <span>按论文归组</span>
      </div>
      {data.warnings.length > 0 && <p role="status">有 {data.warnings.length} 份文件暂时无法读取。</p>}
      {data.items.map((r) => (
        <div className="lw-row" key={r.id}>
          <input
            type="checkbox"
            aria-label={'选择 ' + r.title}
            checked={data.state.selected.includes(r.id)}
            disabled={busy || (data.state.selected.length >= 4 && !data.state.selected.includes(r.id))}
            onChange={(e) =>
              act('select', {
                ids: e.target.checked
                  ? [...data.state.selected, r.id]
                  : data.state.selected.filter((x) => x !== r.id),
              })
            }
          />
          <button className="lw-rowbody" onClick={() => act('read', { id: r.id })}>
            <strong>{r.title}</strong>
            <span className="lw-excerpt">{r.summary || r.noteTitle}</span>
            <span className="lw-meta">
              {date(r.date)}　·　{r.structured ? 'First Impression' : '阅读导读'}　·　{r.versions} 份笔记
            </span>
          </button>
        </div>
      ))}
      {!data.items.length && (
        <p className="lw-empty">没有匹配的阅读笔记。试试论文简称、英文方法名或中文研究问题。</p>
      )}
    </>
  )
}
function Reader({ note, act, state }) {
  const [q, setQ] = useState(state.evidence?.query || '')
  if (!note) return <p role="status">正在读取笔记…</p>
  return (
    <>
      <button className="lw-link" onClick={() => act('browse')}>
        ← 阅读档案
      </button>
      <h1>{note.title}</h1>
      <div className="lw-tools">
        <select
          aria-label="阅读笔记版本"
          value={note.id}
          onChange={(e) => act('read', { id: e.target.value })}
        >
          {note.versions.map((v) => (
            <option key={v.id} value={v.id}>
              {date(v.date)} · {v.title}
            </option>
          ))}
        </select>
        {note.paperUrl && (
          <a href={note.paperUrl} target="_blank" rel="noreferrer">
            论文原文 ↗
          </a>
        )}
      </div>
      <div className="lw-file">{note.source}</div>
      {note.warning && <p>{note.warning}</p>}
      <details className="lw-evidence" open={state.evidence ? true : undefined}>
        <summary>核对原文片段</summary>
        <form
          className="lw-search"
          onSubmit={(e) => {
            e.preventDefault()
            act('evidence', { id: note.id, query: q })
          }}
        >
          <input
            aria-label="原文检索词"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="输入原文术语，如 ablation"
          />
          <button disabled={!q.trim()}>查原文</button>
        </form>
        {state.evidence?.status && <p role="status">{state.evidence.status}</p>}
        {state.evidence?.items.map((v, i) => (
          <blockquote key={v.chunk_id + i}>
            <strong>{v.section || '原文片段'}</strong>
            <p>{v.text}</p>
            <small>
              {v.paper_id} ·{' '}
              {v.source ? (
                v.source + ' · 第 ' + v.line + ' 行'
              ) : (
                <>
                  {v.page_start != null
                    ? 'p. ' +
                      v.page_start +
                      (v.page_end && v.page_end !== v.page_start ? '–' + v.page_end : '')
                    : '页码未提供'}{' '}
                  · {v.chunk_id}
                </>
              )}
            </small>
          </blockquote>
        ))}
      </details>
      <Markdown outline text={note.markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')} />
    </>
  )
}
function Matrix({ rows, act }) {
  if (!rows) return <p role="status">正在读取比较材料…</p>
  const structured = rows.some((r) => r.structured)
  const dimensions = structured
    ? axes
    : [
        ['summary', '笔记摘录'],
        ['question', '阅读问题'],
      ]
  return (
    <>
      <h1>论文比较</h1>
      <p className="lw-sub">并排核对笔记中的记录。点论文标题可阅读全文、查询原文证据。</p>
      <div className="lw-scroll">
        <table>
          <thead>
            <tr>
              <th>对照维度</th>
              {rows.map((r) => (
                <th key={r.id}>
                  <button className="lw-link" onClick={() => act('read', { id: r.id })}>
                    {r.title}
                  </button>
                  <small>{r.structured ? 'First Impression' : '历史导读'}</small>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {dimensions.map(([k, n]) => (
              <tr key={k}>
                <th>{n}</th>
                {rows.map((r) => (
                  <td key={r.id}>{r.axes[k] || r[k] || '笔记未单列'}</td>
                ))}
              </tr>
            ))}
            {structured && rows.some((r) => !r.structured) && (
              <tr>
                <th>旧版笔记摘录</th>
                {rows.map((r) => (
                  <td key={r.id}>{r.structured ? '—' : r.summary}</td>
                ))}
              </tr>
            )}
            <tr>
              <th>笔记出处</th>
              {rows.map((r) => (
                <td key={r.id}>
                  <code>{r.source}</code>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      <button
        className="lw-primary"
        onClick={() =>
          act('draft', {
            title:
              '比较笔记 · ' +
              rows
                .map((r) => r.shortTitle || r.title)
                .join(' / ')
                .slice(0, 110),
            body: rows
              .map(
                (r) =>
                  '## ' +
                  r.title +
                  '\n\n' +
                  (r.axes['Research Delta'] || r.summary || '待补充') +
                  '\n\n笔记来源：' +
                  r.source,
              )
              .join('\n\n'),
          })
        }
      >
        整理为比较笔记
      </button>
    </>
  )
}
function Review({ state, act, busy, savedNote }) {
  const draft = state.draft
  const [title, setTitle] = useState(draft?.title || ''),
    [body, setBody] = useState(draft?.body || '')
  const dirty = draft && (title !== draft.title || body !== draft.body)
  if (!draft)
    return (
      <>
        <h1>笔记审阅</h1>
        <p>
          {state.saved
            ? '已保存「' + state.saved.title + '」 · ' + state.saved.noteId + ' · r' + state.saved.revision
            : '还没有待审阅的草稿。'}
        </p>
        {state.saved?.viewError && (
          <p role="alert">笔记已保存，Markdown 阅读副本生成失败。{state.saved.viewError}</p>
        )}
        {savedNote && (
          <>
            <button onClick={() => act('revise')}>修订这份笔记</button>
            <Markdown outline text={savedNote.body} />
          </>
        )}
      </>
    )
  return (
    <>
      <h1>{draft.base ? '审阅笔记修订' : '审阅新增笔记'}</h1>
      <p className="lw-sub">
        {draft.base
          ? '基于 Library 笔记 r' + draft.base.revision + '，确认后生成新版本。'
          : '以下为拟新增的研究笔记。确认后保存到 Library 笔记库。'}
      </p>
      <label className="lw-label">
        标题
        <input value={title} maxLength={180} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="lw-label">
        正文
        <textarea
          aria-label="正文"
          value={body}
          maxLength={40000}
          rows={12}
          onChange={(e) => setBody(e.target.value)}
        />
      </label>
      <details>
        <summary>{draft.base ? '查看逐行差异及来源' : '查看新增内容及来源'}</summary>
        {draft.base ? (
          <div className="lw-diff">
            {diffLines(draft.base.title + '\n' + draft.base.body, title + '\n' + body).map((part, i) => (
              <pre key={i} className={part.added ? 'added' : part.removed ? 'removed' : ''}>
                {part.value
                  .trimEnd()
                  .split('\n')
                  .map((line) => (part.added ? '+ ' : part.removed ? '− ' : '  ') + line)
                  .join('\n')}
              </pre>
            ))}
          </div>
        ) : (
          <Markdown outline text={body} />
        )}
        {draft.sources.map((s) => (
          <div className="lw-file" key={s}>
            {s}
          </div>
        ))}
      </details>
      {draft.base && (
        <button disabled={busy} onClick={() => act('revise', { draftId: draft.id, title, body })}>
          与库中最新版本重新核对
        </button>
      )}
      {dirty ? (
        <button
          className="lw-primary"
          disabled={busy || !title.trim() || !body.trim()}
          onClick={() => act('edit-draft', { title, body, draftId: draft.id })}
        >
          更新待审草稿
        </button>
      ) : (
        <button className="lw-primary" disabled={busy} onClick={() => act('save', { draftId: draft.id })}>
          确认保存到 Library
        </button>
      )}
      <button
        disabled={busy}
        onClick={() => {
          if (window.confirm('放弃这份尚未保存的草稿？')) act('discard-draft', { draftId: draft.id })
        }}
      >
        放弃草稿
      </button>
    </>
  )
}
function Workbench({ binding, ctx, insertQuestion, connect, chat, connected, modern, ordinary, onAgents, onMail, onPersonal }) {
  const [data, setData] = useState(null),
    [extra, setExtra] = useState(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  useAgentPage(data?.root || '', '工作区对话', true)
  const cache = useRef(new Map()),
    pending = useRef(false),
    alive = useRef(true),
    known = useRef({})
  const pull = useCallback(
    async (signal) => {
      const v = await request(binding, 'view', known.current, signal)
      if (!alive.current || v.unchanged) return
      if ((known.current.revision ?? -1) > v.state.revision) return
      known.current = { revision: v.state.revision, generation: v.generation }
      setData((old) =>
        old &&
        (old.state.revision > v.state.revision ||
          (old.state.revision === v.state.revision && old.generation >= v.generation))
          ? old
          : v,
      )
      for (const r of v.items) cache.current.set(r.id, r)
    },
    [binding],
  )
  useEffect(() => {
    alive.current = true
    const ac = new AbortController()
    const sync = () =>
      pull(ac.signal).catch((e) => {
        if (!ac.signal.aborted) setError(e.message)
      })
    sync()
    const timer = setInterval(sync, 2800)
    return () => {
      alive.current = false
      ac.abort()
      clearInterval(timer)
    }
  }, [pull])
  const state = data?.state
  const active =
    state?.page === 'reader'
      ? state.opened
      : state?.page === 'compare'
        ? state.selected.join(',')
        : state?.page === 'draft' && !state.draft && state.saved
          ? state.saved.noteId + '@' + state.saved.revision
          : ''
  useEffect(() => {
    setExtra(null)
    if (!active) return
    const ac = new AbortController()
    request(
      binding,
      state.page === 'reader' ? 'detail' : state.page === 'compare' ? 'matrix' : 'savedNote',
      { id: state.opened },
      ac.signal,
    )
      .then((v) => {
        if (!ac.signal.aborted) setExtra({ active, v })
      })
      .catch((e) => {
        if (!ac.signal.aborted) setError(e.message)
      })
    return () => ac.abort()
  }, [active, state?.page, data?.generation, binding])
  const act = async (action, args = {}) => {
    if (!data || pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      await request(binding, 'act', { action, ...args, expected: state.revision })
      await pull()
    } catch (e) {
      if (alive.current) setError(e.message)
      await pull().catch(() => {})
    } finally {
      pending.current = false
      if (alive.current) setBusy(false)
    }
  }
  return (
    <>
      <header className="lw-top">
        <div className="lw-brand">
          <WorkspaceSwitcher
            active="library"
            onOrdinary={ordinary}
            onLibrary={() => {}}
            onAgents={onAgents}
            onMail={onMail}
            onPersonal={onPersonal}
            compact
          />
          <strong>Library Workspace</strong>
          <button onClick={modern}>返回论文库</button>
        </div>
        <WorkspaceSettingsButton workspace="library" />
      </header>
      <WorkspaceFrame className="lw-layout">
        <nav className="lw-nav" aria-label="研究工作区">
          <button
            disabled={!data || busy}
            aria-current={state?.page === 'queue' ? 'page' : undefined}
            onClick={() => act('queue')}
          >
            待读清单
          </button>
          <button
            disabled={!data || busy}
            aria-current={state?.page === 'papers' || state?.page === 'reader' ? 'page' : undefined}
            onClick={() => act('browse')}
          >
            阅读档案
          </button>
          <button
            aria-current={state?.page === 'compare' ? 'page' : undefined}
            disabled={(state?.selected.length ?? 0) < 2}
            onClick={() => act('compare')}
          >
            论文比较 <small>{state?.selected.length || ''}</small>
          </button>
          <button
            aria-current={state?.page === 'draft' ? 'page' : undefined}
            disabled={!state?.draft && !state?.saved}
            onClick={() => act('review')}
          >
            笔记审阅
          </button>
        </nav>
        <main className="lw-main" aria-busy={busy}>
          {error && (
            <div role="alert" className="lw-error">
              {error}{' '}
              <button
                onClick={() => {
                  setError('')
                  pull().catch((e) => setError(e.message))
                }}
              >
                重试
              </button>
            </div>
          )}
          {!data ? (
            <p>正在连接 Library…</p>
          ) : state.page === 'queue' ? (
            <ReadingList binding={binding} request={request} Markdown={Markdown} />
          ) : state.page === 'papers' ? (
            <Papers data={data} act={act} busy={busy} />
          ) : state.page === 'reader' ? (
            <Reader
              key={state.opened}
              note={extra?.active === active ? extra.v : null}
              state={state}
              act={act}
            />
          ) : state.page === 'compare' ? (
            <Matrix rows={extra?.active === active ? extra.v : null} act={act} />
          ) : (
            <Review
              savedNote={extra?.active === active ? extra.v : null}
              key={state.draft?.id || 'saved'}
              state={state}
              act={act}
              busy={busy}
            />
          )}
        </main>
        <PrimaryConversation>
          {data && (
            <div className="lw-context lw-context-compact">
              <div className="lw-context-line">
                <b>当前上下文</b>
                <span
                  className="lw-context-title"
                  title={[
                    {
                      papers: '阅读档案',
                      reader: '阅读笔记',
                      compare: '论文比较',
                      draft: '笔记审阅',
                      queue: '待读清单',
                    }[state.page],
                    state.query,
                    state.selected.length > 0 ? selectedTitles(data, cache.current).join(' / ') : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                >
                  {
                    {
                      papers: '阅读档案',
                      reader: '阅读笔记',
                      compare: '论文比较',
                      draft: '笔记审阅',
                      queue: '待读清单',
                    }[state.page]
                  }
                  {state.query ? ' · ' + state.query : ''}
                  {state.selected.length > 0 ? ' · ' + selectedTitles(data, cache.current).join(' / ') : ''}
                </span>
              </div>
            </div>
          )}
          {connected && data && (state.selected.length >= 2 || state.page === 'reader') && (
            <button
              className="lw-ask"
              onClick={() => {
                const prompt =
                  state.selected.length >= 2
                    ? '请比较当前选中论文的技术路线与研究增量。用 siling_workspace 打开对照表，核对原文证据，并列出尚不可比的实验条件。'
                    : '请围绕当前阅读笔记，在 Library 中找相关工作。用 siling_workspace 将候选结果显示在主区，并解释哪些地方值得进一步核对。'
                if (!insertQuestion(prompt)) setError('输入框正忙，请稍后重试')
              }}
            >
              {state.selected.length >= 2 ? '起草比较问题' : '起草相关工作问题'}
            </button>
          )}
          <div className="lw-chat-body">
            {connected ? (
              chat
            ) : (
              <div className="lw-connect">
                <p>连接 Library 会话后，助手可以读取当前选区、查找原文并在主区展示结果。</p>
                <button
                  className="lw-primary"
                  disabled={!data || busy}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      await connect(data.root, binding)
                    } catch (e) {
                      setError(e.message)
                    } finally {
                      if (alive.current) setBusy(false)
                    }
                  }}
                >
                  连接 Library 会话
                </button>
              </div>
            )}
          </div>
        </PrimaryConversation>
      </WorkspaceFrame>
    </>
  )
}
const browserId = () => {
  let id = sessionStorage.getItem('siling.browse')
  if (!id) {
    id = 'browse-' + crypto.randomUUID()
    sessionStorage.setItem('siling.browse', id)
  }
  return id
}
const isClipPopup = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('view') === 'clip' || window.location.hash === '#library-clip'
  } catch {
    return false
  }
}
const isQuickChatPopup = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('view') === 'quick-chat'
  } catch {
    return false
  }
}
const isStandalonePopup = () => isClipPopup() || isQuickChatPopup()
const isClipSectionRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('section') === 'clip' || window.location.hash === '#section=clip'
  } catch {
    return false
  }
}
const isMeetingSectionRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('section') === 'meeting' || window.location.hash === '#section=meeting'
  } catch {
    return false
  }
}
const isPersonalWorkspaceRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('workspace') === 'personal' || window.location.hash === '#workspace=personal'
  } catch {
    return false
  }
}
const isLibraryWorkspaceRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('workspace') === 'library' || window.location.hash === '#workspace=library'
  } catch {
    return false
  }
}
const getRequestedAgentSessionKey = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    if (params.get('workspace') === 'agents' && params.get('session')) {
      return params.get('session') || ''
    }
    const rawHash = String(window.location.hash || '').replace(/^#/, '')
    if (rawHash.startsWith('workspace=agents&')) {
      const hp = new URLSearchParams(rawHash)
      return hp.get('session') || ''
    }
  } catch {
    // ignore
  }
  return ''
}
const isAgentsWorkspaceRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    const h = String(window.location.hash || '')
    return params.get('workspace') === 'agents' || h === '#workspace=agents' || h.startsWith('#workspace=agents&')
  } catch {
    return false
  }
}
const getRequestedMailThreadId = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    if (params.get('workspace') === 'mail' && params.get('thread')) {
      return params.get('thread') || ''
    }
    const rawHash = String(window.location.hash || '').replace(/^#/, '')
    if (rawHash.startsWith('workspace=mail&')) {
      const hp = new URLSearchParams(rawHash)
      return hp.get('thread') || ''
    }
  } catch {
    // ignore
  }
  return ''
}
const isMailWorkspaceRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    const h = String(window.location.hash || '')
    return params.get('workspace') === 'mail' || h === '#workspace=mail' || h.startsWith('#workspace=mail&')
  } catch {
    return false
  }
}
export const inject = ['slots', 'uiWorkspace', 'workspaces', 'layout', 'sessions', 'modelDirectories']
export function apply(ctx) {
  applySilingAccent(readSilingAccent())
  installSilingFavicon()
  const guest = browserId()
  const panel = 'library-workspace'
  const agentsPanel = 'unified-agent-workspace'
  const mailPanel = 'mail-workspace'
  const personalPanel = 'personal-workspace'
  const resumeKey = 'siling.workspace.resume'
  const lastModeKey = 'siling.workspace.lastMode'
  const modeKey = (id) => 'siling.workspace.mode.' + id
  const PAPER_SESSION_RE = /^siling-paper-([a-f0-9]{24})(?:-[a-f0-9-]{36})?$/
  const readLastMode = () => {
    try {
      return localStorage.getItem(lastModeKey)
    } catch {
      return null
    }
  }
  const saveLastMode = (mode) => {
    if (isStandalonePopup()) return
    try {
      localStorage.setItem(lastModeKey, mode)
    } catch {
      // ignore storage error
    }
  }
  const syncShellChrome = (active) => {
    if (active) document.documentElement.dataset.libraryWorkspaceActive = 'true'
    else delete document.documentElement.dataset.libraryWorkspaceActive
  }
  const syncDocumentTitle = (mode) => {
    if (typeof document === 'undefined') return
    if (isQuickChatPopup()) {
      document.title = 'Siling · 随心聊'
      return
    }
    if (isClipPopup()) {
      document.title = 'Siling · 随手剪藏'
      return
    }
    const titles = {
      agents: 'Siling · Agent 工作台',
      library: 'Siling · Library',
      personal: 'Siling · 个人管家',
      mail: 'Siling · 邮件',
      ordinary: 'Siling · 普通对话',
    }
    document.title = titles[mode] || 'Siling'
  }
  const syncWorkspaceHash = (mode) => {
    syncDocumentTitle(mode)
    if (isStandalonePopup()) return
    try {
      const url = new URL(window.location.href)
      const curHash = url.hash || ''
      if (
        mode === 'library' &&
        (curHash === '#section=clip' ||
          curHash === '#library-clip' ||
          curHash === '#section=meeting' ||
          curHash === '#library-meeting')
      )
        return
      if (url.searchParams.has('workspace')) {
        url.searchParams.delete('workspace')
      }
      const nextHash =
        mode === 'agents'
          ? '#workspace=agents'
          : mode === 'mail'
            ? '#workspace=mail'
            : mode === 'personal'
              ? '#workspace=personal'
              : mode === 'library'
                ? '#workspace=library'
                : curHash === '#workspace=agents' ||
                    curHash === '#workspace=library' ||
                    curHash === '#workspace=mail' ||
                    curHash === '#workspace=personal'
                  ? ''
                  : curHash
      url.hash = nextHash
      const nextHref = `${url.pathname}${url.search}${url.hash}`
      const curHref = `${window.location.pathname}${window.location.search}${window.location.hash}`
      if (curHref === nextHref) return
      window.history.replaceState(null, '', nextHref)
    } catch {
      // Ignore history restrictions
    }
  }
  // A blank Session can be reused by DSH's New Session command. Only restore
  // its desk on a page reload, never just because its id was seen before.
  let resume = sessionStorage.getItem(resumeKey)
  const isOrdinaryWorkspaceRequest = () => {
    const params = new URLSearchParams(window.location.search)
    return params.get('workspace') === 'ordinary' || window.location.hash === '#workspace=ordinary'
  }
  const storedLastMode = readLastMode()
  const initialMode = isOrdinaryWorkspaceRequest()
    ? 'ordinary'
    : isStandalonePopup() || isClipSectionRequest() || isMeetingSectionRequest() || isLibraryWorkspaceRequest()
      ? 'library'
      : isPersonalWorkspaceRequest()
        ? 'personal'
        : isAgentsWorkspaceRequest()
          ? 'agents'
          : isMailWorkspaceRequest()
            ? 'mail'
            : storedLastMode && storedLastMode !== 'ordinary'
              ? storedLastMode
              : 'agents'
  const wantsInitialCustom =
    initialMode === 'library' || initialMode === 'personal' || initialMode === 'agents' || initialMode === 'mail'
  syncDocumentTitle(initialMode)
  let autoRestored = !wantsInitialCustom

  // Single unified shell: Library and Personal Manager share one persistent AgentWorkspace
  // so Agent Chat open/dock/float/geometry state never resets when switching workspaces.
  let activeWorkspace = initialMode === 'personal' ? 'personal' : 'library'
  let pendingPanelWorkspace = null
  let ordinaryClickedAt = 0
  const workspaceListeners = new Set()
  const setActiveWorkspace = (next) => {
    if (activeWorkspace === next) return
    activeWorkspace = next
    for (const listener of workspaceListeners) listener(next)
  }

  const openDesk = (id, { restore = false, remember = true } = {}) => {
    resume = null
    autoRestored = true
    ordinaryClickedAt = 0
    if (!restore) {
      const paper = PAPER_SESSION_RE.exec(id || '')
      if (paper) {
        sessionStorage.setItem('siling.currentPaper', paper[1])
        sessionStorage.setItem('siling.paperChat.' + paper[1], id)
      } else sessionStorage.removeItem('siling.currentPaper')
      sessionStorage.setItem('siling.legacy', String(localStorage.getItem(modeKey(id)) === 'legacy'))
    }
    pendingPanelWorkspace = 'library'
    setActiveWorkspace('library')
    if (remember) saveLastMode('library')
    sessionStorage.setItem(resumeKey, id || guest)
    syncShellChrome(true)
    syncWorkspaceHash('library')
    ctx.layout.selectPanel(panel)
  }
  const openPersonal = (id, { remember = true } = {}) => {
    resume = null
    autoRestored = true
    ordinaryClickedAt = 0
    pendingPanelWorkspace = 'personal'
    setActiveWorkspace('personal')
    if (remember) saveLastMode('personal')
    sessionStorage.setItem(resumeKey, 'personal:' + (id || guest))
    syncShellChrome(true)
    syncWorkspaceHash('personal')
    ctx.layout.selectPanel(panel)
  }
  const openAgents = ({ remember = true, sessionKey = '' } = {}) => {
    resume = null
    autoRestored = true
    ordinaryClickedAt = 0
    pendingPanelWorkspace = null
    if (sessionKey) {
      try {
        sessionStorage.setItem('uaw.activeSession', sessionKey)
      } catch {}
      try {
        window.dispatchEvent(new CustomEvent('uaw:focus-session', { detail: { sessionKey } }))
      } catch {}
    }
    if (remember) saveLastMode('agents')
    syncShellChrome(true)
    syncWorkspaceHash('agents')
    ctx.layout.selectPanel(agentsPanel)
  }
  const getCurrentWorkspace = () => {
    const current = ctx.layout.panelInfo.getSnapshot().activePanelId
    if (current === agentsPanel) return 'agents'
    if (current === mailPanel) return 'mail'
    if (current === personalPanel) return 'personal'
    if (current === panel) return activeWorkspace === 'personal' ? 'personal' : 'library'
    return 'agents'
  }
  const openUnifiedSettings = (tab = 'general', workspace = '') => {
    openWorkspaceSettings({
      workspace: workspace || getCurrentWorkspace(),
      tab,
    })
  }

  const requestedAgentSession = getRequestedAgentSessionKey()
  if (requestedAgentSession) {
    try {
      sessionStorage.setItem('uaw.activeSession', requestedAgentSession)
    } catch {}
  }

  const requestedMailThread = getRequestedMailThreadId()
  if (requestedMailThread) {
    try {
      sessionStorage.setItem('mail.pendingThread', requestedMailThread)
    } catch {}
  }

  const openMail = ({ remember = true, threadId = '' } = {}) => {
    resume = null
    autoRestored = true
    ordinaryClickedAt = 0
    pendingPanelWorkspace = null
    const tid = String(threadId || '').trim()
    if (tid) {
      try {
        sessionStorage.setItem('mail.pendingThread', tid)
      } catch {}
      try {
        window.dispatchEvent(new CustomEvent('mail:focus-thread', { detail: { threadId: tid } }))
      } catch {}
    }
    if (remember) saveLastMode('mail')
    syncShellChrome(true)
    syncWorkspaceHash('mail')
    ctx.layout.selectPanel(mailPanel)
  }
  const ordinary = (id) => {
    resume = null
    autoRestored = true
    pendingPanelWorkspace = null
    ordinaryClickedAt = Date.now()
    sessionStorage.removeItem(resumeKey)
    sessionStorage.removeItem('siling.legacy')
    saveLastMode('ordinary')
    if (id) localStorage.setItem(modeKey(id), 'chat')
    syncShellChrome(false)
    syncWorkspaceHash('ordinary')
    ctx.layout.selectPanel(null)
  }
  let previousPanel = ctx.layout.panelInfo.getSnapshot().activePanelId
  syncShellChrome(
    previousPanel === panel ||
      previousPanel === personalPanel ||
      previousPanel === agentsPanel ||
      previousPanel === mailPanel ||
      wantsInitialCustom,
  )
  ctx.effect(() => {
    const unsubscribe = ctx.layout.panelInfo.subscribe(() => {
      const current = ctx.layout.panelInfo.getSnapshot().activePanelId
      if (current === personalPanel) {
        autoRestored = true
        pendingPanelWorkspace = 'personal'
        setActiveWorkspace('personal')
        saveLastMode('personal')
        syncShellChrome(true)
        syncWorkspaceHash('personal')
        previousPanel = panel
        ctx.layout.selectPanel(panel)
        return
      }
      const isCustom = current === panel || current === agentsPanel || current === mailPanel
      syncShellChrome(isCustom)
      if ((previousPanel === panel || previousPanel === agentsPanel || previousPanel === mailPanel) && !isCustom) {
        resume = null
        pendingPanelWorkspace = null
        sessionStorage.removeItem(resumeKey)
        if (current === null) {
          saveLastMode('ordinary')
          syncWorkspaceHash('ordinary')
        }
      } else if (current === panel) {
        autoRestored = true
        if (pendingPanelWorkspace) {
          setActiveWorkspace(pendingPanelWorkspace)
          pendingPanelWorkspace = null
        } else if (previousPanel !== panel) {
          // Opened directly from DSH sidebar "Library 工作台"
          setActiveWorkspace('library')
        }
        saveLastMode(activeWorkspace)
        syncWorkspaceHash(activeWorkspace)
      } else if (current === agentsPanel) {
        autoRestored = true
        saveLastMode('agents')
        syncWorkspaceHash('agents')
      } else if (current === mailPanel) {
        autoRestored = true
        saveLastMode('mail')
        syncWorkspaceHash('mail')
      }
      previousPanel = current
    })
    const onHashChange = () => {
      const current = ctx.layout.panelInfo.getSnapshot().activePanelId
      const reqAgentSession = getRequestedAgentSessionKey()
      const reqMailThread = getRequestedMailThreadId()
      if (isAgentsWorkspaceRequest() && (current !== agentsPanel || reqAgentSession)) {
        openAgents({ sessionKey: reqAgentSession })
      } else if (isMailWorkspaceRequest() && (current !== mailPanel || reqMailThread)) {
        openMail({ threadId: reqMailThread })
      } else if (isPersonalWorkspaceRequest() && (current !== panel || activeWorkspace !== 'personal')) {
        openPersonal(null)
      } else if (isClipSectionRequest()) {
        sessionStorage.setItem('siling.pendingSection', 'clip')
        if (current !== panel || activeWorkspace !== 'library') {
          openDesk(null, { restore: true })
        }
      } else if (isMeetingSectionRequest()) {
        sessionStorage.setItem('siling.pendingSection', 'meeting')
        if (current !== panel || activeWorkspace !== 'library') {
          openDesk(null, { restore: true })
        }
      } else if (isLibraryWorkspaceRequest() && (current !== panel || activeWorkspace !== 'library')) {
        openDesk(null, { restore: true })
      }
    }
    window.addEventListener('hashchange', onHashChange)
    const prefetchTimer = isStandalonePopup()
      ? null
      : setTimeout(() => {
          void prefetchUawBootstrap().catch(() => {})
          void prefetchMailBootstrap().catch(() => {})
        }, 80)
    return () => {
      if (prefetchTimer) clearTimeout(prefetchTimer)
      window.removeEventListener('hashchange', onHashChange)
      unsubscribe()
      syncShellChrome(false)
    }
  })
  // Auto-open Quick Clip floating panel (?view=clip), clip/meeting tab (#section=clip|meeting),
  // workspace deep links (?/#workspace=library|personal|agents|mail), or restore the user's last opened workspace.
  if (wantsInitialCustom) {
    if (isClipSectionRequest()) {
      sessionStorage.setItem('siling.pendingSection', 'clip')
    } else if (isMeetingSectionRequest()) {
      sessionStorage.setItem('siling.pendingSection', 'meeting')
    }
    const targetPanel = initialMode === 'agents' ? agentsPanel : initialMode === 'mail' ? mailPanel : panel
    const initialTargetWorkspace = initialMode === 'personal' ? 'personal' : 'library'
    const tryAutoOpen = () => {
      if (autoRestored) return true
      try {
        if (targetPanel === panel) {
          pendingPanelWorkspace = initialTargetWorkspace
          setActiveWorkspace(initialTargetWorkspace)
        }
        syncShellChrome(true)
        syncWorkspaceHash(initialMode)
        ctx.layout.selectPanel(targetPanel)
        autoRestored = true
        return true
      } catch {
        return false
      }
    }
    queueMicrotask(() => {
      if (!tryAutoOpen()) {
        const off = ctx.slots.subscribe('main', () => {
          if (tryAutoOpen()) off()
        })
        ctx.effect(() => off)
      }
    })
  }
  // Persistent top-bar three-way switcher inside ordinary DSH conversations (both blank hero and active chats).
  ctx.slots.inject('conversation.header.leading', () =>
    ctx.slots.register(
      { name: 'conversation.header.leading' },
      function OrdinaryWorkspaceSwitcher({ useSessions }) {
        const sessionId = useSessions(
          (s) => Object.values(s.byId).find((row) => row.retainedBy?.mainView > 0)?.id,
        )
        return (
          <WorkspaceSwitcher
            active="ordinary"
            onOrdinary={() => {}}
            onLibrary={() => openDesk(sessionId, { restore: true })}
            onAgents={() => openAgents()}
            onMail={() => openMail()}
            onPersonal={() => openPersonal(sessionId)}
            compact
          />
        )
      },
    ),
  )
  // Expose Library, Unified Agent, Mail, and Personal Manager inside DSH's native sidebar panel list.
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: panel,
        order: -10,
        label: 'Library 工作台',
      },
      function LibrarySidebarPanelIcon({ size = 16 }) {
        return <WorkspaceIcon kind="library" size={size} />
      },
    ),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: agentsPanel,
        order: -9,
        label: 'Agent 工作台',
      },
      function AgentsSidebarPanelIcon({ size = 16 }) {
        return <WorkspaceIcon kind="agents" size={size} />
      },
    ),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: mailPanel,
        order: -8,
        label: '邮件工作台',
      },
      function MailSidebarPanelIcon({ size = 16 }) {
        return <WorkspaceIcon kind="mail" size={size} />
      },
    ),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: personalPanel,
        order: -7,
        label: '个人管理',
      },
      function PersonalSidebarPanelIcon({ size = 16 }) {
        return <WorkspaceIcon kind="personal" size={size} />
      },
    ),
  )
  // Leave the built-in main.conversation completely owned by DSH. Its home
  // frame supplies the mode chooser alongside the native composer and picker.
  ctx.slots.inject('conversation.hero.frame', () =>
    ctx.slots.register(
      {
        name: 'conversation.hero.frame',
        id: 'library-mode',
        children: { 'siling.mode-entry': { kind: 'single', scope: 'session-maybe' } },
      },
      ({ hero, children, renderSlot }) => (
        <>
          {renderSlot('siling.mode-entry', { hero })}
          {children}
        </>
      ),
    ),
  )
  ctx.slots.inject('siling.mode-entry', () =>
    ctx.slots.register(
      { name: 'siling.mode-entry' },
      function ModeEntry({ hero, sessionId, useSessions, usePanelInfo }) {
        const active = usePanelInfo((s) => s.activePanelId)
        const blank = useSessions((s) => (sessionId ? s.byId[sessionId]?.blank : undefined))
        const seenClipFocus = useRef(null)
        const seenMeetingFocus = useRef(null)
        useEffect(() => {
          if (active !== null) return
          let alive = true
          const checkClipFocus = () => {
            fetch('api/siling.clip', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ session: guest, op: 'view' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!alive || !res || typeof res.focusSeq !== 'number') return
                if (seenClipFocus.current !== null && res.focusSeq > seenClipFocus.current) {
                  sessionStorage.setItem('siling.pendingSection', 'clip')
                  openDesk(sessionId, { restore: true })
                }
                seenClipFocus.current = res.focusSeq
              })
              .catch(() => {})
            fetch('api/siling.meeting', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ session: guest, op: 'recordStatus' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!alive || !res || typeof res.focusSeq !== 'number') return
                if (seenMeetingFocus.current !== null && res.focusSeq > seenMeetingFocus.current) {
                  sessionStorage.setItem('siling.pendingSection', 'meeting')
                  openDesk(sessionId, { restore: true })
                }
                seenMeetingFocus.current = res.focusSeq
              })
              .catch(() => {})
          }
          checkClipFocus()
          window.addEventListener('focus', checkClipFocus)
          return () => {
            alive = false
            window.removeEventListener('focus', checkClipFocus)
          }
        }, [active, sessionId])
        useEffect(() => {
          if (active !== null) return
          if (ordinaryClickedAt && Date.now() - ordinaryClickedAt < 1500) {
            if (sessionId) localStorage.setItem(modeKey(sessionId), 'chat')
            return
          }
          if (isStandalonePopup() || isClipSectionRequest() || isMeetingSectionRequest()) {
            if (isClipSectionRequest()) sessionStorage.setItem('siling.pendingSection', 'clip')
            else if (isMeetingSectionRequest()) sessionStorage.setItem('siling.pendingSection', 'meeting')
            openDesk(sessionId, { restore: true })
            return
          }
          if (!autoRestored) {
            if (initialMode === 'agents') openAgents()
            else if (initialMode === 'mail') openMail()
            else if (initialMode === 'personal') openPersonal(sessionId)
            else openDesk(sessionId, { restore: true })
            return
          }
          if (sessionId && !ctx.sessions.retainInfo(sessionId).getSnapshot().retainedBy.mainView) return
          if (resume === 'personal:' + (sessionId || guest)) {
            openPersonal(sessionId)
            return
          }
          if (resume === (sessionId || guest)) {
            openDesk(sessionId, { restore: true })
            return
          }
          if (!sessionId || blank !== false) return
          const saved = localStorage.getItem(modeKey(sessionId))
          if (saved === 'personal' || (!saved && /^siling-personal-(?:general-)?[a-f0-9-]{36}$/.test(sessionId))) {
            openPersonal(sessionId)
            return
          }
          if (
            saved === 'legacy' ||
            saved === 'library' ||
            (!saved &&
              (PAPER_SESSION_RE.test(sessionId) ||
                /^siling-(journal|notes|news|clip|meeting|survey)-[a-f0-9-]{36}$/.test(sessionId) ||
                libraryChatKind(sessionId)))
          )
            openDesk(sessionId)
        }, [active, sessionId, blank])
        return null
      },
    ),
  )
  // Standalone Quick Chat popup (`?view=quick-chat`): mount directly in `shell.overlay`
  // so it renders full-bleed immediately in fresh macOS WKWebViews even before any DSH
  // workspace is selected, immune to DSH boot session/panel resets and topbar padding.
  if (isQuickChatPopup()) {
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register(
        {
          name: 'shell.overlay',
          id: 'siling-quick-chat-standalone',
          order: 200,
        },
        function QuickChatStandaloneOverlay() {
          useEffect(() => {
            syncShellChrome(true)
            return () => syncShellChrome(false)
          }, [])
          return (
            <div className="lw-root qchat-popup-root" data-library-workspace data-quick-chat-popup="true">
              <QuickChatView />
            </div>
          )
        },
      ),
    )
  }
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: panel,
        children: {
          'siling.legacy-page': { kind: 'single', scope: 'session-maybe' },
          'siling.agent-chat': { kind: 'single', scope: 'session' },
        },
      },
      function LibraryPanel(props) {
        const sessionId = props.useSessions(
          (s) => Object.values(s.byId).find((row) => row.retainedBy?.mainView > 0)?.id,
        )
        const [legacy, setLegacy] = useState(() => sessionStorage.getItem('siling.legacy') === 'true')
        const [wsKind, setWsKind] = useState(() => activeWorkspace)
        useEffect(() => {
          setWsKind(activeWorkspace)
          workspaceListeners.add(setWsKind)
          return () => workspaceListeners.delete(setWsKind)
        }, [])
        useEffect(() => {
          sessionStorage.setItem(resumeKey, (wsKind === 'personal' ? 'personal:' : '') + (sessionId || guest))
        }, [sessionId, wsKind])
        const returnToLibrary = () => {
          sessionStorage.setItem('siling.legacy', 'false')
          if (sessionId && ctx.sessions.list.getSnapshot().byId[sessionId]?.blank === false)
            localStorage.setItem(modeKey(sessionId), 'library')
          setLegacy(false)
        }
        if (isQuickChatPopup()) {
          return null
        }
        if (isClipPopup()) {
          return (
            <PromptInspectorProvider>
              <div className="lw-root qc-popup-root" data-library-workspace data-clip-popup="true">
                <ClipView
                  binding={guest}
                  ctx={ctx}
                  SessionProvider={props.SessionProvider}
                  renderSlot={props.renderSlot}
                  compact
                />
              </div>
            </PromptInspectorProvider>
          )
        }
        return (
          <PromptInspectorProvider>
            <AgentWorkspace
              legacy={wsKind === 'library' && legacy}
              workspaceKind={wsKind}
              ctx={ctx}
              useSessions={props.useSessions}
              useWorkspaces={props.useWorkspaces}
              SessionProvider={props.SessionProvider}
              renderSlot={props.renderSlot}
              historyChat={wsKind === 'library' && libraryChatKind(sessionId) ? sessionId : ''}
              onOpenInAgentBase={(sessionKey) => openAgents({ sessionKey })}
              onOpenSettings={() => openUnifiedSettings('runtimes', wsKind === 'personal' ? 'personal' : 'library')}
            >
              {wsKind === 'personal' ? (
                <PersonalDesk
                  binding={guest}
                  ctx={ctx}
                  ordinary={() => ordinary(sessionId)}
                  onLibrary={() => openDesk(sessionId, { restore: true })}
                  onAgents={() => openAgents()}
                  onMail={() => openMail()}
                  SessionProvider={props.SessionProvider}
                  renderSlot={props.renderSlot}
                />
              ) : legacy ? (
                props.renderSlot('siling.legacy-page', { modern: returnToLibrary })
              ) : (
                <ResearchDesk
                  key={sessionId || guest}
                  workspaceSession={sessionId || guest}
                  binding={guest}
                  ctx={ctx}
                  ordinary={() => ordinary(sessionId)}
                  onAgents={() => openAgents()}
                  onMail={() => openMail()}
                  onPersonal={() => openPersonal(sessionId)}
                  SessionProvider={props.SessionProvider}
                  renderSlot={props.renderSlot}
                />
              )}
            </AgentWorkspace>
          </PromptInspectorProvider>
        )
      },
    ),
  )
  // Independent Unified Agent Workspace panel (completely isolated from Library floating chat).
  // Register the `main` panel key so `ctx.layout.selectPanel(agentsPanel)` stays authoritative,
  // while keeping `<UnifiedAgentWorkspace>` persistently mounted in `shell.overlay` (hidden via
  // CSS `display: none` once first mounted) so switching between Library and Agent 工作台 is
  // instantaneous (<16ms) with zero reload spinner or lost session/SSE state.
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: agentsPanel,
      },
      function UnifiedAgentsPanelPlaceholder() {
        return null
      },
    ),
  )
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'unified-agent-workspace-keepalive',
        order: -100,
      },
      function UnifiedAgentsKeepAliveHost(props) {
        const activePanelId = props.usePanelInfo((s) => s.activePanelId)
        const sessionId = props.useSessions(
          (s) => Object.values(s.byId).find((row) => row.retainedBy?.mainView > 0)?.id,
        )
        const isActive = activePanelId === agentsPanel
        const [everMounted, setEverMounted] = useState(isActive)
        const seenAgentsFocusRef = useRef(null)
        useEffect(() => {
          if (isActive && !everMounted) setEverMounted(true)
        }, [isActive, everMounted])
        useEffect(() => {
          if (isStandalonePopup()) return undefined
          let alive = true
          const checkAgentsFocus = () => {
            fetch('api/uaw.rpc', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ op: 'ui.focusStatus' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!alive || !res || typeof res.focusSeq !== 'number') return
                const prev = seenAgentsFocusRef.current
                const isFreshBootTrigger =
                  prev === null &&
                  res.focusSeq > 0 &&
                  typeof res.focusAt === 'number' &&
                  Date.now() - res.focusAt < 15_000
                if ((prev !== null && res.focusSeq > prev) || isFreshBootTrigger) {
                  openAgents({ sessionKey: res.sessionKey || '' })
                }
                seenAgentsFocusRef.current = res.focusSeq
              })
              .catch(() => {})
          }
          const onVisibility = () => {
            if (document.visibilityState === 'visible') checkAgentsFocus()
          }
          checkAgentsFocus()
          window.addEventListener('focus', checkAgentsFocus)
          document.addEventListener('visibilitychange', onVisibility)
          return () => {
            alive = false
            window.removeEventListener('focus', checkAgentsFocus)
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }, [])
        if (!everMounted) return null
        return (
          <div
            className="uaw-keepalive-layer"
            data-uaw-keepalive
            data-uaw-active={isActive ? 'true' : 'false'}
            aria-hidden={!isActive || undefined}
            style={{
              position: 'absolute',
              inset: 0,
              display: isActive ? 'flex' : 'none',
              flexDirection: 'column',
              background: 'var(--dsw-alias-bg-base)',
              zIndex: 1,
              pointerEvents: isActive ? 'auto' : 'none',
            }}
          >
            <UnifiedAgentWorkspace
              ctx={ctx}
              isActive={isActive}
              onOrdinary={() => ordinary(sessionId)}
              onLibrary={() => openDesk(sessionId, { restore: true })}
              onMail={() => openMail()}
              onPersonal={() => openPersonal(sessionId)}
            />
          </div>
        )
      },
    ),
  )
  // Independent Top-Level Mail Workspace panel (keep-alive mounted in `shell.overlay` for instant switching).
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: mailPanel,
      },
      function MailPanelPlaceholder() {
        return null
      },
    ),
  )
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'mail-workspace-keepalive',
        order: -99,
      },
      function MailKeepAliveHost(props) {
        const activePanelId = props.usePanelInfo((s) => s.activePanelId)
        const sessionId = props.useSessions(
          (s) => Object.values(s.byId).find((row) => row.retainedBy?.mainView > 0)?.id,
        )
        const isActive = activePanelId === mailPanel
        const [everMounted, setEverMounted] = useState(isActive)
        const seenMailFocusRef = useRef(null)
        useEffect(() => {
          if (isActive && !everMounted) setEverMounted(true)
        }, [isActive, everMounted])
        // Listen for desktop floating-dock "open mail" focus triggers without eagerly booting MailHub on cold start
        useEffect(() => {
          if (isStandalonePopup()) return undefined
          let alive = true
          const onFocusWorkspace = (e) => {
            openMail({ threadId: e?.detail?.threadId || '' })
          }
          const checkMailFocus = () => {
            fetch('api/mail.rpc', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ op: 'badge' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!alive || !res || typeof res.focusSeq !== 'number') return
                const prev = seenMailFocusRef.current
                const isFreshBootTrigger =
                  prev === null &&
                  res.focusSeq > 0 &&
                  typeof res.focusAt === 'number' &&
                  Date.now() - res.focusAt < 15_000
                if ((prev !== null && res.focusSeq > prev) || isFreshBootTrigger) {
                  openMail({ threadId: res.focusThreadId || '' })
                }
                seenMailFocusRef.current = res.focusSeq
              })
              .catch(() => {})
          }
          const onVisibility = () => {
            if (document.visibilityState === 'visible') checkMailFocus()
          }
          window.addEventListener('mail:focus-workspace', onFocusWorkspace)
          window.addEventListener('focus', checkMailFocus)
          document.addEventListener('visibilitychange', onVisibility)
          return () => {
            alive = false
            window.removeEventListener('mail:focus-workspace', onFocusWorkspace)
            window.removeEventListener('focus', checkMailFocus)
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }, [])
        if (!everMounted) return null
        return (
          <div
            className="mail-keepalive-layer"
            data-mail-keepalive
            data-mail-active={isActive ? 'true' : 'false'}
            aria-hidden={!isActive || undefined}
            style={{
              position: 'absolute',
              inset: 0,
              display: isActive ? 'flex' : 'none',
              flexDirection: 'column',
              background: 'var(--dsw-alias-bg-base)',
              zIndex: 1,
              pointerEvents: isActive ? 'auto' : 'none',
            }}
          >
            <MailWorkspace
              ctx={ctx}
              isActive={isActive}
              onOrdinary={() => ordinary(sessionId)}
              onLibrary={() => openDesk(sessionId, { restore: true })}
              onAgents={() => openAgents()}
              onPersonal={() => openPersonal(sessionId)}
              onOpenInAgentBase={(sessionKey) => openAgents({ sessionKey })}
              onOpenSettings={() => openUnifiedSettings('runtimes', 'mail')}
            />
          </div>
        )
      },
    ),
  )
  // Single Global Unified Settings Center mounted once in `shell.overlay` so EVERY workspace
  // opens the exact same modal right over the active workspace without jumping tabs.
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'unified-settings-host',
        order: 500,
      },
      function GlobalUnifiedSettingsSlot(props) {
        return (
          <UnifiedSettingsHost
            ctx={ctx}
            guest={guest}
            renderFactorySlot={props.renderFactorySlot}
            getCurrentWorkspace={getCurrentWorkspace}
            onOpenAgents={(opts) => openAgents(opts)}
          />
        )
      },
    ),
  )
  for (const name of ['siling.agent-chat', 'siling.legacy-chat']) {
    ctx.slots.inject(name, () =>
      ctx.slots.register({ name }, (props) =>
        props.renderFactorySlot('conversation.content', {
          variant: 'embedded',
          phase: 'active',
          hero: false,
          onWorkspaceSelected: (id, adopt) => ctx.uiWorkspace.openWorkspace(id, adopt),
        }),
      ),
    )
  }
  ctx.slots.inject('siling.legacy-page', () =>
    ctx.slots.register(
      {
        name: 'siling.legacy-page',
        children: { 'siling.legacy-chat': { kind: 'single', scope: 'session' } },
      },
      function LegacyPanel(props) {
        const { sessionId, useSessions, useWorkspaces } = props
        const cwd = useSessions((s) => (sessionId ? s.byId[sessionId]?.cwd : null))
        const workspaces = useWorkspaces((s) => s)
        const [root, setRoot] = useState('')
        useEffect(() => {
          const ac = new AbortController()
          request(guest, 'view', {}, ac.signal)
            .then((v) => setRoot(v.root))
            .catch(() => {})
          return () => ac.abort()
        }, [])
        const current = workspaces.items.find((w) => sessionId && w.sessionIds.includes(sessionId))
        const connected = !!sessionId && !!root && (current?.path ?? cwd) === root
        const connect = async (path) => {
          const w = workspaces.items.find((w) => w.path === path) ?? (await ctx.workspaces.create({ path }))
          const target = await ctx.uiWorkspace.connectWorkspace(w.workspaceId)
          await request(guest, 'attach', { target })
          ctx.uiWorkspace.openSession(target)
          openDesk(target, { restore: true })
        }
        const chat = connected ? props.renderSlot('siling.legacy-chat', {}) : null
        const insertQuestion = (text) =>
          props.inputActions?.insertText(text, props.inputActions.captureInsertion()) ?? false
        const blank = useSessions((s) => (sessionId ? s.byId[sessionId]?.blank : undefined))
        useEffect(() => {
          if (connected && blank === false) localStorage.setItem(modeKey(sessionId), 'legacy')
        }, [connected, blank, sessionId])
        return (
          <Workbench
            ctx={ctx}
            ordinary={() => ordinary(sessionId)}
            onAgents={() => openAgents()}
            onMail={() => openMail()}
            onPersonal={() => openPersonal(sessionId)}
            modern={props.modern}
            key={connected ? sessionId : guest}
            binding={connected ? sessionId : guest}
            {...{ insertQuestion, connect, chat, connected }}
          />
        )
      },
    ),
  )
}
