/**
 * Mail Thread Reader (strictly sandboxed HTML iframe + remote image blocker + clean Markdown view
 * + quote-to-Agent selection) and Mail Composer (Markdown/Preview + multi-account From switcher +
 * contact autocomplete + AI-draft human-confirmed sending).
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import { readSilingAccent } from '../shared/siling-brand.jsx'
import { Markdown } from '../shared/markdown.jsx'
import {
  formatAddr,
  formatAddrShort,
  formatBytes,
  formatFullMailDate,
  mailRpc,
  uploadMailAttachment,
} from './mail-api.mjs'

function buildSandboxedSrcDoc(rawSafeHtml) {
  // Double-layer defense: sanitize on server (`sanitize-html`) AND in browser (`DOMPurify`)
  const purified = DOMPurify.sanitize(rawSafeHtml || '', {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'svg', 'math', 'base', 'meta'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'srcdoc'],
  })
  const isBlueAccent = readSilingAccent() === 'blue'
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src data:;">
<base target="_blank">
<style>
  html, body {
    margin: 0;
    padding: 14px 16px;
    background: #ffffff;
    color: #18181b;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
    font-size: 14px;
    line-height: 1.65;
    word-break: break-word;
    overflow-wrap: anywhere;
  }
  ::selection {
    background: ${isBlueAccent ? 'rgba(37, 99, 235, 0.42)' : 'rgba(224, 36, 36, 0.42)'};
    color: #0f1115;
  }
  img { max-width: 100%; height: auto; }
  img[data-blocked-img="1"] {
    display: inline-block;
    padding: 2px 8px;
    border: 1px dashed #cbd5e1;
    border-radius: 6px;
    background: #f8fafc;
    color: #64748b;
    font-size: 12px;
  }
  a { color: ${isBlueAccent ? '#2563eb' : '#C41C1C'}; }
  pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  pre { background: #f4f4f5; padding: 10px 12px; border-radius: 6px; overflow-x: auto; }
  blockquote {
    margin: 10px 0;
    padding: 2px 0 2px 12px;
    border-left: 3px solid #cbd5e1;
    color: #52525b;
  }
  table { max-width: 100%; border-collapse: collapse; }
</style>
</head>
<body>${purified}</body>
</html>`
}

function MessageCard({
  message,
  defaultExpanded,
  allowRemoteImages,
  onAllowRemoteImages,
  onReply,
  onPinExcerpt,
  onAskAi,
}) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [viewMode, setViewMode] = useState(message.htmlSafe ? 'html' : 'text')
  const [selectedQuote, setSelectedQuote] = useState('')
  const textBoxRef = useRef(null)

  useEffect(() => {
    setExpanded(defaultExpanded)
  }, [defaultExpanded, message.id])

  const srcDoc = useMemo(() => {
    if (!expanded || viewMode !== 'html' || !message.htmlSafe) return ''
    return buildSandboxedSrcDoc(message.htmlSafe)
  }, [expanded, viewMode, message.htmlSafe])

  const visibleAttachments = (message.attachments || []).filter((a) => !a.isInline)

  function captureTextSelection() {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !textBoxRef.current) {
      setSelectedQuote('')
      return
    }
    if (!textBoxRef.current.contains(sel.anchorNode) || !textBoxRef.current.contains(sel.focusNode)) {
      return
    }
    const text = sel.toString().trim()
    setSelectedQuote(text.length >= 2 ? text.slice(0, 4000) : '')
  }

  return (
    <article className={'mail-msg-card' + (expanded ? ' is-expanded' : ' is-collapsed')}>
      <header
        className="mail-msg-head"
        onClick={() => setExpanded((v) => !v)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setExpanded((v) => !v)
          }
        }}
      >
        <div className="mail-msg-avatar" aria-hidden="true">
          {(formatAddrShort(message.from)[0] || '?').toUpperCase()}
        </div>
        <div className="mail-msg-head-main">
          <div className="mail-msg-head-row">
            <strong className="mail-msg-sender">{formatAddrShort(message.from)}</strong>
            {message.from?.address && <span className="mail-msg-email">&lt;{message.from.address}&gt;</span>}
            <span className="mail-msg-date">{formatFullMailDate(message.sentAt)}</span>
          </div>
          {expanded ? (
            <div className="mail-msg-recipients">
              <span>收件人：{message.to?.map(formatAddr).join('、') || '—'}</span>
              {message.cc?.length > 0 && <span> · 抄送：{message.cc.map(formatAddr).join('、')}</span>}
            </div>
          ) : (
            <div className="mail-msg-collapsed-snippet">{message.snippet}</div>
          )}
        </div>
        <div className="mail-msg-head-actions" onClick={(e) => e.stopPropagation()}>
          <button type="button" className="mail-mini-btn" title="回复此封" onClick={() => onReply('reply', message)}>
            回复
          </button>
          <button type="button" className="mail-mini-btn" title="围绕此封邮件向 AI 提问" onClick={() => onAskAi(message)}>
            ✦ 问 AI
          </button>
        </div>
      </header>

      {expanded && (
        <div className="mail-msg-body-wrap">
          <div className="mail-msg-viewbar">
            <div className="mail-msg-viewtabs" role="group" aria-label="邮件正文视图">
              {message.htmlSafe && (
                <button
                  type="button"
                  className={viewMode === 'html' ? 'is-active' : ''}
                  onClick={() => setViewMode('html')}
                >
                  安全网页视图
                </button>
              )}
              <button
                type="button"
                className={viewMode === 'text' ? 'is-active' : ''}
                onClick={() => setViewMode('text')}
              >
                纯文本 / AI 视角（可划词引用）
              </button>
            </div>
            <div className="mail-msg-view-right">
              {selectedQuote && (
                <button
                  type="button"
                  className="mail-mini-btn is-accent"
                  onClick={() => {
                    onPinExcerpt({
                      messageId: message.id,
                      subject: message.subject,
                      from: formatAddr(message.from),
                      text: selectedQuote,
                    })
                    setSelectedQuote('')
                    window.getSelection()?.removeAllRanges()
                  }}
                >
                  ＋ 追加选区到 AI 对话
                </button>
              )}
              <button
                type="button"
                className="mail-mini-btn"
                title="将此封正文摘要固定到 AI 对话引用"
                onClick={() =>
                  onPinExcerpt({
                    messageId: message.id,
                    subject: message.subject,
                    from: formatAddr(message.from),
                    text: (message.cleanMarkdown || message.plainText || '').slice(0, 3500),
                  })
                }
              >
                引用全文到 AI
              </button>
            </div>
          </div>

          {viewMode === 'html' && message.blockedRemoteImages > 0 && !allowRemoteImages && (
            <div className="mail-remote-img-banner" role="status">
              <span>已拦截 {message.blockedRemoteImages} 张外部图片以保护隐私与防追踪像素。</span>
              <button type="button" className="mail-link-btn" onClick={onAllowRemoteImages}>
                显示外部图片
              </button>
            </div>
          )}

          {viewMode === 'html' && message.htmlSafe ? (
            <iframe
              className="mail-sandbox-frame"
              title={`邮件正文 · ${message.subject}`}
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="no-referrer"
              srcDoc={srcDoc}
            />
          ) : (
            <div
              ref={textBoxRef}
              className="mail-text-body"
              onMouseUp={captureTextSelection}
              onKeyUp={captureTextSelection}
            >
              <Markdown text={message.cleanMarkdown || message.plainText || '（此邮件无正文内容）'} />
            </div>
          )}

          {visibleAttachments.length > 0 && (
            <div className="mail-att-strip" aria-label="邮件附件">
              <div className="mail-att-label">附件 ({visibleAttachments.length})</div>
              <div className="mail-att-list">
                {visibleAttachments.map((att) => (
                  <a
                    key={att.id}
                    className="mail-att-chip"
                    href={`api/mail.asset?id=${encodeURIComponent(att.id)}&download=1`}
                    download={att.filename}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span className="mail-att-icon" aria-hidden="true">
                      📎
                    </span>
                    <span className="mail-att-name">{att.filename}</span>
                    <span className="mail-att-size">{formatBytes(att.sizeBytes)}</span>
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </article>
  )
}

export function MailThreadReader({
  thread,
  loading,
  allowRemoteImages,
  onAllowRemoteImages,
  onToggleStar,
  onToggleRead,
  onArchive,
  onTrash,
  onReply,
  onExportNote,
  onAskAi,
  onPinExcerpt,
}) {
  if (loading) {
    return (
      <div className="mail-reader-empty">
        <span className="mail-spinner" aria-hidden="true" />
        <span>正在读取邮件对话…</span>
      </div>
    )
  }
  if (!thread) {
    return (
      <div className="mail-reader-empty">
        <div className="mail-reader-empty-icon" aria-hidden="true">
          ✉
        </div>
        <h3>选择一封邮件开始阅读</h3>
        <p>支持安全沙箱 HTML 渲染、外部追踪图拦截、多往来折叠，以及右侧原生 Agent 对话。</p>
      </div>
    )
  }

  const latest = thread.messages[thread.messages.length - 1]

  return (
    <div className="mail-reader" data-mail-reader>
      <div className="mail-reader-toolbar">
        <div className="mail-reader-actions-left">
          <button type="button" className="mail-tool-btn" onClick={() => onReply('reply', latest)}>
            ↩ 回复
          </button>
          <button type="button" className="mail-tool-btn" onClick={() => onReply('reply-all', latest)}>
            ↩ 全部回复
          </button>
          <button type="button" className="mail-tool-btn" onClick={() => onReply('forward', latest)}>
            ↪ 转发
          </button>
          <span className="mail-tool-sep" />
          <button
            type="button"
            className={'mail-tool-btn' + (thread.isStarred ? ' is-starred' : '')}
            onClick={() => onToggleStar(thread)}
          >
            {thread.isStarred ? '★ 已星标' : '☆ 星标'}
          </button>
          <button type="button" className="mail-tool-btn" onClick={() => onToggleRead(thread)}>
            {thread.unreadCount > 0 ? '标为已读' : '标为未读'}
          </button>
          <button type="button" className="mail-tool-btn" onClick={() => onArchive(thread)}>
            归档
          </button>
          <button type="button" className="mail-tool-btn is-danger" onClick={() => onTrash(thread)}>
            删除
          </button>
        </div>

        <div className="mail-reader-actions-right">
          <button type="button" className="mail-tool-btn" onClick={() => onExportNote(thread)}>
            存入笔记
          </button>
          <button type="button" className="mail-tool-btn is-ai" onClick={() => onAskAi(latest, 'summarize')}>
            ✦ AI 总结
          </button>
          <button type="button" className="mail-tool-btn is-ai" onClick={() => onAskAi(latest, 'draft_reply')}>
            ✦ AI 拟回复
          </button>
        </div>
      </div>

      <div className="mail-reader-scroll">
        <div className="mail-thread-header">
          <div className="mail-thread-badges">
            <span className="mail-account-pill">
              <i style={{ background: thread.accountColor || '#2563eb' }} />
              {thread.accountName || thread.accountEmail}
            </span>
            {thread.messageCount > 1 && <span className="mail-count-pill">{thread.messageCount} 封往来</span>}
          </div>
          <h1 className="mail-thread-subject">{thread.subject}</h1>
        </div>

        <div className="mail-thread-messages">
          {thread.messages.map((msg, idx) => (
            <MessageCard
              key={msg.id}
              message={msg}
              defaultExpanded={idx === thread.messages.length - 1 || thread.messages.length <= 2}
              allowRemoteImages={allowRemoteImages}
              onAllowRemoteImages={onAllowRemoteImages}
              onReply={onReply}
              onPinExcerpt={onPinExcerpt}
              onAskAi={(m) => onAskAi(m, 'chat')}
            />
          ))}
        </div>
      </div>
    </div>
  )
}

export function MailComposer({ draft, accounts = [], onClose, onSaved, onSent, onDeleted }) {
  const [accountId, setAccountId] = useState(draft?.accountId || accounts[0]?.id || '')
  const [toText, setToText] = useState((draft?.to || []).map(formatAddr).join(', '))
  const [ccText, setCcText] = useState((draft?.cc || []).map(formatAddr).join(', '))
  const [bccText, setBccText] = useState((draft?.bcc || []).map(formatAddr).join(', '))
  const [showCcBcc, setShowCcBcc] = useState(Boolean(draft?.cc?.length || draft?.bcc?.length))
  const [subject, setSubject] = useState(draft?.subject || '')
  const [bodyMarkdown, setBodyMarkdown] = useState(draft?.bodyMarkdown || '')
  const [attachments, setAttachments] = useState(draft?.attachments || [])
  const [preview, setPreview] = useState(false)
  const [contacts, setContacts] = useState([])
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const [statusMsg, setStatusMsg] = useState('')
  const [error, setError] = useState('')
  const fileRef = useRef(null)

  useEffect(() => {
    setAccountId(draft?.accountId || accounts[0]?.id || '')
    setToText((draft?.to || []).map(formatAddr).join(', '))
    setCcText((draft?.cc || []).map(formatAddr).join(', '))
    setBccText((draft?.bcc || []).map(formatAddr).join(', '))
    setShowCcBcc(Boolean(draft?.cc?.length || draft?.bcc?.length))
    setSubject(draft?.subject || '')
    setBodyMarkdown(draft?.bodyMarkdown || '')
    setAttachments(draft?.attachments || [])
    setStatusMsg('')
    setError('')
  }, [draft?.id, draft?.updatedAt])

  async function queryContacts(raw) {
    const lastToken = String(raw || '').split(/[,;，；]/).pop().trim()
    if (!lastToken || lastToken.length < 1) {
      setContacts([])
      return
    }
    try {
      const res = await mailRpc('contacts.search', { query: lastToken, limit: 6 })
      setContacts(res.contacts || [])
    } catch {
      setContacts([])
    }
  }

  function applyContact(c) {
    const parts = toText.split(/[,;，；]/)
    parts[parts.length - 1] = formatAddr(c)
    setToText(parts.map((s) => s.trim()).filter(Boolean).join(', ') + ', ')
    setContacts([])
  }

  async function persistDraft(silent = false) {
    if (!silent) setBusy(true)
    setError('')
    try {
      const res = await mailRpc('draft.save', {
        draft: {
          id: draft?.id,
          accountId,
          mode: draft?.mode || 'new',
          replyToMessageId: draft?.replyToMessageId || '',
          threadId: draft?.threadId || '',
          inReplyTo: draft?.inReplyTo || '',
          references: draft?.references || [],
          to: toText,
          cc: ccText,
          bcc: bccText,
          subject,
          bodyMarkdown,
          attachments,
          origin: draft?.origin || 'user',
          aiRationale: draft?.aiRationale || '',
        },
      })
      onSaved?.(res.draft)
      if (!silent) setStatusMsg('草稿已保存')
      return res.draft
    } catch (err) {
      setError(err.message || '保存草稿失败')
      return null
    } finally {
      if (!silent) setBusy(false)
    }
  }

  async function handleAttachFiles(e) {
    const files = [...(e.target.files || [])]
    e.target.value = ''
    if (!files.length) return
    setBusy(true)
    setError('')
    try {
      const uploaded = []
      for (const f of files) {
        uploaded.push(await uploadMailAttachment(f))
      }
      setAttachments((prev) => [...prev, ...uploaded])
    } catch (err) {
      setError(err.message || '上传附件失败')
    } finally {
      setBusy(false)
    }
  }

  async function handleSend() {
    setError('')
    if (!toText.trim() && !ccText.trim() && !bccText.trim()) {
      setError('请至少填写一位收件人')
      return
    }
    if (draft?.origin === 'agent') {
      const ok = window.confirm(
        `确认发送这封由 AI 起草的邮件吗？\n\n发件箱：${accounts.find((a) => a.id === accountId)?.email || accountId}\n收件人：${toText}\n主题：${subject || '(无主题)'}`,
      )
      if (!ok) return
    }
    setSending(true)
    try {
      const saved = await persistDraft(true)
      if (!saved) return
      const res = await mailRpc('draft.send', { draftId: saved.id, humanConfirmed: true })
      onSent?.(res)
      onClose()
    } catch (err) {
      setError(err.message || '发送邮件失败')
    } finally {
      setSending(false)
    }
  }

  async function handleDiscard() {
    if (draft?.id) {
      await mailRpc('draft.delete', { draftId: draft.id }).catch(() => {})
      onDeleted?.(draft.id)
    }
    onClose()
  }

  return (
    <div className="mail-composer" data-mail-composer>
      <div className="mail-composer-head">
        <div className="mail-composer-title">
          <strong>
            {draft?.mode === 'reply'
              ? '回复邮件'
              : draft?.mode === 'reply-all'
                ? '全部回复'
                : draft?.mode === 'forward'
                  ? '转发邮件'
                  : '撰写新邮件'}
          </strong>
          {draft?.origin === 'agent' && (
            <span className="mail-ai-draft-pill">✦ AI 草稿 · 需人工审阅后发送</span>
          )}
        </div>
        <div className="mail-composer-head-actions">
          <button type="button" className="mail-mini-btn" onClick={() => setPreview((v) => !v)}>
            {preview ? '编辑 Markdown' : '预览效果'}
          </button>
          <button type="button" className="uaw-ghost-icon" aria-label="收起写信" onClick={onClose}>
            ✕
          </button>
        </div>
      </div>

      {draft?.origin === 'agent' && draft?.aiRationale && (
        <div className="mail-ai-rationale">
          <strong>AI 拟稿说明：</strong>
          <span>{draft.aiRationale}</span>
        </div>
      )}

      <div className="mail-composer-fields">
        <label className="mail-comp-row">
          <span>发件人</span>
          <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} &lt;{a.email}&gt;
              </option>
            ))}
          </select>
        </label>

        <div className="mail-comp-row mail-comp-row-rel">
          <span>收件人</span>
          <input
            type="text"
            placeholder="输入邮箱地址，多个地址用逗号分隔"
            value={toText}
            onChange={(e) => {
              setToText(e.target.value)
              void queryContacts(e.target.value)
            }}
            onBlur={() => setTimeout(() => setContacts([]), 180)}
          />
          {!showCcBcc && (
            <button type="button" className="mail-link-btn" onClick={() => setShowCcBcc(true)}>
              抄送/密送
            </button>
          )}
          {contacts.length > 0 && (
            <div className="mail-contact-pop">
              {contacts.map((c) => (
                <button key={c.address} type="button" onMouseDown={() => applyContact(c)}>
                  <strong>{c.name || c.address}</strong>
                  <span>{c.address}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {showCcBcc && (
          <>
            <label className="mail-comp-row">
              <span>抄送</span>
              <input type="text" value={ccText} onChange={(e) => setCcText(e.target.value)} placeholder="Cc（可选）" />
            </label>
            <label className="mail-comp-row">
              <span>密送</span>
              <input type="text" value={bccText} onChange={(e) => setBccText(e.target.value)} placeholder="Bcc（可选）" />
            </label>
          </>
        )}

        <label className="mail-comp-row">
          <span>主题</span>
          <input type="text" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="邮件主题" />
        </label>
      </div>

      <div className="mail-composer-editor">
        {preview ? (
          <div className="mail-composer-preview">
            <Markdown text={bodyMarkdown || '（空正文）'} />
          </div>
        ) : (
          <textarea
            className="mail-composer-textarea"
            placeholder="支持 Markdown 语法，发送时自动生成标准 HTML + 纯文本双版本邮件…"
            value={bodyMarkdown}
            onChange={(e) => setBodyMarkdown(e.target.value)}
          />
        )}
      </div>

      {attachments.length > 0 && (
        <div className="mail-comp-attachments">
          {attachments.map((att, idx) => (
            <span key={att.id || idx} className="mail-att-chip">
              📎 {att.filename} ({formatBytes(att.sizeBytes)})
              <button
                type="button"
                aria-label={`移除附件 ${att.filename}`}
                onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}

      {error && (
        <div className="mail-banner mail-banner-err" role="alert">
          {error}
        </div>
      )}
      {statusMsg && !error && (
        <div className="mail-banner mail-banner-ok" role="status">
          ✓ {statusMsg}
        </div>
      )}

      <div className="mail-composer-foot">
        <div className="mail-composer-foot-left">
          <button
            type="button"
            className="mail-btn mail-btn-primary"
            disabled={sending || busy || !accounts.length}
            onClick={handleSend}
          >
            {sending ? '正在发送…' : '发送邮件'}
          </button>
          <button type="button" className="mail-btn mail-btn-secondary" disabled={busy || sending} onClick={() => persistDraft(false)}>
            保存草稿
          </button>
          <button type="button" className="mail-btn mail-btn-ghost" onClick={() => fileRef.current?.click()}>
            📎 添加附件
          </button>
          <input ref={fileRef} type="file" multiple hidden onChange={handleAttachFiles} />
        </div>
        <button type="button" className="mail-btn mail-btn-ghost is-danger" onClick={handleDiscard}>
          丢弃草稿
        </button>
      </div>
    </div>
  )
}
