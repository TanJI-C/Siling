import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { diffLines } from 'diff'
import { AgentConversation, PrimaryConversation } from '../shell/agent-workspace.jsx'
import { createImeCompositionTracker, isImeComposingEvent } from '../shared/ime-guard.mjs'
import { Markdown } from '../shared/markdown.jsx'
import { PromptPin } from '../library/prompt-inspector.jsx'
import { LibraryActionPopover, LibraryDocumentTabs, LibraryStripTabs } from '../library/library-tabs.jsx'
import {
  buildCardIdentityMap,
  extractPaperLinksFromClip,
  matchPaperCard,
  suggestTitleForAcademicLink,
} from '../library/paper-link-utils.mjs'
import { subscribeWorkspaceUpdates } from '../agents/uaw-api.mjs'
import { DocumentDialog, openWorkspaceSettings } from '../shell/workbench.jsx'
import {
  ClipBucketModal,
  ClipItemMoveMenu,
  formatBucketMetaTooltip,
} from './clip-bucket-tools.jsx'

const CLIP_ITEM_DRAG_MIME = 'application/x-siling-clip-item'
const PREVIEW_MAX_HEIGHT = 132

const TARGET_OPTIONS = [
  { id: 'notes', label: '普通笔记', short: '普通笔记' },
  { id: 'journal', label: '具身学习日志', short: '具身日志' },
  { id: 'research-notes', label: '研究笔记库', short: '研究笔记' },
  { id: 'auto', label: 'Agent 自动推荐', short: '自动推荐' },
]

const GROUP_OPTIONS = ['专题笔记', '每日日志', '外部资料']

const RESEARCH_TYPE_OPTIONS = [
  { id: 'discussion', label: '讨论 (discussion)' },
  { id: 'idea', label: '想法 (idea)' },
  { id: 'knowledge', label: '知识点 (knowledge)' },
  { id: 'synthesis', label: '综述 (synthesis)' },
]

const FEATURE_LABELS = {
  table: '表格',
  code: '代码',
  math: '公式',
  heading: '标题',
  list: '列表',
  quote: '引用',
  link: '链接',
  file: '文档',
  pdf: 'PDF',
  doc: '文档',
  image: '图片',
  slice: '行段',
  truncated: '节选',
}

function formatFileSize(bytes) {
  const n = Number(bytes) || 0
  if (!n) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function looksLikeLocalPathText(raw) {
  const t = String(raw || '').trim()
  if (!t || t.length > 4000) return false
  if (/^@\[[^\]\r\n]+\](?:[\s,;、]*@\[[^\]\r\n]+\])*$/.test(t)) return true
  const lines = t
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean)
  if (!lines.length || lines.length > 12) return false
  return lines.every(
    (line) =>
      /^@\[[^\]\r\n]+\]$/.test(line) ||
      /^\[[^\]\r\n]*\]\((?:file|vscode|vscode-insiders|cursor|antigravity|windsurf|zed):\/\/[^)\r\n]+\)$/i.test(
        line,
      ) ||
      /^(?:file|vscode|vscode-insiders|cursor|antigravity|windsurf|zed):\/\//i.test(line) ||
      /^[`"'<]?(?:\/|~\/)[^\r\n]+$/.test(line),
  )
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const res = String(reader.result || '')
      const comma = res.indexOf(',')
      resolve(comma >= 0 ? res.slice(comma + 1) : res)
    }
    reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`))
    reader.readAsDataURL(file)
  })
}

const QUICK_PROMPTS = [
  {
    label: '整理成新笔记草稿',
    text: '将收集篮整理为一篇结构化新笔记，提交草稿供我审阅。',
  },
  {
    label: '直接总结并存笔记',
    text: '根据收集篮内容整理总结成一篇结构化新笔记，并直接保存到对应的笔记空间。',
  },
  {
    label: '查旧笔记并补充',
    text: '先检索相关旧笔记，有合适的优先提出追加草稿；没有合适的再新建。',
  },
  {
    label: '保留表格提炼要点',
    text: '保留对比表格、代码和公式，提炼核心论点与取舍，提交精炼知识点草稿。',
  },
  {
    label: '先对比分歧',
    text: '先梳理共识、分歧和待验证假设，暂不保存。',
  },
]

export async function clipApi(session, op, payload = {}, signal) {
  const res = await fetch('api/siling.clip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...payload }),
    signal,
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || '随手剪藏服务暂不可用')
  return data
}

function formatClock(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d)
}

