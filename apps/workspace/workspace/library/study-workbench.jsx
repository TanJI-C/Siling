import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DocumentDialog } from '../shell/workbench.jsx'
import { Markdown } from '../shared/markdown.jsx'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { clipApi } from '../capture/clip-view.jsx'
import { LibraryDocumentTabs, LibraryStripTabs } from './library-tabs.jsx'
import {
  STUDY_SPLIT_KEY,
  clampSplitPct,
  labelForWebUrl,
  mediaTabIdForWeb,
  sanitizeWebUrl,
} from './study-workbench-state.mjs'

function MediaTypeIcon({ type }) {
  if (type === 'clip') {
    return (
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.5 2.5h5a1 1 0 0 1 1 1v1h1.5v9H3v-9h1.5v-1a1 1 0 0 1 1-1Z" />
        <path d="M5.5 7.5h5M5.5 10h3.5" />
      </svg>
    )
  }
  if (type === 'web') {
    return (
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="8" cy="8" r="5.5" />
        <path d="M2.5 8h11M8 2.5c1.8 1.6 1.8 9.4 0 11M8 2.5c-1.8 1.6-1.8 9.4 0 11" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 2.5h6l3 3v8h-9z" />
      <path d="M9.5 2.5v3h3M5.5 8.5h5M5.5 11h3.5" />
    </svg>
  )
}

function NoteSpaceIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 3h10v10H3z" />
      <path d="M5.5 6h5M5.5 8.5h5M5.5 11h3" />
    </svg>
  )
}

function MediaWebPane({ tab, onUpdateUrl }) {
  const [input, setInput] = useState(tab.url || '')
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()

  useEffect(() => {
    setInput(tab.url || '')
  }, [tab.id, tab.url])

  const submit = (e) => {
    e.preventDefault()
    const clean = sanitizeWebUrl(input)
    if (clean) onUpdateUrl?.(tab.id, clean)
  }

  return (
    <div className="sw-web-pane" data-web-pane="">
      <form className="sw-web-toolbar" onSubmit={submit}>
        <input
          type="url"
          aria-label="媒体网页地址"
          placeholder="输入 https:// 链接（如 arXiv HTML 或本地文档）"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onCompositionStart={imeRef.current.onCompositionStart}
          onCompositionUpdate={imeRef.current.onCompositionUpdate}
          onCompositionEnd={imeRef.current.onCompositionEnd}
          onKeyDown={(e) => {
            if (imeRef.current.shouldIgnoreKeyDown(e)) return
          }}
        />
        <button type="submit">载入</button>
        {tab.url && (
          <a className="sw-web-ext" href={tab.url} target="_blank" rel="noreferrer" title="在系统浏览器中打开">
            外链 ↗
          </a>
        )}
      </form>
      <div className="sw-web-notice" role="status">
        <span>网页容器（预览位）：支持可嵌入页面；若目标站点因 X-Frame-Options/CSP 限制无法显示，请点右上角「外链 ↗」。</span>
      </div>
      {tab.url ? (
        <div className="sw-web-frame-wrap">
          <iframe
            title={tab.title || '网页预览'}
            src={tab.url}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            referrerPolicy="no-referrer"
          />
        </div>
      ) : (
        <div className="sw-empty-state">
          <p><strong>输入网址在媒体页中打开</strong></p>
          <p>后续版本将结合原生 WKWebView 桥接支持完整浏览与划词入剪藏。</p>
        </div>
      )}
    </div>
  )
}

