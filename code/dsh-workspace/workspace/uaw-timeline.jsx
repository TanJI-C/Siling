/**
 * Unified Agent Workspace — Native DeepSeek Harness Conversation Timeline.
 *
 * Mirrors DSH's ChatView, MessageItem, ReasoningRow, and ToolRow (`DisclosureRow`):
 * - Centered 760px single-column stream on pure canvas
 * - Right-aligned soft bluish user bubble (`--dsw-specific-bubble`), zero border
 * - Left-aligned clean borderless assistant Markdown prose
 * - Compact 26px borderless DisclosureRows for Reasoning, Commands, File Diffs,
 *   Tool Calls, Web Searches, and Plans — click to expand indented detail pane
 * - Floating elevated Approval / Ask-User card above the docked composer
 */

import React, { useEffect, useRef, useState } from 'react'
import { UawMarkdown } from './uaw-markdown.jsx'
import { formatDuration, formatRelativeTime, formatTokens, stripAnsi } from './uaw-api.mjs'
import { segmentTurnItems } from './uaw-timeline-groups.mjs'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  GlobeIcon,
  ImageIcon,
  ListChecksIcon,
  PaperclipIcon,
  RuntimeMark,
  ShieldIcon,
  SparkleIcon,
  SwapIcon,
  TerminalIcon,
  WrenchIcon,
} from './uaw-icons.jsx'

function DisclosureRow({ icon, title, summary, meta, open, onToggle, streaming = false, expandable = true }) {
  const Tag = expandable ? 'button' : 'div'
  return (
    <Tag
      type={expandable ? 'button' : undefined}
      className={
        'uaw-disc-row' +
        (open ? ' is-open' : '') +
        (streaming ? ' is-streaming' : '') +
        (!expandable ? ' is-static' : '')
      }
      onClick={expandable ? onToggle : undefined}
      aria-expanded={expandable ? open : undefined}
    >
      <span className="uaw-disc-ic" aria-hidden="true">
        {streaming ? <span className="uaw-spin-xs" /> : icon}
      </span>
      <span className="uaw-disc-title">{title}</span>
      {summary && (
        <>
          <span className="uaw-disc-dot" aria-hidden="true" />
          <span className="uaw-disc-summary" title={summary}>
            {summary}
          </span>
        </>
      )}
      {meta && <span className="uaw-disc-meta">{meta}</span>}
      {expandable && (
        <span className="uaw-disc-chev" aria-hidden="true">
          <ChevronRightIcon size={13} />
        </span>
      )}
    </Tag>
  )
}

function ReasoningBlock({ item }) {
  const [open, setOpen] = useState(Boolean(item.streaming))
  const text = [item.summary, item.text].filter(Boolean).join('\n\n')
  if (!text.trim() && !item.streaming) return null
  const preview = (item.summary || item.text || '').replace(/\s+/g, ' ').trim().slice(0, 90)
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<SparkleIcon size={14} />}
        title={item.streaming ? '正在思考…' : '思考过程'}
        summary={!open ? preview : ''}
        open={open}
        streaming={Boolean(item.streaming)}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <div className="uaw-disc-body uaw-reasoning-body">
          <UawMarkdown text={text || '…'} streaming={item.streaming} />
        </div>
      )}
    </div>
  )
}

function CommandRow({ item }) {
  const [open, setOpen] = useState(item.status === 'running' || (item.exitCode != null && item.exitCode !== 0))
  const [copied, setCopied] = useState(false)
  const cleanedOutput = stripAnsi(item.output || '')
  const isRunning = item.status === 'running'
  const meta = (
    <>
      {item.durationMs != null && <span>{formatDuration(item.durationMs)}</span>}
      {item.exitCode != null && (
        <span className={item.exitCode === 0 ? 'uaw-stat-muted' : 'uaw-stat-del'}>exit {item.exitCode}</span>
      )}
    </>
  )
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<TerminalIcon size={14} />}
        title={isRunning ? '执行命令中' : '执行命令'}
        summary={item.command || 'command'}
        meta={meta}
        open={open}
        streaming={isRunning}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <div className="uaw-disc-body">
          <div className="uaw-term-box">
            <div className="uaw-term-head">
              <code className="uaw-term-cmd">$ {item.command || ''}</code>
              <button
                type="button"
                className="uaw-tiny-btn"
                onClick={() => {
                  navigator.clipboard?.writeText(item.command || '').then(() => {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1200)
                  }).catch(() => {})
                }}
              >
                {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            </div>
            <pre className="uaw-term-pre">{cleanedOutput || (isRunning ? '正在等待输出…' : '（无标准输出）')}</pre>
          </div>
        </div>
      )}
    </div>
  )
}