function fillComposerInput(container, text) {
  if (!container) return false
  const input =
    container.querySelector('[data-composer-input]') ||
    container.querySelector('textarea') ||
    container.querySelector('[contenteditable="true"]')
  if (!input) return false
  input.focus()
  if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    const next = input.value ? input.value.trimEnd() + '\n' + text : text
    if (setter) setter.call(input, next)
    else input.value = next
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
  if (input.isContentEditable) {
    document.execCommand?.('insertText', false, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
  return false
}

function ClipCard({
  item,
  basketId,
  baskets = [],
  binding,
  cardMap = null,
  onOpenPaper,
  onQuickAddPaper,
  onOpenWebUrl,
  index,
  total,
  multiSelect = false,
  selected = false,
  onToggleSelect,
  onMoveToBasket,
  onClassified,
  onUpdate,
  onRemove,
  onMove,
  onDragStartItem,
  onDragEndItem,
  isDragging = false,
  expandAllSignal = null,
  busy,
}) {
  const [editing, setEditing] = useState(false)
  const [noteOpen, setNoteOpen] = useState(Boolean(item.note))
  const [expanded, setExpanded] = useState(false)
  const [hasOverflow, setHasOverflow] = useState(false)
  const [draftMd, setDraftMd] = useState(item.markdown)
  const [draftNote, setDraftNote] = useState(item.note || '')
  const [copied, setCopied] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)
  const [moveMenuOpen, setMoveMenuOpen] = useState(false)
  const [addingPaperKey, setAddingPaperKey] = useState('')
  const cardRef = useRef(null)
  const bodyRef = useRef(null)
  const moveBtnRef = useRef(null)
  const noteImeRef = useRef(null)
  if (!noteImeRef.current) noteImeRef.current = createImeCompositionTracker()
  const noteIme = noteImeRef.current
  const paperLinks = useMemo(() => extractPaperLinksFromClip(item, 3), [item.source?.url, item.markdown])

  useEffect(() => {
    setDraftMd(item.markdown)
    setDraftNote(item.note || '')
  }, [item.id, item.markdown, item.note])

  useEffect(() => {
    if (expandAllSignal && expandAllSignal.version > 0) {
      setExpanded(Boolean(expandAllSignal.expanded))
    }
  }, [expandAllSignal])

  useEffect(() => {
    if (editing) return
    const el = bodyRef.current
    if (!el) return
    const measure = () => {
      if (!bodyRef.current) return
      const cur = bodyRef.current
      if (expanded) {
        setHasOverflow(cur.scrollHeight > PREVIEW_MAX_HEIGHT + 8)
      } else {
        setHasOverflow(cur.scrollHeight > cur.clientHeight + 4)
      }
    }
    measure()
    const raf = requestAnimationFrame(measure)
    let ro = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure)
      ro.observe(el)
    }
    return () => {
      cancelAnimationFrame(raf)
      ro?.disconnect()
    }
  }, [item.markdown, item.attachment?.kind, expanded, editing])

  async function saveEdit() {
    await onUpdate(item.id, { markdown: draftMd, note: draftNote })
    setEditing(false)
  }

  async function saveNoteOnly() {
    if (draftNote.trim() !== (item.note || '').trim()) {
      await onUpdate(item.id, { note: draftNote })
    }
  }

  async function copyMd() {
    try {
      await navigator.clipboard.writeText(item.markdown)
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    } catch {
      // Clipboard write may be unavailable in restricted contexts
    }
  }

  function handleHeaderDragStart(event) {
    if (editing || busy || !basketId) {
      event.preventDefault()
      return
    }
    const payload = JSON.stringify({ basketId, itemId: item.id })
    event.dataTransfer.setData(CLIP_ITEM_DRAG_MIME, payload)
    event.dataTransfer.setData('text/plain', item.markdown.slice(0, 2000))
    event.dataTransfer.effectAllowed = 'move'
    if (cardRef.current && typeof event.dataTransfer.setDragImage === 'function') {
      try {
        event.dataTransfer.setDragImage(cardRef.current, 24, 18)
      } catch {
        // Ignore setDragImage errors in headless browsers
      }
    }
    onDragStartItem?.({ basketId, itemId: item.id, label: item.source?.label || '片段' })
  }

  function handleHeaderDragEnd() {
    onDragEndItem?.()
  }

  return (
    <article
      ref={cardRef}
      className={'qc-card' + (isDragging ? ' is-dragging' : '')}
      data-clip-item-id={item.id}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <header
        className="qc-card-head"
        draggable={!editing && !busy}
        onDragStart={handleHeaderDragStart}
        onDragEnd={handleHeaderDragEnd}
        title="按住标题栏拖动到上方其他收集篮"
      >
        <div className="qc-card-meta">
          {multiSelect && (
            <input
              type="checkbox"
              className="qc-card-select"
              aria-label={`选择片段 #${index + 1}`}
              checked={selected}
              onChange={() => onToggleSelect?.(item.id)}
            />
          )}
          <span className="qc-drag-handle" aria-hidden="true" title="拖到其他收集篮">
            ⠿
          </span>
          <button
            type="button"
            className="qc-collapse-btn"
            aria-expanded={expanded}
            title={expanded ? '收起为前段预览' : '展开全部内容'}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '▾' : '▸'}
          </button>
          <span className="qc-index">#{index + 1}</span>
          <span className="qc-source-badge" title={item.source?.windowTitle || item.source?.appName || ''}>
            {item.source?.label || '摘录'}
          </span>
          {item.bucketMeta && (item.bucketMeta.method === 'rule' || item.bucketMeta.method === 'llm') && (
            <span
              className={'qc-bucket-method-pill is-' + item.bucketMeta.method}
              title={formatBucketMetaTooltip(item.bucketMeta)}
            >
              {item.bucketMeta.method === 'rule'
                ? '规则'
                : `AI${typeof item.bucketMeta.confidence === 'number' ? ' ' + Math.round(item.bucketMeta.confidence * 100) + '%' : ''}`}
            </span>
          )}
          {(item.features || []).slice(0, 4).map((f) => (
            <span key={f} className="qc-feature-tag">
              {FEATURE_LABELS[f] || f}
            </span>
          ))}
          <time className="qc-time">{formatClock(item.createdAt)}</time>
        </div>
        <div className="qc-card-actions">
          {(hasOverflow || expanded) && !editing && (
            <button
              type="button"
              className="qc-expand-toggle-btn"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? '收起预览' : '展开全部'}
            </button>
          )}
          <button
            ref={moveBtnRef}
            type="button"
            disabled={busy}
            aria-haspopup="dialog"
            aria-expanded={moveMenuOpen}
            title="移动到其他桶或用 AI 推荐分桶"
            onClick={() => setMoveMenuOpen((v) => !v)}
          >
            移桶
          </button>
          <button
            type="button"
            disabled={busy || index === 0}
            title="上移"
            aria-label="上移片段"
            onClick={() => onMove(index, index - 1)}
          >
            ↑
          </button>
          <button
            type="button"
            disabled={busy || index === total - 1}
            title="下移"
            aria-label="下移片段"
            onClick={() => onMove(index, index + 1)}
          >
            ↓
          </button>
          <button type="button" disabled={busy} onClick={() => setNoteOpen((v) => !v)}>
            {noteOpen ? '收起批注' : '批注'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setExpanded(true)
              setEditing((v) => !v)
            }}
          >
            {editing ? '预览' : '源码'}
          </button>
          <button type="button" onClick={copyMd}>
            {copied ? '已复制' : '复制'}
          </button>
          <button
            type="button"
            className="qc-danger-btn"
            disabled={busy}
            title="移除片段"
            aria-label="移除片段"
            onClick={() => onRemove(item.id)}
          >
            ✕
          </button>
        </div>
      </header>

      {(item.source?.windowTitle || item.attachment || paperLinks.length > 0) && (
        <div className="qc-card-sub">
          <span
            title={
              item.attachment?.originalPath ||
              item.attachment?.storedPath ||
              item.source?.filePath ||
              item.source?.windowTitle ||
              ''
            }
          >
            {item.attachment
              ? [
                  item.attachment.ext ? item.attachment.ext.toUpperCase() : '',
                  item.attachment.lineRange || '',
                  item.attachment.pages != null
                    ? item.attachment.ext === 'pptx'
                      ? `${item.attachment.pages} 页幻灯片`
                      : item.attachment.ext === 'xlsx'
                        ? `${item.attachment.pages} 个工作表`
                        : `${item.attachment.pages} 页`
                    : '',
                  item.attachment.width && item.attachment.height
                    ? `${item.attachment.width}×${item.attachment.height}`
                    : '',
                  formatFileSize(item.attachment.sizeBytes),
                  item.attachment.originalPath || item.source?.filePath || '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : item.source?.windowTitle || ''}
          </span>
          <div className="qc-card-sub-links">
            {paperLinks.map((link) => {
              const matched = cardMap ? matchPaperCard(link, cardMap) : null
              if (matched && onOpenPaper) {
                return (
                  <button
                    key={link.identity}
                    type="button"
                    className="qc-paper-link-btn is-in-library"
                    title={`在媒体页打开馆藏论文：${matched.title}`}
                    onClick={() => onOpenPaper(matched.id, matched.hasPdf ? 'PDF' : '速览')}
                  >
                    {matched.hasPdf ? '打开 PDF' : '打开论文'} · {link.label}
                  </button>
                )
              }
              if (!matched && onQuickAddPaper) {
                const pending = addingPaperKey === link.identity
                return (
                  <button
                    key={link.identity}
                    type="button"
                    className="qc-paper-link-btn"
                    disabled={pending}
                    title={`加入待读清单并在媒体页打开：${link.url}`}
                    onClick={async () => {
                      setAddingPaperKey(link.identity)
                      try {
                        await onQuickAddPaper(link, suggestTitleForAcademicLink(link, item.source?.windowTitle))
                      } finally {
                        setAddingPaperKey((cur) => (cur === link.identity ? '' : cur))
                      }
                    }}
                  >
                    {pending ? '加入中…' : `＋ 待读并打开 · ${link.label}`}
                  </button>
                )
              }
              return null
            })}
            {(item.attachment?.originalPath || item.attachment?.storedPath || item.source?.filePath) && (
              <button
                type="button"
                className="qc-link-btn"
                onClick={async () => {
                  const p = item.attachment?.originalPath || item.attachment?.storedPath || item.source?.filePath || ''
                  const full = item.attachment?.lineRange ? `${p}:${item.attachment.lineRange}` : p
                  try {
                    await navigator.clipboard.writeText(full)
                    setCopiedPath(true)
                    setTimeout(() => setCopiedPath(false), 1400)
                  } catch {
                    // ignore clipboard restriction
                  }
                }}
              >
                {copiedPath ? '已复制路径' : '复制路径'}
              </button>
            )}
            {item.source?.url && /^https?:\/\//i.test(item.source.url) && (
              <>
                {onOpenWebUrl && paperLinks.length === 0 && (
                  <button
                    type="button"
                    className="qc-link-btn"
                    title="在媒体页的网页容器内尝试打开（预览位）"
                    onClick={() => onOpenWebUrl(item.source.url)}
                  >
                    媒体页打开
                  </button>
                )}
                <a href={item.source.url} target="_blank" rel="noreferrer">
                  来源链接 ↗
                </a>
              </>
            )}
          </div>
        </div>
      )}

      {editing ? (
        <div className="qc-card-edit">
          <textarea
            aria-label="编辑片段 Markdown"
            rows={Math.min(14, Math.max(4, draftMd.split('\n').length + 1))}
            value={draftMd}
            onChange={(e) => setDraftMd(e.target.value)}
          />
          <div className="qc-edit-bar">
            <button type="button" className="lw-primary" disabled={busy || !draftMd.trim()} onClick={saveEdit}>
              保存修改
            </button>
            <button
              type="button"
              onClick={() => {
                setDraftMd(item.markdown)
                setEditing(false)
              }}
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <div className={'qc-card-body-wrap' + (!expanded && hasOverflow ? ' has-overflow' : '')}>
          <div
            ref={bodyRef}
            className={'qc-card-body' + (expanded ? ' is-expanded' : ' is-preview')}
            style={!expanded ? { maxHeight: `${PREVIEW_MAX_HEIGHT}px` } : undefined}
          >
            {item.attachment?.kind === 'image' && item.attachment?.storedPath && basketId && (
              <div className={'qc-image-preview' + (!expanded ? ' is-compact' : '')}>
                <img
                  src={`api/siling.clip.attachment?basketId=${encodeURIComponent(basketId)}&itemId=${encodeURIComponent(item.id)}`}
                  alt={item.attachment.fileName || '图片附件'}
                  loading="lazy"
                  onLoad={() => {
                    const cur = bodyRef.current
                    if (cur) {
                      setHasOverflow(expanded ? cur.scrollHeight > PREVIEW_MAX_HEIGHT + 8 : cur.scrollHeight > cur.clientHeight + 4)
                    }
                  }}
                />
              </div>
            )}
            <Markdown text={item.markdown} />
          </div>
          {!expanded && hasOverflow && (
            <div className="qc-card-preview-fade">
              <button
                type="button"
                className="qc-card-more-btn"
                onClick={() => setExpanded(true)}
              >
                展开全部 ▾
              </button>
            </div>
          )}
          {expanded && hasOverflow && (
            <div className="qc-card-collapse-bar">
              <button
                type="button"
                className="qc-card-more-btn"
                onClick={() => setExpanded(false)}
              >
                收起为前段预览 ▴
              </button>
            </div>
          )}
        </div>
      )}

      {noteOpen && (
        <div className="qc-card-note">
          <input
            aria-label="给这条片段加一句批注"
            placeholder="补充你对这段的判断、疑问或待核对点…"
            value={draftNote}
            onChange={(e) => setDraftNote(e.target.value)}
            onCompositionStart={noteIme.onCompositionStart}
            onCompositionUpdate={noteIme.onCompositionUpdate}
            onCompositionEnd={noteIme.onCompositionEnd}
            onBlur={() => {
              noteIme.reset()
              saveNoteOnly()
            }}
            onKeyDown={(e) => {
              if (noteIme.shouldIgnoreKeyDown(e)) return
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                saveNoteOnly()
              }
            }}
          />
        </div>
      )}
      {moveMenuOpen && (
        <ClipItemMoveMenu
          anchorEl={moveBtnRef.current}
          item={item}
          basketId={basketId}
          baskets={baskets}
          binding={binding}
          onClose={() => setMoveMenuOpen(false)}
          onMoveToBasket={onMoveToBasket}
          onClassified={onClassified}
        />
      )}
    </article>
  )
}

