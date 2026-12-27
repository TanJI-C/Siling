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

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { formatPromptWithQuotes, normalizeQuoteList } from '../../agent-hub/quotes.mjs'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { UawImageLightbox } from './uaw-image-lightbox.jsx'
import { isSafePreviewImageSrc, resolveRenderableImageSrc } from './uaw-image-preview.mjs'
import { copyTextToClipboard, useUawFileLinkContextMenu } from './uaw-file-link-menu.jsx'
import { UawMarkdown } from './uaw-markdown.jsx'
import { UawSelectionToolbar, UawSideQuestionPanel } from './uaw-side-question.jsx'
import { formatDuration, formatRelativeTime, formatTokens, stripAnsi } from './uaw-api.mjs'
import { computeSessionRunningState } from './uaw-chat-session-core.mjs'
import {
  findLastAssistantItemId,
  segmentTurnItems,
  shouldShowAssistantActions,
} from './uaw-timeline-groups.mjs'
import {
  itemMatchesFindQuery,
  normalizeFindQuery,
  textContainsFindQuery,
  turnMatchesFindQuery,
} from './uaw-find.mjs'
import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  EditIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  ForkIcon,
  GlobeIcon,
  ImageIcon,
  ListChecksIcon,
  PaperclipIcon,
  QuoteIcon,
  RuntimeMark,
  ShieldIcon,
  SparkleIcon,
  SwapIcon,
  TerminalIcon,
  WrenchIcon,
} from './uaw-icons.jsx'

function CopyActionButton({ text = '', label = '复制内容', className = '' }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef(null)

  useEffect(() => () => clearTimeout(timerRef.current), [])

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(text)
    if (!ok) return
    setCopied(true)
    clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setCopied(false), 1500)
  }

  return (
    <button
      type="button"
      className={'uaw-msg-act' + (copied ? ' is-copied' : '') + (className ? ' ' + className : '')}
      data-uaw-msg-action="copy"
      aria-label={copied ? '已复制' : label}
      title={copied ? '已复制' : label}
      onClick={() => void handleCopy()}
    >
      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
    </button>
  )
}

function ClipActionButton({ onClip, label = '丢进随手剪藏' }) {
  const [state, setState] = useState('idle') // 'idle' | 'saving' | 'saved'
  const timerRef = useRef(null)

  useEffect(() => () => clearTimeout(timerRef.current), [])

  const handleClick = async () => {
    if (state === 'saving' || !onClip) return
    setState('saving')
    try {
      await onClip()
      setState('saved')
      clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setState('idle'), 1800)
    } catch {
      setState('idle')
    }
  }

  return (
    <button
      type="button"
      className={'uaw-msg-act' + (state === 'saved' ? ' is-copied' : '')}
      data-uaw-msg-action="clip"
      disabled={state === 'saving'}
      aria-label={state === 'saved' ? '已收入随手剪藏' : label}
      title={state === 'saved' ? '已收入随手剪藏' : label}
      onClick={() => void handleClick()}
    >
      {state === 'saved' ? <CheckIcon size={14} /> : <ArchiveIcon size={14} />}
    </button>
  )
}

function InheritedHistoryDivider({ count = 0, reason = 'branch' }) {
  const caption =
    reason === 'edit_resend'
      ? `以上为分支继承的历史上下文${count > 0 ? `（${count} 轮）` : ''} · 以下为编辑重发`
      : `以上为分支继承的历史上下文${count > 0 ? `（${count} 轮）` : ''}`
  return (
    <div className="uaw-inherited-divider" role="separator" aria-label={caption} data-uaw-inherited-divider="">
      <span className="uaw-inherited-line" aria-hidden="true" />
      <span className="uaw-inherited-caption">
        <ForkIcon size={12} />
        <span>{caption}</span>
      </span>
      <span className="uaw-inherited-line" aria-hidden="true" />
    </div>
  )
}

export { resolveRenderableImageSrc }

function UserQuoteBlock({ quote, findQuery = '', findCaseSensitive = false }) {
  const [expanded, setExpanded] = useState(false)
  const text = String(quote?.text || '').trim()
  if (!text) return null
  const isLong = text.length > 220 || text.split('\n').length > 4
  const searchExpanded = Boolean(findQuery && textContainsFindQuery(text, findQuery, findCaseSensitive))
  const effectiveExpanded = expanded || searchExpanded
  return (
    <div
      className={'uaw-user-quote' + (effectiveExpanded ? ' is-expanded' : '') + (isLong ? ' is-collapsible' : '')}
      data-uaw-user-quote=""
    >
      <div className="uaw-user-quote-head">
        <span className="uaw-user-quote-label">
          <QuoteIcon size={11} />
          <span>{quote?.label && quote.label !== 'Quote' ? quote.label : '引用'}</span>
        </span>
        {isLong && (
          <button
            type="button"
            className="uaw-user-quote-toggle"
            onClick={() => setExpanded((v) => !v)}
          >
            {effectiveExpanded ? '收起' : '展开全部'}
          </button>
        )}
      </div>
      <div className="uaw-user-quote-text">{text}</div>
    </div>
  )
}

