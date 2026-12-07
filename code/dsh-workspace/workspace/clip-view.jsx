import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { diffLines } from 'diff'
import { AgentConversation, PrimaryConversation } from './agent-workspace.jsx'
import { Markdown } from './markdown.jsx'
import { PromptPin } from './prompt-inspector.jsx'
import { subscribeWorkspaceUpdates } from './uaw-api.mjs'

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
  const res = await fetch('api/library.clip', {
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

function ClipCard({ item, index, total, onUpdate, onRemove, onMove, busy }) {
  const [editing, setEditing] = useState(false)
  const [noteOpen, setNoteOpen] = useState(Boolean(item.note))
  const [collapsed, setCollapsed] = useState(false)
  const [draftMd, setDraftMd] = useState(item.markdown)
  const [draftNote, setDraftNote] = useState(item.note || '')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setDraftMd(item.markdown)
    setDraftNote(item.note || '')
  }, [item.id, item.markdown, item.note])

  const previewLine = useMemo(() => {
    return item.markdown.replace(/\s+/g, ' ').trim().slice(0, 110)
  }, [item.markdown])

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

  return (
    <article className="qc-card" data-collapsed={collapsed || undefined}>
      <header className="qc-card-head">
        <div className="qc-card-meta">
          <button
            type="button"
            className="qc-collapse-btn"
            aria-expanded={!collapsed}
            title={collapsed ? '展开片段' : '折叠片段'}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? '▸' : '▾'}
          </button>
          <span className="qc-index">#{index + 1}</span>
          <span className="qc-source-badge" title={item.source?.windowTitle || item.source?.appName || ''}>
            {item.source?.label || '摘录'}
          </span>
          {(item.features || []).slice(0, 4).map((f) => (
            <span key={f} className="qc-feature-tag">
              {FEATURE_LABELS[f] || f}
            </span>
          ))}
          <time className="qc-time">{formatClock(item.createdAt)}</time>
        </div>
        <div className="qc-card-actions">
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
              setCollapsed(false)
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

      {item.source?.windowTitle && !collapsed && (
        <div className="qc-card-sub">
          <span title={item.source.windowTitle}>{item.source.windowTitle}</span>
          {item.source.url && (
            <a href={item.source.url} target="_blank" rel="noreferrer">
              来源链接 ↗
            </a>
          )}
        </div>
      )}

      {collapsed ? (
        <div className="qc-card-collapsed" onClick={() => setCollapsed(false)}>
          {previewLine}
          {item.markdown.length > 110 ? '…' : ''}
        </div>
      ) : editing ? (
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
        <div className="qc-card-body">
          <Markdown text={item.markdown} />
        </div>
      )}

      {noteOpen && (
        <div className="qc-card-note">
          <input
            aria-label="给这条片段加一句批注"
            placeholder="补充你对这段的判断、疑问或待核对点…"
            value={draftNote}
            onChange={(e) => setDraftNote(e.target.value)}
            onBlur={saveNoteOnly}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                saveNoteOnly()
              }
            }}
          />
        </div>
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
        <div className="qc-proposal-tabs" role="tablist">
          <button type="button" aria-pressed={tab === 'preview'} onClick={() => setTab('preview')}>
            预览
          </button>
          <button type="button" aria-pressed={tab === 'edit'} onClick={() => setTab('edit')}>
            编辑
          </button>
          {proposal.mode !== 'create' && (
            <button type="button" aria-pressed={tab === 'diff'} onClick={() => setTab('diff')}>
              差异 Diff
            </button>
          )}
        </div>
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
  chatOverride = '',
  onActiveChatChange,
  SessionProvider,
  renderSlot,
  compact = false,
  onOpenNotes,
  onOpenJournal,
  onOpenAssistant,
  onConfigChange,
}) {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [directSaveOpen, setDirectSaveOpen] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [manualText, setManualText] = useState('')
  const [splitRatio, setSplitRatio] = useState(() => {
    const saved = Number(localStorage.getItem('library.clip.splitRatio'))
    return Number.isFinite(saved) && saved >= 24 && saved <= 76 ? saved : 48
  })
  const knownRevision = useRef(-1)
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
    window.addEventListener('library:clip-updated', onUpdated)
    window.addEventListener('library:clip-config-changed', onUpdated)
    window.addEventListener('library:clip-focus-input', onFocusInput)
    window.addEventListener('focus', onFocus)
    return () => {
      ac.abort()
      clearInterval(timer)
      unsubWs()
      window.removeEventListener('library:clip-updated', onUpdated)
      window.removeEventListener('library:clip-config-changed', onUpdated)
      window.removeEventListener('library:clip-focus-input', onFocusInput)
      window.removeEventListener('focus', onFocus)
    }
  }, [sync])

  const basket = data?.basket
  const config = data?.config
  const root = data?.root || ''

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

  async function handlePaste(event) {
    const targetEl = event.target
    if (targetEl?.closest?.('input, textarea, [contenteditable="true"], .qc-chat-pane')) return
    const dt = event.clipboardData
    if (!dt) return
    const html = dt.getData('text/html')
    const text = dt.getData('text/plain')
    if (!html && !text) return
    event.preventDefault()
    const added = await runAction('add', {
      html,
      text,
      appName: '直接粘贴',
      basketId: basket?.id,
    })
    if (added) {
      setNotice(`已加入 #${added.count}（${added.features?.length ? added.features.map((f) => FEATURE_LABELS[f] || f).join(' / ') : '纯文本'}）`)
    }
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
      localStorage.setItem('library.clip.splitRatio', String(clamped))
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
    if (receipt.target === 'notes') onOpenNotes?.(receipt.id)
    else if (receipt.target === 'journal') onOpenJournal?.(receipt.id)
  }

  const resolvedChatId = chatOverride || basket?.chatSessionId || ''
  useEffect(() => {
    if (resolvedChatId) onActiveChatChange?.(resolvedChatId)
  }, [resolvedChatId, onActiveChatChange])
  const chatSession = useMemo(
    () => (resolvedChatId && root ? { id: resolvedChatId, root } : null),
    [resolvedChatId, root],
  )

  return (
    <div
      ref={rootRef}
      className={'qc-shell' + (compact ? ' qc-compact' : ' qc-full')}
      data-agent-enabled={config?.agentEnabled ? 'true' : 'false'}
      style={{ '--qc-split': splitRatio + '%' }}
      onPaste={handlePaste}
    >
      <header className="qc-topbar">
        <div className="qc-topbar-left">
          <strong className="qc-brand-title">
            随手剪藏
            {basket && <span className="qc-count-pill">{basket.items.length}</span>}
          </strong>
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
          {!compact && config?.agentEnabled && onOpenAssistant && (
            <button type="button" onClick={onOpenAssistant} title="唤出或聚焦右下角浮动/贴边「剪藏对话」窗口">
              剪藏对话
            </button>
          )}
          <PromptPin id="clip.chat" label="随手剪藏 Prompt" />
          <button
            type="button"
            aria-expanded={settingsOpen}
            title="功能开关与快捷键设置"
            onClick={() => setSettingsOpen((v) => !v)}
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

      {settingsOpen && config && (
        <section className="qc-settings" aria-label="随手剪藏可选设置">
          <div className="qc-settings-grid">
            <label className="qc-toggle">
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(e) => runAction('config', { enabled: e.target.checked })}
              />
              <span>
                <b>启用随手剪藏功能</b>
                <small>关闭后隐藏工作台顶栏入口并暂停全局快捷键收词</small>
              </span>
            </label>
            <label className="qc-toggle">
              <input
                type="checkbox"
                checked={config.agentEnabled}
                onChange={(e) => runAction('config', { agentEnabled: e.target.checked })}
              />
              <span>
                <b>内嵌 Agent Chat（DeepSeek Harness）</b>
                <small>关闭后退化为极简纯收集篮 + 一键直接保存</small>
              </span>
            </label>
            <label className="qc-toggle">
              <input
                type="checkbox"
                checked={config.autoClearAfterSave}
                onChange={(e) => runAction('config', { autoClearAfterSave: e.target.checked })}
              />
              <span>
                <b>保存后自动归档并开启新篮</b>
                <small>落盘后保留历史篮子记录，同时切出空白篮准备下一轮</small>
              </span>
            </label>
            <label className="qc-toggle">
              <input
                type="checkbox"
                checked={config.preserveSourceMeta}
                onChange={(e) => runAction('config', { preserveSourceMeta: e.target.checked })}
              />
              <span>
                <b>自动附带来源 App 与链接元信息</b>
                <small>在直存笔记中保留来源窗口标题、URL 与收集时间</small>
              </span>
            </label>
          </div>
          <div className="qc-shortcuts-bar">
            <span>原生菜单栏快捷键：</span>
            <kbd>⌥C</kbd> 静默收集划词
            <kbd>⌥X</kbd> 唤出 Web 工作台
            <kbd>⌥V</kbd> 零权限收集当前剪贴板
            <kbd>⌘V</kbd> 窗口内直接粘贴富文本
          </div>
        </section>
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
          {notice}
        </div>
      )}

      {!data ? (
        <p className="lw-loading" role="status">
          正在连接随手剪藏收集篮…
        </p>
      ) : (
        <div className="qc-body">
          <section className="qc-basket-pane" aria-label="片段收集篮">
            <div className="qc-basket-toolbar">
              <div className="qc-toolbar-group">
                <button type="button" onClick={() => setManualOpen((v) => !v)}>
                  {manualOpen ? '取消手动添加' : '＋手动贴入'}
                </button>
                <button
                  type="button"
                  disabled={!basket.items.length}
                  aria-pressed={directSaveOpen}
                  onClick={() => setDirectSaveOpen((v) => !v)}
                >
                  直接保存
                </button>
              </div>
              <div className="qc-toolbar-group">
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
              </div>
            </div>

            {basket.savedLinks?.length > 0 && (
              <div className="qc-saved-strip">
                <span>已保存：</span>
                {basket.savedLinks.slice(0, 3).map((link, idx) => (
                  <button
                    key={link.id + idx}
                    type="button"
                    className="qc-saved-pill"
                    onClick={() => openSavedNote(link)}
                  >
                    ✓ {link.targetLabel} · {link.title}
                  </button>
                ))}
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
                    在 Codex / Antigravity / Claude Code / ChatGPT 里划词后按 <strong><kbd>⌥C</kbd></strong> 静默连收多段，按{' '}
                    <strong><kbd>⌥X</kbd></strong> 随时切回 Web 工作台（也可先 <kbd>⌘C</kbd> 复制再按 <kbd>⌥V</kbd> 免权限入篮，或直接在此按{' '}
                    <kbd>⌘V</kbd> 粘贴富文本，自动保留表格、代码与公式）。
                  </p>
                </div>
              ) : (
                basket.items.map((item, idx) => (
                  <ClipCard
                    key={item.id}
                    item={item}
                    index={idx}
                    total={basket.items.length}
                    busy={busy}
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

      {!compact && data && (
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
    </div>
  )
}
