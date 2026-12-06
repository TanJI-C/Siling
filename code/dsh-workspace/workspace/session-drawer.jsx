import React, { useEffect, useMemo, useRef, useState } from 'react'

export const PAPER_SESSION_RE = /^library-paper-([a-f0-9]{24})(?:-([a-f0-9-]{36}))?$/

const KIND_META = {
  paper: { workspace: 'library', label: '论文', titleFallback: '论文讨论' },
  catalog: { workspace: 'library', label: '论文库', titleFallback: '论文库对话' },
  general: { workspace: 'library', label: '自由', titleFallback: '自由对话' },
  journal: { workspace: 'library', label: '日志', titleFallback: '日志对话' },
  notes: { workspace: 'library', label: '笔记', titleFallback: '笔记对话' },
  news: { workspace: 'library', label: '资讯', titleFallback: '资讯对话' },
  clip: { workspace: 'library', label: '剪藏', titleFallback: '剪藏对话' },
  meeting: { workspace: 'library', label: '会议', titleFallback: '会议助手' },
  survey: { workspace: 'library', label: '调研', titleFallback: '深度调研' },
  search: { workspace: 'library', label: '检索', titleFallback: '检索对话' },
  add: { workspace: 'library', label: '待读', titleFallback: '新增待读' },
  organize: { workspace: 'library', label: '整理', titleFallback: '整理笔记' },
  personal: { workspace: 'personal', label: '管家', titleFallback: '个人管家' },
  'personal-general': { workspace: 'personal', label: '自由', titleFallback: '个人自由对话' },
}

export function classifyLibrarySession(id) {
  if (typeof id !== 'string' || !id.startsWith('library-')) return null
  const paper = PAPER_SESSION_RE.exec(id)
  if (paper) {
    return {
      kind: 'paper',
      paperId: paper[1],
      extraThread: Boolean(paper[2]),
      ...KIND_META.paper,
    }
  }
  const pg = /^library-personal-general-([a-f0-9-]{36})$/.exec(id)
  if (pg) {
    return {
      kind: 'personal-general',
      ...KIND_META['personal-general'],
    }
  }
  const m =
    /^library-(catalog|general|journal|notes|news|clip|meeting|survey|personal|search|add|organize)-([a-f0-9-]{36})$/.exec(id)
  if (!m) return null
  return {
    kind: m[1],
    ...(m[1] === 'survey' ? { surveyId: m[2] } : {}),
    ...KIND_META[m[1]],
  }
}

function formatRelativeTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前'
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前'
  const days = Math.floor(diff / 86_400_000)
  if (days < 7) return days + ' 天前'
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function friendlyTitle(row, meta, paperTitleById) {
  const rawTitle = (row.title || '').trim()
  const rawDisplay = (row.displayTitle || '').trim()
  const paperTitle = meta.paperId ? paperTitleById?.(meta.paperId) || '' : ''
  const hasRealTitle = rawTitle && !rawTitle.startsWith('library-')
  const hasRealDisplay =
    rawDisplay &&
    !rawDisplay.startsWith('library-') &&
    rawDisplay !== 'Library' &&
    rawDisplay !== row.id
  if (hasRealTitle) {
    return { title: rawTitle, subtitle: paperTitle && rawTitle !== paperTitle ? paperTitle : '' }
  }
  if (meta.kind === 'paper') {
    if (paperTitle) {
      return {
        title: paperTitle,
        subtitle: meta.extraThread ? '独立讨论' : row.blank ? '新论文讨论' : '主论文讨论',
      }
    }
    return { title: meta.extraThread ? '论文独立讨论' : '论文讨论', subtitle: '' }
  }
  if (hasRealDisplay) {
    return { title: rawDisplay, subtitle: '' }
  }
  return { title: row.blank ? '新' + meta.titleFallback : meta.titleFallback, subtitle: '' }
}

