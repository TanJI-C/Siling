import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SearchField } from '../shell/workbench.jsx'
import { filterCards, materials, parseQuery, quoteFilter, stages } from './catalog-query.mjs'
import { PromptPin } from './prompt-inspector.jsx'

const paths = {
  books: 'M4 4h4v16H4z M10 4h4v16h-4z M16 6l3-1 4 14-3 1z',
  filters: 'M3 7h7m4 0h7M3 17h11m4 0h3 M10 4v6m5 4v6',
  spark: 'm12 3 2 6 6 2-6 2-2 6-2-6-6-2 6-2z M19 2v4m-2-2h4',
  peek: 'M3 4h8l2 2h8v14h-8l-2-2H3z M12 7v10',
  chat: 'M4 4h16v12H9l-5 4z',
}
export function CatalogIcon({ name }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}
async function searchApi(session, op, chat, options = {}, signal) {
  const response = await fetch('api/siling.catalog-search', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, chat, ...options }),
  })
  const data = await response.json()
  if (!response.ok) throw Error(data.error || '无法连接检索会话')
  return data
}
const STRATEGY_LABELS = {
  auto: '智能分层',
  hierarchical: '粗筛→细筛',
  compact: '单轮精简',
}

function formatSearchStats(run) {
  const s = run?.stats
  if (!s) return ''
  const parts = []
  if (s.strategy === 'hierarchical') {
    const flow =
      s.shortlisted > 0
        ? `粗筛 ${s.total}→${s.shortlisted}${s.inspected ? `（细查 ${s.inspected}）` : ''}→命中 ${run.matches?.length ?? 0}`
        : `粗筛 ${s.total}→0`
    parts.push(flow)
  } else if (s.strategy === 'compact') {
    parts.push(`单轮精简 ${s.total}→${run.matches?.length ?? 0}`)
  }
  if (s.calls) parts.push(`${s.calls} 轮`)
  if (s.totalTokens) {
    const k = s.totalTokens >= 1000 ? `${(s.totalTokens / 1000).toFixed(1)}k` : String(s.totalTokens)
    parts.push(`${k} tok`)
  }
  if (s.durationMs) parts.push(`${(s.durationMs / 1000).toFixed(1)}s`)
  return parts.join(' · ')
}

function pendingStatusText(run) {
  const s = run?.stats
  if (run?.phase === 'coarse') return `正在粗筛 ${s?.total ?? ''} 篇论文索引…`
  if (run?.phase === 'fine')
    return `粗筛命中 ${s?.shortlisted ?? 0} 篇，正在细查 ${s?.inspected ?? s?.shortlisted ?? 0} 篇详细笔记…`
  if (run?.phase === 'ranking') return `正在精简语义排序 ${s?.total ?? ''} 篇候选论文…`
  return 'Agent 正在检索候选论文…'
}