function DiffLinesView({ diff = '' }) {
  const lines = String(diff || '').split(/\r?\n/)
  return (
    <pre className="uaw-diff-pre">
      {lines.map((line, i) => {
        const cls =
          line.startsWith('+++') || line.startsWith('---')
            ? 'uaw-diff-meta'
            : line.startsWith('@@')
              ? 'uaw-diff-hunk'
              : line.startsWith('+')
                ? 'uaw-diff-add'
                : line.startsWith('-')
                  ? 'uaw-diff-del'
                  : ''
        return (
          <div key={i} className={'uaw-diff-line ' + cls}>
            {line || ' '}
          </div>
        )
      })}
    </pre>
  )
}

function FileChangeRow({ item, onOpenFile }) {
  const [open, setOpen] = useState(true)
  const changes = Array.isArray(item.changes) ? item.changes : []
  const totalAdd = changes.reduce((sum, c) => sum + (c.additions || 0), 0)
  const totalDel = changes.reduce((sum, c) => sum + (c.deletions || 0), 0)
  const summary =
    changes.length === 1 ? changes[0].path : `${changes.length} 个文件`
  const meta = (
    <>
      {totalAdd > 0 && <span className="uaw-stat-add">+{totalAdd}</span>}
      {totalDel > 0 && <span className="uaw-stat-del">-{totalDel}</span>}
    </>
  )
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<FileDiffIcon size={14} />}
        title="修改文件"
        summary={summary}
        meta={meta}
        open={open}
        streaming={item.status === 'running'}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <div className="uaw-disc-body uaw-filechange-list">
          {changes.map((ch, idx) => (
            <details key={`${ch.path}-${idx}`} className="uaw-filechange-item" open={changes.length <= 2}>
              <summary className="uaw-filechange-row">
                <span className={'uaw-change-kind uaw-kind-' + (ch.kind || 'modify')}>{ch.kind || 'modify'}</span>
                <button
                  type="button"
                  className="uaw-file-jump"
                  onClick={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    onOpenFile?.({ filePath: ch.path })
                  }}
                  title="在右侧预览文件"
                >
                  {ch.path}
                </button>
                <span className="uaw-filechange-stats">
                  {ch.additions > 0 && <span className="uaw-stat-add">+{ch.additions}</span>}
                  {ch.deletions > 0 && <span className="uaw-stat-del">-{ch.deletions}</span>}
                </span>
              </summary>
              {ch.diff && <DiffLinesView diff={ch.diff} />}
            </details>
          ))}
        </div>
      )}
    </div>
  )
}