function DrawerIcon({ name, size = 14 }) {
  const paths = {
    plus: 'M12 5v14 M5 12h14',
    search: 'M11 4a7 7 0 1 0 4.95 11.95L20 20',
    pin: 'M12 17v5 M9 3h6l-1 6 3 3H7l3-3-1-6Z',
    rename: 'M4 20h4l10.5-10.5-4-4L4 16v4Z',
    archive: 'M3 6h18v4H3z M5 10v9h14v-9 M10 14h4',
    unarchive: 'M3 6h18v4H3z M5 10v9h14v-9 M12 17v-5 M9.5 14.5 12 12l2.5 2.5',
    close: 'M6 6l12 12 M18 6 6 18',
    spark: 'M12 3v4 M12 17v4 M3 12h4 M17 12h4 M6.3 6.3l2.4 2.4 M15.3 15.3l2.4 2.4',
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}

export function SessionDrawer({
  open,
  onClose,
  workspaceKind = 'library',
  ctx,
  useSessions,
  useWorkspaces,
  activeSessionId,
  currentScope,
  newActionLabel,
  canCreate,
  onNewCurrent,
  onNewGeneral,
  onSelectSession,
  onArchivedCurrent,
  paperTitleById,
}) {
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('all')
  const [showArchived, setShowArchived] = useState(false)
  const [editingId, setEditingId] = useState('')
  const [editingText, setEditingText] = useState('')
  const [busyId, setBusyId] = useState('')
  const [actionError, setActionError] = useState('')
  const searchRef = useRef(null)
  const drawerRef = useRef(null)

  const sessionState = useSessions ? useSessions((s) => s) : { ids: [], byId: {} }
  const workspaceState = useWorkspaces
    ? useWorkspaces((s) => s)
    : { archivedSessionIds: [], pinnedSessionIds: [] }

  const archivedSet = useMemo(
    () => new Set(workspaceState?.archivedSessionIds || []),
    [workspaceState?.archivedSessionIds],
  )
  const pinnedSet = useMemo(
    () => new Set(workspaceState?.pinnedSessionIds || []),
    [workspaceState?.pinnedSessionIds],
  )

  useEffect(() => {
    setScope('all')
    setQuery('')
  }, [workspaceKind])

  useEffect(() => {
    if (!open) {
      setEditingId('')
      setActionError('')
      return
    }
    const timer = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(timer)
  }, [open])

  const allRows = useMemo(() => {
    const byId = sessionState?.byId || {}
    const seen = new Set()
    const list = []
    const consider = (id) => {
      if (!id || seen.has(id)) return
      const meta = classifyLibrarySession(id)
      if (!meta || meta.workspace !== workspaceKind) return
      seen.add(id)
      const row = byId[id] || { id, blank: true, running: false, updatedAt: Date.now() }
      const archived = archivedSet.has(id)
      const isActive = id === activeSessionId
      if (row.blank && !isActive && !archived) return
      const { title, subtitle } = friendlyTitle(row, meta, paperTitleById)
      list.push({
        id,
        meta,
        row,
        title,
        subtitle,
        archived,
        pinned: pinnedSet.has(id),
        isActive,
        running: Boolean(row.running),
        updatedAt: Number(row.updatedAt) || 0,
      })
    }
    for (const id of sessionState?.ids || []) consider(id)
    if (activeSessionId) consider(activeSessionId)
    list.sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      if (a.isActive !== b.isActive && a.row.blank !== b.row.blank) return a.isActive ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
    return list
  }, [sessionState, archivedSet, pinnedSet, activeSessionId, paperTitleById, workspaceKind])

  const archivedCount = useMemo(() => allRows.filter((item) => item.archived).length, [allRows])

  const matchesScope = (item) => {
    if (scope !== 'current' || !currentScope) return true
    if (currentScope.kind === 'paper' && currentScope.paperId) {
      return item.meta.kind === 'paper' && item.meta.paperId === currentScope.paperId
    }
    return item.meta.kind === currentScope.kind
  }

  const visibleRows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return allRows.filter((item) => {
      if (item.archived && !showArchived) return false
      if (!matchesScope(item)) return false
      if (!needle) return true
      return (
        item.title.toLowerCase().includes(needle) ||
        item.subtitle.toLowerCase().includes(needle) ||
        item.meta.label.toLowerCase().includes(needle) ||
        item.meta.titleFallback.toLowerCase().includes(needle)
      )
    })
  }, [allRows, showArchived, scope, currentScope, query])

  async function commitRename(id) {
    const next = editingText.trim()
    setEditingId('')
    if (!next) return
    setBusyId(id)
    setActionError('')
    try {
      await ctx.sessions.using(id, { source: 'libraryAgent' }, (ref) => ref.binding.session.rename(next))
    } catch (e) {
      setActionError(e?.message || '重命名失败')
    } finally {
      setBusyId('')
    }
  }

  async function togglePin(item) {
    setBusyId(item.id)
    setActionError('')
    try {
      if (item.pinned) await ctx.workspaces.unpinSession(item.id)
      else await ctx.workspaces.pinSession(item.id)
    } catch (e) {
      setActionError(e?.message || '置顶操作失败')
    } finally {
      setBusyId('')
    }
  }

  async function toggleArchive(item) {
    setBusyId(item.id)
    setActionError('')
    try {
      if (item.archived) {
        await ctx.workspaces.unarchiveSession(item.id)
      } else {
        await ctx.workspaces.archiveSession(item.id)
        if (item.isActive) onArchivedCurrent?.(item)
      }
    } catch (e) {
      setActionError(e?.message || '归档操作失败')
    } finally {
      setBusyId('')
    }
  }

  if (!open) return null

  return (
    <>
      <div className="lw-session-backdrop" aria-hidden="true" onClick={onClose} />
      <section
        ref={drawerRef}
        className="lw-session-drawer"
        aria-label={workspaceKind === 'personal' ? '个人管家会话列表' : '研究助手会话列表'}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !editingId) {
            e.preventDefault()
            e.stopPropagation()
            onClose()
          }
        }}
      >
        <div className="lw-session-drawer-head">
          <strong>会话记录</strong>
          <button
            type="button"
            className="lw-window-button"
            aria-label="收起会话列表"
            title="收起会话列表 (Esc)"
            onClick={onClose}
          >
            <DrawerIcon name="close" size={14} />
          </button>
        </div>

        <div className="lw-session-drawer-actions">
          <button
            type="button"
            className="lw-session-create-primary"
            disabled={!canCreate}
            onClick={() => {
              onNewCurrent?.()
              onClose()
            }}
          >
            <DrawerIcon name="plus" size={14} />
            <span>{newActionLabel || '新建当前对话'}</span>
          </button>
          {currentScope?.kind !== 'general' && currentScope?.kind !== 'personal-general' && (
            <button
              type="button"
              className="lw-session-create-secondary"
              disabled={!canCreate}
              title="新建不附带当前页面上下文的自由对话"
              onClick={() => {
                onNewGeneral?.()
                onClose()
              }}
            >
              <DrawerIcon name="spark" size={13} />
              <span>自由对话</span>
            </button>
          )}
        </div>

        <div className="lw-session-drawer-search">
          <DrawerIcon name="search" size={13} />
          <input
            ref={searchRef}
            type="search"
            aria-label={workspaceKind === 'personal' ? '搜索个人管家会话' : '搜索 Library 会话'}
            placeholder="搜索会话标题或类型…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {currentScope?.label && (
          <div className="lw-session-scope" role="group" aria-label="会话范围筛选">
            <button
              type="button"
              aria-pressed={scope === 'all'}
              onClick={() => setScope('all')}
            >
              {workspaceKind === 'personal' ? '全部个人管理' : '全部 Library'}
            </button>
            <button
              type="button"
              aria-pressed={scope === 'current'}
              onClick={() => setScope('current')}
            >
              {currentScope.label}
            </button>
          </div>
        )}

        {actionError && (
          <p className="lw-session-error" role="alert">
            {actionError}
          </p>
        )}

        <div className="lw-session-list" role="list">
          {visibleRows.length === 0 ? (
            <p className="lw-session-empty">
              {query.trim()
                ? '没有匹配的会话。'
                : scope === 'current'
                  ? '当前视图还没有其他历史会话，点上方按钮新建。'
                  : workspaceKind === 'personal'
                    ? '还没有个人管家历史会话，直接开始对话或点上方新建。'
                    : '还没有 Library 历史会话，直接开始对话或点上方新建。'}
            </p>
          ) : (
            visibleRows.map((item) => (
              <div
                key={item.id}
                role="listitem"
                className={
                  'lw-session-item' +
                  (item.isActive ? ' is-active' : '') +
                  (item.archived ? ' is-archived' : '')
                }
                data-library-session-item={item.id}
              >
                {editingId === item.id ? (
                  <form
                    className="lw-session-rename-form"
                    onSubmit={(e) => {
                      e.preventDefault()
                      commitRename(item.id)
                    }}
                  >
                    <input
                      autoFocus
                      aria-label="编辑会话标题"
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      onBlur={() => commitRename(item.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          setEditingId('')
                        }
                      }}
                    />
                  </form>
                ) : (
                  <>
                    <button
                      type="button"
                      className="lw-session-item-main"
                      disabled={item.archived}
                      title={item.archived ? '已归档，请先恢复后再打开' : item.title}
                      onClick={() => {
                        onSelectSession?.(item.id, item.meta)
                        onClose()
                      }}
                    >
                      <span className="lw-session-item-top">
                        <span className={'lw-session-badge lw-session-badge-' + item.meta.kind}>
                          {item.meta.label}
                        </span>
                        {item.running && <span className="lw-session-running" title="运行中" />}
                        {item.pinned && <span className="lw-session-pinned-dot" title="已置顶">置顶</span>}
                        <span className="lw-session-time">{formatRelativeTime(item.updatedAt)}</span>
                      </span>
                      <span className="lw-session-item-title">{item.title}</span>
                      {item.subtitle && <span className="lw-session-item-sub">{item.subtitle}</span>}
                    </button>
                    <div className="lw-session-item-ops">
                      {!item.archived && !item.row.blank && (
                        <>
                          <button
                            type="button"
                            disabled={busyId === item.id}
                            aria-label={item.pinned ? '取消置顶' : '置顶会话'}
                            title={item.pinned ? '取消置顶' : '置顶会话'}
                            onClick={() => togglePin(item)}
                          >
                            <DrawerIcon name="pin" size={12} />
                          </button>
                          <button
                            type="button"
                            disabled={busyId === item.id}
                            aria-label="重命名会话"
                            title="重命名会话"
                            onClick={() => {
                              setEditingId(item.id)
                              setEditingText(item.title)
                            }}
                          >
                            <DrawerIcon name="rename" size={12} />
                          </button>
                        </>
                      )}
                      {!item.row.blank && (
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          aria-label={item.archived ? '恢复会话' : '归档会话'}
                          title={item.archived ? '恢复会话' : '归档会话'}
                          onClick={() => toggleArchive(item)}
                        >
                          <DrawerIcon name={item.archived ? 'unarchive' : 'archive'} size={12} />
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            ))
          )}
        </div>

        {archivedCount > 0 && (
          <div className="lw-session-drawer-foot">
            <button
              type="button"
              className="lw-session-archive-toggle"
              aria-pressed={showArchived}
              onClick={() => setShowArchived((v) => !v)}
            >
              {showArchived ? `隐藏已归档 (${archivedCount})` : `显示已归档 (${archivedCount})`}
            </button>
          </div>
        )}
      </section>
    </>
  )
}