export function useCatalogSearch({ ctx, binding, folder, registerSearchChat }) {
  const [mode, setMode] = useState('local'),
    [strategy, setStrategy] = useState(() => sessionStorage.getItem('siling.searchStrategy') || 'auto'),
    [run, setRun] = useState(null),
    [stopping, setStopping] = useState(false)
  const latest = useRef(null),
    activeRun = useRef(null),
    activeHold = useRef(null),
    canceledChats = useRef(new Set())
  useEffect(() => {
    sessionStorage.setItem('siling.searchStrategy', strategy)
  }, [strategy])
  useEffect(
    () => () => {
      latest.current = null
      activeRun.current = null
    },
    [],
  )
  function openChat() {
    const current = activeRun.current
    if (!current?.chat) return
    registerSearchChat(current.chat, !!current.sessionCreated)
  }
  async function start(query, stage, chosenStrategy = strategy) {
    const previous = activeRun.current
    if (previous && ['connecting', 'pending'].includes(previous.status)) {
      canceledChats.current.add(previous.chat)
      if (activeHold.current?.chat === previous.chat) {
        void activeHold.current.hold.binding?.session?.cancel?.().catch(() => {})
      }
      if (previous.started) void searchApi(binding, 'cancel', previous.chat).catch(() => {})
    }
    const chat = 'siling-search-' + crypto.randomUUID()
    latest.current = chat
    const state = {
      query,
      stage,
      chat,
      strategy: chosenStrategy,
      status: 'connecting',
      started: false,
      connected: false,
      sessionCreated: false,
    }
    activeRun.current = state
    const update = (v) => {
      if (latest.current !== chat) return
      Object.assign(state, v)
      setRun({
        query,
        stage,
        chat,
        strategy: chosenStrategy,
        connected: state.connected,
        sessionCreated: state.sessionCreated,
        ...v,
      })
    }
    const isCanceled = () => canceledChats.current.has(chat)
    update({ status: 'connecting' })
    let hold,
      started = false,
      registered = false
    try {
      // Fast path: try lightweight direct structured retrieval on the Host (zero coding-agent prompt overhead).
      let directStart = null
      try {
        directStart = await searchApi(binding, 'start', chat, { query, stage, strategy: chosenStrategy })
      } catch (e) {
        if (!/检索会话未连接/.test(e.message)) throw e
      }
      if (directStart?.mode === 'direct') {
        started = true
        state.started = true
        registered = true
        state.connected = true
        if (isCanceled() || latest.current !== chat) {
          await searchApi(binding, 'cancel', chat).catch(() => {})
          return
        }
        update({ ...directStart, connected: true, sessionCreated: false })
        return
      }

      // Fallback path: native DSH Agent session (used when direct ctx.llm route is unavailable).
      if ((await ctx.sessions.create({ sessionId: chat, cwd: folder })) !== chat)
        throw Error('无法新建检索会话')
      state.sessionCreated = true
      if (isCanceled() || latest.current !== chat) return
      hold = ctx.sessions.retain(chat, { source: 'librarySearch', facets: { conversation: true } })
      activeHold.current = { chat, hold }
      await hold.ready
      if (isCanceled() || latest.current !== chat) return
      registerSearchChat(chat, true)
      registered = true
      state.connected = true
      const directory = await ctx.modelDirectories.directoryFor(chat).load()
      if (isCanceled() || latest.current !== chat) return
      if (directory.status === 'ready' && !directory.groups.some((g) => g.models.length))
        throw Error('请先在 DSH 模型设置中配置提供商，再开始 Agent 检索。')
      await searchApi(binding, 'start', chat, { query, stage, strategy: chosenStrategy, mode: 'agent' })
      started = true
      state.started = true
      if (isCanceled() || latest.current !== chat) {
        await searchApi(binding, 'cancel', chat).catch(() => {})
        return
      }
      update({ status: 'pending', connected: true, sessionCreated: true })
      const receipt = await hold.binding.session.prompt(
        [{ type: 'text', text: '检索论文库 · ' + query }],
        'queue',
      )
      if (isCanceled() || latest.current !== chat) {
        await hold.binding.session.cancel().catch(() => {})
        await searchApi(binding, 'cancel', chat).catch(() => {})
        return
      }
      if (receipt?.ok === false) throw Error(receipt.error?.message || '请在检索对话中选择可用模型')
    } catch (e) {
      if (isCanceled()) {
        if (started) await searchApi(binding, 'cancel', chat).catch(() => {})
        update({ status: 'canceled', connected: registered })
      } else {
        update({ status: 'failed', error: e.message, connected: registered })
        if (started) await searchApi(binding, 'fail', chat).catch(() => {})
      }
    } finally {
      if (activeHold.current?.chat === chat) activeHold.current = null
      hold?.release()
    }
  }
  async function cancel() {
    const current = activeRun.current
    if (!current || !['connecting', 'pending'].includes(current.status) || stopping) return
    const { chat, query, stage, started, connected, sessionCreated } = current
    canceledChats.current.add(chat)
    setStopping(true)
    try {
      if (activeHold.current?.chat === chat) {
        await activeHold.current.hold.binding?.session?.cancel?.().catch(() => {})
      }
      if (started) {
        await searchApi(binding, 'cancel', chat)
      }
      if (latest.current === chat) {
        current.status = 'canceled'
        setRun({ query, stage, chat, status: 'canceled', connected, sessionCreated })
      }
    } catch (e) {
      if (latest.current === chat) {
        current.status = 'failed'
        setRun({ query, stage, chat, status: 'failed', error: e.message, connected, sessionCreated })
      }
    } finally {
      setStopping(false)
    }
  }
  useEffect(() => {
    if (run?.status !== 'pending') return
    const ac = new AbortController()
    let timer
    async function poll() {
      let result
      try {
        result = await searchApi(binding, 'status', run.chat, {}, ac.signal)
      } catch (e) {
        result = { status: 'failed', error: e.message }
      }
      if (ac.signal.aborted || latest.current !== run.chat) return
      if (result.status === 'pending') {
        setRun((old) => (old?.chat === run.chat ? { ...old, ...result } : old))
        timer = setTimeout(poll, 450)
      } else {
        if (activeRun.current?.chat === run.chat) activeRun.current.status = result.status
        setRun((old) => (old?.chat === run.chat ? { ...old, ...result } : old))
      }
    }
    poll()
    return () => {
      ac.abort()
      clearTimeout(timer)
    }
  }, [binding, run?.chat, run?.status])
  return { mode, setMode, strategy, setStrategy, run, start, cancel, openChat, stopping }
}

