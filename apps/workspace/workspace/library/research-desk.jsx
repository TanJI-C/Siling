import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react'
import { diffLines } from 'diff'
import { ClipView, clipApi } from '../capture/clip-view.jsx'
import { JournalView, NOTES_SPACE, PaperJournalLinks } from '../notes/journal-view.jsx'
import { scratchpadApi } from '../notes/scratchpad-api.mjs'
import { createLazyChunkComponent } from '../shared/lazy-chunk.mjs'

const ScratchpadView = createLazyChunkComponent('editors', 'ScratchpadView', { label: '随手记编辑器' })
const PdfReader = createLazyChunkComponent('pdf', 'PdfReader', { label: 'PDF 阅读器' })
const PdfBindDialog = createLazyChunkComponent('pdf', 'PdfBindDialog', { label: 'PDF 绑定对话框' })
import { MeetingView, meetingApi } from '../capture/meeting-view.jsx'
import { NewsView } from './news-view.jsx'
import { PromptsView } from './prompts-view.jsx'
import { SurveyView } from './survey-view.jsx'
import { PromptInspectBanner, PromptPin, usePromptInspector } from './prompt-inspector.jsx'
import { Markdown } from '../shared/markdown.jsx'
import { AgentConversation, PrimaryConversation, useAgentPage } from '../shell/agent-workspace.jsx'
import { CatalogIcon, Library, useCatalogSearch } from './catalog-view.jsx'
import { stages } from './catalog-query.mjs'
import { WorkspaceFrame, DocumentDialog, WorkspaceSwitcher, WorkspaceToolbarActions } from '../shell/workbench.jsx'
import { parseCitationHref } from './pdf-match.mjs'
import { subscribeWorkspaceUpdates } from '../agents/uaw-api.mjs'
const tabs = ['PDF', '速览', '原文', '笔记', '洞察', '相关工作', '比较', '讨论', '历史']
const PAPER_EXCERPT_LIMIT = 4000
const PAPER_EXCERPT_MAX = 24
const PAPER_EXCERPT_TOTAL = 16000
let paperContextSeq = 0
function readStoredJson(key, fallback) {
  try {
    const raw = sessionStorage.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}
function validatePaperExcerpts(items) {
  if (!Array.isArray(items)) throw Error('引用格式无效')
  if (items.length > PAPER_EXCERPT_MAX) throw Error(`已达到 ${PAPER_EXCERPT_MAX} 段引用，请先移除部分引用`)
  let total = 0
  for (const item of items) {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) throw Error('引用缺少文字')
    if (item.text.length > PAPER_EXCERPT_LIMIT) throw Error(`每段引用最多 ${PAPER_EXCERPT_LIMIT} 字，请缩短选区`)
    total += item.text.length
  }
  if (total > PAPER_EXCERPT_TOTAL) throw Error(`引用总长最多 ${PAPER_EXCERPT_TOTAL} 字，请先移除部分引用`)
}
const pendingSessions = new Map()
async function retainPaper(ctx, id, root, call) {
  if (!pendingSessions.has(id))
    pendingSessions.set(
      id,
      (async () => {
        if (!(await call('sessionExists')).exists) {
          const created = await ctx.sessions.create({ sessionId: id, cwd: root })
          if (created !== id && !(await call('sessionExists')).exists) throw Error('论文会话未能关联，请重试')
        }
        // A fresh Web connection can still be applying the native session catalog.
        // Only the Host decides existence. A missing client row must never mint another conversation.
        for (let attempt = 0; attempt < 8; attempt++) {
          await ctx.sessions.refresh()
          if (ctx.sessions.list.getSnapshot().byId[id]) return
          await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)))
        }
        throw Error('DSH 尚未同步论文会话目录，请重新连接')
      })().finally(() => pendingSessions.delete(id)),
    )
  await pendingSessions.get(id)
  const hold = ctx.sessions.retain(id, { source: 'libraryPaper', facets: { conversation: true } })
  try {
    await hold.ready
    return hold
  } catch (e) {
    hold.release()
    throw e
  }
}
async function api(session, op, payload = {}, signal) {
  const res = await fetch('api/siling.research', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...payload }),
    signal,
  })
  const data = await res.json()
  if (!res.ok) throw Error(data.error || '工作台不可用')
  return data
}
function Diff({ before, after }) {
  return (
    <div className="lw-diff">
      {diffLines(before || '', after || '').map((v, i) => (
        <pre key={i} className={v.added ? 'added' : v.removed ? 'removed' : ''}>
          {v.added ? '＋ ' : v.removed ? '－ ' : '  '}
          {v.value}
        </pre>
      ))}
    </div>
  )
}
function AssetLink({ url, children }) {
  return (
    url && (
      <a href={url} target="_blank" rel="noreferrer">
        {children} ↗
      </a>
    )
  )
}
function useLoad(fn, deps) {
  const [value, setValue] = useState({})
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let alive = true
    setValue({})
    Promise.resolve()
      .then(fn)
      .then((data) => alive && setValue({ data }))
      .catch((e) => alive && setValue({ error: e.message }))
    return () => {
      alive = false
    }
  }, [...deps, retry])
  return { ...value, reload: () => setRetry((v) => v + 1) }
}
function Load({ value }) {
  return value.error ? (
    <p className="lw-error" role="alert">
      {value.error} <button onClick={value.reload}>重试</button>
    </p>
  ) : !value.data ? (
    <p className="lw-loading" role="status">正在读取…</p>
  ) : null
}
function SplitNote({ call, d, asset }) {
  const draft = d.state.draft?.body
  const note = useLoad(
    () => (draft || !d.latest ? Promise.resolve({ body: draft }) : call('note', { version: d.latest })),
    [call, draft, d.latest, d.latestRevision],
  )
  return note.data ? <Markdown outline text={note.data.body || '尚无阅读笔记'}
    asset={asset + (d.latest ? '&version=' + encodeURIComponent(d.latest) : '')} /> : <Load value={note} />
}
function Source({ call, d, asset, where, setWhere, run, withNote, openPdf }) {
  const [term, setTerm] = useState(''),
    [query, setQuery] = useState(''),
    [offset, setOffset] = useState(0)
  const res = useLoad(() => call('source', { section: where, query, offset }), [call, where, query, offset])
  return (
    <>
      <div className="rd-tools">
        <AssetLink url={d.src.url}>出版来源</AssetLink>
        {d.src.pdf && (
          <button type="button" onClick={() => openPdf?.(where)}>
            在 PDF 视图打开第 {where} 页
          </button>
        )}
      </div>
      <form
        className="lw-search"
        onSubmit={(e) => {
          e.preventDefault()
          setQuery(term.trim())
        }}
      >
        <input
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          placeholder="在原文中查找术语"
          aria-label="检索原文"
        />
        <button>定位</button>
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery('')
              setTerm('')
            }}
          >
            清除
          </button>
        )}
      </form>
      <Load value={res} />
      {res.data?.evidence?.items
        ?.filter((i) => i.chunk_id)
        .map((i) => (
          <blockquote key={i.chunk_id}>
            <small>
              {i.paper_id} · {i.chunk_id}
              {i.page_start ? ' · p.' + i.page_start : ''}
            </small>
            <p>{i.text}</p>
          </blockquote>
        ))}
      <div className={withNote ? 'rd-split' : ''}>
        <section>
          {res.data && (
            <>
              <div className="rd-tools">
                <label>
                  跳转{' '}
                  <input
                    aria-label="原文段号或页码"
                    type="number"
                    min="1"
                    max={res.data.total}
                    value={where}
                    onChange={(e) => {
                      const n = Number(e.target.value)
                      if (n >= 1 && n <= res.data.total) {
                        setQuery('')
                        setWhere(n)
                        setOffset(0)
                      }
                    }}
                  />
                </label>
                <button
                  disabled={where <= 1}
                  onClick={() => {
                    setQuery('')
                    setWhere(where - 1)
                    setOffset(0)
                  }}
                >
                  上一段
                </button>
                <span>
                  {where} / {res.data.total} {res.data.kind === 'pdf' ? '页' : '段'}
                </span>
                <button
                  disabled={where >= res.data.total}
                  onClick={() => {
                    setQuery('')
                    setWhere(where + 1)
                    setOffset(0)
                  }}
                >
                  下一段
                </button>
              </div>
              <small className="rd-path">{res.data.source}</small>
              {res.data.items.map((x) => (
                <section key={x.at}>
                  <h3>{x.locator}</h3>
                  {(offset > 0 || x.length > 14000) && (
                    <div className="rd-tools">
                      <button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 14000))}>
                        前一部分
                      </button>
                      <button disabled={offset + 14000 >= x.length} onClick={() => setOffset(offset + 14000)}>
                        后一部分
                      </button>
                    </div>
                  )}
                  {res.data.kind === 'markdown' ? (
                    <Markdown text={x.text} asset={asset} />
                  ) : (
                    <pre className="rd-original">{x.text}</pre>
                  )}
                </section>
              ))}
              {!res.data.items.length && <p>{query ? '未找到原文匹配。' : res.data.status}</p>}
            </>
          )}
        </section>
        {withNote && (
          <section>
            <h3>研究笔记</h3>
            <SplitNote {...{ call, d, asset }} />
          </section>
        )}
      </div>
      {d.state.analysis && (
        <section>
          <h2>{d.actions[d.state.analysis.kind]}</h2>
          <Markdown text={d.state.analysis.body} />
          {d.state.analysis.section > 0 && (
            <button onClick={() => setWhere(d.state.analysis.section)}>定位原文</button>
          )}
        </section>
      )}
    </>
  )
}
function ActionButton({
  active,
  busyAny,
  disabled,
  canceling,
  label,
  stopLabel = '停止',
  className = '',
  onRun,
  onCancel,
}) {
  if (active) {
    return (
      <button
        type="button"
        className={(className ? className + ' ' : '') + 'lw-stop-btn'}
        disabled={canceling}
        onClick={onCancel}
      >
        {canceling ? '停止中…' : stopLabel}
      </button>
    )
  }
  return (
    <button
      type="button"
      className={className || undefined}
      disabled={disabled || busyAny}
      onClick={onRun}
    >
      {label}
    </button>
  )
}
function NoteEditor({ d, call, mutate, action, asset }) {
  const draft = d.state.draft
  const version = draft?.version || d.latest
  const note = useLoad(
    () => (version ? call('note', { version }) : Promise.resolve({ body: '' })),
    [call, version, d.latestRevision],
  )
  const buffer = 'siling.review.' + draft?.id
  const [body, setBody] = useState(() => sessionStorage.getItem(buffer) ?? draft?.body ?? ''),
    [mode, setMode] = useState('预览'),
    [saving, setSaving] = useState(false)
  useEffect(() => {
    setBody(sessionStorage.getItem(buffer) ?? draft?.body ?? '')
    setMode('预览')
  }, [draft?.id])
  if (!draft)
    return (
      <>
        <div className="rd-tools">
          {version && <button onClick={() => mutate('edit')}>编辑已有笔记</button>}
          <ActionButton
            active={action.active?.kind === 'note'}
            busyAny={action.busyAny}
            disabled={action.disabled}
            canceling={action.canceling}
            label={version ? '让 Agent 更新笔记' : '生成研究笔记'}
            stopLabel={version ? '停止更新' : '停止生成'}
            onRun={() => action.run('note', '', { trigger: 'note-tab' })}
            onCancel={action.cancel}
          />
          <PromptPin id="paper.note" label="研究笔记 Prompt" />
        </div>
        {d.card.formatMissing?.length > 0 && <details className="rd-format-note">
          <summary>笔记有 {d.card.formatMissing.length} 项检索字段待补充</summary>
          <p>{d.card.formatMissing.join('、')}</p>
        </details>}
        <Load value={note} />
        <Markdown
          outline text={note.data?.body || '尚无研究笔记。'}
          asset={asset + (version ? '&version=' + encodeURIComponent(version) : '')}
        />
      </>
    )
  return (
    <>
      <div className="lw-listhead">
        <b>{draft.kind === 'comparisonNote' ? '比较笔记' : '研究笔记'} · 待审阅</b>
        <button
          className="lw-primary"
          disabled={saving || !body.trim()}
          onClick={async () => {
            setSaving(true)
            try {
              if (await mutate('save', { draftId: draft.id, body })) sessionStorage.removeItem(buffer)
            } finally {
              setSaving(false)
            }
          }}
        >
          确认保存
        </button>
      </div>
      <div className="rd-tools">
        {['预览', '编辑', '修改差异'].map((k) => (
          <button aria-pressed={mode === k} key={k} onClick={() => setMode(k)}>
            {k}
          </button>
        ))}
        <button
          onClick={() => {
            if (window.confirm('放弃这份待审稿？')) mutate('discard', { draftId: draft.id })
          }}
        >
          放弃草稿
        </button>
      </div>
      {mode === '编辑' ? (
        <textarea
          className="rd-editor"
          aria-label="笔记正文"
          value={body}
          onChange={(e) => {
            setBody(e.target.value)
            try {
              sessionStorage.setItem(buffer, e.target.value)
            } catch {}
          }}
        />
      ) : mode === '修改差异' ? (
        <Diff before={note.data?.body} after={body} />
      ) : (
        <Markdown outline text={body} asset={asset} />
      )}
    </>
  )
}
function History({ call, d, asset }) {
  const h = useLoad(() => call('history'), [call, d.stamp])
  const [version, setVersion] = useState(''),
    [base, setBase] = useState(''),
    [comparison, setComparison] = useState(false),
    [diffOpen, setDiffOpen] = useState(false)
  const synthesis = useLoad(
    () => (comparison ? call('savedComparison') : Promise.resolve({})),
    [call, comparison, d.state.savedComparison?.revision],
  )
  const v = version || h.data?.[0]?.value,
    prev = base || h.data?.[1]?.value
  const current = useLoad(() => (v ? call('note', { version: v }) : Promise.resolve({})), [v, call])
  const prior = useLoad(() => (diffOpen && prev ? call('note', { version: prev }) : Promise.resolve({})), [diffOpen, prev, call])
  return (
    <>
      <Load value={h} />
      {h.data?.length ? (
        <>
          <div className="rd-tools">
            <label>
              查看版本{' '}
              <select aria-label="查看版本" value={v} onChange={(e) => setVersion(e.target.value)}>
                {h.data.map((i) => (
                  <option key={i.value} value={i.value}>
                    {i.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {h.data.length > 1 && (
            <details className="rd-block" onToggle={(e) => setDiffOpen(e.currentTarget.open)}>
              <summary>对照历史版本</summary>
              <select aria-label="对照版本" value={prev} onChange={(e) => setBase(e.target.value)}>
                {h.data.map((i) => (
                  <option key={i.value} value={i.value}>
                    {i.label}
                  </option>
                ))}
              </select>
              {diffOpen && (prior.data?.body != null && current.data?.body != null
                ? <Diff before={prior.data.body} after={current.data.body} /> : <Load value={prior} />)}
            </details>
          )}
          <Load value={current} />
          <Markdown outline text={current.data?.body} asset={asset + '&version=' + encodeURIComponent(v)} />
        </>
      ) : (
        h.data && <p>该论文尚无归档版本。</p>
      )}
      {d.state.savedComparison && (
        <section className="rd-block">
          <button onClick={() => setComparison(!comparison)}>
            已保存比较笔记 · r{d.state.savedComparison.revision}
          </button>
          {comparison && (
            <>
              <Load value={synthesis} />
              <Markdown outline text={synthesis.data?.body} />
            </>
          )}
        </section>
      )}
    </>
  )
}
function Insights({ d, selection, selectionPage, call, mutate, cards, action }) {
  const [editing, setEditing] = useState(null),
    [merging, setMerging] = useState([])
  const blank = () => ({
    type: '用户评价',
    text: selection,
    evidence: '',
    source: selection ? (selectionPage ? `PDF 第 ${selectionPage} 页` : '工作区选区') : '手动记录',
    related: [],
    include: true,
  })
  function field(k, value) {
    setEditing({ ...editing, [k]: value })
  }
  return (
    <>
      <div className="rd-tools">
        <button onClick={() => setEditing(blank())}>记录洞察</button>
        <ActionButton
          active={action.active?.kind === 'insight'}
          busyAny={action.busyAny}
          disabled={action.disabled}
          canceling={action.canceling}
          label="从讨论提取洞察"
          stopLabel="停止提取"
          onRun={() => action.run('insight', '', { trigger: 'insight-extract' })}
          onCancel={action.cancel}
        />
        <PromptPin id="paper.insight" label="提取洞察 Prompt" />
      </div>
      {editing && (
        <form
          className="rd-form"
          onSubmit={async (e) => {
            e.preventDefault()
            if (await mutate('insight', { insight: editing, rev: d.state.rev })) setEditing(null)
          }}
        >
          <label>
            判断类型
            <select value={editing.type} onChange={(e) => field('type', e.target.value)}>
              {d.types.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
          <label>
            洞察正文
            <textarea
              autoFocus
              required
              value={editing.text}
              onChange={(e) => field('text', e.target.value)}
            />
          </label>
          <label>
            依据或待验证之处
            <textarea value={editing.evidence} onChange={(e) => field('evidence', e.target.value)} />
          </label>
          <label>
            出处
            <input value={editing.source} onChange={(e) => field('source', e.target.value)} />
          </label>
          <label>
            关联论文
            <select
              value=""
              onChange={(e) => field('related', [...new Set([...editing.related, e.target.value])])}
            >
              <option value="">选择论文</option>
              {cards
                .filter((c) => c.id !== d.card.id)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
            </select>
          </label>
          {editing.related.map((id) => (
            <button
              type="button"
              key={id}
              onClick={() =>
                field(
                  'related',
                  editing.related.filter((x) => x !== id),
                )
              }
            >
              {cards.find((c) => c.id === id)?.title} ×
            </button>
          ))}
          <label>
            <input
              type="checkbox"
              checked={editing.include}
              onChange={(e) => field('include', e.target.checked)}
            />{' '}
            加入笔记生成上下文
          </label>
          <div>
            <button className="lw-primary">保存洞察</button>{' '}
            <button type="button" onClick={() => setEditing(null)}>
              取消
            </button>
          </div>
        </form>
      )}
      {merging.length > 1 && (
        <button
          onClick={async () => {
            if (await mutate('merge', { ids: merging, rev: d.state.rev })) setMerging([])
          }}
        >
          合并所选洞察
        </button>
      )}
      {d.state.insights.map((i) => (
        <section className="rd-block" key={i.id}>
          <small className="rd-over">
            {i.type} · {i.source || '手动记录'}
          </small>
          <Markdown text={i.text} />
          {i.evidence && <blockquote>{i.evidence}</blockquote>}
          <small>
            {i.related
              .map((id) => cards.find((c) => c.id === id)?.title)
              .filter(Boolean)
              .join(' / ')}
          </small>
          <div className="rd-tools">
            <button onClick={() => setEditing({ ...i })}>编辑洞察</button>
            {d.state.insights.length > 1 && (
              <label>
                <input
                  type="checkbox"
                  checked={merging.includes(i.id)}
                  onChange={(e) =>
                    setMerging(e.target.checked ? [...merging, i.id] : merging.filter((x) => x !== i.id))
                  }
                />{' '}
                选择合并
              </label>
            )}
            <ActionButton
              active={action.active?.kind === 'verify' && action.active?.trigger === 'insight:' + i.id}
              busyAny={action.busyAny}
              disabled={action.disabled}
              canceling={action.canceling}
              label="核验这一判断"
              stopLabel="停止核验"
              onRun={() =>
                action.run('verify', '', {
                  trigger: 'insight:' + i.id,
                  before: () => call('context', { view: '洞察', selection: i.text + ' ' + i.evidence }),
                })
              }
              onCancel={action.cancel}
            />
          </div>
        </section>
      ))}
      {!editing && !d.state.insights.length && (
        <p className="lw-empty">选中原文或讨论中的一句话，再把值得保留的判断记在这里。</p>
      )}
    </>
  )
}
function Comparison({ d, cards, mutate, call, action, open }) {
  const m = d.state.comparison
  const [dim, setDim] = useState(''),
    [selected, setSelected] = useState(''),
    [evidence, setEvidence] = useState(null),
    [rename, setRename] = useState('')
  const title = (id) => cards.find((c) => c.id === id)?.title || id
  const update = (papers, dimensions) => mutate('matrix', { papers, dimensions, rev: d.state.rev })
  async function locate(c) {
    const op = c.section ? 'source' : c.version ? 'note' : 'preview'
    try {
      const v = await call(op, { target: c.paper, section: c.section, version: c.version })
      setEvidence({
        title: title(c.paper),
        body:
          v.items?.map((u) => u.locator + '\n' + u.text).join('\n') ||
          v.body ||
          v.summary ||
          '没有可定位的本地摘录',
      })
    } catch (e) {
      setEvidence({ title: '定位依据', body: e.message })
    }
  }
  return (
    <>
      <div className="rd-tools">
        <ActionButton
          active={action.active?.kind === 'delta' && !action.active?.dimension}
          busyAny={action.busyAny}
          disabled={action.disabled}
          canceling={action.canceling}
          label={m.papers.length ? '分析当前比较' : '检索相关工作并分析'}
          stopLabel="停止分析"
          onRun={() => action.run('delta', '', { trigger: 'delta-all' })}
          onCancel={action.cancel}
        />
        <PromptPin id="paper.delta" label="增量分析 Prompt" />
        {m.cells.length > 0 && (
          <ActionButton
            active={action.active?.kind === 'comparisonNote'}
            busyAny={action.busyAny}
            disabled={action.disabled}
            canceling={action.canceling}
            label="生成比较笔记"
            stopLabel="停止生成"
            onRun={() => action.run('comparisonNote', '', { trigger: 'comparison-note' })}
            onCancel={action.cancel}
          />
        )}
        <PromptPin id="paper.comparisonNote" label="比较笔记 Prompt" />
      </div>
      {m.papers.length > 0 && (
        <>
          <details className="rd-matrix-options">
            <summary>调整论文与维度</summary>
            <div className="rd-tools">
              <select
                aria-label="加入比较论文"
                value=""
                onChange={(e) => update([...m.papers, e.target.value], m.dimensions)}
              >
                <option value="">＋ 加入论文</option>
                {cards
                  .filter((c) => !m.papers.includes(c.id))
                  .map((c) => (
                    <option value={c.id} key={c.id}>
                      {c.title}
                    </option>
                  ))}
              </select>
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  if (dim.trim()) update(m.papers, [...m.dimensions, dim.trim()])
                  setDim('')
                }}
              >
                <input
                  aria-label="新维度"
                  placeholder="自定义比较维度"
                  value={dim}
                  onChange={(e) => setDim(e.target.value)}
                />
                <button>增加维度</button>
              </form>
            </div>
          </details>
          <div className="rd-scroll" role="region" aria-label="论文对比矩阵" tabIndex={0}>
            <table className="rd-matrix">
              <thead>
                <tr>
                  <th>比较维度</th>
                  {m.papers.map((id) => (
                    <th key={id}>
                      {title(id)}
                      {id !== d.card.id && m.papers.length > 2 && (
                        <button
                          aria-label={'移出 ' + title(id)}
                          onClick={() =>
                            update(
                              m.papers.filter((x) => x !== id),
                              m.dimensions,
                            )
                          }
                        >
                          ×
                        </button>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {m.dimensions.map((axis) => (
                  <tr key={axis}>
                    <th>
                      <button
                        className="lw-link"
                        onClick={() => {
                          setSelected(axis)
                          setRename(axis)
                          call('context', { view: '比较', dimension: axis })
                        }}
                      >
                        {axis}
                      </button>
                    </th>
                    {m.papers.map((id) => {
                      const c = m.cells.find((c) => c.paper === id && c.dimension === axis)
                      return (
                        <td key={id}>
                          {c ? (
                            <>
                              {c.text}
                              <details>
                                <summary>依据</summary>
                                <p>{c.evidence}</p>
                                <button onClick={() => locate(c)}>查看来源</button>
                              </details>
                            </>
                          ) : (
                            <small>待分析</small>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {selected && m.dimensions.includes(selected) && (
            <div className="rd-tools">
              <input aria-label="维度名称" value={rename} onChange={(e) => setRename(e.target.value)} />
              <button
                onClick={() => {
                  update(
                    m.papers,
                    m.dimensions.map((x) => (x === selected ? rename : x)),
                  )
                  setSelected('')
                }}
              >
                更名
              </button>
              <button
                disabled={m.dimensions.length === 1}
                onClick={() =>
                  update(
                    m.papers,
                    m.dimensions.filter((x) => x !== selected),
                  )
                }
              >
                移除维度
              </button>
              <ActionButton
                active={action.active?.kind === 'delta' && action.active?.dimension === selected}
                busyAny={action.busyAny}
                disabled={action.disabled}
                canceling={action.canceling}
                label="深入分析此维度"
                stopLabel="停止分析"
                onRun={() => action.run('delta', selected, { trigger: 'delta-dim:' + selected })}
                onCancel={action.cancel}
              />
              <button
                disabled={!m.cells.some((c) => c.dimension === selected)}
                onClick={() => {
                  const row = m.cells.filter((c) => c.dimension === selected)
                  mutate('insight', {
                    insight: {
                      type: '模型推断',
                      text: row.map((c) => title(c.paper) + ' · ' + c.text).join('\n\n'),
                      source: '跨论文比较 / ' + selected,
                      evidence: row.map((c) => title(c.paper) + ' · ' + c.evidence).join('\n'),
                      related: m.papers.filter((id) => id !== d.card.id),
                      include: true,
                    },
                  })
                }}
              >
                保留跨论文洞察
              </button>
            </div>
          )}
        </>
      )}
      {evidence && (
        <DocumentDialog title={evidence.title} label="比较依据" closeLabel="关闭来源" close={() => setEvidence(null)}>
          <Markdown text={evidence.body} />
        </DocumentDialog>
      )}
    </>
  )
}
function Discussion({ call, d, record, selectAgent }) {
  const [offset, setOffset] = useState(0)
  const res = useLoad(() => call('discussion', { offset }), [call, offset, d.state.rev])
  return (
    <>
      <Load value={res} />
      {res.data?.items.map((m) => (
        <section className="rd-block" key={m.seq}>
          <small className="rd-over">
            {m.role === 'user' ? '你' : '研究助手'} · #{m.seq}
          </small>
          <Markdown text={m.text} />
          <button
            onClick={() => record(m.text, '论文讨论 #' + m.seq, m.role === 'user' ? '用户评价' : '模型推断')}
          >
            保存为洞察
          </button>
        </section>
      ))}
      {res.data && !res.data.total && <div className="lw-empty">这篇论文还没有讨论。 <button onClick={() => selectAgent('main')}>和研究助手讨论</button></div>}
      {(offset > 0 || res.data?.next) && <div className="rd-tools">
        <button disabled={offset === 0} onClick={() => setOffset(offset - 8)}>
          上一组
        </button>
        <button disabled={!res.data?.next} onClick={() => setOffset(res.data.next)}>
          下一组
        </button>
      </div>}
    </>
  )
}
function Reading({
  id,
  paperChat,
  binding,
  ctx,
  root,
  cards,
  tab,
  setTab,
  open,
  refresh,
  SessionProvider,
  renderSlot,
  selectAgent,
  openJournal,
  openNotes,
  back,
}) {
  const sid = paperChat || 'siling-paper-' + id
  const call = useCallback((op, opts = {}) => api(binding, op, { ...opts, paper: id, chat: sid }), [binding, id, sid])
  const [d, setD] = useState(null),
    [error, setError] = useState(''),
    [hold, setHold] = useState(null),
    [attempt, setAttempt] = useState(0),
    [pendingAction, setPendingAction] = useState(null),
    [canceling, setCanceling] = useState(false),
    [sendingPrompt, setSendingPrompt] = useState('')
  const pendingRef = useRef(null),
    triggerRef = useRef(null),
    cancelRequestedRef = useRef(false)
  const excerptsKey = 'siling.paper.' + id + '.excerpts'
  const [quoteMode, setQuoteMode] = useState(() => localStorage.getItem('siling.paper.quoteMode') || 'auto'),
    [excerpts, setExcerpts] = useState(() => readStoredJson(excerptsKey, [])),
    [picked, setPicked] = useState({ text: '', page: null, block: null }),
    [quotesOpen, setQuotesOpen] = useState(false),
    [quoteError, setQuoteError] = useState(''),
    [pdfPage, setPdfPage] = useState(1),
    [pdfEverOpened, setPdfEverOpened] = useState(() => tab === 'PDF'),
    [citation, setCitation] = useState(null),
    [headerCompact, setHeaderCompact] = useState(false),
    [bindOpen, setBindOpen] = useState(false),
    [dismissedTaskId, setDismissedTaskId] = useState(''),
    [where, setWhere] = useState(1),
    [split, setSplit] = useState(false),
    [relatedQuery, setRelatedQuery] = useState('')
  const [model, setModel] = useState('')
  const models = useLoad(
    () =>
      hold
        ? ctx.modelDirectories.directoryFor(sid).load()
        : Promise.resolve({ groups: [] }),
    [ctx, hold, sid],
  )
  const host = useRef(null),
    last = useRef(null),
    stamp = useRef(''),
    isAlive = useRef(true),
    requestSeq = useRef(0),
    [notice, setNotice] = useState('')
  const selection = picked.text || ''
  const setSelection = useCallback((text) => {
    setPicked({ text: String(text || ''), page: null, block: null })
  }, [])
  const alreadyPinned = Boolean(
    picked.text && excerpts.some((item) => item.text === picked.text && (!item.page || item.page === picked.page)),
  )
  const followed =
    quoteMode === 'auto' && picked.text && !alreadyPinned && picked.text.length <= PAPER_EXCERPT_LIMIT ? picked : null
  function changeQuoteMode(next) {
    setQuoteMode(next)
    localStorage.setItem('siling.paper.quoteMode', next)
    setQuoteError('')
  }
  function updateExcerpts(next) {
    try {
      validatePaperExcerpts(next)
      sessionStorage.setItem(excerptsKey, JSON.stringify(next))
      setExcerpts(next)
      setQuoteError('')
      return true
    } catch (e) {
      setQuoteError(e.message)
      return false
    }
  }
  const appendExcerpt = useCallback(
    (entry) => {
      const text = String(entry?.text || '').trim()
      if (!text) return
      if (excerpts.some((item) => item.text === text && (!item.page || item.page === entry.page))) return
      const item = {
        text,
        ...(entry.page ? { page: entry.page } : {}),
        ...(entry.block ? { block: entry.block } : {}),
        source: entry.page ? `PDF 第 ${entry.page} 页` : tab,
      }
      if (updateExcerpts([...excerpts, item])) {
        setQuotesOpen(true)
      }
    },
    [excerpts, tab],
  )
  const handlePdfSelection = useCallback((sel) => {
    const text = String(sel?.text || '').trim()
    setPicked({ text, page: sel?.page || null, block: sel?.block || null })
    setQuoteError(text.length > PAPER_EXCERPT_LIMIT ? `每段引用最多 ${PAPER_EXCERPT_LIMIT} 字，请缩短选区` : '')
  }, [])
  const jumpToPdf = useCallback(
    (target) => {
      if (!target || !target.page) return
      setTab('PDF')
      setCitation({
        page: target.page,
        blocks: Array.isArray(target.blocks) ? target.blocks : target.block ? [target.block] : [],
        quote: target.quote || '',
        nonce: Date.now() + Math.random(),
      })
    },
    [setTab],
  )
  const handleCitationClickCapture = useCallback(
    (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const anchor = e.target instanceof Element ? e.target.closest('a[href]') : null
      if (!anchor) return
      const parsed = parseCitationHref(anchor.getAttribute('href') || anchor.href)
      if (!parsed) return
      e.preventDefault()
      e.stopPropagation()
      jumpToPdf(parsed)
    },
    [jumpToPdf],
  )
  const pull = useCallback(async () => {
    const req = ++requestSeq.current,
      v = await call('detail', { stamp: stamp.current })
    if (!isAlive.current || req !== requestSeq.current || v.unchanged) return
    stamp.current = v.stamp
    if (last.current !== null && (v.state.focusRev || 0) > last.current && v.state.focus) {
      setTab(v.state.focus)
      if (v.state.task?.status === 'done')
        setNotice('已更新「' + v.state.focus + '」')
    }
    last.current = v.state.focusRev || 0
    setD(v)
  }, [call, setTab])
  useEffect(() => {
    isAlive.current = true
    const read = () => pull().catch((e) => isAlive.current && setError(e.message))
    read()
    const interval = setInterval(() => {
      if (!document.hidden) read()
    }, 1900)
    const unsubWs = subscribeWorkspaceUpdates({ workspace: 'library', module: ['paper', 'queue'] }, () => {
      read()
      refresh?.()
    })
    return () => {
      isAlive.current = false
      clearInterval(interval)
      unsubWs()
    }
  }, [pull])
  useEffect(() => {
    if (!root) return
    let alive = true,
      ref
    setHold(null)
    retainPaper(ctx, sid, root, call)
      .then((r) => {
        ref = r
        if (alive) setHold(r)
        else r.release()
      })
      .catch((e) => {
        if (alive) setError(e.message)
      })
    return () => {
      alive = false
      ref?.release()
    }
  }, [ctx, sid, root, call, attempt])
  const syncContextNow = useCallback(
    (override = {}) => {
      paperContextSeq = Math.max(paperContextSeq + 1, Math.round((performance.timeOrigin + performance.now()) * 1000))
      const sel = override.selection !== undefined ? override.selection : followed?.text || ''
      const selPage = override.selectionPage !== undefined ? override.selectionPage : followed?.page || undefined
      const selBlock = override.selectionBlock !== undefined ? override.selectionBlock : followed?.block || undefined
      return call('context', {
        view: override.view || tab,
        page: override.page || pdfPage,
        selection: sel,
        selectionPage: selPage,
        selectionBlock: selBlock,
        excerpts: override.excerpts !== undefined ? override.excerpts : excerpts,
        contextVersion: paperContextSeq,
      })
    },
    [call, tab, pdfPage, followed, excerpts],
  )
  useEffect(() => {
    if (tab === 'PDF') setPdfEverOpened(true)
  }, [tab])
  const lastImmediateSyncRef = useRef('')
  useEffect(() => {
    const immediateKey = `${tab}|${followed?.text || ''}|${followed?.page || ''}|${followed?.block || ''}|${excerpts.length}`
    const changedImmediately = lastImmediateSyncRef.current !== immediateKey
    lastImmediateSyncRef.current = immediateKey
    if (changedImmediately) {
      syncContextNow().catch((e) => setError(e.message))
      return
    }
    const timer = setTimeout(() => {
      syncContextNow().catch((e) => setError(e.message))
    }, 220)
    return () => clearTimeout(timer)
  }, [syncContextNow, tab, followed, excerpts.length])
  const asset = 'api/siling.paper-asset?' + new URLSearchParams({ session: binding, paper: id })
  const pdfAssetUrl = d?.src?.pdfPath
    ? asset + '&v=' + encodeURIComponent(d.src.pdfPath)
    : asset
  async function mutate(op, opts = {}) {
    try {
      setError('')
      const r = await call(op, opts)
      if (op === 'save')
        setNotice(
          '已保存 ' +
            r.noteId +
            ' · r' +
            r.revision +
            (r.queueError ? ' · 勾选失败：' + r.queueError : '') +
            (r.viewError ? ' · Markdown 导出待修复' : '') +
            (r.formatMissing?.length ? ' · 检索字段待补充：' + r.formatMissing.join('、') : ''),
        )
      await pull()
      refresh()
      return r || true
    } catch (e) {
      setError(e.message)
      return false
    }
  }
  const task = d?.state.task,
    running = task?.status === 'running'
  const noModel =
    !!hold && models.data?.status === 'ready' && !models.data.groups.some((g) => g.models.length)
  async function run(kind, dimension = '', opts = {}) {
    const { trigger = '', before } = opts
    if (noModel) {
      setError('请先在 DSH 设置的模型页配置可用提供商，再执行研究动作。')
      return
    }
    if (!hold || pendingRef.current || running) return
    cancelRequestedRef.current = false
    const currentAction = { kind, dimension: dimension || '', trigger, runId: '' }
    pendingRef.current = currentAction
    setPendingAction(currentAction)
    setError('')
    let runId
    try {
      if (before) await before()
      if (cancelRequestedRef.current) return
      const { run: nextRun, prompt } = await call('begin', {
        kind,
        dimension: dimension || undefined,
        model: model ? JSON.parse(model) : null,
      })
      setModel('')
      runId = nextRun
      currentAction.runId = nextRun
      triggerRef.current = { runId: nextRun, trigger, kind, dimension: dimension || '' }
      setPendingAction({ ...currentAction })
      if (cancelRequestedRef.current) {
        await call('cancel', { run: nextRun }).catch(() => {})
        await pull().catch(() => {})
        return
      }
      const result = await hold.binding.session.prompt(
        [{ type: 'text', text: prompt }],
        'queue',
        undefined,
        nextRun,
      )
      if (result?.ok === false) throw Error(result.error?.message || 'DSH 未接收任务，请在研究助手中选择模型')
      if (cancelRequestedRef.current) {
        await hold.binding.session.cancel().catch(() => {})
        await call('cancel', { run: nextRun }).catch(() => {})
      }
      await pull()
      refresh()
    } catch (e) {
      if (!cancelRequestedRef.current) {
        if (runId) await call('fail', { run: runId, error: e.message }).catch(() => {})
        setError(e.message)
        selectAgent('main')
        await pull().catch(() => {})
      }
    } finally {
      if (pendingRef.current === currentAction) {
        pendingRef.current = null
        setPendingAction(null)
      }
      if (cancelRequestedRef.current) {
        cancelRequestedRef.current = false
        setCanceling(false)
      }
    }
  }
  async function cancel() {
    if (canceling) return
    cancelRequestedRef.current = true
    setCanceling(true)
    setError('')
    const targetRun = pendingRef.current
      ? pendingRef.current.runId
      : d?.state?.task?.status === 'running'
        ? d.state.task.id
        : ''
    if (!targetRun) return
    try {
      await hold?.binding?.session?.cancel?.().catch(() => {})
      await mutate('cancel', { run: targetRun })
    } catch (e) {
      setError(e.message)
    } finally {
      if (!pendingRef.current) {
        cancelRequestedRef.current = false
        setCanceling(false)
      }
    }
  }
  async function sendChatPrompt(kind, overrideSelection = null) {
    if (noModel) {
      setError('请先在 DSH 设置的模型页配置可用提供商，再使用对话快捷指令。')
      return
    }
    if (!hold || sendingPrompt) return
    setSendingPrompt(kind)
    setError('')
    try {
      selectAgent('main')
      const basePrompt =
        kind === 'read'
          ? `${d?.chatPrompts?.read || '从科研人员视角深入理解当前论文。'}\n请直接在当前对话回复导读结果（无需调用 begin/publish）。`
          : kind === 'explain'
            ? d?.chatPrompts?.explain || '结合全文解释我选中的片段。'
            : d?.chatPrompts?.verify || '围绕当前选区或论断回查原文依据。'

      let quoteHeader = ''
      if (overrideSelection?.text) {
        await syncContextNow({
          selection: overrideSelection.text,
          selectionPage: overrideSelection.page,
          selectionBlock: overrideSelection.block,
          page: overrideSelection.page || pdfPage,
        })
        const loc = overrideSelection.page
          ? `PDF 第 ${overrideSelection.page} 页${overrideSelection.block ? ` · 块 #${overrideSelection.block}` : ''}`
          : '选区'
        const snippet = overrideSelection.text.slice(0, 600)
        quoteHeader = `> [${loc}] ${snippet}${overrideSelection.text.length > 600 ? '…' : ''}\n\n`
      } else if (kind !== 'read') {
        await syncContextNow()
        if (followed?.text) {
          const loc = followed.page ? `PDF 第 ${followed.page} 页` : '当前选区'
          quoteHeader = `> [${loc}] ${followed.text.slice(0, 600)}${followed.text.length > 600 ? '…' : ''}\n\n`
        } else if (excerpts.length > 0) {
          quoteHeader = `（围绕我已引用的 ${excerpts.length} 段原文摘录）\n\n`
        }
      }

      const result = await hold.binding.session.prompt([{ type: 'text', text: quoteHeader + basePrompt }], 'queue')
      if (result?.ok === false) throw Error(result.error?.message || '发送失败，请在研究助手中选择可用模型')
    } catch (e) {
      setError(e.message)
    } finally {
      setSendingPrompt('')
    }
  }
  const record = async (text, source, type) => {
    if (await mutate('insight', { insight: { type, text, source, include: true } })) setTab('洞察')
  }
  const active = pendingAction
    ? {
        kind: pendingAction.kind,
        dimension: pendingAction.dimension || '',
        trigger: pendingAction.trigger || '',
      }
    : running
      ? {
          kind: task.kind,
          dimension: task.dimension || '',
          trigger: triggerRef.current?.runId === task.id ? triggerRef.current.trigger : '',
        }
      : null
  const busyAny = !!active
  const actionDisabled = !hold || noModel
  const actionControl = { active, busyAny, disabled: actionDisabled, canceling, run, cancel }
  const primaryKind = d?.impression ? 'note' : 'impression'
  const primaryActive =
    !!active &&
    active.kind === primaryKind &&
    (!active.trigger || active.trigger === 'primary' || active.trigger === 'note-tab')
  const isPdfTab = tab === 'PDF'
  const hasQuoteForChat = Boolean(followed?.text || excerpts.length > 0)
  return (
    <>
      <main
        className={'lw-main rd-reader' + (isPdfTab ? ' rd-reader-pdf' : '')}
        ref={host}
        onClickCapture={handleCitationClickCapture}
        onMouseUp={() => {
          if (isPdfTab) return
          const sel = window.getSelection()
          if (sel && !sel.isCollapsed && host.current?.contains(sel.anchorNode)) {
            const t = sel.toString().trim()
            if (t) setSelection(t.slice(0, PAPER_EXCERPT_LIMIT))
          }
        }}
      >
        {error && (
          <div role="alert" className="lw-error">
            {error} {!hold && <button onClick={() => setAttempt((n) => n + 1)}>重新连接</button>}
          </div>
        )}
        {notice && <div className="lw-notice">
          <span role="status">{notice}</span>
          <button aria-label="收起提示" onClick={() => setNotice('')}>×</button>
        </div>}
        {!d ? (
          <p className="lw-loading" role="status">正在打开论文…</p>
        ) : (
          <>
            <div className={isPdfTab ? 'rd-pdf-head' + (headerCompact ? ' rd-pdf-head-compact' : '') : ''}>
              <div className="rd-breadcrumb">
                <button className="lw-link" onClick={back}>‹ 返回列表</button>
                <span>{d.card.status} · {d.card.paperId || '研究资料'}</span>
                {isPdfTab && (
                  <h1 className="rd-pdf-inline-title" title={d.card.title}>
                    {d.card.title}
                  </h1>
                )}
                {isPdfTab && (
                  <button
                    type="button"
                    className="lw-link rd-compact-toggle"
                    onClick={() => setHeaderCompact((v) => !v)}
                  >
                    {headerCompact ? '展开动作栏' : '专注阅读'}
                  </button>
                )}
              </div>
              {!isPdfTab && <h1 className="rd-title">{d.card.title}</h1>}
              {(!isPdfTab || !headerCompact) && (
                <div className="rd-actionbar">
                  {d.card.status === '待读' && <button onClick={() => mutate('start')}>开始阅读</button>}
                  <ActionButton
                    className="lw-primary"
                    active={primaryActive}
                    busyAny={busyAny}
                    disabled={actionDisabled}
                    canceling={canceling}
                    label={d.impression ? '生成研究笔记' : '生成 First Impression'}
                    stopLabel="停止生成"
                    onRun={() => run(primaryKind, '', { trigger: 'primary' })}
                    onCancel={cancel}
                  />
                  <PromptPin id="paper.impression" label="First Impression" />
                  <PromptPin id="paper.note" label="研究笔记" />
                  {active && !primaryActive ? (
                    <button
                      type="button"
                      className="lw-stop-btn"
                      aria-label={'停止' + (d.actions[active.kind] || '研究动作')}
                      disabled={canceling}
                      onClick={cancel}
                    >
                      {canceling ? '停止中…' : '停止 · ' + (d.actions[active.kind] || '研究动作')}
                    </button>
                  ) : (
                    <select
                      aria-label="执行研究动作"
                      disabled={actionDisabled || busyAny}
                      value=""
                      onChange={(e) => e.target.value && run(e.target.value, '', { trigger: 'dropdown' })}
                    >
                      <option value="">研究动作…</option>
                      {Object.entries(d.actions).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  )}
                  <PromptPin id="paper.deep" label="深度解读" />
                  <PromptPin id="paper.verify" label="核验依据" />
                  {models.data?.groups?.some((g) => g.models.length) && (
                    <select aria-label="单次任务模型" value={model} onChange={(e) => setModel(e.target.value)}>
                      <option value="">使用会话模型</option>
                      {models.data.groups.map((g) => (
                        <optgroup key={g.id} label={g.name}>
                          {g.models.map((m) => (
                            <option key={m.id} value={JSON.stringify({ provider: g.id, model: m.id })}>
                              {m.name} · 仅此次
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  )}
                  {!isPdfTab && (
                    <button type="button" onClick={() => setBindOpen(true)}>
                      {d.src.pdf ? '更换 PDF' : '绑定 PDF'}
                    </button>
                  )}
                  {d.card.queued && (
                    <label>
                      <input
                        type="checkbox"
                        checked={!!d.card.done}
                        onChange={(e) => mutate('mark', { done: e.target.checked })}
                      />{' '}
                      已读
                    </label>
                  )}
                </div>
              )}
              {noModel && (
                <p className="rd-model-notice" role="status">
                  要使用 AI 研究动作，请在 DSH 设置中配置模型。
                </p>
              )}
              {task && task.status !== 'done' && (() => {
                const taskRunning = running || pendingAction?.trigger === 'retry'
                if (!taskRunning && dismissedTaskId === task.id) return null
                return (
                  <p className="rd-task" role="status" data-running={taskRunning}>
                    <span>
                      {d.actions[task.kind]} ·{' '}
                      {taskRunning ? '执行中' : task.status === 'canceled' ? '已取消' : '执行失败'}
                      {!taskRunning && task.error ? '　' + task.error : ''}
                    </span>
                    {taskRunning ? (
                      <button type="button" className="lw-stop-btn" disabled={canceling} onClick={cancel}>
                        {canceling ? '停止中…' : '取消任务'}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={actionDisabled || busyAny}
                          onClick={() => run(task.kind, task.dimension, { trigger: 'retry' })}
                        >
                          重试动作
                        </button>
                        <button
                          type="button"
                          className="rd-task-close"
                          aria-label="关闭任务提示"
                          title="关闭提示"
                          onClick={() => {
                            setDismissedTaskId(task.id)
                            void mutate('dismissTask', { run: task.id })
                          }}
                        >
                          ×
                        </button>
                      </>
                    )}
                  </p>
                )
              })()}
              <nav className="rd-tabs" aria-label="论文视图">
                {tabs.map((v) => (
                  <button key={v} aria-current={tab === v ? 'page' : undefined} onClick={() => setTab(v)}>
                    {v}
                    {v === 'PDF' && d.src.pdf ? ' ·' : ''}
                    {v === '洞察' && d.state.insights.length > 0 ? ' ' + d.state.insights.length : ''}
                  </button>
                ))}
              </nav>
            </div>
            {!isPdfTab && selection && (
              <div className="rd-selection">
                <span>选区 · {selection.slice(0, 72)}</span>
                <button
                  type="button"
                  onClick={() => appendExcerpt({ text: selection, page: picked.page, block: picked.block })}
                >
                  追加到 Chat
                </button>
                <button onClick={() => setTab('洞察')}>记录选区</button>
                <ActionButton
                  active={
                    active?.kind === 'verify' &&
                    (!active.trigger || active.trigger === 'selection-verify' || active.trigger === 'dropdown')
                  }
                  busyAny={busyAny}
                  disabled={actionDisabled}
                  canceling={canceling}
                  label="核验"
                  stopLabel="停止核验"
                  onRun={() => {
                    selectAgent('main')
                    run('verify', '', { trigger: 'selection-verify' })
                  }}
                  onCancel={cancel}
                />
                <PromptPin id="paper.verify" label="核验依据 Prompt" />
                <button onClick={() => setSelection('')} aria-label="清除选区">
                  ×
                </button>
              </div>
            )}
            {(tab === 'PDF' || (pdfEverOpened && d.src.pdf)) && (
              <PdfReader
                active={tab === 'PDF'}
                binding={binding}
                paperId={id}
                src={d.src}
                pdfUrl={pdfAssetUrl}
                call={call}
                quoteMode={quoteMode}
                onChangeQuoteMode={changeQuoteMode}
                excerpts={excerpts}
                onSelectionFinished={handlePdfSelection}
                onAppendQuote={(entry) => {
                  appendExcerpt(entry)
                  selectAgent('main')
                }}
                onExplainSelection={(entry) => {
                  appendExcerpt(entry)
                  void sendChatPrompt('explain', entry)
                }}
                onRecordInsight={(entry) => {
                  setPicked({ text: entry.text, page: entry.page || null, block: entry.block || null })
                  setTab('洞察')
                }}
                onOpenQuotes={() => {
                  setQuotesOpen(true)
                  selectAgent('main')
                }}
                onPageChange={setPdfPage}
                onBound={async () => {
                  stamp.current = ''
                  await pull()
                  refresh()
                }}
                citation={citation}
                onClearCitation={() => setCitation(null)}
              />
            )}
            {tab === '速览' && (
              <>
                <h2>{d.impression && !d.card.structured ? '历史笔记摘录' : 'First Impression'}</h2>
                {d.impression ? (
                  <Markdown outline text={d.impression} />
                ) : (
                  <p>尚无速览。可直接阅读原文，或运行 First Impression 建立第一印象。</p>
                )}
                <PaperJournalLinks binding={binding} paper={d.card.paperId} open={openJournal} openNotes={openNotes}/>
                {Object.keys(d.card.metadata).length > 0 && (
                  <dl className="rd-meta">
                    {Object.entries(d.card.metadata).map(([k, v]) => (
                      <React.Fragment key={k}>
                        <dt>{k}</dt>
                        <dd>{Array.isArray(v) ? v.join(' · ') : String(v)}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                )}
                {d.materials.length > 0 && (
                  <div className="rd-block">
                    <h3>阅读材料</h3>
                    {d.materials.map((m, i) => (
                      <p key={i}>
                        {m.related ? '关联 · ' : ''}
                        <AssetLink url={m.url}>{m.label}</AssetLink>
                      </p>
                    ))}
                  </div>
                )}
              </>
            )}
            {tab === '原文' && (
              <>
                <div className="rd-tools">
                  <label>
                    <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} />{' '}
                    与笔记分屏
                  </label>
                </div>
                <Source
                  {...{ call, d, asset, where, setWhere, run }}
                  withNote={split}
                  openPdf={(page) => jumpToPdf({ page: page || 1 })}
                />
              </>
            )}
            {tab === '笔记' && <NoteEditor {...{ d, call, mutate, asset }} action={actionControl} />}
            {tab === '洞察' && (
              <Insights {...{ d, selection, selectionPage: picked.page, call, mutate, cards }} action={actionControl} />
            )}
            {tab === '相关工作' && (
              <>
                <form
                  className="lw-search"
                  onSubmit={(e) => {
                    e.preventDefault()
                    mutate('related', { query: relatedQuery })
                  }}
                >
                  <input
                    aria-label="相关研究问题"
                    placeholder="可选：聚焦一个研究问题"
                    value={relatedQuery}
                    onChange={(e) => setRelatedQuery(e.target.value)}
                  />
                  <button>查找相关论文</button>
                </form>
                {!d.state.related.length && <p className="lw-empty">点击「查找相关论文」，按当前论文或输入的问题检索馆藏。</p>}
                {d.state.related.map((r) => (
                  <section key={r.id} className="rd-block">
                    <button className="lw-link" onClick={() => open(r.id, '速览')}>
                      {r.title}
                    </button>
                    <p>{r.summary}</p>
                    <small>{r.hits.join(' · ')}</small>
                  </section>
                ))}
              </>
            )}
            {tab === '比较' && <Comparison {...{ d, cards, mutate, call, open }} action={actionControl} />}
            {tab === '历史' && <History {...{ call, d, asset }} />}
            {tab === '讨论' && <Discussion {...{ call, d, record, selectAgent }} />}
            <PdfBindDialog
              open={bindOpen}
              close={() => setBindOpen(false)}
              call={call}
              binding={binding}
              paperId={id}
              src={d.src}
              onBound={async () => {
                stamp.current = ''
                await pull()
                refresh()
                setTab('PDF')
              }}
            />
          </>
        )}
      </main>
      <PrimaryConversation>
        <div className="lw-chat-body" onClickCapture={handleCitationClickCapture}>
          <AgentConversation
            key={sid}
            session={{ id: sid, root: root || '' }}
            workspaceOrigin={{
              workspace: 'library',
              module: 'paper',
              label: 'Library · 论文',
              entityId: id,
              entityTitle: d?.card?.title || '',
            }}
            workspaceContext={{
              workspace: 'library',
              module: 'paper',
              entityId: id,
              entityTitle: d?.card?.title || '',
              excerpts,
              extra: {
                view: tab,
                page: pdfPage,
                selection: followed?.text || '',
              },
            }}
            contextStrip={
              <>
                <div className="acw-ctx-row">
                  <span className="acw-ctx-tag">
                    {tab === 'PDF' && d?.src?.pdf ? `PDF · p.${pdfPage}` : tab}
                  </span>
                  <span className="acw-ctx-text is-strong" title={d?.card?.title || '论文对话'}>
                    {d?.card?.title || '正在读取论文…'}
                  </span>
                  <div className="acw-ctx-tools">
                    <PromptPin id="paper.session" label="论文对话 Prompt" />
                    <select
                      className="acw-ctx-select"
                      aria-label="论文划词模式"
                      title="划词引用模式：自动跟随（1 段）或手动追加"
                      value={quoteMode}
                      onChange={(e) => changeQuoteMode(e.target.value)}
                    >
                      <option value="auto">划词: 跟随</option>
                      <option value="manual">划词: 手动</option>
                    </select>
                  </div>
                </div>
                {followed?.text && (
                  <div className="acw-ctx-subline" title={followed.text}>
                    {followed.page ? (
                      <button
                        type="button"
                        className="acw-ctx-mini-btn"
                        onClick={() =>
                          jumpToPdf({
                            page: followed.page,
                            block: followed.block,
                            quote: followed.text.slice(0, 120),
                          })
                        }
                      >
                        第 {followed.page} 页
                      </button>
                    ) : (
                      <span className="acw-ctx-tag">选区</span>
                    )}
                    <span>
                      {followed.text.slice(0, 96)}
                      {followed.text.length > 96 ? '…' : ''}
                    </span>
                    <button
                      type="button"
                      className="acw-ctx-mini-btn"
                      title="固定到手动引用列表"
                      onClick={() => appendExcerpt(followed)}
                    >
                      固定
                    </button>
                  </div>
                )}
                {quoteError && (
                  <span className="acw-ctx-alert" role="alert">
                    {quoteError}
                  </span>
                )}
              </>
            }
            excerpts={excerpts.map((item, idx) => ({
              id: idx,
              label: item.page ? `p.${item.page} · ${item.text.slice(0, 26)}` : item.text.slice(0, 32),
              text: item.text,
            }))}
            onRemoveExcerpt={(idx) => updateExcerpts(excerpts.filter((_, i) => i !== idx))}
            onClearExcerpts={() => updateExcerpts([])}
            quickActions={
              d
                ? [
                    {
                      id: 'paper-read',
                      label: sendingPrompt === 'read' ? '发送中…' : '论文导读',
                      title: '直接在对话流中按科研导读框架精讲论文并附带可点击 PDF 引用',
                      mode: 'callback',
                      disabled: actionDisabled || !!sendingPrompt,
                      onTrigger: () => sendChatPrompt('read'),
                    },
                    {
                      id: 'paper-explain',
                      label: sendingPrompt === 'explain' ? '发送中…' : '解释选区',
                      title: hasQuoteForChat
                        ? '在对话流中精讲当前划选/引用的 PDF 片段'
                        : '先在左侧 PDF 划词或追加引用后再解释',
                      mode: 'callback',
                      tone: hasQuoteForChat ? 'accent' : 'default',
                      disabled: actionDisabled || !!sendingPrompt || !hasQuoteForChat,
                      onTrigger: () => sendChatPrompt('explain'),
                    },
                    {
                      id: 'paper-verify',
                      label: '核验依据',
                      title: '在对话流中核验当前选区或核心主张并附带 PDF 引用',
                      mode: 'callback',
                      disabled: actionDisabled || !!sendingPrompt,
                      onTrigger: () => sendChatPrompt('verify'),
                    },
                    {
                      id: 'paper-note',
                      label: active?.kind === 'note' && active?.trigger === 'chat-note' ? '停止笔记' : '总结笔记',
                      title: '生成结构化论文阅读笔记',
                      mode: 'callback',
                      tone: active?.kind === 'note' && active?.trigger === 'chat-note' ? 'danger' : 'default',
                      disabled:
                        active?.kind === 'note' && active?.trigger === 'chat-note'
                          ? canceling
                          : actionDisabled || busyAny,
                      onTrigger: () =>
                        active?.kind === 'note' && active?.trigger === 'chat-note'
                          ? cancel()
                          : run('note', '', { trigger: 'chat-note' }),
                    },
                    {
                      id: 'paper-impression',
                      label:
                        active?.kind === 'impression' && active?.trigger === 'chat-impression' ? '停止速览' : '速览',
                      title: '生成 5 维 First Impression 速览卡',
                      mode: 'callback',
                      tone:
                        active?.kind === 'impression' && active?.trigger === 'chat-impression' ? 'danger' : 'default',
                      disabled:
                        active?.kind === 'impression' && active?.trigger === 'chat-impression'
                          ? canceling
                          : actionDisabled || busyAny,
                      onTrigger: () =>
                        active?.kind === 'impression' && active?.trigger === 'chat-impression'
                          ? cancel()
                          : run('impression', '', { trigger: 'chat-impression' }),
                    },
                    {
                      id: 'paper-insight',
                      label: active?.kind === 'insight' && active?.trigger === 'chat-insight' ? '停止提取' : '提洞察',
                      title: '提炼跨论文启发与方法洞察',
                      mode: 'callback',
                      tone: active?.kind === 'insight' && active?.trigger === 'chat-insight' ? 'danger' : 'default',
                      disabled:
                        active?.kind === 'insight' && active?.trigger === 'chat-insight'
                          ? canceling
                          : actionDisabled || busyAny,
                      onTrigger: () =>
                        active?.kind === 'insight' && active?.trigger === 'chat-insight'
                          ? cancel()
                          : run('insight', '', { trigger: 'chat-insight' }),
                    },
                  ]
                : []
            }
            onTimelineLinkClick={(href) => {
              const parsed = parseCitationHref(href)
              if (!parsed) return false
              jumpToPdf(parsed)
              return true
            }}
          />
        </div>
      </PrimaryConversation>
    </>
  )
}
export function ResearchDesk({ workspaceSession, binding, ctx, ordinary, onAgents, onMail, onPersonal, SessionProvider, renderSlot }) {
  const [cards, setCards] = useState(null),
    [error, setError] = useState(''),
    [folder, setFolder] = useState(''),
    [stage, setStage] = useState(stages[0]),
    [query, setQuery] = useState(''),
    [limit, setLimit] = useState(35),
    [selected, setSelected] = useState([])
  const [id, setId] = useState(sessionStorage.getItem('siling.currentPaper') || ''),
    [tab, setTab] = useState(() => sessionStorage.getItem('siling.currentTab') || '速览')
  const readPaperChat = useCallback((paperId) => {
    if (!paperId) return ''
    return sessionStorage.getItem('siling.paperChat.' + paperId) || 'siling-paper-' + paperId
  }, [])
  const [paperChat, setPaperChat] = useState(() => readPaperChat(sessionStorage.getItem('siling.currentPaper') || ''))
  const areaKey = 'siling.area.' + workspaceSession
  const listPosition = useRef(0)
  const returnFocus = useRef(null)
  useEffect(() => { setLimit(35) }, [query, stage])
  const fromJournal = /^siling-journal-[a-f0-9-]{36}$/.test(workspaceSession)
  const fromNotes = /^siling-notes-[a-f0-9-]{36}$/.test(workspaceSession)
  const fromNews = /^siling-news-[a-f0-9-]{36}$/.test(workspaceSession)
  const fromClip = /^siling-clip-[a-f0-9-]{36}$/.test(workspaceSession)
  const fromMeeting = /^siling-meeting-[a-f0-9-]{36}$/.test(workspaceSession)
  const fromSurvey = /^siling-survey-([a-f0-9-]{36})$/.exec(workspaceSession)
  const [section, setSection] = useState(() => {
    const pendingSection = sessionStorage.getItem('siling.pendingSection')
    if (pendingSection) {
      sessionStorage.removeItem('siling.pendingSection')
      return pendingSection
    }
    if (window.location.hash === '#section=clip') {
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
      } catch {
        // ignore history error
      }
      return 'clip'
    }
    if (window.location.hash === '#section=meeting') {
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
      } catch {
        // ignore history error
      }
      return 'meeting'
    }
    if (window.location.hash === '#section=scratchpad') {
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
      } catch {
        // ignore history error
      }
      return 'scratchpad'
    }
    if (fromJournal) return 'journal'
    if (fromNotes) return 'notes'
    if (fromNews) return 'news'
    if (fromClip) return 'clip'
    if (fromMeeting) return 'meeting'
    if (fromSurvey) return 'survey'
    const storedArea = sessionStorage.getItem(areaKey)
    if (storedArea) return storedArea
    if (sessionStorage.getItem('siling.currentPaper')) return 'papers'
    try {
      const last = localStorage.getItem('siling.workspace.lastSection')
      if (last && ['papers', 'journal', 'notes', 'scratchpad', 'clip', 'meeting', 'news', 'survey', 'prompts'].includes(last)) return last
    } catch {
      // ignore storage error
    }
    return 'papers'
  })
  const [clipEnabled, setClipEnabled] = useState(true)
  const [clipCount, setClipCount] = useState(0)
  const [scratchpadCount, setScratchpadCount] = useState(0)
  useEffect(() => {
    const onClipCfg = (e) => {
      const cfg = e?.detail
      if (cfg && typeof cfg.enabled === 'boolean') {
        setClipEnabled(cfg.enabled)
      }
    }
    window.addEventListener('siling:clip-config-changed', onClipCfg)
    return () => window.removeEventListener('siling:clip-config-changed', onClipCfg)
  }, [])
  const [meetingRecState, setMeetingRecState] = useState({ recording: false, elapsedMs: 0 })
  const [clipChatOverride, setClipChatOverride] = useState(() => (fromClip ? workspaceSession : ''))
  const [activeClipChat, setActiveClipChat] = useState(() => (fromClip ? workspaceSession : ''))
  const [meetingChatOverride, setMeetingChatOverride] = useState(() => (fromMeeting ? workspaceSession : ''))
  const [activeMeetingChat, setActiveMeetingChat] = useState(() => (fromMeeting ? workspaceSession : ''))
  const [selectedSurveyId, setSelectedSurveyId] = useState(() => fromSurvey?.[1] || '')
  const [activeSurveyId, setActiveSurveyId] = useState(
    () => fromSurvey?.[1] || sessionStorage.getItem('siling.survey.active') || '',
  )
  const lastClipFocusSeq = useRef(null)
  const lastMeetingFocusSeq = useRef(null)
  const journal = section === 'journal'
  const notes = section === 'notes'
  const scratchpad = section === 'scratchpad'
  const news = section === 'news'
  const clip = section === 'clip'
  const meeting = section === 'meeting'
  const survey = section === 'survey'
  const prompts = section === 'prompts'
  const [newsChat, setNewsChat] = useState(() => {
    if (fromNews) return workspaceSession
    const key = areaKey + '.newsChat'
    const value = sessionStorage.getItem(key) || 'siling-news-' + crypto.randomUUID()
    sessionStorage.setItem(key, value)
    return value
  })
  const [chat, setJournalChat] = useState(() => {
    if (fromJournal) return workspaceSession
    const key = areaKey + '.chat'
    const value = sessionStorage.getItem(key) || 'siling-journal-' + crypto.randomUUID()
    sessionStorage.setItem(key, value)
    return value
  })
  const [notesChat, setNotesChat] = useState(() => {
    if (fromNotes) return workspaceSession
    const key = areaKey + '.notesChat'
    const value = sessionStorage.getItem(key) || 'siling-notes-' + crypto.randomUUID()
    sessionStorage.setItem(key, value)
    return value
  })
  const {
    select: selectAgent,
    registerPrimary,
    registerSearchChat,
    primaryVisible,
  } = useAgentPage(
    folder,
    survey ? '调研对话' : news ? '资讯对话' : journal ? '日志对话' : notes ? '笔记对话' : clip ? '剪藏对话' : meeting ? '会议助手' : scratchpad || prompts ? '' : id ? '论文对话' : '',
    journal || notes || news || survey ? undefined : clip || meeting ? true : scratchpad || prompts ? false : Boolean(id),
    !journal && !notes && !scratchpad && !news && !clip && !meeting && !survey && !prompts && id && tab === 'PDF' ? 'docked' : 'floating',
  )
  const search = useCatalogSearch({ ctx, binding, folder, registerSearchChat })
  const inspector = usePromptInspector()
  const [promptFocus, setPromptFocus] = useState(() => {
    const pendingId = sessionStorage.getItem('siling.pendingPrompt')
    if (pendingId) {
      sessionStorage.removeItem('siling.pendingPrompt')
      return { id: pendingId, tab: 'Prompt 编辑', seq: Date.now() }
    }
    return null
  })
  function area(value) {
    sessionStorage.setItem(areaKey, value)
    try {
      localStorage.setItem('siling.workspace.lastSection', value)
    } catch {
      // ignore storage error
    }
    setSection(value)
  }
  function openJournal(documentId) {
    if (documentId) sessionStorage.setItem('siling.journal.' + chat + '.id',documentId)
    area('journal')
  }
  function openNotes(documentId) {
    if (documentId) sessionStorage.setItem('siling.notes.' + notesChat + '.id', documentId)
    area('notes')
  }
  const refresh = useCallback(
    async (force = false) => {
      try {
        const v = await api(binding, force ? 'refresh' : 'list')
        setCards(v.cards)
        setFolder(v.root)
        setError('')
      } catch (e) {
        setError(e.message)
      }
    },
    [binding],
  )
  useEffect(() => {
    if (cards && id && !cards.some((c) => c.id === id)) {
      setId('')
      sessionStorage.removeItem('siling.currentPaper')
    }
  }, [cards, id])
  useEffect(() => {
    refresh()
    const t = setInterval(() => {
      if (!document.hidden) refresh()
    }, 6500)
    return () => clearInterval(t)
  }, [refresh])
  useEffect(() => {
    let alive = true
    const loadClipMeta = () => {
      clipApi(binding, 'view')
        .then((res) => {
          if (!alive || res.unchanged) return
          if (res.config) setClipEnabled(res.config.enabled !== false)
          setClipCount(res.basket?.items?.length || 0)
          if (typeof res.focusSeq === 'number') {
            if (lastClipFocusSeq.current !== null && res.focusSeq > lastClipFocusSeq.current) {
              area('clip')
              setTimeout(() => {
                window.dispatchEvent(new CustomEvent('siling:clip-updated'))
                window.dispatchEvent(new CustomEvent('siling:clip-focus-input'))
              }, 80)
            }
            lastClipFocusSeq.current = res.focusSeq
          }
        })
        .catch(() => {})
    }
    loadClipMeta()
    const timer = setInterval(() => {
      if (!document.hidden) loadClipMeta()
    }, 3500)
    const applyLibraryDeepLinkHash = () => {
      const rawHash = String(window.location.hash || '')
      if (rawHash === '#section=clip') {
        area('clip')
        try {
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
        } catch {
          // ignore
        }
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('siling:clip-updated'))
          window.dispatchEvent(new CustomEvent('siling:clip-focus-input'))
        }, 80)
        return
      }
      if (rawHash === '#section=meeting') {
        area('meeting')
        try {
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
        } catch {
          // ignore
        }
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('siling:meeting-updated'))
        }, 80)
        return
      }
      if (rawHash === '#section=scratchpad') {
        area('scratchpad')
        try {
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
        } catch {
          // ignore
        }
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('siling:scratchpad-focus'))
        }, 80)
        return
      }
      if (rawHash.startsWith('#workspace=library&')) {
        const hp = new URLSearchParams(rawHash.slice(1))
        const targetPaper = (hp.get('paper') || '').trim()
        const targetTab = (hp.get('tab') || '').trim()
        const targetSection = (hp.get('section') || '').trim()
        const targetDoc = (hp.get('doc') || '').trim()
        const targetPage = (hp.get('page') || '').trim()
        try {
          window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#workspace=library`)
        } catch {
          // ignore
        }
        if (targetPaper) {
          area('papers')
          setId(targetPaper)
          sessionStorage.setItem('siling.currentPaper', targetPaper)
          if (targetTab && tabs.includes(targetTab)) {
            setTab(targetTab)
            sessionStorage.setItem('siling.currentTab', targetTab)
          }
          return
        }
        if (targetSection && ['papers', 'journal', 'notes', 'scratchpad', 'clip', 'meeting', 'news', 'survey', 'prompts'].includes(targetSection)) {
          if (targetSection === 'notes') {
            openNotes(targetDoc || undefined)
          } else if (targetSection === 'journal') {
            openJournal(targetDoc || undefined)
          } else if (targetSection === 'scratchpad') {
            if (targetPage) {
              try {
                sessionStorage.setItem('siling.scratchpad.pendingPageId', targetPage)
              } catch {
                // ignore
              }
            }
            area('scratchpad')
            setTimeout(() => {
              window.dispatchEvent(new CustomEvent('siling:scratchpad-focus', { detail: { pageId: targetPage } }))
            }, 80)
          } else {
            area(targetSection)
          }
          if (targetSection === 'clip') {
            setTimeout(() => {
              window.dispatchEvent(new CustomEvent('siling:clip-updated'))
            }, 80)
          }
        }
      }
    }
    applyLibraryDeepLinkHash()
    const onHash = () => applyLibraryDeepLinkHash()
    const loadMeetingMeta = () => {
      meetingApi(binding, 'recordStatus')
        .then((st) => {
          if (!alive) return
          const recActive = Boolean(st.recorder?.reachable && (st.recorder.state === 'recording' || st.recorder.state === 'paused'))
          setMeetingRecState((prev) =>
            prev.recording === recActive && Math.abs((prev.elapsedMs || 0) - Number(st.recorder?.elapsedMs || 0)) < 900
              ? prev
              : { recording: recActive, elapsedMs: Number(st.recorder?.elapsedMs || 0) },
          )
          if (typeof st.focusSeq === 'number') {
            if (lastMeetingFocusSeq.current !== null && st.focusSeq > lastMeetingFocusSeq.current) {
              area('meeting')
              setTimeout(() => window.dispatchEvent(new CustomEvent('siling:meeting-updated')), 80)
            }
            lastMeetingFocusSeq.current = st.focusSeq
          }
        })
        .catch(() => {})
    }
    loadMeetingMeta()
    const meetingTimer = setInterval(() => {
      if (!document.hidden) loadMeetingMeta()
    }, 3000)
    const loadScratchpadMeta = () => {
      scratchpadApi(binding, 'view')
        .then((res) => {
          if (!alive) return
          setScratchpadCount(Number(res?.nonEmptyCount) || 0)
        })
        .catch(() => {})
    }
    loadScratchpadMeta()
    const unsubScratchpad = subscribeWorkspaceUpdates((detail) => {
      if (detail?.workspace === 'library' && detail?.module === 'scratchpad') {
        loadScratchpadMeta()
      }
    })
    window.addEventListener('siling:clip-updated', loadClipMeta)
    window.addEventListener('focus', loadClipMeta)
    window.addEventListener('focus', loadMeetingMeta)
    window.addEventListener('focus', loadScratchpadMeta)
    window.addEventListener('hashchange', onHash)
    return () => {
      alive = false
      clearInterval(timer)
      clearInterval(meetingTimer)
      unsubScratchpad?.()
      window.removeEventListener('siling:clip-updated', loadClipMeta)
      window.removeEventListener('focus', loadClipMeta)
      window.removeEventListener('focus', loadMeetingMeta)
      window.removeEventListener('focus', loadScratchpadMeta)
      window.removeEventListener('hashchange', onHash)
    }
  }, [binding])
  const open = (nextId, nextTab, explicitChat) => {
    area('papers')
    setId(nextId)
    sessionStorage.setItem('siling.currentPaper', nextId)
    const nextChat = explicitChat || readPaperChat(nextId)
    sessionStorage.setItem('siling.paperChat.' + nextId, nextChat)
    setPaperChat(nextChat)
    const resolvedTab = nextTab || (cards?.find((c) => c.id === nextId)?.hasPdf ? 'PDF' : '速览')
    setTab(resolvedTab)
    sessionStorage.setItem('siling.currentTab', resolvedTab)
  }
  const updateTab = useCallback((nextTab) => {
    setTab(nextTab)
    sessionStorage.setItem('siling.currentTab', nextTab)
  }, [])
  const home = (f) => {
    if (f !== stage) listPosition.current = 0
    area('papers')
    setStage(f)
    setId('')
    setPaperChat('')
    sessionStorage.removeItem('siling.currentPaper')
  }
  useEffect(() => {
    const meta = journal
      ? { sessionId: chat, kind: 'journal', paperId: '', scopeLabel: '仅日志对话', newLabel: '新建日志对话' }
      : notes
        ? { sessionId: notesChat, kind: 'notes', paperId: '', scopeLabel: '仅笔记对话', newLabel: '新建笔记对话' }
        : news
          ? { sessionId: newsChat, kind: 'news', paperId: '', scopeLabel: '仅资讯对话', newLabel: '新建资讯对话' }
          : clip
            ? {
                sessionId: clipChatOverride || activeClipChat,
                kind: 'clip',
                paperId: '',
                scopeLabel: '仅剪藏对话',
                newLabel: '新建剪藏对话',
              }
            : meeting
              ? {
                  sessionId: meetingChatOverride || activeMeetingChat,
                  kind: 'meeting',
                  paperId: '',
                  scopeLabel: '仅会议助手',
                  newLabel: '新建会议对话',
                }
            : survey
              ? {
                  sessionId: activeSurveyId ? 'siling-survey-' + activeSurveyId : '',
                  kind: 'survey',
                  paperId: '',
                  scopeLabel: '仅调研对话',
                  newLabel: '新建自由对话',
                }
              : section === 'papers' && id
                ? {
                    sessionId: paperChat || 'siling-paper-' + id,
                    kind: 'paper',
                    paperId: id,
                    scopeLabel: '仅本篇论文',
                    newLabel: '新建论文讨论',
                  }
                : { sessionId: '', kind: 'catalog', paperId: '', scopeLabel: '仅论文库对话', newLabel: '新建论文库对话' }
    registerPrimary(meta, {
      onNewSession() {
        if (journal) {
          const next = 'siling-journal-' + crypto.randomUUID()
          sessionStorage.setItem(areaKey + '.chat', next)
          setJournalChat(next)
          return
        }
        if (notes) {
          const next = 'siling-notes-' + crypto.randomUUID()
          sessionStorage.setItem(areaKey + '.notesChat', next)
          setNotesChat(next)
          return
        }
        if (news) {
          const next = 'siling-news-' + crypto.randomUUID()
          sessionStorage.setItem(areaKey + '.newsChat', next)
          setNewsChat(next)
          return
        }
        if (clip) {
          const next = 'siling-clip-' + crypto.randomUUID()
          setClipChatOverride(next)
          setActiveClipChat(next)
          return
        }
        if (meeting) {
          const next = 'siling-meeting-' + crypto.randomUUID()
          setMeetingChatOverride(next)
          setActiveMeetingChat(next)
          return
        }
        if (survey) {
          selectAgent('general', true)
          return
        }
        if (section === 'papers' && id) {
          const next = 'siling-paper-' + id + '-' + crypto.randomUUID()
          sessionStorage.setItem('siling.paperChat.' + id, next)
          setPaperChat(next)
          return
        }
        selectAgent('catalog', true)
      },
      onOpenSession(sid, itemMeta) {
        if (!itemMeta) return
        if (itemMeta.kind === 'paper' && itemMeta.paperId) {
          open(itemMeta.paperId, undefined, sid)
          return
        }
        if (itemMeta.kind === 'journal') {
          sessionStorage.setItem(areaKey + '.chat', sid)
          setJournalChat(sid)
          area('journal')
          return
        }
        if (itemMeta.kind === 'notes') {
          sessionStorage.setItem(areaKey + '.notesChat', sid)
          setNotesChat(sid)
          area('notes')
          return
        }
        if (itemMeta.kind === 'news') {
          sessionStorage.setItem(areaKey + '.newsChat', sid)
          setNewsChat(sid)
          area('news')
          return
        }
        if (itemMeta.kind === 'clip') {
          setClipChatOverride(sid)
          setActiveClipChat(sid)
          area('clip')
          return
        }
        if (itemMeta.kind === 'meeting') {
          setMeetingChatOverride(sid)
          setActiveMeetingChat(sid)
          area('meeting')
          return
        }
        if (itemMeta.kind === 'survey' && itemMeta.surveyId) {
          sessionStorage.setItem('siling.survey.active', itemMeta.surveyId)
          setSelectedSurveyId(itemMeta.surveyId)
          setActiveSurveyId(itemMeta.surveyId)
          area('survey')
        }
      },
      paperTitleById(paperId) {
        return cards?.find((c) => c.id === paperId)?.title || ''
      },
    })
  }, [
    registerPrimary,
    journal,
    notes,
    news,
    clip,
    meeting,
    survey,
    section,
    id,
    chat,
    notesChat,
    newsChat,
    clipChatOverride,
    activeClipChat,
    meetingChatOverride,
    activeMeetingChat,
    activeSurveyId,
    paperChat,
    areaKey,
    cards,
    selectAgent,
  ])
  useEffect(() => {
    return inspector.registerHandlers({
      onOpenPrompt(promptId) {
        area('prompts')
        if (promptId) {
          setPromptFocus({ id: promptId, tab: 'Prompt 编辑', seq: Date.now() })
        }
      },
      onLocateSlot(slot) {
        const nav = slot?.visual?.navigateTo || {}
        if (nav.section === 'journal') {
          openJournal()
          if (nav.assistantTab) setTimeout(() => selectAgent(nav.assistantTab), 80)
          return ''
        }
        if (nav.section === 'notes') {
          openNotes()
          if (nav.assistantTab) setTimeout(() => selectAgent(nav.assistantTab), 80)
          return ''
        }
        if (nav.section === 'news') {
          area('news')
          if (nav.assistantTab) setTimeout(() => selectAgent(nav.assistantTab), 80)
          return ''
        }
        if (nav.section === 'clip') {
          area('clip')
          return ''
        }
        if (nav.section === 'meeting') {
          area('meeting')
          return ''
        }
        if (nav.section === 'survey') {
          area('survey')
          if (nav.assistantTab) setTimeout(() => selectAgent(nav.assistantTab), 80)
          return ''
        }
        if (nav.section === 'personal') {
          onPersonal?.()
          return ''
        }
        if (nav.paper) {
          const targetId = id || cards?.[0]?.id
          if (!targetId) {
            home(stages[0])
            return '当前论文库暂无论文，无法打开论文详情页'
          }
          open(targetId, nav.tab || '速览')
          if (nav.assistantTab) setTimeout(() => selectAgent(nav.assistantTab), 120)
          return ''
        }
        home(stages[0])
        if (nav.searchMode) search.setMode(nav.searchMode)
        if (nav.assistantTab) setTimeout(() => selectAgent(nav.assistantTab), 80)
        return ''
      },
    })
  }, [inspector, id, cards, stage, selectAgent, search])
  async function compareByIds(paperIds) {
    if (!Array.isArray(paperIds) || paperIds.length < 2) return
    try {
      await api(binding, 'matrix', {
        paper: paperIds[0],
        papers: paperIds,
        dimensions: ['研究问题', '技术机制', '实验协议与依据', '实质增量与局限'],
      })
      open(paperIds[0], '比较')
    } catch (e) {
      setError(e.message)
    }
  }
  async function compare() {
    await compareByIds(selected)
  }
  return (
    <>
      <header className="lw-top rd-catalog-bar">
        <WorkspaceSwitcher
          active="library"
          onOrdinary={ordinary}
          onLibrary={() => home(stages[0])}
          onAgents={onAgents}
          onMail={onMail}
          onPersonal={onPersonal}
          compact
        />
        <nav className="lw-nav" aria-label="论文库导航">
          {stages.map((f) => (
            <button key={f} aria-current={section === 'papers' && !id && stage === f ? 'page' : undefined} onClick={() => home(f)}>
              {f}
              <small>{cards?.filter((c) => f === stages[0] || c.status === f).length}</small>
            </button>
          ))}
          <button className="rd-nav-section" aria-current={journal ? 'page' : undefined} onClick={() => openJournal()}>具身日志</button>
          <button aria-current={notes ? 'page' : undefined} onClick={() => openNotes()}>普通笔记</button>
          <button
            aria-current={scratchpad ? 'page' : undefined}
            title="随手记：类似 VS Code 临时标签页，热退出自动保存（全局快捷键 ⌥N）"
            onClick={() => area('scratchpad')}
          >
            随手记
            {scratchpadCount > 0 && <small>{scratchpadCount}</small>}
          </button>
          {(clipEnabled || clip) && (
            <button aria-current={clip ? 'page' : undefined} onClick={() => area('clip')}>
              随手剪藏
              {clipCount > 0 && <small>{clipCount}</small>}
            </button>
          )}
          <button
            className={meetingRecState.recording ? 'mv-nav-recording' : undefined}
            aria-current={meeting ? 'page' : undefined}
            onClick={() => area('meeting')}
          >
            会议语音
            {meetingRecState.recording && <small className="mv-nav-rec-dot">● 录音中</small>}
          </button>
          <button aria-current={news ? 'page' : undefined} onClick={() => area('news')}>每日资讯</button>
          <button aria-current={survey ? 'page' : undefined} onClick={() => area('survey')}>深度调研</button>
          <button aria-current={prompts ? 'page' : undefined} onClick={() => area('prompts')}>Prompt 管理</button>
        </nav>
        <div className="rd-tools">
          <button
            className="qc-nav-toggle"
            aria-pressed={clipEnabled}
            title={clipEnabled ? '点击关闭「随手剪藏」入口（可随时重新开启）' : '点击开启「随手剪藏」跨端划词笔记功能'}
            onClick={async () => {
              const next = !clipEnabled
              try {
                const res = await clipApi(binding, 'config', { enabled: next })
                setClipEnabled(res.config.enabled)
                if (!next && clip) area('papers')
                else if (next) area('clip')
              } catch (e) {
                setError(e.message)
              }
            }}
          >
            {clipEnabled ? '剪藏: 开' : '剪藏: 关'}
          </button>
          <button className="rd-import" aria-label="导入论文" title="导入论文" disabled={!folder} onClick={() => selectAgent('add')}><span aria-hidden="true">＋</span><span>导入论文</span></button>
          <PromptPin id="queue.add" label="导入待读" />
          <WorkspaceToolbarActions workspace="library" />
        </div>
      </header>
      <WorkspaceFrame className="rd-shell">
        <PromptInspectBanner />
        {error && (
          <div role="alert" className="lw-error">
            {error} <button onClick={() => refresh(true)}>重新加载</button>
          </div>
        )}
        {prompts ? (
          <PromptsView
            binding={binding}
            focusRequest={promptFocus}
            onLocateSlot={(slot) => inspector.locateSlot(slot)}
            onStartInspect={() => {
              if (id && cards?.some((c) => c.id === id)) area('papers')
              else home(stages[0])
              inspector.startInspect()
            }}
          />
        ) : survey ? (
          <SurveyView
            key={selectedSurveyId || 'default'}
            binding={binding}
            folder={folder}
            ctx={ctx}
            SessionProvider={SessionProvider}
            renderSlot={renderSlot}
            initialSurveyId={selectedSurveyId || fromSurvey?.[1] || ''}
            openPaper={open}
            openJournal={openJournal}
            openNotes={openNotes}
            refreshCatalog={refresh}
            comparePapers={compareByIds}
            openAssistant={() => selectAgent('main')}
            onSurveyChange={setActiveSurveyId}
          />
        ) : news ? (
          <NewsView {...{binding,folder,ctx,SessionProvider,renderSlot,primaryVisible}} chat={newsChat} existing={fromNews} discuss={() => selectAgent('main')}/>
        ) : clip ? (
          <ClipView
            binding={binding}
            ctx={ctx}
            chatOverride={clipChatOverride}
            onActiveChatChange={setActiveClipChat}
            SessionProvider={SessionProvider}
            renderSlot={renderSlot}
            onOpenNotes={openNotes}
            onOpenJournal={openJournal}
            onOpenAssistant={() => selectAgent('main')}
            onConfigChange={(cfg) => {
              if (cfg) setClipEnabled(cfg.enabled !== false)
            }}
          />
        ) : meeting ? (
          <MeetingView
            binding={binding}
            ctx={ctx}
            chatOverride={meetingChatOverride}
            onActiveChatChange={setActiveMeetingChat}
            SessionProvider={SessionProvider}
            renderSlot={renderSlot}
            onOpenJournal={openJournal}
            onOpenNotes={openNotes}
            onOpenAssistant={() => selectAgent('main')}
            onRecordingStateChange={setMeetingRecState}
          />
        ) : journal ? (
          <JournalView key="journal" {...{binding,chat,ctx,SessionProvider,renderSlot,cards}} openPaper={open} openAssistant={() => selectAgent('main')}/>
        ) : notes ? (
          <JournalView key="notes" {...{binding,ctx,SessionProvider,renderSlot,cards}} chat={notesChat} space={NOTES_SPACE} openPaper={open} openAssistant={() => selectAgent('main')}/>
        ) : scratchpad ? (
          <ScratchpadView
            binding={binding}
            onOpenNotes={openNotes}
            onOpenJournal={openJournal}
            onCountChange={setScratchpadCount}
          />
        ) : id && cards ? (
          <Reading
            key={id}
            {...{
              id,
              paperChat,
              binding,
              ctx,
              cards,
              tab,
              setTab: updateTab,
              open,
              refresh,
              SessionProvider,
              renderSlot,
              selectAgent,
              openJournal,
              openNotes,
            }}
            back={() => { returnFocus.current = id; home(stage) }}
            root={folder}
          />
        ) : (
          <main className="lw-main rd-catalog">
            {cards ? (
              <Library {...{ cards, stage, query, setQuery, search, limit, setLimit, open, selected, setSelected, compare }} showChat={() => selectAgent('search')} position={listPosition} returnFocus={returnFocus} />
            ) : (
              <p className="lw-loading" role="status">正在读取论文库…</p>
            )}
          </main>
        )}
      </WorkspaceFrame>
    </>
  )
}