function ResearchNotePreviewDialog({ binding, receipt, onClose }) {
  const [state, setState] = useState({ loading: true, note: null, error: '' })
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!receipt?.id) return
    let alive = true
    setState({ loading: true, note: null, error: '' })
    clipApi(binding, 'readNote', { target: 'research-notes', id: receipt.id })
      .then((res) => {
        if (alive) setState({ loading: false, note: res.note || null, error: '' })
      })
      .catch((err) => {
        if (alive) setState({ loading: false, note: null, error: err?.message || '读取研究笔记失败' })
      })
    return () => {
      alive = false
    }
  }, [binding, receipt?.id])

  if (!receipt) return null
  return (
    <DocumentDialog
      label="研究笔记预览"
      title={state.note?.title || receipt.title || '研究笔记'}
      closeLabel="关闭"
      close={onClose}
    >
      {state.loading && <p className="lw-loading" role="status">正在读取研究笔记…</p>}
      {state.error && <p className="lw-error" role="alert">{state.error}</p>}
      {state.note && (
        <div className="sw-rn-preview">
          <div className="rd-tools">
            <span className="sw-rn-meta">
              研究笔记 · {state.note.id} · r{state.note.revision}
            </span>
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(state.note.body || '')
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1400)
                } catch {
                  // ignore clipboard restriction
                }
              }}
            >
              {copied ? '已复制正文' : '复制正文'}
            </button>
          </div>
          <Markdown outline text={state.note.body || ''} />
        </div>
      )}
    </DocumentDialog>
  )
}

function MediaQuickOpenDialog({ open, cards = [], onClose, onOpenClip, onOpenPaper, onOpenWeb }) {
  const [query, setQuery] = useState('')
  const [urlInput, setUrlInput] = useState('')
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = cards || []
    if (!q) return list.slice(0, 20)
    return list
      .filter(
        (c) =>
          String(c.title || '').toLowerCase().includes(q) ||
          String(c.paperId || '').toLowerCase().includes(q),
      )
      .slice(0, 30)
  }, [cards, query])

  useEffect(() => {
    if (open) {
      setQuery('')
      setUrlInput('')
    }
  }, [open])

  if (!open) return null
  return (
    <DocumentDialog label="打开媒体标签" title="在媒体页中打开" closeLabel="关闭" close={onClose}>
      <div className="sw-picker">
        <div className="sw-picker-row">
          <button
            type="button"
            className="lw-primary"
            onClick={() => {
              onOpenClip()
              onClose()
            }}
          >
            打开随手剪藏篮
          </button>
          <span className="sw-picker-hint">在媒体页里查看剪藏片段与关联笔记</span>
        </div>

        <form
          className="sw-picker-url"
          onSubmit={(e) => {
            e.preventDefault()
            const clean = sanitizeWebUrl(urlInput)
            if (clean) {
              onOpenWeb(clean)
              onClose()
            }
          }}
        >
          <input
            type="text"
            aria-label="网页地址"
            placeholder="输入网页链接（如 https://arxiv.org/html/...）"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
          />
          <button type="submit" disabled={!sanitizeWebUrl(urlInput)}>
            网页标签打开
          </button>
        </form>

        <section className="sw-picker-section">
          <h3>选择馆藏论文 / PDF</h3>
          <input
            type="search"
            autoFocus
            aria-label="搜索馆藏论文"
            placeholder="按标题或 arXiv ID 筛选…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="sw-picker-list">
            {filtered.map((card) => (
              <button
                key={card.id}
                type="button"
                className="sw-picker-item"
                onClick={() => {
                  onOpenPaper(card.id, card.hasPdf ? 'PDF' : '速览')
                  onClose()
                }}
              >
                <span className="sw-picker-item-title">{card.title}</span>
                <small>
                  {card.hasPdf ? 'PDF' : card.status}
                  {card.paperId ? ` · ${card.paperId}` : ''}
                </small>
              </button>
            ))}
            {!filtered.length && <p className="lw-empty">没有匹配的馆藏论文。</p>}
          </div>
        </section>
      </div>
    </DocumentDialog>
  )
}

