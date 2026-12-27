import React, { useCallback, useEffect, useRef, useState } from 'react'
import { AgentConversation, PrimaryConversation } from '../shell/agent-workspace.jsx'
import { Markdown } from '../shared/markdown.jsx'
import { SearchField } from '../shell/workbench.jsx'
import { PromptPin } from './prompt-inspector.jsx'
import { LibraryStripTabs } from './library-tabs.jsx'
import { subscribeWorkspaceUpdates } from '../agents/uaw-api.mjs'

const statusNames = { partial: '部分完成', completed: '已完成', succeeded: '已完成', failed: '失败', archived: '已归档', local: '本地文件' }
const sourceNames = { github_trending: 'GitHub Trending', hf_weekly: 'Hugging Face', reddit: 'Reddit', hacker_news: 'Hacker News', arxiv_preparation: 'arXiv', chinese_media: '中文媒体' }
const healthNames = { partial_count: '条目不足', partial_public_lists: '部分公开榜单可用', needs_repair: '待修复', healthy: '正常', ok: '正常', partial: '部分可用', failed: '失败', blocked: '受限' }
function timestamp(value) {
  const instant = new Date(value)
  return value && !Number.isNaN(instant.getTime()) ? instant.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '暂无记录'
}

function Collection({ task, health }) {
  return <section className="nw-collection" aria-label="采集与任务">
    <h2>{task.name || 'Codex 日报任务'}</h2>
    {task.error ? <p role="status">{task.error}</p> : <div className="nw-task">
      <span>{({ ACTIVE: '已启用', PAUSED: '已暂停' })[task.status] || task.status}</span>
      <span>{task.schedule || '自定义计划'}</span>
      <a href={task.manageUrl}>在 Codex 中管理任务 ↗</a>
    </div>}
    <h2>来源采集状态</h2>
    {health.sources.length ? <>
      <p className="lw-sub">最近更新 {timestamp(health.updated)}（北京时间）</p>
      <dl className="nw-sources">{health.sources.map((source) => <div key={source.id}>
        <dt>{sourceNames[source.id] || source.id}</dt>
        <dd><strong>{healthNames[source.state] || source.state || '状态未知'}</strong>
          {source.last_checked_at && <small>最近检查 {timestamp(source.last_checked_at)}</small>}
          {source.next_action && <span>{source.next_action}</span>}
        </dd>
      </div>)}</dl>
    </> : <p className="lw-empty">还没有来源采集记录。</p>}
  </section>
}

