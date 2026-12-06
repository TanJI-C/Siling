/**
 * Scoped Session Drawer for `AgentChatWindowPlugin`.
 *
 * Reads live sessions from `AgentHub` (`uaw-api.mjs`), filtered to the active
 * extra workspace (`workspaceOrigin.workspace === workspaceId`), with search,
 * scope toggle (`全部 <工作区>` vs `仅当前模块`), pin/rename/archive, and
 * one-click jump to open any session inside `Agent 工作台`.
 */

import React, { useMemo, useState } from 'react'
import { formatRelativeTime } from '../workspace/uaw-api.mjs'
import {
  ArchiveIcon,
  CloseIcon,
  ExternalLinkIcon,
  PinIcon,
  PlusIcon,
  RestoreIcon,
  RuntimeMark,
  SearchIcon,
} from '../workspace/uaw-icons.jsx'
import { formatWorkspaceOriginBadge } from './contract.mjs'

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
  }, [sessions, workspaceId, showArchived, scope, currentModule, currentEntityId, query])

  const commitRename = async (sessionKey) => {
    const next = renameDraft.trim()
    setRenamingKey('')
    if (!next) return
    await onRenameSession?.(sessionKey, next)
  }

  return (
    <div className="acw-drawer" role="region" aria-label={`${workspaceLabel}会话列表`} data-acw-drawer="">
      <div className="acw-drawer-head">
        <strong className="acw-drawer-heading" title={`${workspaceLabel}会话列表`}>
          {workspaceLabel}会话
        </strong>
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
          <SearchIcon size={13} />
          <input
            type="search"
            value={query}
            placeholder={`搜索${workspaceLabel}会话…`}
            aria-label={`搜索${workspaceLabel}会话`}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="acw-drawer-filters">
          <button
            type="button"
            className={'acw-filter-pill' + (scope === 'workspace' ? ' is-active' : '')}
            onClick={() => setScope('workspace')}
          >
            全部{workspaceLabel}
          </button>
          {currentModule && (
            <button
              type="button"
              className={'acw-filter-pill' + (scope === 'module' ? ' is-active' : '')}
              onClick={() => setScope('module')}
            >
              仅当前上下文
            </button>
          )}
          <button
            type="button"
            className={'acw-filter-pill' + (showArchived ? ' is-active' : '')}
            onClick={() => setShowArchived((v) => !v)}
          >
            {showArchived ? '含归档' : '已归档'}
          </button>
        </div>
      </div>

      <div className="acw-drawer-list">
        {filtered.length === 0 ? (
          <div className="acw-drawer-empty">
            <p>暂无匹配的{workspaceLabel}会话。</p>
            <p className="acw-drawer-empty-sub">在此发送消息后会自动创建并同步到 Agent 工作台。</p>
          </div>
        ) : (
          filtered.map((s) => {
            const p = providerMap.get(s.providerId)
            const originBadge = formatWorkspaceOriginBadge(s.workspaceOrigin)
            const isActive = s.sessionKey === activeSessionKey
            const isRunning = s.status === 'running' || s.status === 'waiting_approval' || s.status === 'waiting_input'
            const isRenaming = renamingKey === s.sessionKey
            return (
              <div
                key={s.sessionKey}
                className={
                  'acw-drawer-row' +
                  (isActive ? ' is-active' : '') +
                  (s.pinned ? ' is-pinned' : '') +
                  (s.archived ? ' is-archived' : '')
                }
                data-acw-session-row={s.sessionKey}
              >
                <button
                  type="button"
                  className="acw-drawer-row-main"
                  onClick={() => {
                    onSelectSession?.(s)
                  }}
                >
                  <span className="acw-drawer-lead">
                    {isRunning ? <span className="uaw-spin-xs" /> : <RuntimeMark providerId={s.providerId} size={13} />}
                  </span>
                  <div className="acw-drawer-copy">
                    {isRenaming ? (
                      <input
                        className="acw-inline-rename"
                        autoFocus
                        value={renameDraft}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => void commitRename(s.sessionKey)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void commitRename(s.sessionKey)
                          } else if (e.key === 'Escape') {
                            setRenamingKey('')
                          }
                        }}
                      />
                    ) : (
                      <span className="acw-drawer-title">{s.title || '新会话'}</span>
                    )}
                    <span className="acw-drawer-meta">
                      <span className="acw-meta-runtime">{p?.shortName || s.providerId}</span>
                      {originBadge?.label && (
                        <span className={`acw-origin-tag is-${originBadge.tone}`}>{originBadge.label}</span>
                      )}
                      <span>{formatRelativeTime(s.updatedAt || s.createdAt)}</span>
                    </span>
                  </div>
                </button>
                <div className="acw-drawer-row-actions">
                  <button
                    type="button"
                    title={s.pinned ? '取消置顶' : '置顶'}
                    aria-label={s.pinned ? '取消置顶' : '置顶'}
                    onClick={() => void onPinSession?.(s.sessionKey, !s.pinned)}
                  >
                    <PinIcon size={12} className={s.pinned ? 'is-pinned' : ''} />
                  </button>
                  <button
                    type="button"
                    title="重命名"
                    aria-label="重命名"
                    onClick={() => {
                      setRenamingKey(s.sessionKey)
                      setRenameDraft(s.title || '')
                    }}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    title={s.archived ? '恢复归档' : '归档'}
                    aria-label={s.archived ? '恢复归档' : '归档'}
                    onClick={() => void onArchiveSession?.(s.sessionKey, !s.archived)}
                  >
                    {s.archived ? <RestoreIcon size={12} /> : <ArchiveIcon size={12} />}
                  </button>
                  <button
                    type="button"
                    title="在 Agent 工作台打开"
                    aria-label="在 Agent 工作台打开"
                    onClick={() => {
                      onOpenInAgentBase?.(s.sessionKey)
                      onClose?.()
                    }}
                  >
                    <ExternalLinkIcon size={12} />
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
