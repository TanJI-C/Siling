/**
 * Antigravity-Inspired Artifacts, Plan, Review Inbox & Parallel Tasks Panel
 * for Unified Agent Workspace Right Inspector (`产出` Tab).
 *
 * Surfaces:
 * 1. 待处理收件箱 (Pending Approvals & Q&A Items across active / parallel sessions)
 * 2. 执行计划与进度 (Latest structured Plan & Checklist with completion bar)
 * 3. 会话产出物 (Artifacts: Markdown docs, HTML, images, data & modified files with 1-click preview / @-quote)
 * 4. 并行任务与子话题 (Child subtopics + currently running/waiting parallel sessions)
 */

import React, { useMemo, useState } from 'react'
import { formatRelativeTime } from './uaw-api.mjs'
import { extractSessionArtifacts, extractSessionPlan } from './uaw-inspector-helpers.mjs'
import { buildSessionSubtopicForest } from './uaw-project-tree.mjs'
import {
  AtSignIcon,
  BellIcon,
  BookOpenIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownRightIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileIcon,
  ImageIcon,
  LayersIcon,
  ListChecksIcon,
  MessageSquareIcon,
  PlusIcon,
  RuntimeMark,
  ShieldIcon,
} from './uaw-icons.jsx'

function ArtifactSection({
  title,
  icon,
  count = 0,
  accent = '',
  isEmpty = false,
  defaultOpen = true,
  action = null,
  children,
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className={'uaw-art-section' + (isEmpty ? ' is-empty' : ' has-items')}>
      <div className="uaw-art-sec-head-row">
        <button
          type="button"
          className="uaw-art-sec-head"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="uaw-git-sec-chev">
            {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
          </span>
          {icon}
          <span className={'uaw-git-sec-title' + (accent ? ` is-${accent}` : '')}>{title}</span>
          {count > 0 && <span className="uaw-git-sec-count uaw-tabular">{count}</span>}
        </button>
        {action}
      </div>
      {open && <div className="uaw-art-sec-body">{children}</div>}
    </section>
  )
}

function artifactIcon(category) {
  if (category === 'image') return <ImageIcon size={13} className="uaw-art-ic is-img" />
  if (category === 'doc') return <BookOpenIcon size={13} className="uaw-art-ic is-doc" />
  if (category === 'data') return <FileIcon size={13} className="uaw-art-ic is-data" />
  return <FileCodeIcon size={13} className="uaw-art-ic is-code" />
}

export function UawArtifactsPanel({
  session = null,
  cwd = '',
  repoRoot = '',
  sessions = [],
  parallelActiveSessions = [],
  pendingRequests = [],
  items = [],
  onOpenFile,
  onSelectSession,
  onCreateSubtopic,
  onInsertToComposer,
}) {
  const [artifactFilter, setArtifactFilter] = useState('all') // 'all' | 'doc' | 'code'

  const plan = useMemo(() => extractSessionPlan(session), [session])
  const artifacts = useMemo(
    () => extractSessionArtifacts(session, repoRoot, cwd),
    [session, repoRoot, cwd],
  )

  const filteredArtifacts = useMemo(() => {
    if (artifactFilter === 'doc') {
      return artifacts.filter((a) => a.category === 'doc' || a.category === 'image' || a.category === 'data')
    }
    if (artifactFilter === 'code') {
      return artifacts.filter((a) => a.category === 'code')
    }
    return artifacts
  }, [artifacts, artifactFilter])

  const docArtifactsCount = useMemo(
    () => artifacts.filter((a) => a.category === 'doc' || a.category === 'image' || a.category === 'data').length,
    [artifacts],
  )

  const openItems = useMemo(
    () =>
      (Array.isArray(items) ? items : []).filter((it) => {
        const st = String(it?.status || 'open').toLowerCase()
        return st !== 'done' && st !== 'resolved' && st !== 'archived' && st !== 'closed'
      }),
    [items],
  )

  const childSubtopics = useMemo(() => {
    if (!session?.sessionKey) return []
    const activeSessions = (Array.isArray(sessions) ? sessions : []).filter((s) => !s.archived)
    const forest = buildSessionSubtopicForest(activeSessions)
    const rootNode = forest.find((n) => n.session?.sessionKey === session.sessionKey)
    return rootNode ? rootNode.children.map((c) => c.session) : []
  }, [sessions, session?.sessionKey])

  const inboxCount = pendingRequests.length + openItems.length
  const pct = plan && plan.total > 0 ? Math.round((plan.completed / plan.total) * 100) : 0
  const isSessionRunning =
    session?.status === 'running' ||
    (Array.isArray(session?.turns) &&
      session.turns.length > 0 &&
      session.turns[session.turns.length - 1]?.status === 'running')

  const parallelCount = childSubtopics.length + parallelActiveSessions.length

  return (
    <div className="uaw-art-panel" data-uaw-artifacts-panel>
      {/* 1. Pending Approvals & Q&A Review Inbox */}
      {inboxCount > 0 && (
        <ArtifactSection
          title="待审批与收件箱"
          icon={<BellIcon size={13} className="uaw-art-sec-ic is-warn" />}
          count={inboxCount}
          accent="warn"
          isEmpty={false}
          defaultOpen
        >
          {pendingRequests.map((req) => {
            const isCurrent = req.sessionKey === session?.sessionKey
            const targetSession = sessions.find((s) => s.sessionKey === req.sessionKey)
            return (
              <div key={req.requestId} className="uaw-art-inbox-card">
                <div className="uaw-art-inbox-top">
                  <ShieldIcon size={13} className="uaw-art-sec-ic is-warn" />
                  <strong>{req.title || (req.kind === 'user_input' ? '等待回答问题' : '需要权限确认')}</strong>
                  <span className="uaw-tag">{req.providerId}</span>
                </div>
                {(req.summary || req.command) && (
                  <div className="uaw-art-inbox-desc">{req.summary || req.command}</div>
                )}
                <div className="uaw-art-inbox-foot">
                  <span className="uaw-art-inbox-src">
                    {isCurrent ? '当前会话' : targetSession?.title || req.sessionKey}
                  </span>
                  {!isCurrent && onSelectSession && (
                    <button
                      type="button"
                      className="uaw-tiny-btn is-accent"
                      onClick={() => onSelectSession(req.sessionKey)}
                    >
                      前往处理
                    </button>
                  )}
                </div>
              </div>
            )
          })}

          {openItems.slice(0, 8).map((it) => (
            <div key={it.id} className="uaw-art-inbox-card is-item">
              <div className="uaw-art-inbox-top">
                <ListChecksIcon size={13} />
                <strong>{it.title || it.question || '待跟进事项'}</strong>
                {it.kind && <span className="uaw-tag">{it.kind}</span>}
              </div>
              {it.summary && <div className="uaw-art-inbox-desc">{it.summary}</div>}
              {it.sessionKey && onSelectSession && it.sessionKey !== session?.sessionKey && (
                <div className="uaw-art-inbox-foot">
                  <span className="uaw-art-inbox-src">关联会话</span>
                  <button
                    type="button"
                    className="uaw-tiny-btn"
                    onClick={() => onSelectSession(it.sessionKey)}
                  >
                    打开
                  </button>
                </div>
              )}
            </div>
          ))}
        </ArtifactSection>
      )}

      {/* 2. Active Execution Plan & Checklist */}
      <ArtifactSection
        title="执行计划"
        icon={<ListChecksIcon size={13} className="uaw-art-sec-ic is-accent" />}
        count={plan?.total || 0}
        isEmpty={!plan}
        defaultOpen
        action={
          plan && onInsertToComposer ? (
            <button
              type="button"
              className="uaw-tiny-btn"
              title="将当前计划引用到输入框以给出调整意见"
              onClick={() =>
                onInsertToComposer(
                  `关于当前执行计划（已完成 ${plan.completed}/${plan.total}），请按以下意见调整：\n`,
                )
              }
            >
              <MessageSquareIcon size={11} />
              <span>反馈</span>
            </button>
          ) : null
        }
      >
        {!plan ? (
          <div className="uaw-art-empty">
            尚未生成结构化计划 — 开启 Plan 模式或让 Agent 拆解步骤后将在此同步进度。
          </div>
        ) : (
          <div className="uaw-art-plan-card">
            {plan.title && <div className="uaw-art-plan-title">{plan.title}</div>}
            {plan.total > 0 && (
              <div className="uaw-art-progress-wrap">
                <div className="uaw-art-progress-bar">
                  <div className="uaw-art-progress-fill" style={{ width: `${pct}%` }} />
                </div>
                <span className="uaw-art-progress-label uaw-tabular">
                  {plan.completed}/{plan.total} ({pct}%)
                </span>
              </div>
            )}
            {plan.steps.length > 0 ? (
              <ul className="uaw-art-step-list">
                {plan.steps.map((st, idx) => (
                  <li key={`${idx}-${st.title}`} className={'uaw-art-step is-' + st.status}>
                    <span className="uaw-art-step-mark">
                      {st.status === 'completed' ? (
                        <CheckCircleIcon size={13} />
                      ) : st.status === 'in_progress' && isSessionRunning ? (
                        <span className="uaw-spin-xs" />
                      ) : (
                        <span className="uaw-art-step-dot" />
                      )}
                    </span>
                    <span className="uaw-art-step-text">{st.title}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <pre className="uaw-art-plan-raw">{plan.text}</pre>
            )}
          </div>
        )}
      </ArtifactSection>

      {/* 3. Session Artifacts & Deliverables */}
      <ArtifactSection
        title="会话产出物"
        icon={<LayersIcon size={13} className="uaw-art-sec-ic" />}
        count={artifacts.length}
        isEmpty={artifacts.length === 0}
        defaultOpen
      >
        {artifacts.length > 0 && (
          <div className="uaw-files-mode-bar uaw-art-filter-bar">
            <button
              type="button"
              className={'uaw-files-mode-pill' + (artifactFilter === 'all' ? ' is-active' : '')}
              onClick={() => setArtifactFilter('all')}
            >
              全部 ({artifacts.length})
            </button>
            <button
              type="button"
              className={'uaw-files-mode-pill' + (artifactFilter === 'doc' ? ' is-active' : '')}
              onClick={() => setArtifactFilter('doc')}
            >
              文档与图像 ({docArtifactsCount})
            </button>
            <button
              type="button"
              className={'uaw-files-mode-pill' + (artifactFilter === 'code' ? ' is-active' : '')}
              onClick={() => setArtifactFilter('code')}
            >
              代码 ({artifacts.length - docArtifactsCount})
            </button>
          </div>
        )}

        {filteredArtifacts.length === 0 ? (
          <div className="uaw-art-empty">
            {artifacts.length === 0
              ? '本会话生成的文档、报告、图表及修改的代码文件将汇聚于此，支持一键预览与 @ 引用。'
              : '该分类下暂无产出物。'}
          </div>
        ) : (
          <div className="uaw-art-list">
            {filteredArtifacts.map((art) => (
              <div key={art.key} className="uaw-art-row">
                <button
                  type="button"
                  className="uaw-art-row-main"
                  title={art.path}
                  onClick={() => onOpenFile?.({ filePath: art.path, preferRender: art.isMarkdown })}
                >
                  {artifactIcon(art.category)}
                  <span className="uaw-art-row-copy">
                    <span className="uaw-git-fname">{art.fileName}</span>
                    {art.dirPath && <span className="uaw-git-fdir">{art.dirPath}</span>}
                  </span>
                  <span className={'uaw-art-cat-pill is-' + art.category}>{art.categoryLabel}</span>
                </button>
                <div className="uaw-art-row-acts">
                  {onInsertToComposer && (
                    <button
                      type="button"
                      className="uaw-ghost-icon is-sm"
                      title={`在输入框中引用 @${art.relPath}`}
                      aria-label={`引用 ${art.fileName}`}
                      onClick={() => onInsertToComposer(`@${art.relPath} `)}
                    >
                      <AtSignIcon size={12} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="uaw-ghost-icon is-sm"
                    title="预览产出物"
                    aria-label={`预览 ${art.fileName}`}
                    onClick={() => onOpenFile?.({ filePath: art.path, preferRender: art.isMarkdown })}
                  >
                    <ExternalLinkIcon size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </ArtifactSection>

      {/* 4. Subtopics & Parallel Active Sessions */}
      <ArtifactSection
        title="并行任务与子话题"
        icon={<CornerDownRightIcon size={13} className="uaw-art-sec-ic" />}
        count={parallelCount}
        isEmpty={parallelCount === 0}
        defaultOpen
        action={
          parallelCount > 0 && session && onCreateSubtopic ? (
            <button
              type="button"
              className="uaw-tiny-btn"
              title="从当前会话派发子话题或独立 Worktree 子任务"
              onClick={() => onCreateSubtopic(session)}
            >
              <PlusIcon size={11} />
              <span>子话题</span>
            </button>
          ) : null
        }
      >
        {parallelCount === 0 ? (
          <div className="uaw-art-empty-with-cta">
            <span className="uaw-art-empty">暂无运行中的并行任务或子话题。</span>
            {session && onCreateSubtopic && (
              <button
                type="button"
                className="uaw-art-inline-cta"
                onClick={() => onCreateSubtopic(session)}
              >
                <PlusIcon size={12} />
                <span>派发独立子话题</span>
              </button>
            )}
          </div>
        ) : (
          <div className="uaw-art-sessions-list">
            {parallelActiveSessions.map((s) => {
              const isCurrent = s.sessionKey === session?.sessionKey
              const statusLabel =
                s.status === 'waiting_approval'
                  ? '待审批'
                  : s.status === 'waiting_input'
                    ? '待输入'
                    : '运行中'
              return (
                <button
                  key={`active-${s.sessionKey}`}
                  type="button"
                  className={'uaw-art-session-row' + (isCurrent ? ' is-current' : '')}
                  onClick={() => onSelectSession?.(s.sessionKey)}
                >
                  <span
                    className={
                      'uaw-dot ' +
                      (s.status === 'running' ? 'is-ready is-pulse' : 'is-auth_required')
                    }
                  />
                  <RuntimeMark providerId={s.providerId} size={13} />
                  <span className="uaw-art-session-copy">
                    <strong>{s.title || '未命名会话'}</strong>
                    <small>{statusLabel}</small>
                  </span>
                </button>
              )
            })}

            {childSubtopics
              .filter((c) => !parallelActiveSessions.some((a) => a.sessionKey === c.sessionKey))
              .map((sub) => (
                <button
                  key={`sub-${sub.sessionKey}`}
                  type="button"
                  className="uaw-art-session-row"
                  onClick={() => onSelectSession?.(sub.sessionKey)}
                >
                  <CornerDownRightIcon size={12} className="uaw-art-sub-ic" />
                  <RuntimeMark providerId={sub.providerId} size={13} />
                  <span className="uaw-art-session-copy">
                    <strong>{sub.title || '子话题'}</strong>
                    <small>{formatRelativeTime(sub.updatedAt) || '子话题'}</small>
                  </span>
                </button>
              ))}
          </div>
        )}
      </ArtifactSection>
    </div>
  )
}