function ToolCallRow({ item, onOpenFile }) {
  const [open, setOpen] = useState(item.status === 'failed')
  const argsStr =
    item.arguments == null
      ? ''
      : typeof item.arguments === 'string'
        ? item.arguments
        : JSON.stringify(item.arguments, null, 2)
  const summary = item.server ? `${item.server} · ${item.name || ''}` : item.name && item.name !== item.title ? item.name : ''
  const meta = (
    <>
      {item.durationMs != null && <span>{formatDuration(item.durationMs)}</span>}
      {item.status === 'failed' && <span className="uaw-stat-del">失败</span>}
    </>
  )
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<WrenchIcon size={14} />}
        title={item.title || item.name || '调用工具'}
        summary={summary}
        meta={meta}
        open={open}
        streaming={item.status === 'running'}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <div className="uaw-disc-body uaw-tool-body">
          {Array.isArray(item.locations) && item.locations.length > 0 && (
            <div className="uaw-tool-locs">
              {item.locations.map((loc, i) => (
                <button
                  key={i}
                  type="button"
                  className="uaw-code-loc"
                  onClick={() => onOpenFile?.({ filePath: loc.path, line: loc.line || null })}
                >
                  {loc.path}
                  {loc.line ? `:${loc.line}` : ''}
                </button>
              ))}
            </div>
          )}
          {argsStr && (
            <div className="uaw-tool-section">
              <div className="uaw-tool-label">参数</div>
              <pre className="uaw-tool-pre">{argsStr.slice(0, 4000)}</pre>
            </div>
          )}
          {item.error && (
            <div className="uaw-tool-section is-error">
              <div className="uaw-tool-label">错误</div>
              <pre className="uaw-tool-pre">{item.error}</pre>
            </div>
          )}
          {item.output && (
            <div className="uaw-tool-section">
              <div className="uaw-tool-label">结果</div>
              <pre className="uaw-tool-pre">{stripAnsi(item.output).slice(0, 6000)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function PlanRow({ item }) {
  const [open, setOpen] = useState(true)
  const entries = Array.isArray(item.entries) ? item.entries : []
  const doneCount = entries.filter((e) => e.status === 'completed').length
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<ListChecksIcon size={14} />}
        title="执行计划"
        summary={entries.length ? `${doneCount}/${entries.length} 已完成` : ''}
        open={open}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <div className="uaw-disc-body">
          {entries.length > 0 ? (
            <ul className="uaw-plan-list">
              {entries.map((e, i) => (
                <li key={i} className={'uaw-plan-step is-' + (e.status || 'pending')}>
                  <span className="uaw-plan-dot" aria-hidden="true">
                    {e.status === 'completed' ? '✓' : e.status === 'in_progress' ? '●' : '○'}
                  </span>
                  <span>{e.content}</span>
                </li>
              ))}
            </ul>
          ) : (
            <UawMarkdown text={item.text || ''} />
          )}
        </div>
      )}
    </div>
  )
}

function WebSearchRow({ item }) {
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<GlobeIcon size={14} />}
        title="网络检索"
        summary={item.query || ''}
        expandable={false}
      />
    </div>
  )
}