function PaperRow({ card: c, open, selected, setSelected, reason, preview, setPreview }) {
  const row = useRef(null),
    panel = useRef(null),
    timer = useRef(null)
  const shown = preview === c.id
  const cancel = () => clearTimeout(timer.current)
  const hide = () => {
    cancel()
    setPreview((id) => (id === c.id ? '' : id))
  }
  const show = () => {
    cancel()
    timer.current = setTimeout(() => setPreview(c.id), 260)
  }
  useEffect(() => cancel, [])
  useLayoutEffect(() => {
    if (!shown) return
    const el = panel.current,
      main = row.current.closest('main')
    el.showPopover()
    const place = () => {
      const bounds = main.getBoundingClientRect(),
        anchor = row.current.getBoundingClientRect()
      const roomBelow = window.innerHeight - anchor.bottom,
        roomAbove = anchor.top
      el.style.width = Math.min(430, bounds.width - 16, window.innerWidth - 16) + 'px'
      el.style.maxHeight = Math.max(90, Math.max(roomAbove, roomBelow) - 14) + 'px'
      el.style.left =
        Math.max(8, Math.min(bounds.right - el.offsetWidth - 8, window.innerWidth - el.offsetWidth - 8)) +
        'px'
      el.style.top =
        Math.max(
          6,
          roomBelow >= el.offsetHeight + 4 || roomBelow >= roomAbove
            ? anchor.bottom - 1
            : anchor.top - el.offsetHeight + 1,
        ) + 'px'
    }
    place()
    const dismiss = (e) => {
      if (e.key === 'Escape') hide()
    }
    const outside = (e) => {
      if (!row.current.contains(e.target)) hide()
    }
    document.addEventListener('keydown', dismiss)
    document.addEventListener('pointerdown', outside)
    main.addEventListener('scroll', hide)
    window.addEventListener('resize', hide)
    return () => {
      el.hidePopover()
      document.removeEventListener('keydown', dismiss)
      document.removeEventListener('pointerdown', outside)
      main.removeEventListener('scroll', hide)
      window.removeEventListener('resize', hide)
    }
  }, [shown])
  const h = c.highlights || {}
  const excerpt = h.first || h.digest || c.summary
  const observation = c.observations?.at(-1)
  const details = [
    [h.first ? 'First Impression' : h.digest ? 'TL;DR' : '笔记摘录', excerpt],
    ['Key Insights', h.insight],
    ['研究启发', h.takeaway],
    ['笔记中的推断', h.inference],
    [observation?.type, observation?.text],
  ].filter(([, value]) => value)
  const meta = [c.metadata.venue, c.metadata.year].filter(Boolean).join(' · ') || c.date
  return (
    <div
      className="rd-row"
      ref={row}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') show()
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') hide()
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) hide()
      }}
    >
      <input
        type="checkbox"
        aria-label={'选择 ' + c.title}
        checked={selected.includes(c.id)}
        disabled={!selected.includes(c.id) && selected.length >= 8}
        onChange={(e) =>
          setSelected(e.target.checked ? [...selected, c.id] : selected.filter((x) => x !== c.id))
        }
      />
      <button
        className="lw-rowbody"
        aria-label={c.title}
        data-paper={c.id}
        onFocus={(e) => {
          if (e.target.matches(':focus-visible')) show()
        }}
        onClick={() => {
          hide()
          open(c.id, c.status === '待审阅' ? '笔记' : c.hasPdf ? 'PDF' : '速览')
        }}
      >
        <strong>{c.title}</strong>
        {(reason || c.summary) && (
          <span className={'lw-excerpt' + (reason ? ' rd-match' : '')}>{reason || c.summary}</span>
        )}
        <small className="rd-catalog-meta">
          {meta && <time>{meta}</time>}
          {c.tags.slice(0, 3).map((tag) => (
            <span key={tag}>{tag}</span>
          ))}
        </small>
      </button>
      <div className="rd-row-end">
        {c.hasPdf && (
          <span className="rd-pdf-badge" title="已绑定本地 PDF，点击进入分栏精读">
            PDF
          </span>
        )}
        <span className="rd-status" data-stage={c.status}>
          {c.status}
        </span>
        <button
          className="rd-peek-button"
          aria-label="预览笔记"
          title="预览笔记"
          aria-expanded={shown}
          onClick={() => {
            cancel()
            setPreview(shown ? '' : c.id)
          }}
        >
          <CatalogIcon name="peek" />
        </button>
      </div>
      {shown && (
        <aside popover="manual" className="rd-preview" ref={panel} aria-label="笔记速览">
          <header>
            <CatalogIcon name="peek" />
            笔记速览
          </header>
          <strong>{c.title}</strong>
          {details.length ? (
            <dl>
              {details.map(([label, value]) => (
                <React.Fragment key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </React.Fragment>
              ))}
            </dl>
          ) : (
            <p>尚无可预览的阅读笔记。</p>
          )}
        </aside>
      )}
    </div>
  )
}

