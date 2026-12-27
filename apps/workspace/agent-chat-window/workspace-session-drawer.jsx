/**
 * Scoped Session Drawer for `AgentChatWindowPlugin`.
 *
 * Reads live sessions from `AgentHub` (`uaw-api.mjs`), filtered to the active
 * extra workspace (`workspaceOrigin.workspace === workspaceId`), with search,
 * scope toggle (`全部` vs `当前上下文`), pin/rename/archive, and
 * one-click jump to open any session inside `Agent 工作台`.
 */

import React, { useMemo, useRef, useState } from 'react'
import { createImeCompositionTracker } from '../workspace/shared/ime-guard.mjs'
import {
  ArchiveIcon,
  CloseIcon,
  EditIcon,
  ExternalLinkIcon,
  PinIcon,
  PlusIcon,
  RestoreIcon,
  RuntimeMark,
  SearchIcon,
} from '../workspace/agents/uaw-icons.jsx'
import { formatWorkspaceOriginBadge } from './contract.mjs'

function formatCompactRelativeTime(iso) {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diff = Math.max(0, Date.now() - ts)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时前`
  const days = Math.floor(diff / 86_400_000)
  if (days < 7) return `${days}天前`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function compactModuleLabel(originBadge, workspaceId) {
  if (!originBadge?.label) return ''
  const raw = String(originBadge.label).trim()
  if (workspaceId === 'library') {
    const stripped = raw.replace(/^Library\s*·\s*/i, '').trim()
    return stripped && stripped !== 'Library' ? stripped : '通用'
  }
  if (workspaceId === 'personal') {
    const stripped = raw.replace(/^个人管家\s*·\s*/i, '').trim()
    return stripped && stripped !== '个人管家' ? stripped : '管家'
  }
  if (workspaceId === 'mail') {
    const stripped = raw.replace(/^邮件\s*·\s*/i, '').trim()
    return stripped && stripped !== '邮件' ? stripped : '全邮箱'
  }
  return raw
}

export function WorkspaceSessionDrawer({
  workspaceId = 'library',
  workspaceLabel = '工作区',
  currentModule = '',
  currentEntityId = '',
  sessions = [],
  providers = [],
  activeSessionKey = '',
  onSelectSession,
  onNewSession,
  onPinSession,
  onRenameSession,
  onArchiveSession,
  onOpenInAgentBase,
  onClose,
}) {
  const [scope, setScope] = useState('workspace') // 'workspace' | 'module'
  const [showArchived, setShowArchived] = useState(false)
  const [query, setQuery] = useState('')
  const [renamingKey, setRenamingKey] = useState('')
  const [renameDraft, setRenameDraft] = useState('')
  const renameImeRef = useRef(null)
  if (!renameImeRef.current) renameImeRef.current = createImeCompositionTracker()
  const renameIme = renameImeRef.current

  const providerMap = useMemo(() => {
    const m = new Map()
    for (const p of providers) m.set(p.id, p)
    return m
  }, [providers])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (Array.isArray(sessions) ? sessions : [])
      .filter((s) => {
        if (!s?.sessionKey) return false
        if (s.workspaceOrigin?.workspace !== workspaceId) return false
        if (!showArchived && s.archived) return false
        // Hide unused blank placeholder sessions unless active, pinned, or archived
        if (s.blank && s.sessionKey !== activeSessionKey && !s.pinned && !s.archived) return false
        if (scope === 'module' && currentModule) {
          if (s.workspaceOrigin?.module !== currentModule) return false
          if (currentEntityId && s.workspaceOrigin?.entityId && s.workspaceOrigin.entityId !== currentEntityId) {
            return false
          }
        }
        if (q) {
          const hay = [
            s.title,
            s.preview,
            s.providerId,
            s.workspaceOrigin?.label,
            s.workspaceOrigin?.module,
            s.workspaceOrigin?.entityTitle,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
        const ta = Date.parse(a.updatedAt || a.createdAt || 0) || 0
        const tb = Date.parse(b.updatedAt || b.createdAt || 0) || 0
        return tb - ta
      })
  }, [sessions, workspaceId, showArchived, activeSessionKey, scope, currentModule, currentEntityId, query])

  const commitRename = async (sessionKey) => {
    const next = renameDraft.trim()
    setRenamingKey('')
    if (!next) return
    await onRenameSession?.(sessionKey, next)
  }

  return (
    <div className="acw-drawer" role="region" aria-label={`${workspaceLabel}会话列表`} data-acw-drawer="">
      <div className="acw-drawer-head">
        <div className="acw-drawer-head-title">
          <strong className="acw-drawer-heading" title={`${workspaceLabel}会话列表`}>
            {workspaceLabel}会话
          </strong>
          {filtered.length > 0 && <span className="acw-drawer-count">{filtered.length}</span>}
        </div>
        <div className="acw-drawer-head-actions">
          <button
            type="button"
            className="acw-drawer-btn is-primary"
            title="新建当前工作区会话"
            onClick={() => {
              onNewSession?.()
            }}
          >
            <PlusIcon size={11} />
            <span>新建</span>
          </button>
          <button
            type="button"
            className="acw-icon-btn"
            aria-label="在 Agent 工作台查看全部会话"
            title="在 Agent 工作台查看全部会话"
            onClick={() => {
              onOpenInAgentBase?.(activeSessionKey || '')
              onClose?.()
            }}
          >
            <ExternalLinkIcon size={13} />
          </button>
          <button type="button" className="acw-icon-btn" aria-label="关闭会话列表" title="关闭会话列表" onClick={onClose}>
            <CloseIcon size={13} />
          </button>
        </div>
      </div>

      <div className="acw-drawer-controls">
        <div className="acw-drawer-search">
          <SearchIcon size={13} className="acw-drawer-search-ic" />
          <input
            type="search"
            value={query}
            placeholder={`搜索${workspaceLabel}会话…`}
            aria-label={`搜索${workspaceLabel}会话`}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="acw-drawer-search-clear"
              aria-label="清空搜索"
              onClick={() => setQuery('')}
            >
              <CloseIcon size={11} />
            </button>
          )}
        </div>
        <div className="acw-drawer-filters">
          <button
            type="button"
            className={'acw-filter-pill' + (scope === 'workspace' ? ' is-active' : '')}
            onClick={() => setScope('workspace')}
          >
            全部
          </button>
          {currentModule && (
            <button
              type="button"
              className={'acw-filter-pill' + (scope === 'module' ? ' is-active' : '')}
              onClick={() => setScope('module')}
            >
              当前上下文
            </button>
          )}
          <button
            type="button"
            className={'acw-filter-pill acw-filter-pill-archive' + (showArchived ? ' is-active' : '')}
            onClick={() => setShowArchived((v) => !v)}
          >
            {showArchived ? '含归档' : '已归档'}
          </button>
        </div>
      </div>

      <div className="acw-drawer-list">
        {filtered.length === 0 ? (
          <div className="acw-drawer-empty">
            <p>暂无匹配的{workspaceLabel}会话</p>
            <p className="acw-drawer-empty-sub">发送消息后会自动创建并同步到 Agent 工作台</p>
          </div>
        ) : (
          filtered.map((s) => {
            const p = providerMap.get(s.providerId)
            const originBadge = formatWorkspaceOriginBadge(s.workspaceOrigin)
            const modLabel = compactModuleLabel(originBadge, workspaceId)
            const isActive = s.sessionKey === activeSessionKey
            const isRunning = s.status === 'running' || s.status === 'waiting_approval' || s.status === 'waiting_input'
            const isRenaming = renamingKey === s.sessionKey
            const timeText = formatCompactRelativeTime(s.updatedAt || s.createdAt)
            return (
              <div
                key={s.sessionKey}
                className={
                  'acw-drawer-row' +
                  (isActive ? ' is-active' : '') +
                  (s.pinned ? ' is-pinned' : '') +
                  (s.archived ? ' is-archived' : '') +
                  (isRenaming ? ' is-renaming' : '')
                }
                data-acw-session-row={s.sessionKey}
              >
                <button
                  type="button"
                  className="acw-drawer-row-main"
                  title={s.title || '新会话'}
                  onClick={() => {
                    if (isRenaming) return
                    onSelectSession?.(s)
                  }}
                >
                  <span className="acw-drawer-lead" aria-hidden="true">
                    {isRunning ? <span className="uaw-spin-xs" /> : <RuntimeMark providerId={s.providerId} size={14} />}
                  </span>
                  <div className="acw-drawer-copy">
                    {isRenaming ? (
                      <input
                        className="acw-inline-rename"
                        autoFocus
                        value={renameDraft}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onCompositionStart={renameIme.onCompositionStart}
                        onCompositionUpdate={renameIme.onCompositionUpdate}
                        onCompositionEnd={renameIme.onCompositionEnd}
                        onBlur={() => {
                          renameIme.reset()
                          void commitRename(s.sessionKey)
                        }}
                        onKeyDown={(e) => {
                          if (renameIme.shouldIgnoreKeyDown(e)) return
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void commitRename(s.sessionKey)
                          } else if (e.key === 'Escape') {
                            setRenamingKey('')
                          }
                        }}
                      />
                    ) : (
                      <div className="acw-drawer-top">
                        <span className="acw-drawer-title">{s.title || '新会话'}</span>
                        {timeText && <span className="acw-drawer-time">{timeText}</span>}
                      </div>
                    )}
                    <div className="acw-drawer-meta">
                      {modLabel && (
                        <span className={`acw-drawer-mod is-${originBadge?.tone || 'default'}`}>{modLabel}</span>
                      )}
                      <span className="acw-meta-runtime">{p?.shortName || s.providerId}</span>
                      {s.pinned && (
                        <span className="acw-drawer-pin-flag" title="已置顶">
                          <PinIcon size={10} className="is-pinned" />
                        </span>
                      )}
                      {s.archived && <span className="acw-drawer-arch-flag">已归档</span>}
                    </div>
                  </div>
                </button>
                {!isRenaming && (
                  <div className="acw-drawer-row-actions">
                    <button
                      type="button"
                      title={s.pinned ? '取消置顶' : '置顶'}
                      aria-label={s.pinned ? '取消置顶' : '置顶'}
                      onClick={(e) => {
                        e.stopPropagation()
                        void onPinSession?.(s.sessionKey, !s.pinned)
                      }}
                    >
                      <PinIcon size={12} className={s.pinned ? 'is-pinned' : ''} />
                    </button>
                    <button
                      type="button"
                      title="重命名"
                      aria-label="重命名"
                      onClick={(e) => {
                        e.stopPropagation()
                        setRenamingKey(s.sessionKey)
                        setRenameDraft(s.title || '')
                      }}
                    >
                      <EditIcon size={12} />
                    </button>
                    <button
                      type="button"
                      title={s.archived ? '恢复归档' : '归档'}
                      aria-label={s.archived ? '恢复归档' : '归档'}
                      onClick={(e) => {
                        e.stopPropagation()
                        void onArchiveSession?.(s.sessionKey, !s.archived)
                      }}
                    >
                      {s.archived ? <RestoreIcon size={12} /> : <ArchiveIcon size={12} />}
                    </button>
                    <button
                      type="button"
                      title="在 Agent 工作台打开"
                      aria-label="在 Agent 工作台打开"
                      onClick={(e) => {
                        e.stopPropagation()
                        onOpenInAgentBase?.(s.sessionKey)
                        onClose?.()
                      }}
                    >
                      <ExternalLinkIcon size={12} />
                    </button>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