function ApprovalDock({ requests = [], onRespondApproval, onRespondUserInput }) {
  const [answersByReq, setAnswersByReq] = useState({})
  const [busyId, setBusyId] = useState('')

  if (!requests.length) return null

  return (
    <div className="uaw-approval-dock" role="region" aria-label="待处理的运行时交互请求">
      {requests.map((req) => {
        const busy = busyId === req.requestId
        if (req.kind === 'user_input') {
          const answers = answersByReq[req.requestId] || {}
          return (
            <div key={req.requestId} className="uaw-approval-card">
              <div className="uaw-approval-head">
                <span className="uaw-approval-title">
                  <SparkleIcon size={15} />
                  <strong>{req.title || 'Agent 需要你的输入'}</strong>
                </span>
                <span className="uaw-pill-muted">{req.providerId}</span>
              </div>
              <div className="uaw-question-list">
                {(req.questions || []).map((q) => (
                  <div key={q.id} className="uaw-question-item">
                    <div className="uaw-question-title">
                      {q.header && <span className="uaw-pill-muted">{q.header}</span>}
                      <span>{q.question}</span>
                    </div>
                    {q.options?.length > 0 && (
                      <div className="uaw-question-opts">
                        {q.options.map((opt) => {
                          const selected = answers[q.id] === opt.label
                          return (
                            <button
                              key={opt.label}
                              type="button"
                              className={'uaw-q-opt' + (selected ? ' is-selected' : '')}
                              onClick={() =>
                                setAnswersByReq((prev) => ({
                                  ...prev,
                                  [req.requestId]: { ...(prev[req.requestId] || {}), [q.id]: opt.label },
                                }))
                              }
                            >
                              <strong>{opt.label}</strong>
                              {opt.description && <small>{opt.description}</small>}
                            </button>
                          )
                        })}
                      </div>
                    )}
                    <input
                      type={q.isSecret ? 'password' : 'text'}
                      className="uaw-input"
                      placeholder="或输入自定义回答…"
                      value={answers[q.id] || ''}
                      onChange={(e) =>
                        setAnswersByReq((prev) => ({
                          ...prev,
                          [req.requestId]: { ...(prev[req.requestId] || {}), [q.id]: e.target.value },
                        }))
                      }
                    />
                  </div>
                ))}
              </div>
              <div className="uaw-approval-actions">
                <button
                  type="button"
                  className="uaw-btn uaw-btn-primary"
                  disabled={busy}
                  onClick={async () => {
                    setBusyId(req.requestId)
                    try {
                      await onRespondUserInput(req.requestId, answers)
                    } finally {
                      setBusyId('')
                    }
                  }}
                >
                  提交回答
                </button>
              </div>
            </div>
          )
        }

        return (
          <div key={req.requestId} className="uaw-approval-card">
            <div className="uaw-approval-head">
              <span className="uaw-approval-title">
                <ShieldIcon size={15} />
                <strong>{req.title || '需要权限确认'}</strong>
              </span>
              <span className="uaw-pill-muted">{req.providerId}</span>
            </div>
            {req.summary && <div className="uaw-approval-summary">{req.summary}</div>}
            {req.command && <pre className="uaw-approval-cmd">$ {req.command}</pre>}
            {req.diff && <DiffLinesView diff={req.diff} />}
            <div className="uaw-approval-actions">
              {(req.options || []).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={busy}
                  className={
                    'uaw-btn ' +
                    (opt.tone === 'primary'
                      ? 'uaw-btn-primary'
                      : opt.tone === 'danger'
                        ? 'uaw-btn-danger'
                        : 'uaw-btn-secondary')
                  }
                  onClick={async () => {
                    setBusyId(req.requestId)
                    try {
                      await onRespondApproval(req.requestId, opt.id)
                    } finally {
                      setBusyId('')
                    }
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function renderSingleItem(item, { onOpenFile }) {
  if (item.type === 'user_message') {
    return (
      <div key={item.id} className="uaw-msg uaw-msg-user">
        <div className="uaw-msg-bubble">
          <div className="uaw-user-text">{item.text}</div>
          {Array.isArray(item.attachments) && item.attachments.length > 0 && (
            <div className="uaw-msg-atts">
              {item.attachments.map((att, i) =>
                att.assetUrl && att.isImage ? (
                  <img key={i} className="uaw-att-thumb" src={att.assetUrl} alt={att.name || 'image'} />
                ) : (
                  <button
                    key={i}
                    type="button"
                    className="uaw-code-loc"
                    onClick={() => att.path && onOpenFile?.({ filePath: att.path })}
                  >
                    <PaperclipIcon size={12} /> {att.name || att.path}
                  </button>
                ),
              )}
            </div>
          )}
        </div>
      </div>
    )
  }
  if (item.type === 'assistant_message') {
    return (
      <div key={item.id} className="uaw-msg uaw-msg-assistant">
        <UawMarkdown text={item.text} streaming={item.streaming} onOpenFile={onOpenFile} />
      </div>
    )
  }
  if (item.type === 'reasoning') return <ReasoningBlock key={item.id} item={item} />
  if (item.type === 'command_execution') return <CommandRow key={item.id} item={item} />
  if (item.type === 'file_change') return <FileChangeRow key={item.id} item={item} onOpenFile={onOpenFile} />
  if (item.type === 'tool_call') return <ToolCallRow key={item.id} item={item} onOpenFile={onOpenFile} />
  if (item.type === 'plan') return <PlanRow key={item.id} item={item} />
  if (item.type === 'web_search') return <WebSearchRow key={item.id} item={item} />
  if (item.type === 'image_output') {
    return (
      <div key={item.id} className="uaw-disc-block">
        <DisclosureRow
          icon={<ImageIcon size={14} />}
          title={item.caption || '图像输出'}
          summary={item.path || ''}
          expandable={Boolean(item.path)}
          onToggle={() => item.path && onOpenFile?.({ filePath: item.path })}
        />
      </div>
    )
  }
  if (item.type === 'system_notice') {
    return (
      <div key={item.id} className={'uaw-notice is-' + (item.level || 'info')}>
        {item.title && <strong>{item.title}：</strong>}
        <span>{item.text}</span>
      </div>
    )
  }
  return null
}

function ProcessRunGroup({ segment, onOpenFile }) {
  const [open, setOpen] = useState(false)
  const { summary, items, running, runningLabel } = segment
  const primaryIcon =
    summary.primaryKind === 'command_execution' ? (
      <TerminalIcon size={14} />
    ) : summary.primaryKind === 'file_change' ? (
      <FileDiffIcon size={14} />
    ) : summary.primaryKind === 'web_search' ? (
      <GlobeIcon size={14} />
    ) : summary.primaryKind === 'reasoning' ? (
      <SparkleIcon size={14} />
    ) : (
      <WrenchIcon size={14} />
    )

  return (
    <div className="uaw-step-group" data-step-group>
      <button
        type="button"
        className={'uaw-step-group-head' + (open ? ' is-open' : '') + (running ? ' is-running' : '')}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="uaw-step-group-lead" aria-hidden="true">
          <span className="uaw-step-group-ic">{running ? <span className="uaw-spin-xs" /> : primaryIcon}</span>
          <span className="uaw-step-group-chev">
            {open ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
          </span>
        </span>
        <span className="uaw-step-group-title">{running ? runningLabel || summary.title : summary.title}</span>
        {summary.detail && (
          <>
            <span className="uaw-disc-dot" aria-hidden="true" />
            <span className="uaw-step-group-detail">{summary.detail}</span>
          </>
        )}
      </button>

      {open && (
        <div className="uaw-step-group-body">
          {items.map((item) => renderSingleItem(item, { onOpenFile }))}
        </div>
      )}
    </div>
  )
}

export function UawTimeline({
  session,
  providerMeta,
  detailMode = 'standard',
  pendingRequests = [],
  onOpenFile,
  onJumpSession,
  onOpenHandoff,
  onRespondApproval,
  onRespondUserInput,
}) {
  const bottomRef = useRef(null)
  const containerRef = useRef(null)
  const stickBottomRef = useRef(true)

  const turns = Array.isArray(session?.turns) ? session.turns : []
  const lastTurn = turns[turns.length - 1]
  const lastItem = lastTurn?.items?.[lastTurn.items.length - 1]
  const streamSignature = `${turns.length}:${lastTurn?.items?.length || 0}:${lastItem?.text?.length || 0}:${lastItem?.output?.length || 0}:${pendingRequests.length}`

  useEffect(() => {
    if (stickBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
    }
  }, [streamSignature, session?.sessionKey])

  const handleScroll = (e) => {
    const el = e.currentTarget
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96
  }

  return (
    <div className="uaw-timeline-wrap">
      <div className="uaw-timeline" ref={containerRef} onScroll={handleScroll}>
        <div className="uaw-timeline-inner">
          {(session?.providerId === 'chatgpt-web' || session?.webCompanion || session?.readOnly) && (
            <div className="uaw-web-companion-banner" data-uaw-web-companion-banner>
              <div className="uaw-web-companion-info">
                <span className="uaw-web-companion-ic" aria-hidden="true">
                  <RuntimeMark providerId={session.providerId || 'chatgpt-web'} size={15} />
                </span>
                <div className="uaw-web-companion-copy">
                  <div className="uaw-web-companion-head">
                    <strong>ChatGPT 网页双向桥接会话</strong>
                    {session.model && <span className="uaw-pill-muted">{session.model}</span>}
                    {(session.syncedAt || session.updatedAt) && (
                      <span className="uaw-web-companion-time">
                        更新于 {formatRelativeTime(session.syncedAt || session.updatedAt)}
                      </span>
                    )}
                  </div>
                  <span className="uaw-web-companion-sub">
                    可直接在下方输入发消息，或一键转交 Codex / Antigravity 继续执行
                  </span>
                </div>
              </div>
              <div className="uaw-web-companion-acts">
                {session.externalUrl && (
                  <a
                    className="uaw-mini-btn uaw-web-companion-link"
                    href={session.externalUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>在 ChatGPT 网页打开</span>
                    <ExternalLinkIcon size={11} />
                  </a>
                )}
                {onOpenHandoff && (
                  <>
                    <button
                      type="button"
                      className="uaw-mini-btn uaw-web-companion-handoff"
                      data-uaw-handoff-codex
                      onClick={() => onOpenHandoff(session, 'codex')}
                    >
                      <SwapIcon size={12} />
                      <span>交给 Codex 执行</span>
                    </button>
                    <button
                      type="button"
                      className="uaw-mini-btn uaw-web-companion-handoff"
                      data-uaw-handoff-antigravity
                      onClick={() => onOpenHandoff(session, 'antigravity')}
                    >
                      <SwapIcon size={12} />
                      <span>交给 Antigravity 执行</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {session?.handoffFrom && (
            <div className="uaw-handoff-banner">
              <span className="uaw-handoff-copy">
                <SwapIcon size={14} />
                <span>
                  已从 <strong>{session.handoffFrom.providerId}</strong> 交接 · {session.handoffFrom.title || session.handoffFrom.sessionKey}
                </span>
              </span>
              <button
                type="button"
                className="uaw-link-btn"
                onClick={() => onJumpSession?.(session.handoffFrom.sessionKey)}
              >
                <span>查看原会话</span>
                <ExternalLinkIcon size={12} />
              </button>
            </div>
          )}

          {turns.length === 0 ? (
            <div className="uaw-empty-thread">
              <RuntimeMark providerId={session?.providerId} size={28} />
              <h3>{providerMeta?.name || session?.providerId}</h3>
              <p className="uaw-muted">
                原生运行时已连接{session?.cwd ? ` · ${session.cwd}` : ''}
                {session?.gitInfo?.branch ? ` (${session.gitInfo.branch})` : ''}
              </p>
            </div>
          ) : (
            turns.map((turn, turnIdx) => {
              const isLatestTurn = turnIdx === turns.length - 1
              const isTurnRunning = turn.status === 'running'
              const segments = segmentTurnItems(turn.items || [], {
                detailMode,
                isTurnRunning,
                isLatestTurn,
              })
              return (
                <section key={turn.id} className={'uaw-turn is-' + (turn.status || 'completed')}>
                  {segments.map((seg) =>
                    seg.kind === 'process_group' ? (
                      <ProcessRunGroup key={seg.id} segment={seg} onOpenFile={onOpenFile} />
                    ) : (
                      renderSingleItem(seg.item, { onOpenFile })
                    ),
                  )}

                  {turn.error && (
                    <div className="uaw-notice is-error" role="alert">
                      <strong>执行异常：</strong> {turn.error}
                    </div>
                  )}

                  {(turn.durationMs != null || turn.usage || turn.status === 'running') && (
                    <div className="uaw-turn-foot">
                      {turn.status === 'running' ? (
                        <span className="uaw-running-text">
                          <span className="uaw-spin-xs" aria-hidden="true" />
                          <span>{providerMeta?.shortName || 'Agent'} 正在思考与执行…</span>
                        </span>
                      ) : (
                        <>
                          {turn.status === 'interrupted' && <span className="uaw-pill-muted">已中断</span>}
                          {turn.durationMs != null && <span>{formatDuration(turn.durationMs)}</span>}
                          {turn.usage?.totalTokens > 0 && (
                            <span>
                              {formatTokens(turn.usage.totalTokens)} tokens
                              {turn.usage.inputTokens ? ` (${formatTokens(turn.usage.inputTokens)} in / ${formatTokens(turn.usage.outputTokens)} out)` : ''}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </section>
              )
            })
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      <ApprovalDock
        requests={pendingRequests}
        onRespondApproval={onRespondApproval}
        onRespondUserInput={onRespondUserInput}
      />
    </div>
  )
}