function UserMessageItem({
  item,
  turn,
  turnIndex,
  turnSource = 'live',
  isLatestUser = false,
  isInherited = false,
  isReadOnly = false,
  isSessionRunning = false,
  editing = false,
  supportsInPlaceRevert = false,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onOpenFile,
  onPreviewImage,
  findQuery = '',
  findCaseSensitive = false,
}) {
  const [draftText, setDraftText] = useState(item.text || '')
  const [draftAtts, setDraftAtts] = useState(() => (Array.isArray(item.attachments) ? item.attachments : []))
  const [draftQuotes, setDraftQuotes] = useState(() => normalizeQuoteList(item.quotes))
  const [submitting, setSubmitting] = useState(false)
  const [editError, setEditError] = useState('')
  const textareaRef = useRef(null)
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()
  const ime = imeRef.current

  const itemRef = useRef(item)
  itemRef.current = item

  useEffect(() => {
    if (!editing) return
    const latest = itemRef.current
    setDraftText(latest.text || '')
    setDraftAtts(Array.isArray(latest.attachments) ? latest.attachments : [])
    setDraftQuotes(normalizeQuoteList(latest.quotes))
    setEditError('')
    setSubmitting(false)
    const el = textareaRef.current
    if (el) {
      el.focus()
      const end = (latest.text || '').length
      el.setSelectionRange(end, end)
      el.style.height = 'auto'
      el.style.height = `${Math.max(44, Math.min(el.scrollHeight, 320))}px`
    }
  }, [editing, item.id])

  useEffect(() => {
    if (!editing) return
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.max(44, Math.min(el.scrollHeight, 320))}px`
  }, [draftText, editing])

  const canSubmit = Boolean(draftText.trim() || draftAtts.length > 0 || draftQuotes.length > 0) && !submitting

  const handleSubmit = async () => {
    if (!canSubmit || !onSubmitEdit) return
    setSubmitting(true)
    setEditError('')
    try {
      await onSubmitEdit({
        turnId: turn.id,
        turnIndex,
        turnSource: turnSource === 'inherited' ? 'inherited' : null,
        text: draftText.trim(),
        attachments: draftAtts,
        quotes: draftQuotes,
      })
      onCancelEdit?.()
    } catch (err) {
      setEditError(err?.message || '重新发送失败')
    } finally {
      setSubmitting(false)
    }
  }

  if (editing) {
    return (
      <div className="uaw-msg uaw-msg-user is-editing" data-uaw-user-editing="">
        <div className="uaw-msg-edit-card">
          {draftQuotes.length > 0 && (
            <div className="uaw-msg-edit-quotes">
              {draftQuotes.map((q, idx) => (
                <div key={q.id || idx} className="uaw-msg-edit-quote">
                  <QuoteIcon size={11} className="uaw-msg-edit-quote-ic" />
                  <span className="uaw-msg-edit-quote-text" title={q.text}>
                    {q.text}
                  </span>
                  <button
                    type="button"
                    aria-label="移除引用"
                    disabled={submitting}
                    onClick={() => setDraftQuotes((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <CloseIcon size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            className="uaw-msg-edit-input"
            data-uaw-edit-input=""
            rows={2}
            disabled={submitting}
            value={draftText}
            placeholder="编辑消息内容…"
            onChange={(e) => setDraftText(e.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionUpdate={ime.onCompositionUpdate}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.reset}
            onKeyDown={(e) => {
              if (ime.shouldIgnoreKeyDown(e)) return
              if (e.key === 'Escape' && !submitting) {
                e.preventDefault()
                onCancelEdit?.()
              } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void handleSubmit()
              }
            }}
          />

          {draftAtts.length > 0 && (
            <div className="uaw-msg-edit-atts">
              {draftAtts.map((att, idx) => {
                const imgSrc = resolveRenderableImageSrc(att)
                return (
                  <span
                    key={`${att.id || att.path || att.name || idx}-${idx}`}
                    className={'uaw-chip is-att' + (imgSrc ? ' is-image' : '')}
                  >
                    {imgSrc ? (
                      <button
                        type="button"
                        className="uaw-chip-preview-btn"
                        aria-label={att.name ? `放大查看图片：${att.name}` : '放大查看图片'}
                        title={att.name ? `点击放大查看：${att.name}` : '点击放大查看'}
                        onClick={() => onPreviewImage?.({ src: imgSrc, name: att.name || 'image' })}
                      >
                        <img src={imgSrc} alt={att.name || 'image'} className="uaw-chip-thumb" />
                        <span className="uaw-chip-name">{att.name || att.path || '附件'}</span>
                      </button>
                    ) : (
                      <>
                        <PaperclipIcon size={11} className="uaw-chip-ic" />
                        <span className="uaw-chip-name">{att.name || att.path || '附件'}</span>
                      </>
                    )}
                    <button
                      type="button"
                      className="uaw-chip-remove-btn"
                      aria-label={`移除附件 ${att.name || att.path || ''}`}
                      disabled={submitting}
                      onClick={() => setDraftAtts((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <CloseIcon size={11} />
                    </button>
                  </span>
                )
              })}
            </div>
          )}

          {editError && (
            <div className="uaw-composer-err" role="alert">
              {editError}
            </div>
          )}

          <div className="uaw-msg-edit-foot">
            <span className="uaw-msg-edit-hint">
              将覆盖此轮及后续对话并重新发送（不撤销本地文件改动）
            </span>
            <div className="uaw-msg-edit-acts">
              <button
                type="button"
                className="uaw-btn uaw-btn-secondary uaw-msg-edit-btn"
                data-uaw-edit-cancel=""
                disabled={submitting}
                onClick={() => onCancelEdit?.()}
              >
                取消
              </button>
              <button
                type="button"
                className="uaw-btn uaw-btn-primary uaw-msg-edit-btn"
                data-uaw-edit-submit=""
                disabled={!canSubmit}
                title="保存并重新发送 (⌘/Ctrl+Enter)"
                onClick={() => void handleSubmit()}
              >
                {submitting ? '重发中…' : '保存并重发'}
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const showEdit = !isInherited && !isReadOnly && Boolean(onStartEdit)
  const itemQuotes = normalizeQuoteList(item.quotes)
  const hasQuotes = itemQuotes.length > 0
  const hasText = Boolean(String(item.text || '').trim())
  const copyText = hasQuotes ? formatPromptWithQuotes(item.text || '', itemQuotes) : item.text || ''

  return (
    <div
      className="uaw-msg uaw-msg-user"
      data-actions-reveal={isLatestUser ? 'always' : 'hover'}
    >
      <div className="uaw-msg-bubble">
        {hasQuotes && (
          <div className="uaw-user-quotes" data-uaw-user-quotes="">
            {itemQuotes.map((q, idx) => (
              <UserQuoteBlock
                key={q.id || idx}
                quote={q}
                findQuery={findQuery}
                findCaseSensitive={findCaseSensitive}
              />
            ))}
          </div>
        )}
        {hasText && <div className="uaw-user-text">{item.text}</div>}
        {Array.isArray(item.attachments) && item.attachments.length > 0 && (
          <div className="uaw-msg-atts">
            {item.attachments.map((att, i) => {
              const imgSrc = resolveRenderableImageSrc(att)
              if (imgSrc) {
                return (
                  <button
                    key={att.id || att.assetUrl || i}
                    type="button"
                    className="uaw-att-img-btn"
                    title={att.name ? `查看大图：${att.name}` : '查看大图'}
                    onClick={() => onPreviewImage?.({ src: imgSrc, name: att.name || 'image' })}
                  >
                    <img className="uaw-att-thumb" src={imgSrc} alt={att.name || 'image'} />
                  </button>
                )
              }
              return (
                <button
                  key={att.id || att.path || i}
                  type="button"
                  className="uaw-code-loc"
                  data-uaw-file={att.path || undefined}
                  title={att.path ? `点击预览：${att.path}（右键复制路径 / 在 Finder 中打开）` : undefined}
                  onClick={() => att.path && onOpenFile?.({ filePath: att.path })}
                >
                  <PaperclipIcon size={12} /> {att.name || att.path || '附件'}
                </button>
              )
            })}
          </div>
        )}
      </div>

      {(hasText || hasQuotes || showEdit) && (
        <div className="uaw-msg-actions is-user" role="group" aria-label="用户消息操作">
          {(hasText || hasQuotes) && <CopyActionButton text={copyText} label="复制消息内容" />}
          {showEdit && (
            <button
              type="button"
              className="uaw-msg-act"
              data-uaw-msg-action="edit"
              disabled={isSessionRunning}
              aria-label="编辑消息并重新发送"
              title={isSessionRunning ? '等待当前回复完成后可编辑' : '编辑消息并重新发送'}
              onClick={() => onStartEdit?.()}
            >
              <EditIcon size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function AssistantMessageItem({
  item,
  turn,
  turnIndex,
  isLatestTurn = false,
  isLastAssistantInTurn = false,
  isInherited = false,
  isReadOnly = false,
  isTurnRunning = false,
  isStreaming = false,
  branchingTurnId = '',
  providerMeta = null,
  session = null,
  turnFooterMeta = null,
  onBranchTurn,
  onOpenHandoff,
  onOpenFile,
  onClipTurn,
}) {
  const hasText = Boolean(String(item.text || '').trim())
  const canBranch =
    isLastAssistantInTurn &&
    !isInherited &&
    (isReadOnly ? Boolean(onOpenHandoff) : Boolean(onBranchTurn))
  const isThisBranching = branchingTurnId === turn.id
  const branchDisabled = isTurnRunning || Boolean(branchingTurnId)
  const branchTitle = isReadOnly
    ? '提取此对话上下文交给 Codex / Antigravity 分支继续'
    : isTurnRunning
      ? '等待当前回复完成后可分支'
      : !isLatestTurn && !providerMeta?.capabilities?.sessionForkAtTurn
        ? '从本轮回复开启新分支会话（继承至此轮的上下文）'
        : '从本轮回复开启新分支会话（保留原会话不变）'

  const effectiveStreaming = Boolean(isStreaming)
  const showActions = shouldShowAssistantActions({
    item: effectiveStreaming === Boolean(item?.streaming) ? item : { ...item, streaming: effectiveStreaming },
    isLastAssistantInTurn,
    isTurnRunning,
    canBranch,
    hasFooterMeta: Boolean(turnFooterMeta),
  })

  return (
    <div
      className="uaw-msg uaw-msg-assistant"
      data-actions-reveal={
        showActions ? (isLatestTurn && isLastAssistantInTurn && !isInherited ? 'always' : 'hover') : undefined
      }
    >
      <UawMarkdown text={item.text} streaming={effectiveStreaming} onOpenFile={onOpenFile} />
      {showActions && (
        <div className="uaw-msg-actions is-assistant" role="group" aria-label="Agent 回复操作">
          {hasText && <CopyActionButton text={item.text} label="复制回复内容" />}
          {hasText && onClipTurn && !isInherited && (
            <ClipActionButton
              label="丢进随手剪藏"
              onClip={() => {
                const userItem = (turn?.items || []).find((it) => it?.type === 'user_message')
                return onClipTurn({
                  turn,
                  turnIndex,
                  item,
                  userText: String(userItem?.text || '').trim(),
                  assistantText: String(item.text || '').trim(),
                })
              }}
            />
          )}
          {canBranch && (
            <button
              type="button"
              className="uaw-msg-act"
              data-uaw-msg-action="branch"
              disabled={branchDisabled}
              aria-label="从此回复分支"
              title={branchTitle}
              onClick={() => {
                if (isReadOnly) {
                  onOpenHandoff?.(session)
                } else {
                  void onBranchTurn?.({ turnId: turn.id, turnIndex })
                }
              }}
            >
              {isThisBranching ? <span className="uaw-spin-xs" /> : <ForkIcon size={14} />}
            </button>
          )}
          {isLastAssistantInTurn && turnFooterMeta && (
            <span className="uaw-msg-actions-meta">{turnFooterMeta}</span>
          )}
        </div>
      )}
    </div>
  )
}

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

function ReasoningBlock({ item, isRunning = false, findQuery = '', findCaseSensitive = false }) {
  const [open, setOpen] = useState(Boolean(isRunning))
  const text = [item.summary, item.text].filter(Boolean).join('\n\n')
  if (!text.trim() && !isRunning) return null
  const preview = (item.summary || item.text || '').replace(/\s+/g, ' ').trim().slice(0, 90)
  const searchOpen = Boolean(findQuery && itemMatchesFindQuery(item, findQuery, findCaseSensitive))
  const effectiveOpen = open || searchOpen
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<SparkleIcon size={14} />}
        title={isRunning ? '正在思考…' : '思考过程'}
        summary={!effectiveOpen ? preview : ''}
        open={effectiveOpen}
        streaming={Boolean(isRunning)}
        onToggle={() => setOpen((v) => !v)}
      />
      {effectiveOpen && (
        <div className="uaw-disc-body uaw-reasoning-body">
          <UawMarkdown text={text || '…'} streaming={Boolean(isRunning)} />
        </div>
      )}
    </div>
  )
}

function CommandRow({ item, isRunning = false, findQuery = '', findCaseSensitive = false }) {
  const [open, setOpen] = useState(Boolean(isRunning) || (item.exitCode != null && item.exitCode !== 0))
  const [copied, setCopied] = useState(false)
  const cleanedOutput = stripAnsi(item.output || '')
  const searchOpen = Boolean(findQuery && itemMatchesFindQuery(item, findQuery, findCaseSensitive))
  const effectiveOpen = open || searchOpen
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
        open={effectiveOpen}
        streaming={Boolean(isRunning)}
        onToggle={() => setOpen((v) => !v)}
      />
      {effectiveOpen && (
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

function FileChangeDetail({ ch, defaultOpen, onOpenFile, findQuery = '', findCaseSensitive = false }) {
  const [open, setOpen] = useState(defaultOpen)
  const searchOpen = Boolean(
    findQuery &&
      (textContainsFindQuery(ch?.diff, findQuery, findCaseSensitive) ||
        textContainsFindQuery(ch?.path, findQuery, findCaseSensitive)),
  )
  const effectiveOpen = open || searchOpen
  return (
    <details
      className="uaw-filechange-item"
      open={effectiveOpen}
      onToggle={(e) => {
        if (!searchOpen) setOpen(e.currentTarget.open)
      }}
    >
      <summary className="uaw-filechange-row">
        <span className={'uaw-change-kind uaw-kind-' + (ch.kind || 'modify')}>{ch.kind || 'modify'}</span>
        <button
          type="button"
          className="uaw-file-jump"
          data-uaw-file={ch.path || undefined}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onOpenFile?.({ filePath: ch.path })
          }}
          title="在右侧预览文件（右键复制路径 / 在 Finder 中打开）"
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
  )
}

function FileChangeRow({ item, isRunning = false, onOpenFile, findQuery = '', findCaseSensitive = false }) {
  const [open, setOpen] = useState(true)
  const changes = Array.isArray(item.changes) ? item.changes : []
  const totalAdd = changes.reduce((sum, c) => sum + (c.additions || 0), 0)
  const totalDel = changes.reduce((sum, c) => sum + (c.deletions || 0), 0)
  const summary =
    changes.length === 1 ? changes[0].path : `${changes.length} 个文件`
  const searchOpen = Boolean(findQuery && itemMatchesFindQuery(item, findQuery, findCaseSensitive))
  const effectiveOpen = open || searchOpen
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
        open={effectiveOpen}
        streaming={Boolean(isRunning)}
        onToggle={() => setOpen((v) => !v)}
      />
      {effectiveOpen && (
        <div className="uaw-disc-body uaw-filechange-list">
          {changes.map((ch, idx) => (
            <FileChangeDetail
              key={`${ch.path}-${idx}`}
              ch={ch}
              defaultOpen={changes.length <= 2}
              onOpenFile={onOpenFile}
              findQuery={findQuery}
              findCaseSensitive={findCaseSensitive}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function ToolCallRow({ item, isRunning = false, onOpenFile, findQuery = '', findCaseSensitive = false }) {
  const [open, setOpen] = useState(item.status === 'failed')
  const argsStr =
    item.arguments == null
      ? ''
      : typeof item.arguments === 'string'
        ? item.arguments
        : JSON.stringify(item.arguments, null, 2)
  const summary = item.server ? `${item.server} · ${item.name || ''}` : item.name && item.name !== item.title ? item.name : ''
  const searchOpen = Boolean(findQuery && itemMatchesFindQuery(item, findQuery, findCaseSensitive))
  const effectiveOpen = open || searchOpen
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
        open={effectiveOpen}
        streaming={Boolean(isRunning)}
        onToggle={() => setOpen((v) => !v)}
      />
      {effectiveOpen && (
        <div className="uaw-disc-body uaw-tool-body">
          {Array.isArray(item.locations) && item.locations.length > 0 && (
            <div className="uaw-tool-locs">
              {item.locations.map((loc, i) => (
                <button
                  key={i}
                  type="button"
                  className="uaw-code-loc"
                  data-uaw-file={loc.path || undefined}
                  data-uaw-line={loc.line || undefined}
                  title={`点击预览：${loc.path}${loc.line ? `:${loc.line}` : ''}（右键复制路径 / 在 Finder 中打开）`}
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
              <pre className="uaw-tool-pre">{argsStr}</pre>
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
              <pre className="uaw-tool-pre">{stripAnsi(item.output)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function PlanRow({ item, findQuery = '', findCaseSensitive = false }) {
  const [open, setOpen] = useState(true)
  const entries = Array.isArray(item.entries) ? item.entries : []
  const doneCount = entries.filter((e) => e.status === 'completed').length
  const searchOpen = Boolean(findQuery && itemMatchesFindQuery(item, findQuery, findCaseSensitive))
  const effectiveOpen = open || searchOpen
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<ListChecksIcon size={14} />}
        title="执行计划"
        summary={entries.length ? `${doneCount}/${entries.length} 已完成` : ''}
        open={effectiveOpen}
        onToggle={() => setOpen((v) => !v)}
      />
      {effectiveOpen && (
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

function WebSearchRow({ item, isRunning = false }) {
  return (
    <div className="uaw-disc-block">
      <DisclosureRow
        icon={<GlobeIcon size={14} />}
        title="网络检索"
        summary={item.query || ''}
        streaming={Boolean(isRunning)}
        expandable={false}
      />
    </div>
  )
}

function ApprovalDock({ requests = [], onRespondApproval, onRespondUserInput }) {
  const [answersByReq, setAnswersByReq] = useState({})
  const [busyId, setBusyId] = useState('')
  const [errorByReq, setErrorByReq] = useState({})

  if (!requests.length) return null

  const getDraft = (reqId, qId) => {
    const raw = answersByReq[reqId]?.[qId]
    if (!raw) return { selected: [], custom: '' }
    if (typeof raw === 'string') return { selected: [], custom: raw }
    return {
      selected: Array.isArray(raw.selected) ? raw.selected : [],
      custom: typeof raw.custom === 'string' ? raw.custom : '',
    }
  }

  const updateDraft = (reqId, qId, updater) => {
    setErrorByReq((prev) => (prev[reqId] ? { ...prev, [reqId]: '' } : prev))
    setAnswersByReq((prev) => {
      const curReq = prev[reqId] || {}
      const curRaw = curReq[qId]
      const cur =
        curRaw && typeof curRaw === 'object'
          ? {
              selected: Array.isArray(curRaw.selected) ? curRaw.selected : [],
              custom: typeof curRaw.custom === 'string' ? curRaw.custom : '',
            }
          : { selected: [], custom: typeof curRaw === 'string' ? curRaw : '' }
      const next = updater(cur)
      return {
        ...prev,
        [reqId]: { ...curReq, [qId]: next },
      }
    })
  }

  const buildSubmitPayload = (req) => {
    const payload = {}
    for (const q of req.questions || []) {
      const draft = getDraft(req.requestId, q.id)
      const selected = draft.selected.filter(Boolean)
      const custom = draft.custom.trim()
      if (q.multiSelect) {
        const merged = custom && !selected.includes(custom) ? [...selected, custom] : selected
        if (merged.length) payload[q.id] = merged
      } else if (selected.length && custom) {
        payload[q.id] = [selected[0], custom]
      } else if (selected.length) {
        payload[q.id] = selected[0]
      } else if (custom) {
        payload[q.id] = custom
      }
    }
    return payload
  }

  return (
    <div className="uaw-approval-dock" role="region" aria-label="待处理的运行时交互请求">
      {requests.map((req) => {
        const busy = busyId === req.requestId
        if (req.kind === 'user_input') {
          const questions = Array.isArray(req.questions) ? req.questions : []
          const answeredCount = questions.filter((q) => {
            const d = getDraft(req.requestId, q.id)
            return d.selected.length > 0 || Boolean(d.custom.trim())
          }).length
          const hasRecommended = questions.some((q) => (q.options || []).some((o) => o?.recommended))
          const reqError = errorByReq[req.requestId] || ''
          return (
            <div key={req.requestId} className="uaw-approval-card uaw-question-card" data-uaw-user-input-card="">
              <div className="uaw-approval-head">
                <span className="uaw-approval-title">
                  <SparkleIcon size={15} />
                  <strong>{req.title || 'Agent 需要你的输入'}</strong>
                </span>
                <span className="uaw-pill-muted">{req.providerId}</span>
              </div>
              <div className="uaw-question-list">
                {questions.map((q, qIdx) => {
                  const draft = getDraft(req.requestId, q.id)
                  const opts = Array.isArray(q.options) ? q.options : []
                  const isStacked =
                    opts.length >= 3 || opts.some((o) => String(o?.label || '').length > 24 || Boolean(o?.description))
                  return (
                    <div key={q.id} className="uaw-question-item" data-uaw-question-id={q.id}>
                      <div className="uaw-question-title">
                        {(q.header || questions.length > 1) && (
                          <span className="uaw-pill-muted">{q.header || `问题 ${qIdx + 1}`}</span>
                        )}
                        {q.multiSelect && <span className="uaw-pill-muted uaw-q-multi-tag">多选</span>}
                        <span>{q.question}</span>
                      </div>
                      {opts.length > 0 && (
                        <div className={'uaw-question-opts' + (isStacked ? ' is-stacked' : '')}>
                          {opts.map((opt, optIdx) => {
                            const label = String(opt?.label ?? opt ?? '')
                            const selected = draft.selected.includes(label)
                            const optNum = opt?.index || optIdx + 1
                            return (
                              <button
                                key={`${q.id}-${optIdx}-${label}`}
                                type="button"
                                className={
                                  'uaw-q-opt' +
                                  (selected ? ' is-selected' : '') +
                                  (opt?.recommended ? ' is-recommended' : '')
                                }
                                aria-pressed={selected}
                                onClick={() =>
                                  updateDraft(req.requestId, q.id, (cur) => {
                                    if (q.multiSelect) {
                                      const exists = cur.selected.includes(label)
                                      return {
                                        ...cur,
                                        selected: exists
                                          ? cur.selected.filter((v) => v !== label)
                                          : [...cur.selected, label],
                                      }
                                    }
                                    const same = cur.selected.length === 1 && cur.selected[0] === label
                                    return {
                                      ...cur,
                                      selected: same ? [] : [label],
                                    }
                                  })
                                }
                              >
                                <span className="uaw-q-opt-main">
                                  <span className="uaw-q-opt-idx" aria-hidden="true">
                                    {q.multiSelect ? (selected ? '✓' : '') : optNum}
                                  </span>
                                  <span className="uaw-q-opt-copy">
                                    <strong>{label}</strong>
                                    {opt?.description && <small>{opt.description}</small>}
                                  </span>
                                  {opt?.recommended && <span className="uaw-q-rec-badge">推荐</span>}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      )}
                      <input
                        type={q.isSecret ? 'password' : 'text'}
                        className="uaw-input uaw-q-custom-input"
                        placeholder={
                          opts.length > 0
                            ? q.multiSelect
                              ? '其他 / 补充说明（可选）…'
                              : '其他：输入自定义回答或补充说明…'
                            : '输入回答…'
                        }
                        value={draft.custom}
                        onChange={(e) => {
                          const val = e.target.value
                          updateDraft(req.requestId, q.id, (cur) => ({
                            ...cur,
                            custom: val,
                          }))
                        }}
                      />
                    </div>
                  )
                })}
              </div>
              {reqError && (
                <div className="uaw-q-error" role="alert">
                  {reqError}
                </div>
              )}
              <div className="uaw-approval-actions">
                {req.nextTurnReply && (
                  <button
                    type="button"
                    className="uaw-btn uaw-btn-secondary"
                    disabled={busy}
                    onClick={async () => {
                      setBusyId(req.requestId)
                      setErrorByReq((prev) => ({ ...prev, [req.requestId]: '' }))
                      try {
                        await onRespondUserInput(req.requestId, { __dismissed: true })
                      } catch (err) {
                        setErrorByReq((prev) => ({ ...prev, [req.requestId]: err?.message || '操作失败' }))
                      } finally {
                        setBusyId('')
                      }
                    }}
                  >
                    跳过
                  </button>
                )}
                {hasRecommended && (
                  <button
                    type="button"
                    className="uaw-btn uaw-btn-secondary"
                    disabled={busy}
                    onClick={() => {
                      setErrorByReq((prev) => ({ ...prev, [req.requestId]: '' }))
                      setAnswersByReq((prev) => {
                        const nextReq = { ...(prev[req.requestId] || {}) }
                        for (const q of questions) {
                          const rec = (q.options || []).find((o) => o?.recommended)
                          if (rec?.label) {
                            const existing = nextReq[q.id]
                            nextReq[q.id] = {
                              selected: [rec.label],
                              custom: typeof existing?.custom === 'string' ? existing.custom : '',
                            }
                          }
                        }
                        return { ...prev, [req.requestId]: nextReq }
                      })
                    }}
                  >
                    全部选推荐
                  </button>
                )}
                <button
                  type="button"
                  className="uaw-btn uaw-btn-primary"
                  disabled={busy || answeredCount === 0}
                  onClick={async () => {
                    const payload = buildSubmitPayload(req)
                    if (Object.keys(payload).length === 0) {
                      setErrorByReq((prev) => ({ ...prev, [req.requestId]: '请至少选择或填写一项回答' }))
                      return
                    }
                    setBusyId(req.requestId)
                    setErrorByReq((prev) => ({ ...prev, [req.requestId]: '' }))
                    try {
                      await onRespondUserInput(req.requestId, payload)
                    } catch (err) {
                      setErrorByReq((prev) => ({ ...prev, [req.requestId]: err?.message || '提交回答失败' }))
                    } finally {
                      setBusyId('')
                    }
                  }}
                >
                  {busy
                    ? '提交中…'
                    : questions.length > 1
                      ? `提交回答 (${answeredCount}/${questions.length})`
                      : '提交回答'}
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

function renderSingleItem(item, ctx) {
  const {
    onOpenFile,
    turn,
    turnIndex,
    turnSource = 'live',
    isLatestTurn,
    isLatestUserItem,
    isLastAssistantInTurn,
    isInherited,
    isReadOnly,
    isSessionRunning,
    isTurnRunning,
    isItemRunning = false,
    editingKey,
    onStartEdit,
    onCancelEdit,
    onSubmitEdit,
    branchingTurnId,
    onBranchTurn,
    onOpenHandoff,
    onClipTurn,
    onPreviewImage,
    session,
    providerMeta,
    turnFooterMeta,
    findQuery = '',
    findCaseSensitive = false,
  } = ctx

  if (item.type === 'user_message') {
    const itemEditKey = `${turnSource}:${turn?.id || turnIndex}:${item.id}`
    return (
      <UserMessageItem
        key={item.id}
        item={item}
        turn={turn}
        turnIndex={turnIndex}
        turnSource={turnSource}
        isLatestUser={Boolean(isLatestUserItem)}
        isInherited={Boolean(isInherited)}
        isReadOnly={Boolean(isReadOnly)}
        isSessionRunning={Boolean(isSessionRunning)}
        editing={editingKey === itemEditKey}
        supportsInPlaceRevert={Boolean(providerMeta?.capabilities?.turnRevert)}
        onStartEdit={onSubmitEdit ? () => onStartEdit?.(itemEditKey) : null}
        onCancelEdit={onCancelEdit}
        onSubmitEdit={onSubmitEdit}
        onOpenFile={onOpenFile}
        onPreviewImage={onPreviewImage}
        findQuery={findQuery}
        findCaseSensitive={findCaseSensitive}
      />
    )
  }
  if (item.type === 'assistant_message') {
    return (
      <AssistantMessageItem
        key={item.id}
        item={item}
        turn={turn}
        turnIndex={turnIndex}
        isLatestTurn={Boolean(isLatestTurn)}
        isLastAssistantInTurn={Boolean(isLastAssistantInTurn)}
        isInherited={Boolean(isInherited)}
        isReadOnly={Boolean(isReadOnly)}
        isTurnRunning={Boolean(isTurnRunning)}
        isStreaming={Boolean(isItemRunning)}
        branchingTurnId={branchingTurnId}
        providerMeta={providerMeta}
        session={session}
        turnFooterMeta={turnFooterMeta}
        onBranchTurn={onBranchTurn}
        onOpenHandoff={onOpenHandoff}
        onOpenFile={onOpenFile}
        onClipTurn={onClipTurn}
      />
    )
  }
  if (item.type === 'reasoning') {
    return (
      <ReasoningBlock
        key={item.id}
        item={item}
        isRunning={Boolean(isItemRunning)}
        findQuery={findQuery}
        findCaseSensitive={findCaseSensitive}
      />
    )
  }
  if (item.type === 'command_execution') {
    return (
      <CommandRow
        key={item.id}
        item={item}
        isRunning={Boolean(isItemRunning)}
        findQuery={findQuery}
        findCaseSensitive={findCaseSensitive}
      />
    )
  }
  if (item.type === 'file_change') {
    return (
      <FileChangeRow
        key={item.id}
        item={item}
        isRunning={Boolean(isItemRunning)}
        onOpenFile={onOpenFile}
        findQuery={findQuery}
        findCaseSensitive={findCaseSensitive}
      />
    )
  }
  if (item.type === 'tool_call') {
    return (
      <ToolCallRow
        key={item.id}
        item={item}
        isRunning={Boolean(isItemRunning)}
        onOpenFile={onOpenFile}
        findQuery={findQuery}
        findCaseSensitive={findCaseSensitive}
      />
    )
  }
  if (item.type === 'plan') {
    return <PlanRow key={item.id} item={item} findQuery={findQuery} findCaseSensitive={findCaseSensitive} />
  }
  if (item.type === 'web_search') return <WebSearchRow key={item.id} item={item} isRunning={Boolean(isItemRunning)} />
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

function ProcessRunGroup({ segment, onOpenFile, findQuery = '', findCaseSensitive = false }) {
  const [open, setOpen] = useState(false)
  const { summary, items, running, runningLabel } = segment
  const searchOpen = Boolean(
    findQuery && items.some((it) => itemMatchesFindQuery(it, findQuery, findCaseSensitive)),
  )
  const effectiveOpen = open || searchOpen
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
        className={'uaw-step-group-head' + (effectiveOpen ? ' is-open' : '') + (running ? ' is-running' : '')}
        aria-expanded={effectiveOpen}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="uaw-step-group-lead" aria-hidden="true">
          <span className="uaw-step-group-ic">{running ? <span className="uaw-spin-xs" /> : primaryIcon}</span>
          <span className="uaw-step-group-chev">
            {effectiveOpen ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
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

      {effectiveOpen && (
        <div className="uaw-step-group-body">
          {items.map((item, idx) =>
            renderSingleItem(item, {
              onOpenFile,
              findQuery,
              findCaseSensitive,
              isItemRunning: Boolean(segment.runningFlags?.[idx]),
            }),
          )}
        </div>
      )}
    </div>
  )
}

const INITIAL_VISIBLE_TURNS = 16
const LONG_SESSION_THRESHOLD = 20
const LOAD_MORE_TURNS_STEP = 20

const TimelineTurnSection = React.memo(function TimelineTurnSection({
  turn,
  turnIdx,
  isInherited,
  turnSource,
  isLatestTurn,
  latestUserKey,
  detailMode,
  isReadOnly,
  isSessionRunning,
  editingKey,
  branchingTurnId,
  session,
  providerMeta,
  onOpenFile,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onPreviewImage,
  onBranchTurn,
  onOpenHandoff,
  onClipTurn,
  findQuery = '',
  findCaseSensitive = false,
}) {
  const isLiveLatestTurn = !isInherited && turnSource === 'live' && isLatestTurn
  const isTurnRunning = isLiveLatestTurn && turn.status === 'running'
  // When session-level state is authoritatively running (e.g. from AgentHub activeRuns)
  // while the loaded turn snapshot defaulted to non-running, still show the live footer
  // indicator without blinking settled historical tool rows.
  const showSessionRunningFoot = isLiveLatestTurn && !isTurnRunning && session?.status === 'running'
  const showActiveTurnFoot = isTurnRunning || showSessionRunningFoot
  const items = Array.isArray(turn.items) ? turn.items : []
  const segments = segmentTurnItems(items, {
    detailMode,
    isTurnRunning,
    isLatestTurn,
  })

  const lastAssistantItemId = findLastAssistantItemId(items)
  const hasCompletedFooterMeta =
    !showActiveTurnFoot && (turn.status === 'interrupted' || turn.durationMs != null || turn.usage?.totalTokens > 0)
  const turnFooterMeta = hasCompletedFooterMeta ? (
    <>
      {turn.status === 'interrupted' && <span className="uaw-pill-muted">已中断</span>}
      {turn.durationMs != null && <span>{formatDuration(turn.durationMs)}</span>}
      {turn.usage?.totalTokens > 0 && (
        <span>
          {formatTokens(turn.usage.totalTokens)} tokens
          {turn.usage.inputTokens
            ? ` (${formatTokens(turn.usage.inputTokens)} in / ${formatTokens(turn.usage.outputTokens)} out)`
            : ''}
        </span>
      )}
    </>
  ) : null

  const showStandaloneTurnFoot =
    showActiveTurnFoot ||
    (!lastAssistantItemId &&
      (hasCompletedFooterMeta || (!isInherited && (isReadOnly ? Boolean(onOpenHandoff) : Boolean(onBranchTurn)))))

  const isOptimisticTurn = Boolean(turn.__optimistic)
  const optimisticStage = turn.__optimisticStage || ''
  const agentShortName = providerMeta?.shortName || 'Agent'
  const runningStatusLabel = isOptimisticTurn
    ? optimisticStage === 'creating'
      ? `正在创建会话并连接 ${agentShortName}…`
      : `正在发送到 ${agentShortName}…`
    : `${agentShortName} 正在思考与执行…`

  return (
    <section
      className={
        'uaw-turn is-' +
        (turn.status || 'completed') +
        (isInherited ? ' is-inherited' : '') +
        (isOptimisticTurn ? ' is-optimistic' : '')
      }
      data-uaw-turn-id={turn.id}
      data-uaw-turn-index={turnIdx}
      data-uaw-turn-source={turnSource}
      data-uaw-turn-optimistic={isOptimisticTurn ? 'true' : undefined}
    >
      {segments.map((seg) =>
        seg.kind === 'process_group' ? (
          <ProcessRunGroup
            key={seg.id}
            segment={seg}
            onOpenFile={onOpenFile}
            findQuery={findQuery}
            findCaseSensitive={findCaseSensitive}
          />
        ) : (
          renderSingleItem(seg.item, {
            onOpenFile,
            turn,
            turnIndex: turnIdx,
            turnSource,
            isLatestTurn,
            isLatestUserItem: !isInherited && turnSource === 'live' && `${turn.id}:${seg.item.id}` === latestUserKey,
            isLastAssistantInTurn: seg.item.type === 'assistant_message' && seg.item.id === lastAssistantItemId,
            isInherited,
            isReadOnly,
            isSessionRunning,
            isTurnRunning,
            isItemRunning: Boolean(seg.running),
            editingKey,
            onStartEdit,
            onCancelEdit,
            onSubmitEdit,
            onPreviewImage,
            branchingTurnId,
            onBranchTurn,
            onOpenHandoff,
            onClipTurn,
            session,
            providerMeta,
            turnFooterMeta: seg.item.id === lastAssistantItemId ? turnFooterMeta : null,
            findQuery,
            findCaseSensitive,
          })
        ),
      )}

      {turn.error && (
        <div className="uaw-notice is-error" role="alert">
          <strong>执行异常：</strong> {turn.error}
        </div>
      )}

      {showStandaloneTurnFoot && (
        <div className="uaw-turn-foot">
          {showActiveTurnFoot ? (
            <span className="uaw-running-text" data-uaw-turn-status={isOptimisticTurn ? optimisticStage || 'sending' : 'running'}>
              <span className="uaw-spin-xs" aria-hidden="true" />
              <span>{runningStatusLabel}</span>
            </span>
          ) : (
            <>
              {!lastAssistantItemId && !isInherited && (isReadOnly ? Boolean(onOpenHandoff) : Boolean(onBranchTurn)) && (
                <button
                  type="button"
                  className="uaw-msg-act"
                  data-uaw-msg-action="branch"
                  disabled={Boolean(branchingTurnId)}
                  aria-label="从此回复分支"
                  title={isReadOnly ? '提取上下文交给 Codex / Antigravity 分支继续' : '从本轮开启新分支会话'}
                  onClick={() => {
                    if (isReadOnly) onOpenHandoff?.(session)
                    else void onBranchTurn?.({ turnId: turn.id, turnIndex: turnIdx })
                  }}
                >
                  {branchingTurnId === turn.id ? <span className="uaw-spin-xs" /> : <ForkIcon size={14} />}
                </button>
              )}
              {turnFooterMeta}
            </>
          )}
        </div>
      )}
    </section>
  )
})

export const UawTimeline = React.memo(function UawTimeline({
  session,
  providerMeta,
  detailMode = 'standard',
  pendingRequests = [],
  compact = false,
  onOpenFile,
  onLinkClick,
  onJumpSession,
  onOpenHandoff,
  onBranchTurn,
  onEditResendTurn,
  onRespondApproval,
  onRespondUserInput,
  onClipTurn,
  onQuoteSelection,
  onOpenSideQuestion = null,
  findQuery = '',
  findCaseSensitive = false,
}) {
  const bottomRef = useRef(null)
  const containerRef = useRef(null)
  const stickBottomRef = useRef(true)
  const prevTurnCountRef = useRef(0)
  const pendingScrollAdjustRef = useRef(null)
  const [editingKey, setEditingKey] = useState('')
  const [branchingTurnId, setBranchingTurnId] = useState('')
  const [previewImage, setPreviewImage] = useState(null)
  const [visibleTailCount, setVisibleTailCount] = useState(INITIAL_VISIBLE_TURNS)
  const [sideQuestion, setSideQuestion] = useState({ open: false, quote: '', turnId: '', nonce: 0 })
  const fileLinkMenu = useUawFileLinkContextMenu({
    cwd: session?.cwd || '',
    targetId: session?.targetId || 'local',
    onOpenFile,
    openLabel: compact ? '在工作台预览' : '在右侧预览',
  })
  const closeFileLinkMenu = fileLinkMenu.closeMenu

  useEffect(() => {
    stickBottomRef.current = true
    prevTurnCountRef.current = 0
    pendingScrollAdjustRef.current = null
    setEditingKey('')
    setBranchingTurnId('')
    setPreviewImage(null)
    setVisibleTailCount(INITIAL_VISIBLE_TURNS)
    setSideQuestion((prev) => (prev.open ? { open: false, quote: '', turnId: '', nonce: prev.nonce } : prev))
    closeFileLinkMenu()
  }, [session?.sessionKey, closeFileLinkMenu])

  const handleOpenSideQuestion = useCallback(
    (sel) => {
      const clean = String(sel?.text || '').trim()
      if (!clean) return
      if (onOpenSideQuestion) {
        onOpenSideQuestion({
          text: clean,
          turnId: sel?.turnId || '',
          source: sel?.source || 'timeline',
        })
        return
      }
      setSideQuestion((prev) => ({
        open: true,
        quote: clean,
        turnId: sel?.turnId || '',
        nonce: prev.nonce + 1,
      }))
    },
    [onOpenSideQuestion],
  )

  const handleCloseSideQuestion = useCallback(() => {
    setSideQuestion((prev) => ({ ...prev, open: false }))
  }, [])

  const activeFindQuery = normalizeFindQuery(findQuery)
  const inheritedTurns = Array.isArray(session?.inheritedTurns) ? session.inheritedTurns : []
  const isRewoundHistory = session?.inheritedTurnsKind === 'rewound' && !session?.branchedFrom
  const turns = Array.isArray(session?.turns) ? session.turns : []
  const isWindowed = turns.length > LONG_SESSION_THRESHOLD && visibleTailCount < turns.length
  const rawVisibleStartIdx = isWindowed ? Math.max(0, turns.length - visibleTailCount) : 0
  const searchNeedsEarlierTurns =
    Boolean(activeFindQuery) &&
    rawVisibleStartIdx > 0 &&
    (turns.slice(0, rawVisibleStartIdx).some((t) => turnMatchesFindQuery(t, activeFindQuery, findCaseSensitive)) ||
      inheritedTurns.some((t) => turnMatchesFindQuery(t, activeFindQuery, findCaseSensitive)))
  const visibleStartIdx = searchNeedsEarlierTurns ? 0 : rawVisibleStartIdx
  const visibleTurns = visibleStartIdx > 0 ? turns.slice(visibleStartIdx) : turns
  const hiddenEarlierCount = visibleStartIdx + (visibleStartIdx > 0 ? inheritedTurns.length : 0)

  const lastTurn = turns[turns.length - 1]
  const lastItem = lastTurn?.items?.[lastTurn.items.length - 1]
  const streamSignature = `${inheritedTurns.length}:${turns.length}:${lastTurn?.items?.length || 0}:${lastItem?.text?.length || 0}:${lastItem?.output?.length || 0}:${pendingRequests.length}`

  useLayoutEffect(() => {
    const adj = pendingScrollAdjustRef.current
    const el = containerRef.current
    if (adj && el) {
      pendingScrollAdjustRef.current = null
      const delta = el.scrollHeight - adj.prevScrollHeight
      if (delta > 0) {
        el.scrollTop = adj.prevScrollTop + delta
      }
    }
  }, [visibleStartIdx])

  useEffect(() => {
    if (activeFindQuery) return
    const prevCount = prevTurnCountRef.current
    prevTurnCountRef.current = turns.length
    // When a brand-new running or optimistic turn is appended (user just sent a message),
    // re-engage stick-to-bottom so the user always sees their newly sent bubble even if they scrolled up earlier.
    if (turns.length > prevCount && (lastTurn?.status === 'running' || lastTurn?.__optimistic)) {
      stickBottomRef.current = true
    }
    if (stickBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
    }
  }, [streamSignature, session?.sessionKey, activeFindQuery, turns.length, lastTurn?.status, lastTurn?.__optimistic])

  const loadEarlierTurns = useCallback(() => {
    const el = containerRef.current
    if (el) {
      pendingScrollAdjustRef.current = {
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      }
    }
    stickBottomRef.current = false
    setVisibleTailCount((prev) => prev + LOAD_MORE_TURNS_STEP)
  }, [])

  const handleScroll = (e) => {
    const el = e.currentTarget
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96
    if (visibleStartIdx > 0 && el.scrollTop < 120 && !pendingScrollAdjustRef.current) {
      loadEarlierTurns()
    }
  }

  const isReadOnly = Boolean(session?.readOnly || providerMeta?.capabilities?.readOnly)
  const lastTurnRunning = Boolean(lastTurn && lastTurn.status === 'running')
  const { isRunning: sessionStateRunning } = computeSessionRunningState(session, pendingRequests)
  const isSessionRunning = sessionStateRunning || lastTurnRunning

  // Identify the latest user message in live turns so its action row stays persistently visible
  let latestUserKey = ''
  for (let i = turns.length - 1; i >= 0 && !latestUserKey; i--) {
    const items = turns[i]?.items || []
    for (let j = items.length - 1; j >= 0; j--) {
      if (items[j]?.type === 'user_message') {
        latestUserKey = `${turns[i].id}:${items[j].id}`
        break
      }
    }
  }

  const cancelEdit = useCallback(() => setEditingKey(''), [])
  const branchingRef = useRef(branchingTurnId)
  branchingRef.current = branchingTurnId

  const triggerBranchTurn = useCallback(
    async (payload) => {
      if (!onBranchTurn || branchingRef.current) return
      setBranchingTurnId(payload.turnId || `idx-${payload.turnIndex}`)
      try {
        await onBranchTurn(payload)
      } finally {
        setBranchingTurnId('')
      }
    },
    [onBranchTurn],
  )

  const nativeBranchSplitIdx =
    inheritedTurns.length === 0 &&
    typeof session?.branchedFrom?.inheritedTurnCount === 'number' &&
    session.branchedFrom.inheritedTurnCount > 0 &&
    session.branchedFrom.inheritedTurnCount <= turns.length
      ? session.branchedFrom.inheritedTurnCount - 1
      : -1

  const handleContainerClick = (e) => {
    const link = e.target?.closest?.('a[href]')
    if (link) {
      if (!onLinkClick) return
      const href = link.getAttribute('href') || ''
      if (href && onLinkClick(href, e) === true) {
        e.preventDefault()
        e.stopPropagation()
      }
      return
    }
    const mdImg = e.target?.closest?.('img.uaw-md-img')
    if (mdImg && !mdImg.closest('a, button')) {
      const src = mdImg.getAttribute('src') || ''
      if (isSafePreviewImageSrc(src)) {
        setPreviewImage({ src, name: mdImg.getAttribute('alt') || 'image' })
      }
    }
  }
  return (
    <div className={'uaw-timeline-wrap' + (compact ? ' is-compact' : '')}>
      <div
        className="uaw-timeline"
        ref={containerRef}
        onScroll={handleScroll}
        onClick={handleContainerClick}
        onContextMenu={fileLinkMenu.handleContextMenu}
      >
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

          {session?.branchedFrom && !session?.handoffFrom && (
            <div className="uaw-handoff-banner uaw-branch-banner" data-uaw-branch-banner="">
              <span className="uaw-handoff-copy">
                <ForkIcon size={14} />
                <span>
                  已从 <strong>{session.branchedFrom.title || '原会话'}</strong>
                  {typeof session.branchedFrom.turnIndex === 'number'
                    ? session.branchedFrom.reason === 'edit_resend'
                      ? ` 第 ${session.branchedFrom.turnIndex + 1} 轮编辑重发`
                      : ` 第 ${session.branchedFrom.turnIndex + 1} 轮分支`
                    : ' 分支'}
                </span>
                {session.branchedFrom.mode === 'context_prefix' && (
                  <span className="uaw-pill-muted">上下文继承</span>
                )}
              </span>
              {session.branchedFrom.sessionKey && (
                <button
                  type="button"
                  className="uaw-link-btn"
                  data-uaw-jump-parent=""
                  onClick={() => onJumpSession?.(session.branchedFrom.sessionKey)}
                >
                  <span>查看原会话</span>
                  <ExternalLinkIcon size={12} />
                </button>
              )}
            </div>
          )}

          {inheritedTurns.length === 0 && turns.length === 0 ? (
            <div className="uaw-empty-thread">
              <RuntimeMark providerId={session?.providerId} size={28} />
              <h3>
                {session?.sessionKey && session?.title && session.title !== '新会话'
                  ? session.title
                  : providerMeta?.name || session?.providerId}
              </h3>
              <p className="uaw-muted">
                {providerMeta?.name || session?.providerId} · 原生运行时已连接
                {session?.cwd ? ` · ${session.cwd}` : ''}
                {session?.gitInfo?.branch ? ` (${session.gitInfo.branch})` : ''}
              </p>
            </div>
          ) : (
            <>
              {hiddenEarlierCount > 0 && (
                <div className="uaw-load-earlier-wrap">
                  <button
                    type="button"
                    className="uaw-load-earlier-btn"
                    data-uaw-load-earlier=""
                    onClick={loadEarlierTurns}
                  >
                    显示更早的 {hiddenEarlierCount} 轮对话
                  </button>
                </div>
              )}

              {visibleStartIdx === 0 && inheritedTurns.length > 0 && (
                <>
                  {inheritedTurns.map((turn, idx) => (
                    <TimelineTurnSection
                      key={'inh-' + turn.id}
                      turn={turn}
                      turnIdx={idx}
                      isInherited={!isRewoundHistory}
                      turnSource="inherited"
                      isLatestTurn={false}
                      latestUserKey=""
                      detailMode={detailMode}
                      isReadOnly={isReadOnly}
                      isSessionRunning={isSessionRunning}
                      editingKey={editingKey}
                      branchingTurnId={branchingTurnId}
                      session={session}
                      providerMeta={providerMeta}
                      onOpenFile={onOpenFile}
                      onStartEdit={setEditingKey}
                      onCancelEdit={cancelEdit}
                      onSubmitEdit={onEditResendTurn}
                      onPreviewImage={setPreviewImage}
                      onBranchTurn={onBranchTurn ? triggerBranchTurn : null}
                      onOpenHandoff={onOpenHandoff}
                      onClipTurn={onClipTurn}
                      findQuery={activeFindQuery}
                      findCaseSensitive={findCaseSensitive}
                    />
                  ))}
                  {!isRewoundHistory && (
                    <InheritedHistoryDivider
                      count={inheritedTurns.length}
                      reason={session?.branchedFrom?.reason}
                    />
                  )}
                </>
              )}

              {visibleTurns.map((turn, sliceIdx) => {
                const turnIdx = visibleStartIdx + sliceIdx
                return (
                  <React.Fragment key={turn.id}>
                    <TimelineTurnSection
                      turn={turn}
                      turnIdx={turnIdx}
                      isInherited={false}
                      turnSource="live"
                      isLatestTurn={turnIdx === turns.length - 1}
                      latestUserKey={latestUserKey}
                      detailMode={detailMode}
                      isReadOnly={isReadOnly}
                      isSessionRunning={isSessionRunning}
                      editingKey={editingKey}
                      branchingTurnId={branchingTurnId}
                      session={session}
                      providerMeta={providerMeta}
                      onOpenFile={onOpenFile}
                      onStartEdit={setEditingKey}
                      onCancelEdit={cancelEdit}
                      onSubmitEdit={onEditResendTurn}
                      onPreviewImage={setPreviewImage}
                      onBranchTurn={onBranchTurn ? triggerBranchTurn : null}
                      onOpenHandoff={onOpenHandoff}
                      onClipTurn={onClipTurn}
                      findQuery={activeFindQuery}
                      findCaseSensitive={findCaseSensitive}
                    />
                    {turnIdx === nativeBranchSplitIdx && (
                      <InheritedHistoryDivider
                        count={session.branchedFrom.inheritedTurnCount}
                        reason={session.branchedFrom.reason}
                      />
                    )}
                  </React.Fragment>
                )
              })}
            </>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      <UawSelectionToolbar
        containerRef={containerRef}
        canQuote={Boolean(onQuoteSelection)}
        canSideQuestion={true}
        onQuote={onQuoteSelection}
        onSideQuestion={handleOpenSideQuestion}
      />

      {!onOpenSideQuestion && (
        <UawSideQuestionPanel
          open={sideQuestion.open}
          quote={sideQuestion.quote}
          turnId={sideQuestion.turnId}
          nonce={sideQuestion.nonce}
          session={session}
          providerMeta={providerMeta}
          compact={compact}
          onClose={handleCloseSideQuestion}
          onQuoteToComposer={onQuoteSelection}
          onOpenFile={onOpenFile}
        />
      )}

      <ApprovalDock
        requests={pendingRequests}
        onRespondApproval={onRespondApproval}
        onRespondUserInput={onRespondUserInput}
      />

      <UawImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />
      {fileLinkMenu.overlay}
    </div>
  )
})