function FilterPanel({ cards, append, clear, query }) {
  const [field, setField] = useState('tag'),
    [custom, setCustom] = useState('')
  const options =
    field === 'tag'
      ? [...new Set(cards.flatMap((c) => c.tags))].sort().map((t) => [t, t])
      : field === 'status'
        ? stages.slice(1).map((s) => [s, s])
        : field === 'has'
          ? Object.entries(materials)
          : null
  return (
    <div className="rd-filter-panel" role="group" aria-label="检索筛选条件">
      <select
        aria-label="筛选字段"
        value={field}
        onChange={(e) => {
          setField(e.target.value)
          setCustom('')
        }}
      >
        {Object.entries({
          tag: '标签',
          status: '阅读阶段',
          has: '已有材料',
          year: '发表年份',
          method: '方法',
          author: '作者',
          venue: '会议或期刊',
        }).map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
      </select>
      {options ? (
        <select
          value=""
          aria-label={field === 'tag' ? '筛选标签' : '筛选值'}
          onChange={(e) => append(quoteFilter(field, e.target.value))}
        >
          <option value="">选择条件…</option>
          {options.map(([v, t]) => (
            <option key={v} value={v}>
              {t}
            </option>
          ))}
        </select>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (custom.trim()) {
              append(quoteFilter(field, custom.trim()))
              setCustom('')
            }
          }}
        >
          <input
            aria-label="筛选值"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            placeholder={field === 'year' ? '如 2025' : '输入筛选值'}
          />
          <button disabled={!custom.trim()}>添加</button>
        </form>
      )}
      {query && <button onClick={clear}>清除筛选</button>}
      <small>
        可组合输入 <code>tag:"VLM Agent" year&gt;=2024 -has:note</code>
      </small>
    </div>
  )
}
export function Library({
  cards,
  stage,
  query,
  setQuery,
  limit,
  setLimit,
  position,
  returnFocus,
  open,
  selected,
  setSelected,
  compare,
  search,
  showChat,
}) {
  const heading = useRef(null)
  const [filtersOpen, setFiltersOpen] = useState(false),
    [preview, setPreview] = useState('')
  useLayoutEffect(() => {
    const main = heading.current.closest('main')
    if (returnFocus.current) {
      const item = main.querySelector('[data-paper="' + CSS.escape(returnFocus.current) + '"]')
      const target = item || heading.current
      target.focus({ preventScroll: true })
      returnFocus.current = null
    }
    main.scrollTop = position.current
    const track = () => {
      position.current = main.scrollTop
    }
    main.addEventListener('scroll', track)
    return () => main.removeEventListener('scroll', track)
  }, [position, returnFocus])
  const agent = search.mode === 'agent',
    parsed = parseQuery(query)
  const run = agent && search.run?.query === query && search.run?.stage === stage ? search.run : null
  const pending = ['connecting', 'pending'].includes(run?.status)
  const candidates = filterCards(cards, stage, parsed, !agent)
  const byId = new Map(candidates.map((c) => [c.id, c]))
  const rows =
    run?.status === 'ready'
      ? run.matches.filter((m) => byId.has(m.id)).map((m) => ({ card: byId.get(m.id), reason: m.reason }))
      : candidates.map((card) => ({ card }))
  const canSearch = !pending && !parsed.error && parsed.words.length > 0 && candidates.length > 0
  function clear() {
    setQuery('')
    setPreview('')
  }
  return (
    <>
      <div className="rd-catalog-controls">
        <div className="rd-catalog-head" ref={heading} tabIndex={-1}>
          <h1>{stage}</h1>
          <span role="status">
            {rows.length} 篇{agent && run?.status !== 'ready' ? '候选' : '论文'}
          </span>
        </div>
        <div className="rd-mode" role="group" aria-label="检索方式">
          <button aria-pressed={!agent} onClick={() => search.setMode('local')}>
            关键词
          </button>
          <button aria-pressed={agent} onClick={() => search.setMode('agent')}>
            <CatalogIcon name="spark" />
            Agent 检索
          </button>
          <PromptPin id="catalog.search" label="语义检索 Prompt" />
        </div>
        <form
          className="rd-searchbar"
          onSubmit={(e) => {
            e.preventDefault()
            if (agent && canSearch) search.start(query, stage)
          }}
        >
          <SearchField
            label="检索论文库"
            placeholder={agent ? '描述你要找的研究问题、方法或实验…' : '搜索标题、研究问题、方法或笔记…'}
            value={query}
            onChange={setQuery}
          />
          <button type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
            <CatalogIcon name="filters" />
            筛选{parsed.filters.length > 0 && ' · ' + parsed.filters.length}
          </button>
          {agent && (
            <select
              className="rd-search-strategy"
              aria-label="检索策略"
              title="智能分层：小库单轮精简、大库自动两阶段粗筛→细筛"
              value={search.strategy}
              disabled={pending}
              onChange={(e) => search.setStrategy(e.target.value)}
            >
              {Object.entries(STRATEGY_LABELS).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          )}
          {agent &&
            (pending ? (
              <button
                type="button"
                className="rd-submit lw-stop-btn"
                disabled={search.stopping}
                onClick={() => search.cancel()}
              >
                {search.stopping ? '停止中…' : '停止检索'}
              </button>
            ) : (
              <button type="submit" className="rd-submit" disabled={!canSearch}>
                开始检索
              </button>
            ))}
        </form>
      </div>
      {filtersOpen && (
        <FilterPanel
          cards={cards}
          query={query}
          clear={clear}
          append={(token) => setQuery((v) => (v.trim() + ' ' + token).trim())}
        />
      )}
      {parsed.error && (
        <p className="lw-error" role="alert">
          {parsed.error}
        </p>
      )}
      {run && (
        <div className="rd-search-state" role="status">
          <div className="rd-search-state-text">
            <span>
              {pending
                ? pendingStatusText(run)
                : run.status === 'canceled'
                  ? '已停止检索'
                  : run.error || '已按语义相关性排序'}
            </span>
            {run.status === 'ready' && formatSearchStats(run) && (
              <small className="rd-search-meta">{formatSearchStats(run)}</small>
            )}
          </div>
          {run.connected && (
            <button
              onClick={() => {
                search.openChat?.()
                showChat()
              }}
            >
              查看检索对话
            </button>
          )}
        </div>
      )}
      {selected.length > 0 && (
        <div className="rd-selection rd-batch">
          <span>已选 {selected.length} / 8</span>
          <button onClick={() => setSelected([])}>清除选择</button>
          <button disabled={selected.length < 2} onClick={compare}>
            比较所选（{selected.length}）
          </button>
        </div>
      )}
      <div className="rd-list">
        {rows.slice(0, limit).map(({ card, reason }) => (
          <PaperRow key={card.id} {...{ card, reason, open, selected, setSelected, preview, setPreview }} />
        ))}
      </div>
      {!rows.length && !parsed.error && (
        <div className="lw-empty" role="status">
          {query ? (
            <>
              没有匹配的论文。 <button onClick={clear}>清除筛选</button>
            </>
          ) : (
            '这个阅读阶段还没有论文。'
          )}
        </div>
      )}
      {rows.length > limit && <button onClick={() => setLimit((v) => v + 35)}>显示更多论文</button>}
    </>
  )
}