function NoteQuickOpenDialog({ open, binding, onClose, onOpenNote, onCreateNote }) {
  const [space, setSpace] = useState('notes')
  const [query, setQuery] = useState('')
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newGroup, setNewGroup] = useState('专题笔记')
  const [creating, setCreating] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!open) return
    let alive = true
    setLoading(true)
    setErr('')
    clipApi(binding, 'searchNotes', { target: space, query, limit: 25 })
      .then((res) => {
        if (alive) setItems(res.items || [])
      })
      .catch((e) => {
        if (alive) setErr(e?.message || '读取笔记列表失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, binding, space, query])

  if (!open) return null

  const submitCreate = async (e) => {
    e.preventDefault()
    const clean = newTitle.trim().replace(/\.md$/i, '').trim()
    if (!clean || creating) return
    setCreating(true)
    setErr('')
    try {
      await onCreateNote(space, newGroup, clean)
      setNewTitle('')
      onClose()
    } catch (e2) {
      setErr(e2?.message || '创建笔记失败')
    } finally {
      setCreating(false)
    }
  }

  return (
    <DocumentDialog label="打开或新建笔记标签" title="在笔记页中打开" closeLabel="关闭" close={onClose}>
      <div className="sw-picker">
        <LibraryStripTabs
          label="选择笔记空间"
          size="sm"
          items={[
            { id: 'notes', label: '普通笔记' },
            { id: 'journal', label: '具身日志' },
          ]}
          activeId={space}
          onSelect={setSpace}
        />

        <form className="sw-picker-url" onSubmit={submitCreate}>
          <select aria-label="新建分类" value={newGroup} onChange={(e) => setNewGroup(e.target.value)}>
            <option value="专题笔记">专题笔记</option>
            <option value="每日日志">每日日志</option>
            <option value="外部资料">外部资料</option>
          </select>
          <input
            type="text"
            aria-label="新建笔记标题"
            placeholder="新建笔记标题…"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
          />
          <button type="submit" className="lw-primary" disabled={creating || !newTitle.trim()}>
            {creating ? '创建中…' : '新建并打开'}
          </button>
        </form>

        {err && <p className="lw-error" role="alert">{err}</p>}

        <section className="sw-picker-section">
          <input
            type="search"
            autoFocus
            aria-label="搜索已有笔记"
            placeholder="按标题或关键词筛选…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {loading && <p className="lw-loading" role="status">正在读取笔记…</p>}
          <div className="sw-picker-list">
            {items.map((item) => (
              <button
                key={`${item.target}::${item.id}`}
                type="button"
                className="sw-picker-item"
                onClick={() => {
                  onOpenNote(item.target, item.id, item.title)
                  onClose()
                }}
              >
                <span className="sw-picker-item-title">{item.title}</span>
                <small>{item.group}</small>
              </button>
            ))}
            {!loading && !items.length && <p className="lw-empty">没有匹配的笔记。</p>}
          </div>
        </section>
      </div>
    </DocumentDialog>
  )
}

export function StudyWorkbench({
  binding,
  cards = [],
  mediaTabs = [],
  activeMediaId = '',
  onSelectMediaTab,
  onCloseMediaTab,
  onOpenClipTab,
  onOpenPaperTab,
  onOpenWebTab,
  onUpdateWebTabUrl,
  noteTabs = [],
  activeNoteId = '',
  notePaneOpen = true,
  onToggleNotePane,
  onSelectNoteTab,
  onCloseNoteTab,
  onOpenNote,
  onCreateNote,
  chatFocus = 'media',
  onSetChatFocus,
  renderClipPane,
  renderPaperPane,
  renderNotePane,
  activeClipSavedLinks = [],
  researchNotePreview = null,
  onCloseResearchNotePreview,
  conversationPortal = null,
}) {
  const rootRef = useRef(null)
  const [narrow, setNarrow] = useState(false)
  const [narrowActivePane, setNarrowActivePane] = useState(() => (chatFocus === 'note' ? 'note' : 'media'))
  const [mediaPickerOpen, setMediaPickerOpen] = useState(false)
  const [notePickerOpen, setNotePickerOpen] = useState(false)
  const [isResizing, setIsResizing] = useState(false)
  const [splitPct, setSplitPct] = useState(() => {
    try {
      return clampSplitPct(localStorage.getItem(STUDY_SPLIT_KEY), 50)
    } catch {
      return 50
    }
  })

  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const check = () => setNarrow(el.getBoundingClientRect().width < 880)
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (narrow) {
      setNarrowActivePane(chatFocus === 'note' && notePaneOpen ? 'note' : 'media')
    }
  }, [chatFocus, narrow, notePaneOpen])

  useEffect(() => {
    if (!isResizing) return
    document.body.classList.add('sw-is-resizing')
    const onMove = (e) => {
      const rect = rootRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      const next = clampSplitPct(((e.clientX - rect.left) / rect.width) * 100)
      setSplitPct(next)
      try {
        localStorage.setItem(STUDY_SPLIT_KEY, String(next))
      } catch {}
    }
    const onUp = () => setIsResizing(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      document.body.classList.remove('sw-is-resizing')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [isResizing])

  const activeMediaTab = mediaTabs.find((t) => t.id === activeMediaId) || mediaTabs[0] || null
  const activeNoteTab = noteTabs.find((t) => t.id === activeNoteId) || noteTabs[0] || null

  const mediaDocItems = useMemo(
    () =>
      mediaTabs.map((tab) => ({
        id: tab.id,
        kind: tab.type,
        label: tab.title || (tab.type === 'clip' ? '随手剪藏' : tab.type === 'web' ? labelForWebUrl(tab.url) : '论文'),
        badge: tab.type === 'clip' ? '剪藏' : tab.type === 'web' ? '网页' : tab.subTab === 'PDF' ? 'PDF' : '论文',
        badgeTone: tab.type === 'clip' ? 'clip' : tab.type === 'web' ? 'web' : 'paper',
        icon: <MediaTypeIcon type={tab.type} />,
        closable: mediaTabs.length > 1 || tab.type !== 'clip',
        titleAttr: tab.url || tab.title,
      })),
    [mediaTabs],
  )

  const noteDocItems = useMemo(
    () =>
      noteTabs.map((tab) => ({
        id: tab.id,
        kind: 'note',
        label: tab.title || (tab.space === 'journal' ? '具身日志' : '普通笔记'),
        badge: tab.space === 'journal' ? '日志' : '笔记',
        badgeTone: tab.space === 'journal' ? 'journal' : 'note',
        icon: <NoteSpaceIcon />,
        closable: true,
        titleAttr: tab.docId ? `${tab.space === 'journal' ? '具身日志' : '普通笔记'} · ${tab.docId}` : tab.title,
      })),
    [noteTabs],
  )

  const showDual = !narrow && notePaneOpen
  const showMedia = !narrow || narrowActivePane === 'media' || !notePaneOpen
  const showNotes = (!narrow && notePaneOpen) || (narrow && notePaneOpen && narrowActivePane === 'note')

  return (
    <div
      ref={rootRef}
      className={
        'sw-root' +
        (showDual ? ' is-dual' : ' is-single') +
        (narrow ? ' is-narrow' : '') +
        (isResizing ? ' is-resizing' : '')
      }
      data-study-workbench="true"
      data-chat-focus={chatFocus}
      style={showDual ? { '--sw-split': `${splitPct}%` } : undefined}
    >
      <div className="sw-panes">
        {showMedia && (
          <section
            className={'sw-pane sw-media-pane' + (chatFocus === 'media' ? ' is-chat-focused' : '')}
            aria-label="媒体页"
            data-sw-pane="media"
            onPointerDown={() => {
              if (chatFocus !== 'media') onSetChatFocus?.('media')
            }}
          >
            <LibraryDocumentTabs
              label="媒体页标签"
              items={mediaDocItems}
              activeId={activeMediaTab?.id || ''}
              onSelect={(tabId) => {
                onSelectMediaTab?.(tabId)
                onSetChatFocus?.('media')
              }}
              onClose={onCloseMediaTab}
              onAdd={() => setMediaPickerOpen(true)}
              addLabel="打开新的媒体标签"
              addTitle="打开剪藏篮、论文 PDF 或网页链接"
              emptyHint="点击 + 打开剪藏、论文 PDF 或网页"
              actions={
                <div className="sw-pane-actions">
                  {narrow && notePaneOpen && (
                    <button
                      type="button"
                      className="sw-pane-toggle-btn sw-narrow-toggle"
                      data-sw-narrow-to="note"
                      title="切换到笔记页"
                      onClick={(e) => {
                        e.stopPropagation()
                        setNarrowActivePane('note')
                        onSetChatFocus?.('note')
                      }}
                    >
                      笔记页{noteTabs.length ? ` ${noteTabs.length}` : ''}
                    </button>
                  )}
                  {activeMediaTab && !narrow && (
                    <button
                      type="button"
                      className={'sw-focus-pill' + (chatFocus === 'media' ? ' is-active' : '')}
                      aria-pressed={chatFocus === 'media'}
                      title="让右侧会话窗聚焦当前媒体页"
                      onClick={(e) => {
                        e.stopPropagation()
                        onSetChatFocus?.('media')
                      }}
                    >
                      {chatFocus === 'media' ? '● 对话中' : '聊媒体'}
                    </button>
                  )}
                  {!notePaneOpen && (
                    <button
                      type="button"
                      className="sw-pane-toggle-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        onToggleNotePane?.(true)
                      }}
                    >
                      展开笔记栏
                    </button>
                  )}
                </div>
              }
            />
            <div className="sw-pane-body">
              {!activeMediaTab ? (
                <div className="sw-empty-state">
                  <p><strong>媒体页还没有打开的内容</strong></p>
                  <p>在这里统一承载论文 PDF、原文、随手剪藏篮，以及后续的内嵌网页浏览。</p>
                  <div className="rd-tools">
                    <button type="button" className="lw-primary" onClick={() => onOpenClipTab?.()}>
                      打开随手剪藏
                    </button>
                    <button type="button" onClick={() => setMediaPickerOpen(true)}>
                      选择论文 / 网页
                    </button>
                  </div>
                </div>
              ) : activeMediaTab.type === 'clip' ? (
                renderClipPane?.(activeMediaTab)
              ) : activeMediaTab.type === 'paper' ? (
                renderPaperPane?.(activeMediaTab)
              ) : (
                <MediaWebPane tab={activeMediaTab} onUpdateUrl={onUpdateWebTabUrl} />
              )}
            </div>
          </section>
        )}

        {showDual && (
          <div
            className="sw-sash"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整媒体页与笔记页宽度"
            aria-valuemin={26}
            aria-valuemax={74}
            aria-valuenow={Math.round(splitPct)}
            tabIndex={0}
            title="拖动调整宽度，双击重置为 50%"
            onPointerDown={(e) => {
              e.preventDefault()
              setIsResizing(true)
            }}
            onDoubleClick={() => {
              setSplitPct(50)
              try {
                localStorage.setItem(STUDY_SPLIT_KEY, '50')
              } catch {}
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault()
                const next = clampSplitPct(splitPct + (e.key === 'ArrowLeft' ? -2 : 2))
                setSplitPct(next)
                try {
                  localStorage.setItem(STUDY_SPLIT_KEY, String(next))
                } catch {}
              }
            }}
          />
        )}

        {showNotes && (
          <section
            className={'sw-pane sw-note-pane' + (chatFocus === 'note' ? ' is-chat-focused' : '')}
            aria-label="笔记页"
            data-sw-pane="note"
            onPointerDown={() => {
              if (chatFocus !== 'note' && activeNoteTab) onSetChatFocus?.('note')
            }}
          >
            <LibraryDocumentTabs
              label="笔记页标签"
              items={noteDocItems}
              activeId={activeNoteTab?.id || ''}
              onSelect={(tabId) => {
                onSelectNoteTab?.(tabId)
                onSetChatFocus?.('note')
              }}
              onClose={onCloseNoteTab}
              onAdd={() => setNotePickerOpen(true)}
              addLabel="打开或新建笔记标签"
              addTitle="打开已有普通笔记/具身日志，或新建笔记"
              emptyHint="未打开笔记"
              actions={
                <div className="sw-pane-actions">
                  {narrow && (
                    <button
                      type="button"
                      className="sw-pane-toggle-btn sw-narrow-toggle"
                      data-sw-narrow-to="media"
                      title="切换到媒体页"
                      onClick={(e) => {
                        e.stopPropagation()
                        setNarrowActivePane('media')
                        onSetChatFocus?.('media')
                      }}
                    >
                      媒体页
                    </button>
                  )}
                  {activeNoteTab && !narrow && (
                    <button
                      type="button"
                      className={'sw-focus-pill' + (chatFocus === 'note' ? ' is-active' : '')}
                      aria-pressed={chatFocus === 'note'}
                      title="让右侧会话窗聚焦当前笔记（独立会话）"
                      onClick={(e) => {
                        e.stopPropagation()
                        onSetChatFocus?.('note')
                      }}
                    >
                      {chatFocus === 'note' ? '● 对话中' : '聊笔记'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="sw-pane-toggle-btn"
                    title="收起笔记栏，扩大媒体页空间"
                    onClick={(e) => {
                      e.stopPropagation()
                      onToggleNotePane?.(false)
                    }}
                  >
                    收起
                  </button>
                </div>
              }
            />
            <div className="sw-pane-body">
              {!activeNoteTab ? (
                <div className="sw-empty-state">
                  <p><strong>笔记页</strong></p>
                  <p>从左侧剪藏篮点开总结出的笔记，或在这里新建/打开一篇普通笔记与具身日志，边对照媒体边与 Agent 讨论更新。</p>
                  <div className="rd-tools">
                    <button type="button" className="lw-primary" onClick={() => setNotePickerOpen(true)}>
                      ＋ 打开或新建笔记
                    </button>
                  </div>
                  {activeClipSavedLinks.length > 0 && (
                    <div className="sw-empty-saved">
                      <small>当前剪藏篮已关联的笔记</small>
                      <div className="sw-empty-saved-list">
                        {activeClipSavedLinks.map((link, idx) => (
                          <button
                            key={`${link.target}:${link.id}:${idx}`}
                            type="button"
                            onClick={() => onOpenNote?.(link.target, link.id, link.title)}
                          >
                            <span>{link.targetLabel || (link.target === 'journal' ? '日志' : link.target === 'research-notes' ? '研究笔记' : '笔记')}</span>
                            <strong>{link.title}</strong>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                renderNotePane?.(activeNoteTab)
              )}
            </div>
          </section>
        )}
      </div>

      {conversationPortal}

      <MediaQuickOpenDialog
        open={mediaPickerOpen}
        cards={cards}
        onClose={() => setMediaPickerOpen(false)}
        onOpenClip={() => onOpenClipTab?.()}
        onOpenPaper={(paperId, subTab) => onOpenPaperTab?.(paperId, subTab)}
        onOpenWeb={(url) => onOpenWebTab?.(url)}
      />

      <NoteQuickOpenDialog
        open={notePickerOpen}
        binding={binding}
        onClose={() => setNotePickerOpen(false)}
        onOpenNote={(space, docId, title) => onOpenNote?.(space, docId, title)}
        onCreateNote={onCreateNote}
      />

      <ResearchNotePreviewDialog
        binding={binding}
        receipt={researchNotePreview}
        onClose={onCloseResearchNotePreview}
      />
    </div>
  )
}