function ProposalPanel({ proposal, busy, onSave, onDismiss }) {
  const [target, setTarget] = useState(proposal.target || 'notes')
  const [group, setGroup] = useState(proposal.group || '专题笔记')
  const [noteType, setNoteType] = useState(proposal.noteType || 'discussion')
  const [title, setTitle] = useState(proposal.title || '')
  const [body, setBody] = useState(proposal.body || '')
  const [tab, setTab] = useState(proposal.mode !== 'create' ? 'diff' : 'preview')

  useEffect(() => {
    setTarget(proposal.target || 'notes')
    setGroup(proposal.group || '专题笔记')
    setNoteType(proposal.noteType || 'discussion')
    setTitle(proposal.title || '')
    setBody(proposal.body || '')
    setTab(proposal.mode !== 'create' ? 'diff' : 'preview')
  }, [proposal.id])

  const modeLabel =
    proposal.mode === 'append' ? '追加到已有笔记' : proposal.mode === 'update' ? '更新已有笔记' : '新建笔记'
  const mergedPreview =
    proposal.mode === 'append' ? (proposal.baseBody ? proposal.baseBody.trimEnd() + '\n\n' : '') + body : body

  function submit() {
    onSave({
      proposalId: proposal.id,
      target,
      group,
      noteType,
      mode: proposal.mode,
      targetId: proposal.targetId,
      title,
      body,
    })
  }

  return (
    <section
      className="qc-proposal"
      aria-label="Agent 笔记草稿审阅"
      onKeyDown={(e) => {
        if (isImeComposingEvent(e)) return
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !busy && body.trim()) {
          e.preventDefault()
          submit()
        }
      }}
    >
      <header className="qc-proposal-head">
        <div>
          <span className="qc-proposal-badge">{modeLabel}</span>
          <strong>待审阅草稿</strong>
          {proposal.reason && <span className="qc-proposal-reason">· {proposal.reason}</span>}
        </div>
        <LibraryStripTabs
          className="qc-proposal-tabs"
          label="草稿视图切换"
          size="sm"
          items={[
            { id: 'preview', label: '预览' },
            { id: 'edit', label: '编辑' },
            ...(proposal.mode !== 'create' ? [{ id: 'diff', label: '差异 Diff' }] : []),
          ]}
          activeId={tab}
          onSelect={setTab}
        />
      </header>

      <div className="qc-proposal-fields">
        <label>
          <span>落点</span>
          <select
            aria-label="保存目标笔记库"
            value={target}
            disabled={proposal.mode !== 'create'}
            onChange={(e) => setTarget(e.target.value)}
          >
            {TARGET_OPTIONS.filter((t) => t.id !== 'auto').map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        {(target === 'notes' || target === 'journal') && proposal.mode === 'create' && (
          <label>
            <span>分类</span>
            <select aria-label="保存分类" value={group} onChange={(e) => setGroup(e.target.value)}>
              {GROUP_OPTIONS.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </label>
        )}
        {target === 'research-notes' && proposal.mode === 'create' && (
          <label>
            <span>类型</span>
            <select aria-label="研究笔记类型" value={noteType} onChange={(e) => setNoteType(e.target.value)}>
              {RESEARCH_TYPE_OPTIONS.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="qc-field-grow">
          <span>{proposal.mode === 'create' ? '标题' : '目标笔记'}</span>
          <input
            aria-label="草稿标题"
            value={proposal.mode === 'create' ? title : proposal.targetId || title}
            readOnly={proposal.mode !== 'create'}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
      </div>

      <div className="qc-proposal-content">
        {tab === 'edit' ? (
          <textarea
            aria-label="编辑草稿正文"
            rows={10}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        ) : tab === 'diff' && proposal.mode !== 'create' ? (
          <div className="lw-diff qc-diff">
            {diffLines(proposal.baseBody || '', mergedPreview).map((part, i) => (
              <pre key={i} className={part.added ? 'added' : part.removed ? 'removed' : ''}>
                {(part.added ? '+ ' : part.removed ? '− ' : '  ') + part.value}
              </pre>
            ))}
          </div>
        ) : (
          <div className="qc-proposal-preview">
            <Markdown text={body} />
          </div>
        )}
      </div>

      <footer className="qc-proposal-foot">
        <button type="button" className="lw-primary" disabled={busy || !body.trim()} onClick={submit}>
          确认保存（⌘↵）
        </button>
        <button type="button" disabled={busy} onClick={() => onDismiss(proposal.id)}>
          放弃草稿
        </button>
      </footer>
    </section>
  )
}

function DirectSaveDrawer({ binding, basket, busy, onQuickSave, onClose }) {
  const [target, setTarget] = useState(basket.target === 'auto' ? 'notes' : basket.target)
  const [group, setGroup] = useState(basket.group || '专题笔记')
  const [mode, setMode] = useState('create')
  const [noteType, setNoteType] = useState('discussion')
  const [title, setTitle] = useState(basket.title || '')
  const [userNote, setUserNote] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [candidates, setCandidates] = useState([])
  const [targetId, setTargetId] = useState('')
  const [searching, setSearching] = useState(false)

  useEffect(() => {
    if (mode !== 'append') return
    let alive = true
    setSearching(true)
    clipApi(binding, 'searchNotes', { target, query: searchQuery, limit: 15 })
      .then((res) => {
        if (!alive) return
        setCandidates(res.items || [])
        if (res.items?.length && !res.items.some((x) => x.id === targetId)) {
          setTargetId(res.items[0].id)
        }
      })
      .catch(() => {
        if (alive) setCandidates([])
      })
      .finally(() => {
        if (alive) setSearching(false)
      })
    return () => {
      alive = false
    }
  }, [binding, mode, target, searchQuery])

  return (
    <section className="qc-direct-save" aria-label="直接保存收集篮">
      <header className="qc-direct-head">
        <strong>直接整理落盘（不经 Agent）</strong>
        <button type="button" onClick={onClose}>
          收起
        </button>
      </header>
      <div className="qc-proposal-fields">
        <label>
          <span>方式</span>
          <select aria-label="保存方式" value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="create">新建笔记</option>
            <option value="append">追加到已有笔记</option>
          </select>
        </label>
        <label>
          <span>落点</span>
          <select aria-label="落点" value={target} onChange={(e) => setTarget(e.target.value)}>
            {TARGET_OPTIONS.filter((t) => t.id !== 'auto').map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        {mode === 'create' && (target === 'notes' || target === 'journal') && (
          <label>
            <span>分类</span>
            <select aria-label="分类" value={group} onChange={(e) => setGroup(e.target.value)}>
              {GROUP_OPTIONS.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </label>
        )}
        {mode === 'create' && target === 'research-notes' && (
          <label>
            <span>类型</span>
            <select aria-label="类型" value={noteType} onChange={(e) => setNoteType(e.target.value)}>
              {RESEARCH_TYPE_OPTIONS.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {mode === 'create' ? (
        <input
          className="qc-title-input"
          aria-label="笔记标题"
          placeholder="笔记标题（留空将自动按日期命名）"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      ) : (
        <div className="qc-append-picker">
          <input
            aria-label="筛选已有笔记"
            placeholder="搜索已有笔记标题或关键词…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <select
            aria-label="选择追加目标笔记"
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
            disabled={searching || !candidates.length}
          >
            {candidates.length === 0 ? (
              <option value="">{searching ? '检索中…' : '未找到匹配的已有笔记'}</option>
            ) : (
              candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}（{c.group}）
                </option>
              ))
            )}
          </select>
        </div>
      )}

      <textarea
        className="qc-usernote-input"
        rows={3}
        aria-label="我的补充总结"
        placeholder="可选：写几句你自己的结论、背景或待验证问题，会置顶写入笔记…"
        value={userNote}
        onChange={(e) => setUserNote(e.target.value)}
      />

      <div className="qc-proposal-foot">
        <button
          type="button"
          className="lw-primary"
          disabled={busy || !basket.items.length || (mode === 'append' && !targetId)}
          onClick={() =>
            onQuickSave({
              target,
              group,
              mode,
              noteType,
              title,
              targetId,
              userNote,
            })
          }
        >
          {mode === 'append' ? '立即追加保存' : '立即新建保存'}
        </button>
      </div>
    </section>
  )
}

export function ClipView({
  binding,
  ctx,
  cards = [],
  embedded = false,
  showChat = !embedded,
  chatOverride = '',
  onActiveChatChange,
  onBasketChange,
  SessionProvider,
  renderSlot,
  compact = false,
  onOpenNotes,
  onOpenJournal,
  onOpenResearchNote,
  onOpenPaper,
  onQuickAddPaper,
  onOpenWebUrl,
  onOpenAssistant,
  onConfigChange,
}) {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [directSaveOpen, setDirectSaveOpen] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [manualText, setManualText] = useState('')
  const [dragActive, setDragActive] = useState(false)
  const [draggingItem, setDraggingItem] = useState(null)
  const [dropBasketId, setDropBasketId] = useState('')
  const [lastMovedTarget, setLastMovedTarget] = useState(null)
  const [lastUndoAction, setLastUndoAction] = useState(null)
  const [bucketModalState, setBucketModalState] = useState({ open: false, tab: 'smart' })
  const [multiSelectMode, setMultiSelectMode] = useState(false)
  const [selectedItemIds, setSelectedItemIds] = useState([])
  const [batchTargetId, setBatchTargetId] = useState('')
  const [batchNewTitle, setBatchNewTitle] = useState('')
  const [showArchivedStrip, setShowArchivedStrip] = useState(true)
  const [stripQuery, setStripQuery] = useState('')
  const [expandAllSignal, setExpandAllSignal] = useState({ version: 0, expanded: false })
  const [savedLinksExpanded, setSavedLinksExpanded] = useState(false)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const moreBtnRef = useRef(null)
  const [localResearchNote, setLocalResearchNote] = useState(null)
  const [localRnState, setLocalRnState] = useState({ loading: false, note: null, error: '' })
  const cardMap = useMemo(() => buildCardIdentityMap(cards), [cards])
  const draggingItemRef = useRef(null)
  const dragDepthRef = useRef(0)
  const [splitRatio, setSplitRatio] = useState(() => {
    const saved = Number(localStorage.getItem('siling.clip.splitRatio'))
    return Number.isFinite(saved) && saved >= 24 && saved <= 76 ? saved : 48
  })
  const knownRevision = useRef(-1)
  const seenAutoBucketErrorRef = useRef('')
  const chatWrapRef = useRef(null)
  const rootRef = useRef(null)

  const sync = useCallback(
    async (force = false, signal) => {
      try {
        const res = await clipApi(
          binding,
          'view',
          force ? {} : { revision: knownRevision.current },
          signal,
        )
        if (res.unchanged) return
        knownRevision.current = res.revision
        setData(res)
        onConfigChange?.(res.config)
        setError('')
      } catch (e) {
        if (!signal?.aborted) setError(e.message)
      }
    },
    [binding, onConfigChange],
  )

  useEffect(() => {
    const ac = new AbortController()
    sync(true, ac.signal)
    const timer = setInterval(() => {
      if (!document.hidden) sync(false)
    }, 1800)
    const onUpdated = () => sync(true)
    const onFocus = () => sync(false)
    const onFocusInput = () => {
      setTimeout(() => {
        const input =
          chatWrapRef.current?.querySelector('[data-composer-input]') ||
          document.querySelector('[data-conversation-kind="main"] [data-composer-input]') ||
          rootRef.current?.querySelector('.qc-usernote-input, .qc-manual-box textarea')
        input?.focus()
      }, 60)
    }
    const unsubWs = subscribeWorkspaceUpdates({ workspace: 'library', module: 'clip' }, () => {
      sync(true)
    })
    window.addEventListener('siling:clip-updated', onUpdated)
    window.addEventListener('siling:clip-config-changed', onUpdated)
    window.addEventListener('siling:clip-focus-input', onFocusInput)
    window.addEventListener('focus', onFocus)
    return () => {
      ac.abort()
      clearInterval(timer)
      unsubWs()
      window.removeEventListener('siling:clip-updated', onUpdated)
      window.removeEventListener('siling:clip-config-changed', onUpdated)
      window.removeEventListener('siling:clip-focus-input', onFocusInput)
      window.removeEventListener('focus', onFocus)
    }
  }, [sync])

  const basket = data?.basket
  const config = data?.config
  const root = data?.root || ''
  const autoBucketCfg = config?.autoBucket || null

  // Drop stale selections when switching baskets or removing items
  useEffect(() => {
    if (!basket) {
      setSelectedItemIds([])
      return
    }
    const valid = new Set(basket.items.map((x) => x.id))
    setSelectedItemIds((prev) => {
      const next = prev.filter((id) => valid.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [basket?.id, basket?.items?.length])

  // Sync undo affordance from backend snapshot
  useEffect(() => {
    if (data?.lastUndo?.id) {
      setLastUndoAction((cur) => (cur?.id === data.lastUndo.id ? cur : data.lastUndo))
    }
  }, [data?.lastUndo?.id])

  // Surface background auto-bucket failures instead of failing silently
  useEffect(() => {
    const ab = data?.lastAutoBucket
    if (ab?.state === 'error' && ab.updatedAt && seenAutoBucketErrorRef.current !== ab.updatedAt) {
      seenAutoBucketErrorRef.current = ab.updatedAt
      setError(`自动分桶失败：${ab.error || '未知错误'}（可在「自动分桶」设置中调整超时或切换模型）`)
    }
  }, [data?.lastAutoBucket?.updatedAt, data?.lastAutoBucket?.state, data?.lastAutoBucket?.error])

  const stripBaskets = useMemo(() => {
    const all = data?.baskets || []
    const q = stripQuery.trim().toLowerCase()
    return all.filter((b) => {
      if (!showArchivedStrip && b.status === 'archived' && b.id !== basket?.id) return false
      if (!q) return true
      return (
        String(b.title || '').toLowerCase().includes(q) ||
        (b.keywords || []).some((k) => k.toLowerCase().includes(q))
      )
    })
  }, [data?.baskets, showArchivedStrip, stripQuery, basket?.id])

  const archivedCount = useMemo(
    () => (data?.baskets || []).filter((b) => b.status === 'archived').length,
    [data?.baskets],
  )

  const handleApplySnapshot = useCallback(
    (res) => {
      if (res?.basket) {
        knownRevision.current = res.revision
        setData(res)
        onConfigChange?.(res.config)
      }
      if (res?.lastUndo) setLastUndoAction(res.lastUndo)
    },
    [onConfigChange],
  )

  const showTransientNotice = useCallback((text, undoInfo = null, ms = 4500) => {
    if (undoInfo) setLastUndoAction(undoInfo)
    setNotice(text)
    setTimeout(() => setNotice((cur) => (cur === text ? '' : cur)), ms)
  }, [])

  const runAction = useCallback(
    async (op, payload = {}, successText = '') => {
      setBusy(true)
      setError('')
      try {
        const res = await clipApi(binding, op, payload)
        if (res.basket) {
          knownRevision.current = res.revision
          setData(res)
          onConfigChange?.(res.config)
          if (res.lastUndo) setLastUndoAction(res.lastUndo)
          else if (op === 'undoMove') setLastUndoAction(null)
        } else {
          await sync(true)
        }
        if (successText) {
          setNotice(successText)
          setTimeout(() => setNotice((cur) => (cur === successText ? '' : cur)), 3200)
        }
        return res
      } catch (e) {
        setError(e.message)
        return null
      } finally {
        setBusy(false)
      }
    },
    [binding, onConfigChange, sync],
  )

  async function handleUndoMove(undoId = '') {
    const res = await runAction('undoMove', { undoId: undoId || lastUndoAction?.id || '' })
    if (res) {
      setLastMovedTarget(null)
      setLastUndoAction(res.lastUndo || null)
      showTransientNotice(
        res.removedEmptyCount > 0
          ? `已撤销分桶，还原 ${res.restoredCount} 条片段并清理空新桶`
          : `已撤销，还原 ${res.restoredCount} 条片段`,
        null,
        3500,
      )
    }
  }

  async function handleMoveItemMenu({ itemId, toBasketId = '', createNew = false, newTitle = '' }) {
    if (!basket?.id || !itemId) return
    const res = await runAction('moveItem', {
      fromBasketId: basket.id,
      toBasketId,
      itemId,
      createNew,
      newTitle,
    })
    if (res?.movedTo) {
      setLastMovedTarget(res.movedTo)
      const label = res.movedTo.createdNew
        ? `已新建收集篮并移入「${res.movedTo.title}」`
        : `已移动到「${res.movedTo.title}」（共 ${res.movedTo.count} 条）`
      showTransientNotice(label, res.undoId ? { id: res.undoId, summary: label } : null, 5000)
    }
  }

  async function handleBatchMove({ createNew = false } = {}) {
    if (!basket?.id || !selectedItemIds.length) return
    if (createNew && !batchNewTitle.trim()) return
    if (!createNew && (!batchTargetId || batchTargetId === basket.id)) return
    const res = await runAction('moveItem', {
      fromBasketId: basket.id,
      toBasketId: createNew ? '' : batchTargetId,
      itemIds: selectedItemIds,
      createNew,
      newTitle: createNew ? batchNewTitle.trim() : '',
    })
    if (res?.movedTo) {
      setSelectedItemIds([])
      setBatchNewTitle('')
      setMultiSelectMode(false)
      setLastMovedTarget(res.movedTo)
      const label = res.movedTo.createdNew
        ? `已新建「${res.movedTo.title}」并移入 ${res.movedCount} 条`
        : `已将 ${res.movedCount} 条片段移入「${res.movedTo.title}」`
      showTransientNotice(label, res.undoId ? { id: res.undoId, summary: label } : null, 5000)
    }
  }

  async function handleBatchRemove() {
    if (!basket?.id || !selectedItemIds.length) return
    if (!window.confirm(`确认移除已选中的 ${selectedItemIds.length} 条片段？`)) return
    const res = await runAction('removeItems', { basketId: basket.id, itemIds: selectedItemIds })
    if (res) {
      setSelectedItemIds([])
      setMultiSelectMode(false)
      showTransientNotice(`已移除 ${res.removedCount} 条片段`, null, 3200)
    }
  }

  async function uploadBrowserFiles(fileList) {
    const arr = Array.from(fileList || []).slice(0, 12)
    if (!arr.length) return
    const encoded = []
    for (const f of arr) {
      if (f.size > 25 * 1024 * 1024) {
        setError(`「${f.name}」超过 25 MB 网页上限，请直接拖到桌面悬浮栏`)
        continue
      }
      const contentBase64 = await fileToBase64(f)
      encoded.push({ name: f.name, type: f.type || '', contentBase64 })
    }
    if (!encoded.length) return
    const res = await runAction('uploadFiles', { files: encoded, basketId: basket?.id })
    if (res) {
      const warn = res.warnings?.length ? `（${res.warnings[0]}）` : ''
      const text =
        res.addedCount > 1
          ? `已加入 ${res.addedCount} 份文档（共 #${res.count}）${warn}`
          : `已加入 #${res.count} · ${res.label}${warn}`
      setNotice(text)
    }
  }

  async function addDroppedOrPastedText(html, text, appName = '直接粘贴') {
    if (text && looksLikeLocalPathText(text)) {
      try {
        setBusy(true)
        setError('')
        const res = await clipApi(binding, 'addFiles', {
          text,
          appName,
          basketId: basket?.id,
        })
        if (res.basket) {
          knownRevision.current = res.revision
          setData(res)
          onConfigChange?.(res.config)
        } else {
          await sync(true)
        }
        const warn = res.warnings?.length ? `（${res.warnings[0]}）` : ''
        setNotice(
          res.addedCount > 1
            ? `已加入 ${res.addedCount} 份文档（共 #${res.count}）${warn}`
            : `已加入 #${res.count} · ${res.label}${warn}`,
        )
        return
      } catch {
        // If local path does not exist, fall back cleanly to regular text clip
      } finally {
        setBusy(false)
      }
    }
    const added = await runAction('add', {
      html,
      text,
      appName,
      basketId: basket?.id,
    })
    if (added) {
      if (added.autoBucketed?.toBasketTitle) {
        const abLabel = `已自动分桶至「${added.autoBucketed.toBasketTitle}」（#${added.count}）`
        setLastMovedTarget({ id: added.autoBucketed.toBasketId, title: added.autoBucketed.toBasketTitle })
        showTransientNotice(
          abLabel,
          added.autoBucketed.undoId ? { id: added.autoBucketed.undoId, summary: abLabel } : null,
          5000,
        )
        await sync(true)
      } else {
        setNotice(
          `已加入 #${added.count}（${added.features?.length ? added.features.map((f) => FEATURE_LABELS[f] || f).join(' / ') : '纯文本'}）${added.autoBucketPending ? ' · 后台自动分桶中…' : ''}`,
        )
      }
    }
  }

  async function handlePaste(event) {
    const targetEl = event.target
    if (targetEl?.closest?.('input, textarea, [contenteditable="true"], .qc-chat-pane')) return
    const dt = event.clipboardData
    if (!dt) return
    if (dt.files && dt.files.length > 0) {
      event.preventDefault()
      await uploadBrowserFiles(dt.files)
      return
    }
    const html = dt.getData('text/html')
    const text = dt.getData('text/plain')
    if (!html && !text) return
    event.preventDefault()
    await addDroppedOrPastedText(html, text, '直接粘贴')
  }

  function isInternalItemDrag(event) {
    if (draggingItemRef.current) return true
    const types = event?.dataTransfer?.types
    return Boolean(types && Array.from(types).includes(CLIP_ITEM_DRAG_MIME))
  }

  function handleDragStartItem(info) {
    draggingItemRef.current = info
    setDraggingItem(info)
    setDragActive(false)
    dragDepthRef.current = 0
  }

  function handleDragEndItem() {
    draggingItemRef.current = null
    setDraggingItem(null)
    setDropBasketId('')
  }

  function extractDraggedItemPayload(event) {
    try {
      const raw = event?.dataTransfer?.getData(CLIP_ITEM_DRAG_MIME)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed?.basketId && parsed?.itemId) return parsed
      }
    } catch {
      // Fallback to in-memory ref
    }
    return draggingItemRef.current
  }

  async function moveItemToBasket(payload, targetBasketId, { createNew = false } = {}) {
    if (!payload?.basketId || !payload?.itemId) return
    if (!createNew && targetBasketId === payload.basketId) return
    const res = await runAction('moveItem', {
      fromBasketId: payload.basketId,
      toBasketId: createNew ? '' : targetBasketId,
      itemId: payload.itemId,
      createNew,
    })
    if (res?.movedTo) {
      setLastMovedTarget(res.movedTo)
      const label = res.movedTo.createdNew
        ? `已新建收集篮并移入「${res.movedTo.title}」`
        : `已移动到「${res.movedTo.title}」（共 ${res.movedTo.count} 条）`
      showTransientNotice(label, res.undoId ? { id: res.undoId, summary: label } : null, 4500)
    }
  }

  function handleBasketPillDragOver(event, targetId) {
    if (!isInternalItemDrag(event)) return
    const src = draggingItemRef.current
    if (targetId !== '__new__' && src?.basketId === targetId) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    if (dropBasketId !== targetId) setDropBasketId(targetId)
  }

  function handleBasketPillDragLeave(event, targetId) {
    if (!isInternalItemDrag(event)) return
    event.stopPropagation()
    if (event.currentTarget.contains(event.relatedTarget)) return
    setDropBasketId((cur) => (cur === targetId ? '' : cur))
  }

  async function handleBasketPillDrop(event, targetId) {
    if (!isInternalItemDrag(event)) return
    event.preventDefault()
    event.stopPropagation()
    const payload = extractDraggedItemPayload(event)
    handleDragEndItem()
    await moveItemToBasket(payload, targetId === '__new__' ? '' : targetId, {
      createNew: targetId === '__new__',
    })
  }

  function handleBasketDragEnter(event) {
    if (isInternalItemDrag(event)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setDragActive(true)
  }

  function handleBasketDragOver(event) {
    if (isInternalItemDrag(event)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    if (!dragActive) setDragActive(true)
  }

  function handleBasketDragLeave(event) {
    if (isInternalItemDrag(event)) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragActive(false)
  }

  async function handleBasketDrop(event) {
    if (isInternalItemDrag(event)) {
      event.preventDefault()
      handleDragEndItem()
      return
    }
    event.preventDefault()
    dragDepthRef.current = 0
    setDragActive(false)
    const dt = event.dataTransfer
    if (!dt) return
    if (dt.files && dt.files.length > 0) {
      await uploadBrowserFiles(dt.files)
      return
    }
    const html = dt.getData('text/html')
    const uri = dt.getData('text/uri-list')
    const text = dt.getData('text/plain') || uri
    if (!html && !text) return
    await addDroppedOrPastedText(html, text, '拖拽入篮')
  }

  async function addManual() {
    if (!manualText.trim()) return
    const added = await runAction(
      'add',
      {
        markdown: manualText,
        text: manualText,
        appName: '手动输入',
        basketId: basket?.id,
      },
      '已添加自定义片段',
    )
    if (added) {
      setManualText('')
      setManualOpen(false)
    }
  }

  function moveItem(from, to) {
    if (!basket || to < 0 || to >= basket.items.length) return
    const ids = basket.items.map((x) => x.id)
    const [moved] = ids.splice(from, 1)
    ids.splice(to, 0, moved)
    runAction('reorder', { basketId: basket.id, ids })
  }

  function startSplitDrag(event) {
    if (!compact || !rootRef.current) return
    event.preventDefault()
    const bodyEl = rootRef.current.querySelector('.qc-body')
    if (!bodyEl) return
    const horizontal = bodyEl.clientWidth >= 840
    const rect = bodyEl.getBoundingClientRect()
    const onMove = (e) => {
      const pct = horizontal
        ? ((e.clientX - rect.left) / rect.width) * 100
        : ((e.clientY - rect.top) / rect.height) * 100
      const clamped = Math.max(24, Math.min(76, Math.round(pct)))
      setSplitRatio(clamped)
      localStorage.setItem('siling.clip.splitRatio', String(clamped))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  function openSavedNote(receipt) {
    if (compact) {
      window.open(window.location.origin + '/', '_blank', 'noopener')
      return
    }
    if (receipt.target === 'notes') onOpenNotes?.(receipt.id, receipt)
    else if (receipt.target === 'journal') onOpenJournal?.(receipt.id, receipt)
    else if (receipt.target === 'research-notes') {
      if (onOpenResearchNote) {
        onOpenResearchNote(receipt)
      } else {
        setLocalResearchNote(receipt)
        setLocalRnState({ loading: true, note: null, error: '' })
        clipApi(binding, 'readNote', { target: 'research-notes', id: receipt.id })
          .then((res) => setLocalRnState({ loading: false, note: res.note || null, error: '' }))
          .catch((err) => setLocalRnState({ loading: false, note: null, error: err?.message || '读取失败' }))
      }
    }
  }

  const resolvedChatId = chatOverride || basket?.chatSessionId || ''
  useEffect(() => {
    if (resolvedChatId) onActiveChatChange?.(resolvedChatId)
  }, [resolvedChatId, onActiveChatChange])
  useEffect(() => {
    if (basket) {
      onBasketChange?.({
        basket,
        config,
        root,
        resolvedChatId,
      })
    }
  }, [basket, config, root, resolvedChatId, onBasketChange])
  const chatSession = useMemo(
    () => (resolvedChatId && root ? { id: resolvedChatId, root } : null),
    [resolvedChatId, root],
  )

  return (
    <div
      ref={rootRef}
      className={'qc-shell' + (compact ? ' qc-compact' : ' qc-full') + (embedded ? ' is-embedded' : '')}
      data-agent-enabled={config?.agentEnabled ? 'true' : 'false'}
      style={{ '--qc-split': splitRatio + '%' }}
      onPaste={handlePaste}
    >
      {!embedded && (
      <header className="qc-topbar">
        <div className="qc-topbar-left">
          {!embedded && (
            <strong className="qc-brand-title">
              随手剪藏
              {basket && <span className="qc-count-pill">{basket.items.length}</span>}
            </strong>
          )}
          {embedded && basket && <span className="qc-count-pill" title="当前篮片段数">{basket.items.length} 条</span>}
          {data?.baskets && (
            <select
              className="qc-basket-select"
              aria-label="切换收集篮"
              value={basket?.id || ''}
              onChange={(e) => runAction('selectBasket', { basketId: e.target.value })}
            >
              {data.baskets.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.status === 'archived' ? '[已归档] ' : ''}
                  {b.title}（{b.count} 条）
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            disabled={busy}
            title="归档当前篮子并新建空收集篮"
            onClick={() => runAction('newBasket', { archiveCurrent: true }, '已开启新收集篮')}
          >
            ＋新篮
          </button>
        </div>

        <div className="qc-topbar-right">
          {basket && (
            <>
              <select
                aria-label="默认落点"
                title="选择笔记落点（普通笔记 / 具身日志 / 研究笔记库 / 自动推荐）"
                value={basket.target}
                onChange={(e) => runAction('setOptions', { basketId: basket.id, target: e.target.value })}
              >
                {TARGET_OPTIONS.map((t) => (
                  <option key={t.id} value={t.id}>
                    落点：{t.short}
                  </option>
                ))}
              </select>
              {(basket.target === 'notes' || basket.target === 'journal' || basket.target === 'auto') && (
                <select
                  aria-label="笔记分类"
                  value={basket.group}
                  onChange={(e) => runAction('setOptions', { basketId: basket.id, group: e.target.value })}
                >
                  {GROUP_OPTIONS.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          {config && (
            <button
              type="button"
              aria-pressed={config.agentEnabled}
              title="开启或关闭剪藏 Agent 对话助手"
              onClick={() => {
                const next = !config.agentEnabled
                runAction('config', { agentEnabled: next })
                if (next && !compact) onOpenAssistant?.()
              }}
            >
              {config.agentEnabled ? '✦ Agent 开' : 'Agent 关'}
            </button>
          )}
          {!compact && !embedded && config?.agentEnabled && onOpenAssistant && (
            <button type="button" onClick={onOpenAssistant} title="唤出或聚焦右下角浮动/贴边「剪藏对话」窗口">
              剪藏对话
            </button>
          )}
          {autoBucketCfg && (
            <button
              type="button"
              className={'qc-ab-status-pill' + (autoBucketCfg.enabled ? ' is-on' : '')}
              title={
                autoBucketCfg.enabled
                  ? `自动分桶已开启（${autoBucketCfg.mode === 'rules-only' ? '仅规则' : autoBucketCfg.source}）· 点击调整模型与规则`
                  : '点击配置自动分桶、模型来源与分桶规则'
              }
              onClick={() => setBucketModalState({ open: true, tab: 'settings' })}
            >
              {autoBucketCfg.enabled ? '✦ 自动分桶开' : '自动分桶'}
            </button>
          )}
          <PromptPin id="clip.chat" label="随手剪藏 Prompt" />
          <button
            type="button"
            title={compact ? '打开分桶与模型设置' : '在 Siling 设置中管理随手剪藏选项'}
            onClick={() => {
              if (compact) setBucketModalState({ open: true, tab: 'settings' })
              else openWorkspaceSettings({ workspace: 'library', tab: 'ws-library', section: 'clip' })
            }}
          >
            ⚙
          </button>
          {compact && (
            <a
              className="qc-expand-link"
              href={window.location.origin + '/'}
              target="_blank"
              rel="noreferrer"
              title="在浏览器完整工作台中打开"
            >
              工作台 ↗
            </a>
          )}
        </div>
      </header>
      )}

      {error && (
        <div className="lw-error qc-banner" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')}>
            关闭
          </button>
        </div>
      )}

      {notice && (
        <div className="qc-notice" role="status">
          <span>{notice}</span>
          <div className="qc-notice-actions">
            {lastUndoAction?.id && (
              <button
                type="button"
                className="qc-notice-action"
                disabled={busy}
                onClick={() => handleUndoMove(lastUndoAction.id)}
              >
                撤销
              </button>
            )}
            {lastMovedTarget && lastMovedTarget.id && lastMovedTarget.id !== basket?.id && (
              <button
                type="button"
                className="qc-notice-action"
                onClick={() => {
                  const targetId = lastMovedTarget.id
                  setLastMovedTarget(null)
                  setNotice('')
                  runAction('selectBasket', { basketId: targetId })
                }}
              >
                前往查看 ↗
              </button>
            )}
          </div>
        </div>
      )}

      {!data ? (
        <p className="lw-loading" role="status">
          正在连接随手剪藏收集篮…
        </p>
      ) : (
        <div className="qc-body">
          <section
            className={'qc-basket-pane' + (dragActive ? ' is-drop-active' : '')}
            aria-label="片段收集篮"
            onDragEnter={handleBasketDragEnter}
            onDragOver={handleBasketDragOver}
            onDragLeave={handleBasketDragLeave}
            onDrop={handleBasketDrop}
          >
            {dragActive && (
              <div className="qc-drop-overlay" aria-hidden="true">
                <span>松手将文档或本地路径链接加入收集篮</span>
              </div>
            )}
            {data?.baskets && (
              <LibraryDocumentTabs
                className={'qc-basket-strip' + (draggingItem ? ' is-card-dragging' : '')}
                label="收集篮列表（可将卡片拖入目标篮）"
                activeId={basket?.id || ''}
                items={stripBaskets.map((b) => {
                  const isCurrent = b.id === basket?.id
                  const isDropTarget = Boolean(draggingItem && !isCurrent)
                  const isHovering = dropBasketId === b.id
                  return {
                    id: b.id,
                    kind: 'basket',
                    dataAttrs: { 'data-basket-drop-id': b.id },
                    label: b.title || '未命名篮',
                    badge: b.status === 'archived' ? '归档' : undefined,
                    badgeTone: b.status === 'archived' ? 'muted' : undefined,
                    count: b.count,
                    closable: false,
                    dropReady: isDropTarget,
                    dropHover: isHovering,
                    titleAttr: isDropTarget
                      ? `松手将片段移入「${b.title}」`
                      : `${b.status === 'archived' ? '[已归档] ' : ''}${b.title}（${b.count} 条）${b.description ? '\n' + b.description : ''}`,
                    onDragOver: (e) => handleBasketPillDragOver(e, b.id),
                    onDragEnter: (e) => handleBasketPillDragOver(e, b.id),
                    onDragLeave: (e) => handleBasketPillDragLeave(e, b.id),
                    onDrop: (e) => handleBasketPillDrop(e, b.id),
                  }
                })}
                onSelect={(nextId) => {
                  if (nextId !== basket?.id) {
                    setLastMovedTarget(null)
                    runAction('selectBasket', { basketId: nextId })
                  }
                }}
                actions={
                  <div className="qc-basket-strip-actions">
                    {data.baskets.length > 6 && (
                      <input
                        className="qc-basket-strip-search"
                        aria-label="筛选收集篮"
                        placeholder="搜桶…"
                        value={stripQuery}
                        onChange={(e) => setStripQuery(e.target.value)}
                      />
                    )}
                    {archivedCount > 0 && (
                      <button
                        type="button"
                        className="qc-basket-filter-btn"
                        aria-pressed={!showArchivedStrip}
                        title={showArchivedStrip ? '隐藏已归档收集篮' : `显示已归档收集篮（${archivedCount} 个）`}
                        onClick={() => setShowArchivedStrip((v) => !v)}
                      >
                        {showArchivedStrip ? '隐藏归档' : `归档(${archivedCount})`}
                      </button>
                    )}
                    <button
                      type="button"
                      data-basket-drop-id="__new__"
                      className={
                        'qc-basket-new-btn' +
                        (draggingItem ? ' is-drop-ready' : '') +
                        (dropBasketId === '__new__' ? ' is-drop-hover' : '')
                      }
                      title={draggingItem ? '松手新建收集篮并移入此片段' : '归档当前篮子并新建空收集篮'}
                      disabled={busy && !draggingItem}
                      onClick={() => runAction('newBasket', { archiveCurrent: true }, '已开启新收集篮')}
                      onDragOver={(e) => handleBasketPillDragOver(e, '__new__')}
                      onDragEnter={(e) => handleBasketPillDragOver(e, '__new__')}
                      onDragLeave={(e) => handleBasketPillDragLeave(e, '__new__')}
                      onDrop={(e) => handleBasketPillDrop(e, '__new__')}
                    >
                      {draggingItem ? '＋ 拖此建新篮' : '＋ 新篮'}
                    </button>
                  </div>
                }
              />
            )}

            <div className={'qc-basket-toolbar' + (embedded ? ' is-embedded' : '')}>
              <div className="qc-toolbar-group">
                <button type="button" onClick={() => setManualOpen((v) => !v)}>
                  {manualOpen ? '取消贴入' : embedded ? '＋贴入' : '＋手动贴入'}
                </button>
                <button
                  type="button"
                  className="qc-bucket-trigger-btn"
                  disabled={busy || !basket.items.length}
                  data-open-smart-bucket=""
                  title="用本地规则或选定 AI 模型为当前篮预览并自动分桶"
                  onClick={() => setBucketModalState({ open: true, tab: 'smart' })}
                >
                  ✦ 智能分桶
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-open-bucket-manager=""
                  title="管理收集篮（重命名/主题说明/合并/归档/删除）、分桶规则与模型来源"
                  onClick={() => setBucketModalState({ open: true, tab: 'manage' })}
                >
                  管理桶
                </button>
                <button
                  type="button"
                  disabled={!basket.items.length}
                  aria-pressed={directSaveOpen}
                  onClick={() => setDirectSaveOpen((v) => !v)}
                >
                  {embedded ? '保存' : '直接保存'}
                </button>
                {embedded && basket && (
                  <select
                    className="qc-embedded-target"
                    aria-label="默认落点"
                    title="选择笔记落点（普通笔记 / 具身日志 / 研究笔记库 / 自动推荐）"
                    value={basket.target}
                    onChange={(e) => runAction('setOptions', { basketId: basket.id, target: e.target.value })}
                  >
                    {TARGET_OPTIONS.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.short}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="qc-toolbar-group">
                {lastUndoAction?.id && !notice && (
                  <button
                    type="button"
                    disabled={busy}
                    title={lastUndoAction.summary || '撤销上次分桶或移动'}
                    onClick={() => handleUndoMove(lastUndoAction.id)}
                  >
                    撤销
                  </button>
                )}
                {embedded ? (
                  <>
                    <button
                      ref={moreBtnRef}
                      type="button"
                      aria-haspopup="dialog"
                      aria-expanded={moreMenuOpen}
                      title="分类、多选、展开、刷新、清空与剪藏设置"
                      onClick={() => setMoreMenuOpen((v) => !v)}
                    >
                      ⋯
                    </button>
                    <LibraryActionPopover
                      open={moreMenuOpen}
                      anchorEl={moreBtnRef.current}
                      onClose={() => setMoreMenuOpen(false)}
                      label="随手剪藏更多操作"
                    >
                      {basket && (basket.target === 'notes' || basket.target === 'journal' || basket.target === 'auto') && (
                        <>
                          <label className="lib-pop-field">
                            <span>笔记分类</span>
                            <select
                              aria-label="笔记分类"
                              value={basket.group}
                              onChange={(e) => runAction('setOptions', { basketId: basket.id, group: e.target.value })}
                            >
                              {GROUP_OPTIONS.map((g) => (
                                <option key={g} value={g}>
                                  {g}
                                </option>
                              ))}
                            </select>
                          </label>
                          <div className="lib-pop-divider" />
                        </>
                      )}
                      <div className="lib-pop-group">
                        {basket.items.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreMenuOpen(false)
                              setMultiSelectMode((v) => {
                                if (v) setSelectedItemIds([])
                                return !v
                              })
                            }}
                          >
                            {multiSelectMode ? '退出多选' : '多选片段'}
                          </button>
                        )}
                        {basket.items.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreMenuOpen(false)
                              setExpandAllSignal((prev) => ({
                                version: prev.version + 1,
                                expanded: !prev.expanded,
                              }))
                            }}
                          >
                            {expandAllSignal.expanded ? '全部切回预览' : '全部展开'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setMoreMenuOpen(false)
                            void sync(true)
                          }}
                        >
                          刷新收集篮
                        </button>
                        {config && (
                          <button
                            type="button"
                            onClick={() => {
                              const next = !config.agentEnabled
                              void runAction('config', { agentEnabled: next })
                              setMoreMenuOpen(false)
                              if (next) onOpenAssistant?.()
                            }}
                          >
                            {config.agentEnabled ? '✦ 关闭剪藏 Agent' : '开启剪藏 Agent'}
                          </button>
                        )}
                        {autoBucketCfg && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreMenuOpen(false)
                              setBucketModalState({ open: true, tab: 'settings' })
                            }}
                          >
                            {autoBucketCfg.enabled ? '✦ 自动分桶设置（已开）' : '自动分桶设置'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setMoreMenuOpen(false)
                            openWorkspaceSettings({ workspace: 'library', tab: 'ws-library', section: 'clip' })
                          }}
                        >
                          剪藏全局设置
                        </button>
                        <button
                          type="button"
                          className="qc-danger-btn"
                          disabled={busy || !basket.items.length}
                          onClick={() => {
                            setMoreMenuOpen(false)
                            if (window.confirm('清空当前收集篮里的所有片段？')) {
                              void runAction('clear', { basketId: basket.id }, '已清空收集篮')
                            }
                          }}
                        >
                          清空收集篮
                        </button>
                      </div>
                      <div className="lib-pop-divider" />
                      <div className="lib-pop-pins">
                        <PromptPin id="clip.chat" label="随手剪藏 Prompt" />
                      </div>
                    </LibraryActionPopover>
                  </>
                ) : (
                  <>
                    {basket.items.length > 0 && (
                      <button
                        type="button"
                        aria-pressed={multiSelectMode}
                        onClick={() => {
                          setMultiSelectMode((v) => {
                            if (v) setSelectedItemIds([])
                            return !v
                          })
                        }}
                      >
                        {multiSelectMode ? '退出多选' : '多选'}
                      </button>
                    )}
                    {basket.items.length > 0 && (
                      <button
                        type="button"
                        title={expandAllSignal.expanded ? '全部切回前段预览' : '展开篮内所有片段全部内容'}
                        onClick={() =>
                          setExpandAllSignal((prev) => ({
                            version: prev.version + 1,
                            expanded: !prev.expanded,
                          }))
                        }
                      >
                        {expandAllSignal.expanded ? '全部预览' : '全部展开'}
                      </button>
                    )}
                    <button type="button" disabled={busy} onClick={() => sync(true)}>
                      刷新
                    </button>
                    <button
                      type="button"
                      disabled={busy || !basket.items.length}
                      onClick={() => {
                        if (window.confirm('清空当前收集篮里的所有片段？')) {
                          runAction('clear', { basketId: basket.id }, '已清空收集篮')
                        }
                      }}
                    >
                      清空
                    </button>
                  </>
                )}
              </div>
            </div>

            {multiSelectMode && basket.items.length > 0 && (
              <div className="qc-batch-bar" role="region" aria-label="批量分桶操作">
                <div className="qc-toolbar-group">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedItemIds(
                        selectedItemIds.length === basket.items.length ? [] : basket.items.map((x) => x.id),
                      )
                    }
                  >
                    {selectedItemIds.length === basket.items.length ? '取消全选' : '全选'}
                  </button>
                  <span className="qc-batch-count">已选 {selectedItemIds.length} 条</span>
                </div>
                <div className="qc-toolbar-group">
                  <select
                    aria-label="批量移入目标桶"
                    value={batchTargetId}
                    onChange={(e) => setBatchTargetId(e.target.value)}
                  >
                    <option value="">移至已有桶…</option>
                    {(data?.baskets || [])
                      .filter((b) => b.id !== basket.id)
                      .map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.status === 'archived' ? '[归档] ' : ''}
                          {b.title}（{b.count}）
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy || !selectedItemIds.length || !batchTargetId}
                    onClick={() => handleBatchMove({ createNew: false })}
                  >
                    移动
                  </button>
                  <input
                    className="qc-batch-new-input"
                    aria-label="批量新建桶名称"
                    placeholder="新桶名…"
                    value={batchNewTitle}
                    onChange={(e) => setBatchNewTitle(e.target.value)}
                  />
                  <button
                    type="button"
                    disabled={busy || !selectedItemIds.length || !batchNewTitle.trim()}
                    onClick={() => handleBatchMove({ createNew: true })}
                  >
                    新建移入
                  </button>
                  <button
                    type="button"
                    disabled={busy || !selectedItemIds.length}
                    onClick={() => setBucketModalState({ open: true, tab: 'smart' })}
                  >
                    ✦ AI分桶
                  </button>
                  <button
                    type="button"
                    className="qc-danger-btn"
                    disabled={busy || !selectedItemIds.length}
                    onClick={handleBatchRemove}
                  >
                    移除
                  </button>
                </div>
              </div>
            )}

            {basket.savedLinks?.length > 0 && (
              <div className="qc-saved-strip" aria-label="本篮已保存笔记">
                <span className="qc-saved-label">已保存 ({basket.savedLinks.length})</span>
                {(savedLinksExpanded ? basket.savedLinks : basket.savedLinks.slice(0, 6)).map((link, idx) => (
                  <button
                    key={`${link.target}:${link.id}:${idx}`}
                    type="button"
                    className="qc-saved-pill"
                    title={`${link.targetLabel || link.target} · ${link.title}（点击打开并切到该笔记的独立会话）`}
                    onClick={() => openSavedNote(link)}
                  >
                    ✓ {link.targetLabel || (link.target === 'journal' ? '日志' : link.target === 'research-notes' ? '研究笔记' : '笔记')} · {link.title}
                  </button>
                ))}
                {basket.savedLinks.length > 6 && (
                  <button
                    type="button"
                    className="qc-saved-more"
                    onClick={() => setSavedLinksExpanded((v) => !v)}
                  >
                    {savedLinksExpanded ? '收起' : `展开全部 ${basket.savedLinks.length} 篇`}
                  </button>
                )}
              </div>
            )}

            {basket.proposal && (
              <ProposalPanel
                proposal={basket.proposal}
                busy={busy}
                onSave={(payload) =>
                  runAction('saveProposal', { basketId: basket.id, ...payload }, '笔记已保存')
                }
                onDismiss={(proposalId) => runAction('dismissProposal', { basketId: basket.id, proposalId })}
              />
            )}

            {directSaveOpen && (
              <DirectSaveDrawer
                binding={binding}
                basket={basket}
                busy={busy}
                onClose={() => setDirectSaveOpen(false)}
                onQuickSave={async (payload) => {
                  const res = await runAction('quickSave', { basketId: basket.id, ...payload }, '笔记已直接保存')
                  if (res) setDirectSaveOpen(false)
                }}
              />
            )}

            {manualOpen && (
              <div className="qc-manual-box">
                <textarea
                  rows={4}
                  aria-label="手动输入或粘贴 Markdown 片段"
                  placeholder="输入一段笔记或粘贴 Markdown / 表格内容（也可直接在页面空白处 ⌘V 粘贴富文本）…"
                  value={manualText}
                  onChange={(e) => setManualText(e.target.value)}
                />
                <div className="qc-edit-bar">
                  <button
                    type="button"
                    className="lw-primary"
                    disabled={busy || !manualText.trim()}
                    onClick={addManual}
                  >
                    加入收集篮
                  </button>
                  <button type="button" onClick={() => setManualOpen(false)}>
                    取消
                  </button>
                </div>
              </div>
            )}

            <div className="qc-cards">
              {basket.items.length === 0 ? (
                <div className="qc-empty">
                  <p>
                    <strong>收集篮还是空的</strong>
                  </p>
                  <p>
                    在 Codex / Antigravity / Claude Code / ChatGPT 里划词后按 <strong><kbd>⌥C</kbd></strong> 静默连收多段，或直接把
                    <strong> PDF / Word / Markdown / 图片 / Antigravity <code>@[路径:行号]</code> 链接</strong> 拖到桌面悬浮栏或此区域即可入篮；也可按{' '}
                    <strong><kbd>⌥X</kbd></strong> 切回工作台，或按 <kbd>⌘V</kbd> 粘贴富文本与文件。
                  </p>
                </div>
              ) : (
                basket.items.map((item, idx) => (
                  <ClipCard
                    key={item.id}
                    item={item}
                    basketId={basket.id}
                    baskets={data?.baskets || []}
                    binding={binding}
                    cardMap={cardMap}
                    onOpenPaper={onOpenPaper}
                    onQuickAddPaper={onQuickAddPaper}
                    onOpenWebUrl={onOpenWebUrl}
                    index={idx}
                    total={basket.items.length}
                    multiSelect={multiSelectMode}
                    selected={selectedItemIds.includes(item.id)}
                    onToggleSelect={(id) =>
                      setSelectedItemIds((prev) =>
                        prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
                      )
                    }
                    onMoveToBasket={handleMoveItemMenu}
                    onClassified={(res) => {
                      handleApplySnapshot(res)
                      const target = res.lastTarget
                      if (target) {
                        setLastMovedTarget(target)
                        const msg = `已按推荐移入「${target.title}」`
                        showTransientNotice(msg, res.undoId ? { id: res.undoId, summary: msg } : null, 4500)
                      }
                    }}
                    busy={busy}
                    isDragging={draggingItem?.itemId === item.id}
                    expandAllSignal={expandAllSignal}
                    onDragStartItem={handleDragStartItem}
                    onDragEndItem={handleDragEndItem}
                    onMove={moveItem}
                    onUpdate={(itemId, patch) => runAction('updateItem', { basketId: basket.id, itemId, ...patch })}
                    onRemove={(itemId) => runAction('removeItem', { basketId: basket.id, itemId })}
                  />
                ))
              )}
            </div>
          </section>

          {compact && config.agentEnabled && (
            <>
              <div
                className="qc-splitter"
                role="separator"
                aria-label="调整收集篮与对话区比例"
                onPointerDown={startSplitDrag}
              />
              <section ref={chatWrapRef} className="qc-chat-pane" aria-label="随手剪藏 Agent 对话">
                <div className="qc-quick-prompts" role="group" aria-label="快捷整理指令">
                  {QUICK_PROMPTS.map((qp) => (
                    <button
                      key={qp.label}
                      type="button"
                      className="qc-prompt-chip"
                      onClick={() => {
                        if (!fillComposerInput(chatWrapRef.current, qp.text)) {
                          navigator.clipboard?.writeText(qp.text).catch(() => {})
                          setNotice('已复制提示词，请粘贴到下方输入框')
                        }
                      }}
                    >
                      {qp.label}
                    </button>
                  ))}
                </div>
                <div className="qc-chat-host">
                  {chatSession ? (
                    <AgentConversation
                      key={chatSession.id}
                      session={chatSession}
                      workspaceOrigin={{
                        workspace: 'library',
                        module: 'clip',
                        label: 'Library · 剪藏',
                        entityId: basket?.id || '',
                        entityTitle: basket ? `${basket.items.length} 条片段` : '随手剪藏',
                      }}
                      workspaceContext={{
                        workspace: 'library',
                        module: 'clip',
                        entityId: basket?.id || '',
                        entityTitle: basket?.title || (basket ? `${basket.items.length} 条片段` : '随手剪藏'),
                        extra: { chatSessionId: resolvedChatId },
                      }}
                    />
                  ) : (
                    <p className="lw-loading" role="status">
                      正在连接 Agent 会话…
                    </p>
                  )}
                </div>
              </section>
            </>
          )}
        </div>
      )}

      {!compact && showChat && data && (
        <PrimaryConversation>
          {config?.agentEnabled ? (
            <div ref={chatWrapRef} className="qc-primary-chat">
              {chatSession ? (
                <AgentConversation
                  key={chatSession.id}
                  session={chatSession}
                  workspaceOrigin={{
                    workspace: 'library',
                    module: 'clip',
                    label: 'Library · 剪藏',
                    entityId: basket?.id || '',
                    entityTitle: basket ? `${basket.items.length} 条片段` : '随手剪藏',
                  }}
                  workspaceContext={{
                    workspace: 'library',
                    module: 'clip',
                    entityId: basket?.id || '',
                    entityTitle: basket?.title || (basket ? `${basket.items.length} 条片段` : '随手剪藏'),
                    extra: { chatSessionId: resolvedChatId },
                  }}
                  contextStrip={
                    <div className="acw-ctx-row">
                      <span className="acw-ctx-tag">随手剪藏</span>
                      <span
                        className="acw-ctx-text is-strong"
                        title={
                          basket
                            ? `${basket.items.length} 条片段 · 落点：${TARGET_OPTIONS.find((t) => t.id === basket.target)?.short || basket.target}`
                            : '随手剪藏收集篮'
                        }
                      >
                        {basket
                          ? `${basket.items.length} 条片段 · ${TARGET_OPTIONS.find((t) => t.id === basket.target)?.short || basket.target}`
                          : '随手剪藏收集篮'}
                      </span>
                      <div className="acw-ctx-tools">
                        <PromptPin id="clip.chat" label="随手剪藏 Prompt" />
                      </div>
                    </div>
                  }
                  quickActions={QUICK_PROMPTS.map((qp, idx) => ({
                    id: `clip-qp-${idx}`,
                    label: qp.label,
                    mode: 'prefill',
                    prompt: qp.text,
                  }))}
                />
              ) : (
                <p className="acw-loading" role="status">
                  正在连接 Agent 会话…
                </p>
              )}
            </div>
          ) : (
            <div className="lw-connect">
              <p>当前已关闭「随手剪藏」Agent 对话，可在收集篮直接保存或点此重新开启。</p>
              <button
                type="button"
                className="lw-primary"
                disabled={busy}
                onClick={() => runAction('config', { agentEnabled: true })}
              >
                开启剪藏 Agent
              </button>
            </div>
          )}
        </PrimaryConversation>
      )}
      <ClipBucketModal
        open={bucketModalState.open}
        initialTab={bucketModalState.tab}
        binding={binding}
        data={data}
        selectedItemIds={selectedItemIds}
        onClose={() => setBucketModalState((s) => ({ ...s, open: false }))}
        onAppliedSnapshot={handleApplySnapshot}
        onNotify={(msg, undoInfo) => {
          showTransientNotice(msg, undoInfo, 5000)
        }}
      />
      {localResearchNote && (
        <DocumentDialog
          label="研究笔记预览"
          title={localRnState.note?.title || localResearchNote.title || '研究笔记'}
          closeLabel="关闭"
          close={() => setLocalResearchNote(null)}
        >
          {localRnState.loading && <p className="lw-loading" role="status">正在读取…</p>}
          {localRnState.error && <p className="lw-error" role="alert">{localRnState.error}</p>}
          {localRnState.note && <Markdown outline text={localRnState.note.body || ''} />}
        </DocumentDialog>
      )}
    </div>
  )
}