let sequence = 0
export function NewsView({ binding, chat, folder, ctx, SessionProvider, renderSlot, primaryVisible, existing, discuss }) {
  const key = 'siling.news.' + chat
  const [tab, setTab] = useState('日报')
  const [catalog, setCatalog] = useState(null)
  const [error, setError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [markError, setMarkError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('全部')
  const [pick, setPick] = useState(() => sessionStorage.getItem(key) || '')
  const [version, setVersion] = useState('archive')
  const [detail, setDetail] = useState(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [markBusy, setMarkBusy] = useState(false)
  const [connected, setConnected] = useState(false)
  useEffect(() => { if (primaryVisible && folder) setConnected(true) }, [primaryVisible, folder])
  const [indexOpen, setIndexOpen] = useState(false)
  const serial = useRef(0)
  const call = useCallback(async (op, data = {}, signal) => {
    const r = await fetch('api/siling.news', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: binding, op, ...data }), signal })
    const value = await r.json()
    if (!r.ok) throw Error(value.error || '资讯读取失败')
    return value
  }, [binding])
  const load = useCallback(async (force = false) => {
    const id = ++serial.current
    try {
      const result = await call('list', { force })
      if (id === serial.current) { setCatalog(result); setError('') }
    } catch (e) { if (id === serial.current) setError(e.message) }
  }, [call])
  useEffect(() => {
    load()
    const check = () => { if (!document.hidden) load() }
    const timer = setInterval(check, 60000)
    const unsubWs = subscribeWorkspaceUpdates({ workspace: 'library', module: 'news' }, () => load(true))
    window.addEventListener('focus', check)
    return () => { serial.current++; clearInterval(timer); unsubWs(); window.removeEventListener('focus', check) }
  }, [load])
  const rows = catalog?.rows || []
  const term = query.trim().toLowerCase()
  const visible = rows.filter((r) => (filter !== '未读' || !r.read) && (filter !== '收藏' || r.starred)
    && (!term || [r.date, r.title, r.lead].join(' ').toLowerCase().includes(term)))
  const row = visible.find((r) => r.date === pick) || visible[0]
  const date = row?.date
  const requested = date === pick ? version : 'archive'
  const lastRefresh = useRef(refreshKey)
  useEffect(() => {
    setDetail(null)
    setDetailError('')
    if (!date) return
    const controller = new AbortController()
    sequence = Math.max(sequence + 1, Math.round((performance.timeOrigin + performance.now()) * 1000))
    const force = lastRefresh.current !== refreshKey
    lastRefresh.current = refreshKey
    call('read', { date, version: requested, chat, sequence, force }, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setDetail({ ...result, requested }) })
      .catch((e) => { if (!controller.signal.aborted) setDetailError(e.message) })
    return () => controller.abort()
  }, [call, chat, date, requested, row?.updated, refreshKey])
  function choose(day, edition = 'archive') {
    setPick(day); setVersion(edition); setIndexOpen(false); setMarkError(''); sessionStorage.setItem(key, day)
  }
  function refresh() { load(true); setRefreshKey((n) => n + 1) }
  async function mark(field) {
    if (!row || markBusy) return
    setMarkBusy(true)
    setMarkError('')
    try {
      const done = await call('mark', { date, field, value: !row[field] })
      serial.current++
      setCatalog((c) => ({ ...c, rows: c.rows.map((r) => r.date === done.date ? { ...r, [done.field]: done.value } : r) }))
    } catch (e) { setMarkError(e.message) }
    finally { setMarkBusy(false) }
  }
  const report = tab === '日报' && detail && detail.date === date && detail.requested === requested ? detail : null
  const heading = report?.body.match(/^#\s+([^\n]+)\r?\n/)
  const body = heading ? report.body.slice(heading[0].length) : report?.body
  return <>
    <main className="lw-main nw-main" aria-label="每日资讯">
      <header className="lw-heading"><h1>每日资讯</h1><button onClick={refresh}>刷新</button></header>
      <LibraryStripTabs
        label="资讯视图"
        items={['日报', '采集与任务'].map((t) => ({ id: t, label: t }))}
        activeId={tab}
        onSelect={setTab}
      />
      {error && <p role="alert" className="lw-error">{error} <button onClick={refresh}>重试</button></p>}
      {!catalog && !error && <p className="lw-loading" role="status">正在读取日报归档…</p>}
      {catalog && (tab === '采集与任务' ? <Collection task={catalog.task} health={catalog.health}/> : <>
        {catalog.warnings.map((w) => <p role="status" className="lw-sub" key={w}>{w}</p>)}
        <button className="nw-directory" aria-expanded={indexOpen || !date}
          onClick={() => setIndexOpen(!indexOpen)}>浏览日报 · {visible.length}</button>
        <div className="nw-layout" data-index-open={indexOpen || !date}>
          <aside className="nw-index" aria-label="日报归档">
            <SearchField label="检索日报日期、标题或摘要" placeholder="日期、标题或摘要" value={query}
              onChange={setQuery} onReveal={() => setIndexOpen(true)} />
            <LibraryStripTabs
              label="日报筛选"
              size="sm"
              items={['全部', '未读', '收藏'].map((f) => ({ id: f, label: f }))}
              activeId={filter}
              onSelect={setFilter}
            />
            <div className="nw-dates">{visible.map((r) => <button key={r.date} aria-current={r.date === date ? 'page' : undefined}
              onClick={() => choose(r.date)}><strong>{r.date}</strong><small>{r.starred ? '★ ' : ''}{r.read ? '已读' : '未读'}</small>
              {r.lead && <span>{r.lead}</span>}</button>)}</div>
          </aside>
          <section className="nw-reader" aria-label="日报正文">{date ? <>
            <div className="nw-reader-head"><h2>{heading?.[1] || date}</h2>
              <button disabled={!report || !folder} onClick={discuss}>讨论本期</button>
              <PromptPin id="news.chat" label="每日资讯 Prompt" />
              <button disabled={markBusy} aria-pressed={row.read} onClick={() => mark('read')}>{row.read ? '标为未读' : '标为已读'}</button>
              <button disabled={markBusy} aria-pressed={row.starred} onClick={() => mark('starred')}>{row.starred ? '取消收藏' : '收藏日报'}</button></div>
            {markError && <p role="alert">{markError}</p>}
            <div className="nw-meta"><span>{statusNames[row.status] || row.status}</span>
              {row.papers != null && <span>{row.papers} 篇关联论文</span>}
              {report && (report.files.length > 1 || requested !== 'archive') && <label>版本 <select aria-label="日报版本"
                value={requested} onChange={(e) => choose(date, e.target.value)}>
                <option value="archive">归档版本</option>{report.files.map((name) => <option key={name}>{name}</option>)}</select></label>}</div>
            {detailError && <p role="alert" className="lw-error">{detailError} <button onClick={refresh}>重试</button></p>}
            {!report && !detailError && <p className="lw-loading" role="status">正在打开日报…</p>}
            {report && <>{report.warning && <p role="status">{report.warning}</p>}
              {body && <Markdown text={body} outline/>}
              {report.structured && <details className="rd-block" open={!report.body || undefined}><summary>历史结构化记录</summary>
                <pre className="rd-original">{JSON.stringify(report.structured, null, 2)}</pre></details>}
            </>}
          </> : <p className="lw-empty">{rows.length ? '没有符合筛选条件的日报。' : '当前归档还没有日报。'}</p>}</section>
        </div></>)}
    </main>
    <PrimaryConversation>
      {folder ? (
        <AgentConversation
          key={chat}
          session={{ id: chat, root: folder, existing: false }}
          pendingContext={!report}
          workspaceOrigin={{
            workspace: 'library',
            module: 'news',
            label: 'Library · 资讯',
            entityId: date || '',
            entityTitle: date || '每日资讯',
          }}
          workspaceContext={{
            workspace: 'library',
            module: 'news',
            entityId: date || '',
            entityTitle: date || '每日资讯',
            extra: { version: requested, chatSessionId: chat },
          }}
          quickActions={[
            {
              id: 'news-save-note',
              label: '提炼重点存笔记',
              mode: 'prefill',
              prompt: '提炼本期每日资讯中最有价值的研究与工程动态，直接保存到普通笔记「外部资料」。',
            },
            {
              id: 'news-add-queue',
              label: '论文加入待读',
              mode: 'prefill',
              prompt: '把本期日报里最值得精读的论文提取出来并直接加入待读清单。',
            },
            {
              id: 'news-mark-read',
              label: '标为已读/收藏',
              mode: 'send',
              prompt: '请将当前这期每日资讯标记为已读。',
            },
          ]}
          contextStrip={
            <div className="acw-ctx-row">
              <span className="acw-ctx-tag">每日资讯</span>
              <span
                className={'acw-ctx-text' + (report ? ' is-strong' : '')}
                title={report ? '当前日报 · ' + date : '选择一期日报即可追问'}
              >
                {report ? `当前日报 · ${date}` : '选择一期日报即可追问'}
              </span>
              <div className="acw-ctx-tools">
                <PromptPin id="news.chat" label="资讯对话 Prompt" />
              </div>
            </div>
          }
        />
      ) : (
        <p className="acw-loading" role="status">
          正在连接资讯助手…
        </p>
      )}
    </PrimaryConversation>
  </>
}
