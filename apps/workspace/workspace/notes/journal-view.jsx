import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { DocumentDialog, SearchField } from '../shell/workbench.jsx'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { Markdown } from '../shared/markdown.jsx'
import { AgentConversation, PrimaryConversation } from '../shell/agent-workspace.jsx'
import { subscribeWorkspaceUpdates } from '../agents/uaw-api.mjs'
import { PromptPin } from '../library/prompt-inspector.jsx'
import { LibraryStripTabs } from '../library/library-tabs.jsx'
import { createLazyChunkComponent } from '../shared/lazy-chunk.mjs'

const JournalEditor = createLazyChunkComponent('editors', 'JournalEditor', { label: 'Markdown 编辑器' })
import { dropJournalBuffer, journalBuffer } from './journal-buffer.mjs'
import { validateExcerpts, excerptLimit } from './journal-excerpts.mjs'

const groups = ['每日日志', '专题笔记', '外部资料']
export const JOURNAL_SPACE = {
  id: 'journal',
  title: '具身学习日志',
  shortLabel: '具身日志',
  itemLabel: '日志',
  chatLabel: '日志对话',
  apiPath: 'api/siling.journal',
  assetPath: 'api/siling.journal-asset',
  storagePrefix: 'siling.journal.',
  quoteModeKey: 'siling.journal.quoteMode',
  chatPromptId: 'notes.chat',
  metaPromptId: 'journal.metadata',
  searchLabel: '搜索学习日志',
  directoryLabel: '日志目录',
  groupLabel: '日志分类',
  readerLabel: '日志正文',
  deleteLabel: '删除日志',
  trashNotice: '日志回收站',
}
export const NOTES_SPACE = {
  id: 'notes',
  title: '普通笔记',
  shortLabel: '普通笔记',
  itemLabel: '笔记',
  chatLabel: '笔记对话',
  apiPath: 'api/siling.notes',
  assetPath: 'api/siling.notes-asset',
  storagePrefix: 'siling.notes.',
  quoteModeKey: 'siling.notes.quoteMode',
  chatPromptId: 'notes.chat',
  metaPromptId: 'journal.metadata',
  searchLabel: '搜索普通笔记',
  directoryLabel: '笔记目录',
  groupLabel: '笔记分类',
  readerLabel: '笔记正文',
  deleteLabel: '删除笔记',
  trashNotice: '笔记回收站',
}
function stored(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key))
  } catch {
    return null
  }
}
let lastVersion = 0
function QuoteControls({ mode, change, compact = false }) {
  return (
    <div className={'jr-quote-controls' + (compact ? ' jr-quote-controls-compact' : '')}>
      <label>
        {!compact && '划词'}
        <select
          aria-label="划词引用模式"
          title="划词引用模式：自动跟随（1 段）或手动追加"
          value={mode}
          onChange={(e) => change(e.target.value)}
        >
          <option value="auto">{compact ? '划词: 跟随' : '自动跟随（1 段）'}</option>
          <option value="manual">{compact ? '划词: 手动' : '手动追加'}</option>
        </select>
      </label>
    </div>
  )
}

function formatMetaTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16)
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d)
}

function generatorLabel(generator) {
  if (!generator) return ''
  if (generator === 'manual') return '手动编辑'
  if (generator === 'local-fallback') return '本地提取'
  return generator
}

function parseListField(text) {
  return String(text || '')
    .split(/[,，、;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseLinesField(text) {
  return String(text || '')
    .split(/\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function SidebarIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 5h18v14H3z M9 5v14" />
    </svg>
  )
}

function FolderIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 7a2 2 0 0 1 2-2h4.6a2 2 0 0 1 1.4.6L12.4 7H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  )
}

function EditableTitle({ doc, buffer, onRename }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(doc.title)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef(null)
  const canceling = useRef(false)
  const committing = useRef(false)
  const titleImeRef = useRef(null)
  if (!titleImeRef.current) titleImeRef.current = createImeCompositionTracker()
  const titleIme = titleImeRef.current

  useEffect(() => {
    setEditing(false)
    setDraft(doc.title)
    setError('')
    setSaving(false)
    committing.current = false
  }, [doc.id, doc.title])

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus()
      const end = inputRef.current.value.length
      inputRef.current.setSelectionRange(end, end)
    }
  }, [editing])

  const canEdit = doc.exists && !buffer.conflict
  function beginEdit() {
    if (!canEdit || saving) return
    canceling.current = false
    committing.current = false
    setDraft(doc.title)
    setError('')
    setEditing(true)
  }

  function cancelEdit() {
    canceling.current = true
    committing.current = false
    setEditing(false)
    setDraft(doc.title)
    setError('')
  }

  async function commit() {
    if (saving || committing.current || canceling.current) {
      canceling.current = false
      return
    }
    const next = draft.trim().replace(/\.md$/i, '').trim()
    if (!next) {
      setError('标题不能为空')
      inputRef.current?.focus()
      return
    }
    if (next === doc.title) {
      setEditing(false)
      setError('')
      return
    }
    committing.current = true
    setSaving(true)
    setError('')
    try {
      await onRename(next)
      setEditing(false)
    } catch (e) {
      setError(e.message)
      inputRef.current?.focus()
    } finally {
      committing.current = false
      setSaving(false)
    }
  }

  if (editing) {
    return (
      <div className="jr-title-wrap jr-title-editing">
        <div className="jr-title-edit-row">
          <input
            ref={inputRef}
            type="text"
            className="jr-title-input"
            aria-label="编辑笔记标题"
            maxLength={160}
            value={draft}
            disabled={saving}
            onChange={(e) => {
              setDraft(e.target.value)
              if (error) setError('')
            }}
            onCompositionStart={titleIme.onCompositionStart}
            onCompositionUpdate={titleIme.onCompositionUpdate}
            onCompositionEnd={titleIme.onCompositionEnd}
            onBlur={() => {
              titleIme.reset()
              commit()
            }}
            onKeyDown={(e) => {
              if (titleIme.shouldIgnoreKeyDown(e)) return
              if (e.key === 'Enter') {
                e.preventDefault()
                void commit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                cancelEdit()
              }
            }}
          />
          <button
            type="button"
            className="jr-title-action"
            disabled={saving}
            onMouseDown={(e) => e.preventDefault()}
            onClick={commit}
          >
            {saving ? '保存中…' : '保存'}
          </button>
          <button
            type="button"
            className="jr-title-action"
            disabled={saving}
            onMouseDown={(e) => {
              e.preventDefault()
              canceling.current = true
            }}
            onClick={cancelEdit}
          >
            取消
          </button>
        </div>
        {error && <small role="alert" className="jr-title-error">{error}</small>}
      </div>
    )
  }

  return (
    <div className="jr-title-wrap">
      <h2
        className={canEdit ? 'jr-title jr-title-clickable' : 'jr-title'}
        title={canEdit ? '点击编辑标题' : doc.exists ? '请先解决正文冲突后再改标题' : '写入正文后可编辑标题'}
        onClick={beginEdit}
      >
        {doc.title}
      </h2>
      {canEdit && (
        <button
          type="button"
          className="jr-title-edit-btn"
          aria-label="编辑标题"
          title="编辑标题"
          onClick={beginEdit}
        >
          重命名
        </button>
      )}
    </div>
  )
}

const DOC_TYPE_LABELS = {
  daily_log: '每日日志',
  topic: '专题笔记',
  meeting: '会议纪要',
  reference: '外部资料',
  synthesis: '主题综述',
  discussion: '讨论记录',
  idea: '研究想法',
  knowledge: '知识点',
  paper: '论文笔记',
}

function JournalMetaPanel({
  doc,
  metaJob,
  isGenerating,
  isStopping,
  onGenerate,
  onCancel,
  onSaveMeta,
  onFilterTag,
}) {
  const metadata = doc.metadata || {
    type: '',
    retrieval_summary: '',
    summary: '',
    retrieval_keywords: [],
    keywords: [],
    tags: [],
    topics: [],
    research_problems: [],
    entities: [],
    retrieval_questions: [],
    questions: [],
    hasContent: false,
    status: 'missing',
    updatedAt: '',
    generator: '',
  }
  const summaryText = metadata.retrieval_summary || metadata.summary || ''
  const keywordsList = metadata.retrieval_keywords || metadata.keywords || []
  const problemsList = metadata.research_problems || []
  const questionsList = metadata.retrieval_questions || metadata.questions || []
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [localError, setLocalError] = useState('')
  const [localNotice, setLocalNotice] = useState('')
  const [form, setForm] = useState({
    type: '',
    retrieval_summary: '',
    tags: '',
    retrieval_keywords: '',
    topics: '',
    research_problems: '',
    entities: '',
    retrieval_questions: '',
  })
  const docIdRef = useRef(doc.id)
  docIdRef.current = doc.id

  useEffect(() => {
    setEditing(false)
    setLocalError('')
    setLocalNotice('')
  }, [doc.id])

  const isRunning = isGenerating || metaJob?.status === 'running'

  function startEditing() {
    setForm({
      type: metadata.type || 'topic',
      retrieval_summary: summaryText,
      tags: (metadata.tags || []).join(', '),
      retrieval_keywords: keywordsList.join(', '),
      topics: (metadata.topics || []).join(', '),
      research_problems: problemsList.join(', '),
      entities: (metadata.entities || []).join(', '),
      retrieval_questions: questionsList.join('\n'),
    })
    setLocalError('')
    setLocalNotice('')
    setOpen(true)
    setEditing(true)
  }

  async function handleGenerate() {
    if (isRunning || !doc.exists) return
    const targetId = doc.id
    const hadContent = metadata.hasContent
    setLocalError('')
    setLocalNotice('')
    setEditing(false)
    try {
      const res = await onGenerate(targetId)
      if (docIdRef.current !== targetId) return
      if (res?.canceled) {
        setLocalNotice(hadContent ? '已停止更新检索元信息' : '已停止生成检索元信息')
        return
      }
      setOpen(true)
      if (res?.fallback) {
        setLocalNotice('模型暂不可用，已使用本地规则提取检索元信息（' + (res.warning || '未配置模型') + '）')
      } else {
        setLocalNotice('已根据当前笔记内容生成统一检索元信息')
      }
    } catch (e) {
      if (docIdRef.current !== targetId) return
      setOpen(true)
      setLocalError(e.message)
    }
  }

  async function handleCancel() {
    if (!isRunning || isStopping) return
    const targetId = doc.id
    const hadContent = metadata.hasContent
    setLocalError('')
    try {
      await onCancel(targetId)
      if (docIdRef.current !== targetId) return
      setLocalNotice(hadContent ? '已停止更新检索元信息' : '已停止生成检索元信息')
    } catch (e) {
      if (docIdRef.current !== targetId) return
      setOpen(true)
      setLocalError(e.message)
    }
  }

  async function handleSave(e) {
    e.preventDefault()
    if (saving || !doc.exists) return
    setSaving(true)
    setLocalError('')
    setLocalNotice('')
    try {
      await onSaveMeta({
        type: form.type,
        retrieval_summary: form.retrieval_summary.trim(),
        tags: parseListField(form.tags),
        retrieval_keywords: parseListField(form.retrieval_keywords),
        topics: parseListField(form.topics),
        research_problems: parseListField(form.research_problems),
        entities: parseListField(form.entities),
        retrieval_questions: parseLinesField(form.retrieval_questions),
      })
      setEditing(false)
      setLocalNotice('已保存统一检索元信息到 YAML frontmatter')
    } catch (err) {
      setLocalError(err.message)
    } finally {
      setSaving(false)
    }
  }

  let statusText = '未生成'
  let statusKind = 'missing'
  if (isRunning) {
    statusText = '生成中…'
    statusKind = 'running'
  } else if (metaJob?.status === 'error' && !metadata.hasContent) {
    statusText = '生成失败'
    statusKind = 'error'
  } else if (metadata.status === 'stale') {
    statusText = '待更新'
    statusKind = 'stale'
  } else if (metadata.hasContent) {
    statusText = metadata.generator === 'local-fallback' ? '本地提取' : '已同步'
    statusKind = metadata.generator === 'local-fallback' ? 'fallback' : 'fresh'
  }

  const chipGroups = [
    ['研究问题', problemsList],
    ['标签', metadata.tags],
    ['检索关键词', keywordsList],
    ['研究主题', metadata.topics],
    ['提及实体', metadata.entities],
  ].filter(([, items]) => items?.length)

  return (
    <section className="jr-meta-panel" data-open={open ? 'true' : 'false'} aria-label="检索元信息">
      <div className="jr-meta-head">
        <button
          type="button"
          className="jr-meta-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="jr-meta-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
          <span>检索元信息</span>
          <span className="jr-meta-badge" data-status={statusKind}>{statusText}</span>
        </button>
        {!open && metadata.hasContent && (
          <button
            type="button"
            className="jr-meta-inline-preview"
            title={summaryText || '点击展开检索元信息'}
            onClick={() => setOpen(true)}
          >
            {summaryText || [...metadata.tags, ...keywordsList].slice(0, 4).join(' · ')}
          </button>
        )}
        <div className="jr-meta-actions">
          <button
            type="button"
            className={isRunning ? 'lw-stop-btn' : undefined}
            disabled={isRunning ? isStopping : !doc.exists || saving}
            onClick={isRunning ? handleCancel : handleGenerate}
          >
            {isRunning
              ? isStopping
                ? '停止中…'
                : metadata.hasContent
                  ? '停止更新'
                  : '停止生成'
              : metadata.hasContent
                ? '更新元信息'
                : '生成元信息'}
          </button>
          <PromptPin id="journal.metadata" label="元信息 Prompt" />
          {doc.exists && (
            <button
              type="button"
              disabled={isRunning || saving}
              onClick={() => (editing ? setEditing(false) : startEditing())}
            >
              {editing ? '取消编辑' : '编辑'}
            </button>
          )}
        </div>
      </div>

      {!open && (doc.frontmatterWarning || localError || (metaJob?.status === 'error' && metaJob.error)) && (
        <p role="alert" className="jr-meta-warn jr-meta-warn-inline">
          {localError || doc.frontmatterWarning || ('生成未完成：' + metaJob.error)}
        </p>
      )}

      {open && (
        <div className="jr-meta-body">
          {doc.frontmatterWarning && <p role="alert" className="jr-meta-warn">{doc.frontmatterWarning}</p>}
          {(localError || (metaJob?.status === 'error' && metaJob.error)) && (
            <p role="alert" className="jr-meta-warn">
              {localError || ('生成未完成：' + metaJob.error)}
            </p>
          )}
          {localNotice && <p role="status" className="jr-meta-note">{localNotice}</p>}

          {editing ? (
            <form className="jr-meta-form" onSubmit={handleSave}>
              <div className="jr-meta-form-grid">
                <label>
                  <span>文档类型</span>
                  <select
                    value={form.type}
                    onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))}
                  >
                    {Object.entries(DOC_TYPE_LABELS).map(([val, label]) => (
                      <option key={val} value={val}>{label}（{val}）</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>研究问题（逗号分隔）</span>
                  <input
                    type="text"
                    value={form.research_problems}
                    placeholder="跨文档可比的具体研究或工程问题"
                    onChange={(e) => setForm((f) => ({ ...f, research_problems: e.target.value }))}
                  />
                </label>
              </div>
              <label>
                <span>检索摘要（retrieval_summary）</span>
                <textarea
                  rows={2}
                  maxLength={280}
                  value={form.retrieval_summary}
                  placeholder="100-150 字概括核心问题、结论、进展与边界"
                  onChange={(e) => setForm((f) => ({ ...f, retrieval_summary: e.target.value }))}
                />
              </label>
              <div className="jr-meta-form-grid">
                <label>
                  <span>标签（tags，逗号分隔）</span>
                  <input
                    type="text"
                    value={form.tags}
                    placeholder="如 harness, contact-control"
                    onChange={(e) => setForm((f) => ({ ...f, tags: e.target.value }))}
                  />
                </label>
                <label>
                  <span>检索关键词（retrieval_keywords，逗号分隔）</span>
                  <input
                    type="text"
                    value={form.retrieval_keywords}
                    placeholder="中英文术语或缩写别名"
                    onChange={(e) => setForm((f) => ({ ...f, retrieval_keywords: e.target.value }))}
                  />
                </label>
                <label>
                  <span>研究主题（topics，逗号分隔）</span>
                  <input
                    type="text"
                    value={form.topics}
                    placeholder="所属方向、专题或项目"
                    onChange={(e) => setForm((f) => ({ ...f, topics: e.target.value }))}
                  />
                </label>
                <label>
                  <span>提及实体（entities，逗号分隔）</span>
                  <input
                    type="text"
                    value={form.entities}
                    placeholder="论文、模型、基准或系统"
                    onChange={(e) => setForm((f) => ({ ...f, entities: e.target.value }))}
                  />
                </label>
              </div>
              <label>
                <span>可回答的检索问题（retrieval_questions，每行一条）</span>
                <textarea
                  rows={3}
                  value={form.retrieval_questions}
                  placeholder="这篇笔记能回答什么问题？"
                  onChange={(e) => setForm((f) => ({ ...f, retrieval_questions: e.target.value }))}
                />
              </label>
              <div className="jr-meta-form-actions">
                <button type="submit" className="lw-primary" disabled={saving}>
                  {saving ? '保存中…' : '保存元信息'}
                </button>
                <button type="button" disabled={saving} onClick={() => setEditing(false)}>
                  取消
                </button>
              </div>
            </form>
          ) : metadata.hasContent ? (
            <div className="jr-meta-details">
              {summaryText && (
                <div className="jr-meta-row">
                  <span className="jr-meta-label">检索摘要</span>
                  <p className="jr-meta-value">{summaryText}</p>
                </div>
              )}
              {chipGroups.map(([label, items]) => (
                <div className="jr-meta-row" key={label}>
                  <span className="jr-meta-label">{label}</span>
                  <div className="jr-meta-chips">
                    {items.map((term) => (
                      <button
                        key={term}
                        type="button"
                        className="jr-meta-chip"
                        title={'按「' + term + '」检索日志'}
                        onClick={() => onFilterTag(term)}
                      >
                        {term}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {questionsList.length > 0 && (
                <div className="jr-meta-row">
                  <span className="jr-meta-label">检索问题</span>
                  <ul className="jr-meta-questions">
                    {questionsList.map((q) => (
                      <li key={q}>{q}</li>
                    ))}
                  </ul>
                </div>
              )}
              {(metadata.updatedAt || metadata.generator) && (
                <div className="jr-meta-foot">
                  {metadata.updatedAt && <span>更新于 {formatMetaTime(metadata.updatedAt)}</span>}
                  {metadata.generator && <span>来源：{generatorLabel(metadata.generator)}</span>}
                </div>
              )}
            </div>
          ) : (
            <p className="jr-meta-empty">
              {doc.exists
                ? '尚无检索元信息。可点右上角「生成元信息」提取，或点「编辑」手动填写。'
                : '先输入正文并保存后，可点右上角「生成元信息」或「编辑」补充检索元信息。'}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

export function JournalView({
  binding,
  chat,
  ctx,
  SessionProvider,
  renderSlot,
  cards,
  openPaper,
  openAssistant,
  space = JOURNAL_SPACE,
  embedded = false,
  showChat = !embedded,
  docIdOverride = '',
  onActiveDocChange,
  onOpenClipBasket,
  onOpenSiblingNote,
  onOpenResearchNote,
}) {
  const key = space.storagePrefix + chat
  const [id, setId] = useState(() => docIdOverride || sessionStorage.getItem(key + '.id') || '')
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => embedded || localStorage.getItem('siling.journal.sidebarCollapsed') === 'true',
  )
  const [provenance, setProvenance] = useState({ basket: null, siblings: [] })
  useEffect(() => {
    if (docIdOverride && docIdOverride !== id) {
      setId(docIdOverride)
      setGroup(docIdOverride.split('/')[0] || groups[0])
      sessionStorage.setItem(key + '.id', docIdOverride)
      setSelection('')
      setPicked('')
      setQuoteError('')
      setNote(null)
    }
  }, [docIdOverride])
  const directoryId = useId()
  const directoryToggle = useRef(null)
  const showDirectory = useCallback(() => {
    setDirectoryOpen(true)
    setSidebarCollapsed(false)
    localStorage.setItem('siling.journal.sidebarCollapsed', 'false')
  }, [])
  function toggleSidebar() {
    setSidebarCollapsed((v) => {
      const next = !v
      localStorage.setItem('siling.journal.sidebarCollapsed', String(next))
      return next
    })
  }
  const [query, setQuery] = useState(''),
    [group, setGroup] = useState(() => id.split('/')[0] || groups[0])
  const [view, setView] = useState(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('')
  const [legacyDraft, setLegacyDraft] = useState(() => stored(key + '.draft'))
  const [suggestion, setSuggestion] = useState(null),
    [intent, setIntent] = useState(null)
  const [selection, setSelection] = useState(''),
    [topic, setTopic] = useState(''),
    [linking, setLinking] = useState(false)
  const [note, setNote] = useState(null)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [createGroup, setCreateGroup] = useState('专题笔记')
  const [createTitle, setCreateTitle] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState('')
  const [mode, setMode] = useState(() => localStorage.getItem(space.quoteModeKey) === 'manual' ? 'manual' : 'auto')
  const [picked, setPicked] = useState('')
  const [excerpts, setExcerpts] = useState(() => {
    const items = stored(key + '.pinnedExcerpts')
    try { validateExcerpts(items); return items } catch { return [] }
  })
  const [synced, setSynced] = useState(null)
  const [syncError, setSyncError] = useState('')
  const [syncAttempt, setSyncAttempt] = useState(0)
  const [quoteError, setQuoteError] = useState('')
  const [quotesOpen, setQuotesOpen] = useState(false)
  const [generatingIds, setGeneratingIds] = useState(() => new Set())
  const [stoppingIds, setStoppingIds] = useState(() => new Set())
  const [batchPending, setBatchPending] = useState(false)
  const [batchStopping, setBatchStopping] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const metaControllers = useRef(new Map())
  const revealResetTimer = useRef(null)
  const batchCancelRequested = useRef(false)
  const sequence = useRef(0)
  useEffect(
    () => () => {
      for (const ac of metaControllers.current.values()) ac.abort()
      metaControllers.current.clear()
      if (revealResetTimer.current) {
        clearTimeout(revealResetTimer.current)
        revealResetTimer.current = null
      }
    },
    [],
  )
  const call = useCallback(
    async (op, data = {}, signal) => {
      const res = await fetch(space.apiPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, session: binding, chat, ...data }),
        signal,
      })
      const value = await res.json()
      if (!res.ok) throw Error(value.error || `${space.itemLabel}暂时无法打开`)
      return value
    },
    [binding, chat, space.apiPath, space.itemLabel],
  )
  const refresh = useCallback(async () => {
    const n = ++sequence.current,
      started = performance.now()
    try {
      const result = await call('view', { id, query })
      if (n === sequence.current) {
        const buffer = journalBuffer(key, result.doc, call)
        buffer.observe(result.doc, started)
        setView({ ...result, buffer })
        if (!id) {
          setId(result.doc.id)
          setGroup(result.doc.group || groups[0])
          sessionStorage.setItem(key + '.id', result.doc.id)
        }
        setError('')
      }
    } catch (e) {
      if (n === sequence.current) setError(e.message)
    }
  }, [call, id, query, key])

  const metaActive =
    batchPending ||
    generatingIds.size > 0 ||
    view?.metaBatch?.running ||
    view?.metaJob?.status === 'running'

  useEffect(() => {
    refresh()
    const timer = setInterval(
      () => {
        if (!document.hidden) refresh()
      },
      metaActive ? 1500 : 5000,
    )
    const unsubWs = subscribeWorkspaceUpdates(
      { workspace: 'library', module: space.id === 'notes' ? 'notes' : 'journal' },
      () => {
        refresh()
      },
    )
    return () => {
      clearInterval(timer)
      unsubWs()
      sequence.current++
    }
  }, [refresh, metaActive, space.id])

  const doc = view && (!id || view.doc.id === id) ? view.doc : null
  const docId = doc?.id
  const activeDocIdRef = useRef('')
  activeDocIdRef.current = docId || ''
  useEffect(() => {
    if (!docId) {
      setProvenance({ basket: null, siblings: [] })
      return
    }
    let alive = true
    const loadProv = () => {
      fetch('api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: binding,
          op: 'basketForNote',
          target: space.id,
          id: docId,
          sourceBasketId: doc?.sourceBasketId || '',
        }),
      })
        .then((r) => (r.ok ? r.json() : { basket: null, siblings: [] }))
        .then((res) => {
          if (alive) setProvenance({ basket: res?.basket || null, siblings: res?.siblings || [] })
        })
        .catch(() => {
          if (alive) setProvenance({ basket: null, siblings: [] })
        })
    }
    loadProv()
    const unsub = subscribeWorkspaceUpdates({ workspace: 'library', module: 'clip' }, loadProv)
    return () => {
      alive = false
      unsub()
    }
  }, [binding, space.id, docId, doc?.sourceBasketId])
  useEffect(() => {
    setRevealed(false)
    if (revealResetTimer.current) {
      clearTimeout(revealResetTimer.current)
      revealResetTimer.current = null
    }
  }, [docId])
  const added = excerpts.some((item) => item.id === docId && item.text === picked)
  const followed = mode === 'auto' && !added && picked.length <= excerptLimit ? picked : ''
  const contextReady =
    docId && synced?.chat === chat && synced?.id === docId && synced.excerpts === excerpts && synced.selection === followed
  function changeMode(value) {
    setMode(value)
    localStorage.setItem(space.quoteModeKey, value)
    setQuoteError('')
  }
  function updateExcerpts(items) {
    try {
      validateExcerpts(items)
      sessionStorage.setItem(key + '.pinnedExcerpts', JSON.stringify(items))
      setExcerpts(items)
      setQuoteError('')
    } catch (e) { setQuoteError(e.message) }
  }
  function append(text) {
    if (!docId || !text.trim() || excerpts.some((item) => item.id === docId && item.text === text)) return
    updateExcerpts([...excerpts, { id: docId, text }])
  }
  function finishPick(text) {
    setPicked(text)
    setQuoteError(text.length > excerptLimit ? '每段引用最多 4000 字，请缩短选区' : '')
  }
  const controls = { mode, change: changeMode }
  useEffect(() => {
    if (!docId) return
    const abort = new AbortController()
    lastVersion = Math.max(lastVersion + 1, Math.round((performance.timeOrigin + performance.now()) * 1000))
    setSyncError('')
    call('context', { id: docId, selection: followed, excerpts, version: lastVersion }, abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return
        if (result.superseded) throw Error('另一窗口更新了这次对话的引用')
        setSynced({ chat, id: docId, selection: followed, excerpts })
      })
      .catch((e) => { if (!abort.signal.aborted) setSyncError(e.message) })
    return () => abort.abort()
  }, [call, docId, followed, excerpts, syncAttempt])
  function navigate(next, heading = '', action = {}) {
    if (directoryToggle.current?.offsetWidth && document.activeElement?.closest('.jr-index')) {
      directoryToggle.current.focus()
    }
    setDirectoryOpen(false)
    sessionStorage.setItem(key + '.id', next)
    setIntent({ id: next, heading, ...action })
    setId(next)
    setGroup(next.split('/')[0] || groups[0])
    setSelection('')
    setPicked('')
    setQuoteError('')
    setNote(null)
    setLinking(false)
    setNotice('')
  }
  const openLink = useCallback(
    async (link) => {
      if (link.kind === 'doc') navigate(link.id, link.anchor)
      if (link.kind === 'note') {
        try {
          setNote(await call('note', { id: link.id }))
        } catch (e) {
          setNotice(e.message)
        }
      }
    },
    [call, doc?.id],
  )
  const markdown = useMemo(
    () =>
      doc && {
        links: doc.links,
        open: openLink,
        asset: (id) => space.assetPath + '?' + new URLSearchParams({ session: binding, id }),
      },
    [doc, binding, openLink, space.assetPath],
  )
  function review(item) {
    navigate(item.id)
    setSuggestion(item)
  }
  function dismiss(accepted) {
    if (accepted && suggestion?.legacy) {
      sessionStorage.removeItem(key + '.draft')
      setLegacyDraft(null)
    }
    setSuggestion(null)
  }
  async function renameDocument(nextTitle) {
    if (!doc || !view?.buffer) return
    if (view.buffer.dirty) {
      await view.buffer.flush()
      if (view.buffer.error || view.buffer.conflict) {
        throw Error(view.buffer.error || '请先解决正文冲突后再重命名')
      }
    }
    const revision = view.buffer.bodyRevision ?? doc.bodyRevision ?? doc.revision
    const result = await call('rename', { id: doc.id, revision, title: nextTitle })
    if (result.id !== result.oldId) {
      dropJournalBuffer(key, result.oldId)
      if (excerpts.some((item) => item.id === result.oldId)) {
        updateExcerpts(excerpts.map((item) => (item.id === result.oldId ? { ...item, id: result.id } : item)))
      }
      if (topic === result.oldId) setTopic(result.id)
      if (suggestion?.id === result.oldId) setSuggestion({ ...suggestion, id: result.id })
      if (legacyDraft?.id === result.oldId) {
        const updated = { ...legacyDraft, id: result.id }
        sessionStorage.setItem(key + '.draft', JSON.stringify(updated))
        setLegacyDraft(updated)
      }
      sessionStorage.setItem(key + '.id', result.id)
      setId(result.id)
      setSynced(null)
      setNotice(
        result.updatedRefs > 0
          ? `已重命名为「${result.title}」，并同步更新了 ${result.updatedFiles} 篇笔记中的 ${result.updatedRefs} 处引用。`
          : `已重命名为「${result.title}」。`,
      )
    }
    await refresh()
  }
  async function generateDocumentMeta(targetId) {
    if (!doc || doc.id !== targetId || !view?.buffer) return null
    const ac = new AbortController()
    metaControllers.current.set(targetId, ac)
    setGeneratingIds((prev) => {
      const next = new Set(prev)
      next.add(targetId)
      return next
    })
    try {
      if (view.buffer.dirty) {
        await view.buffer.flush()
        if (ac.signal.aborted) return { id: targetId, canceled: true }
        if (view.buffer.error || view.buffer.conflict) {
          throw Error(view.buffer.error || '请先保存正文冲突后再生成元信息')
        }
      }
      if (ac.signal.aborted) return { id: targetId, canceled: true }
      const result = await call('generateMeta', { id: targetId, force: true }, ac.signal)
      await refresh()
      return result
    } catch (e) {
      if (ac.signal.aborted || e?.name === 'AbortError') return { id: targetId, canceled: true }
      throw e
    } finally {
      if (metaControllers.current.get(targetId) === ac) metaControllers.current.delete(targetId)
      setGeneratingIds((prev) => {
        if (!prev.has(targetId)) return prev
        const next = new Set(prev)
        next.delete(targetId)
        return next
      })
    }
  }
  async function cancelDocumentMeta(targetId) {
    if (!targetId) return
    const ac = metaControllers.current.get(targetId)
    if (ac) {
      metaControllers.current.delete(targetId)
      ac.abort()
    }
    setStoppingIds((prev) => {
      const next = new Set(prev)
      next.add(targetId)
      return next
    })
    try {
      await call('cancelMeta', { id: targetId })
      await refresh()
    } finally {
      setGeneratingIds((prev) => {
        if (!prev.has(targetId)) return prev
        const next = new Set(prev)
        next.delete(targetId)
        return next
      })
      setStoppingIds((prev) => {
        if (!prev.has(targetId)) return prev
        const next = new Set(prev)
        next.delete(targetId)
        return next
      })
    }
  }
  async function saveDocumentMeta(metadata) {
    if (!doc) return
    await call('saveMeta', { id: doc.id, metadata })
    await refresh()
  }
  async function triggerBatchMeta(mode) {
    if (mode === 'cancel') {
      if (batchStopping) return
      batchCancelRequested.current = true
      setBatchStopping(true)
      try {
        await call('batchMeta', { mode: 'cancel' })
        setNotice('已停止批量元信息生成。')
        setBatchPending(false)
        await refresh()
      } catch (e) {
        setNotice(e.message)
      } finally {
        setBatchStopping(false)
      }
      return
    }
    if (batchPending || view?.metaBatch?.running) return
    batchCancelRequested.current = false
    setBatchPending(true)
    try {
      const res = await call('batchMeta', { mode })
      if (batchCancelRequested.current) {
        await call('batchMeta', { mode: 'cancel' }).catch(() => {})
        await refresh()
        return
      }
      if (!res.metaBatch.total) setNotice('全部笔记的检索元信息已是最新。')
      else setNotice(`开始后台为 ${res.metaBatch.total} 篇笔记生成检索元信息…`)
      await refresh()
    } catch (e) {
      setNotice(e.message)
    } finally {
      setBatchPending(false)
    }
  }
  function openCreateDialog() {
    setCreateGroup(group === '每日日志' ? '专题笔记' : group)
    setCreateTitle('')
    setCreateError('')
    setCreateOpen(true)
  }
  async function createDocument(e) {
    e.preventDefault()
    if (creating) return
    const cleaned = createTitle.trim().replace(/\.md$/i, '').trim()
    if (!cleaned) {
      setCreateError('请输入笔记标题')
      return
    }
    setCreating(true)
    setCreateError('')
    try {
      const created = await call('create', { group: createGroup, title: cleaned })
      setCreateOpen(false)
      setCreateTitle('')
      setQuery('')
      navigate(created.id, '', { kind: 'end' })
      setNotice(`已新建「${created.title}」（${created.group}）。`)
      await refresh()
    } catch (err) {
      setCreateError(err.message)
    } finally {
      setCreating(false)
    }
  }
  async function deleteDocument() {
    if (!deleteTarget || deleting) return
    const { id: removed, revision } = deleteTarget
    setDeleting(true)
    try {
      await call('delete', { id: removed, revision })
      dropJournalBuffer(key, removed)
      sequence.current++
      const next = view.rows.find((row) => row.id !== removed && row.group === doc.group)
      setView(null)
      setSynced(null)
      updateExcerpts(excerpts.filter((item) => item.id !== removed))
      if (topic === removed) setTopic('')
      if (suggestion?.id === removed) setSuggestion(null)
      if (legacyDraft?.id === removed) {
        sessionStorage.removeItem(key + '.draft')
        setLegacyDraft(null)
      }
      navigate(next?.id || '')
      setNotice(`已将「${doc.title}」移到${space.trashNotice}。`)
    } catch (e) {
      setNotice(e.message)
      await refresh()
    } finally {
      setDeleting(false)
      setDeleteTarget(null)
    }
  }
  async function revealInFinder() {
    if (!doc || revealing) return
    const targetId = doc.id
    setRevealing(true)
    setNotice('')
    try {
      await call('reveal', { id: targetId })
      if (activeDocIdRef.current !== targetId) return
      setRevealed(true)
      if (revealResetTimer.current) clearTimeout(revealResetTimer.current)
      revealResetTimer.current = setTimeout(() => {
        setRevealed(false)
        revealResetTimer.current = null
      }, 1600)
    } catch (e) {
      if (activeDocIdRef.current !== targetId) return
      setRevealed(false)
      setNotice(e.message || '无法打开 Finder 目录')
    } finally {
      setRevealing(false)
    }
  }
  const related = new Set(
    Object.values(doc?.links || {})
      .filter((x) => x?.kind === 'web')
      .map((x) => x.paper),
  )
  const directoryVisible = directoryOpen || !view
  const visible = (view?.rows || []).filter((r) => query.trim() || r.group === group)
  const session = useMemo(() => ({ id: chat, root: view?.root }), [chat, view?.root])
  const pendingMetaCount = (view?.metaStats?.missing || 0) + (view?.metaStats?.stale || 0)
  const metaBatch = view?.metaBatch
  const relatedCards = (cards || []).filter((c) => related.has(c.paperId))
  useEffect(() => {
    if (!onActiveDocChange) return
    onActiveDocChange({
      spaceId: space.id,
      spaceLabel: space.shortLabel,
      itemLabel: space.itemLabel,
      chatLabel: space.chatLabel,
      chatPromptId: space.chatPromptId,
      root: view?.root || '',
      chat,
      docId: docId || '',
      title: doc?.title || '',
      group: doc?.group || '',
      exists: Boolean(doc?.exists),
      contextReady: Boolean(contextReady),
      syncError,
      retrySync: () => setSyncAttempt((n) => n + 1),
      quoteMode: mode,
      changeQuoteMode: changeMode,
      followed,
      quoteError,
      excerpts,
      removeExcerpt: (idx) => updateExcerpts(excerpts.filter((_, index) => index !== idx)),
      clearExcerpts: () => updateExcerpts([]),
      provenance,
    })
  }, [
    onActiveDocChange,
    space.id,
    space.shortLabel,
    space.itemLabel,
    space.chatLabel,
    space.chatPromptId,
    view?.root,
    chat,
    docId,
    doc?.title,
    doc?.group,
    doc?.exists,
    contextReady,
    syncError,
    mode,
    followed,
    quoteError,
    excerpts,
    provenance,
  ])
  const batchControl = view && (metaBatch?.running || batchPending || (view.metaStats?.total || 0) > 0) && (() => {
    const batchRunning = !!(metaBatch?.running || batchPending)
    const label = batchRunning
      ? batchStopping
        ? '停止中…'
        : metaBatch?.running && metaBatch.total > 0
          ? `停止补全 (${metaBatch.completed}/${metaBatch.total})`
          : '停止补全'
      : pendingMetaCount > 0
        ? `补全元信息 (${pendingMetaCount})`
        : '批量更新元信息'
    return (
      <button
        type="button"
        className={batchRunning ? 'jr-batch-button lw-stop-btn' : 'jr-batch-button'}
        disabled={batchRunning ? batchStopping : false}
        title={
          batchRunning
            ? '点击停止后台批量生成检索元信息'
            : pendingMetaCount > 0
              ? `为 ${pendingMetaCount} 篇缺失或已更新正文的笔记批量生成检索元信息`
              : '为全部笔记重新生成检索元信息'
        }
        onClick={() =>
          triggerBatchMeta(batchRunning ? 'cancel' : pendingMetaCount > 0 ? 'missing-or-stale' : 'all')
        }
      >
        {label}
      </button>
    )
  })()
  return (
    <>
      <main className="lw-main jr-main" aria-label={space.title}>
        {error && (
          <p role="alert" className="lw-error jr-top-banner">
            {error}{' '}
            <button
              onClick={() => {
                navigate('')
                refresh()
              }}
            >
              重新打开最近{space.itemLabel}
            </button>
          </p>
        )}
        {notice && <p role="status" className="jr-status-banner jr-top-banner">{notice}</p>}
        {legacyDraft && !suggestion && (
          <section className="jr-proposal jr-top-banner">
            上次有一份未提交的草稿{' '}
            <button onClick={() => review({ ...legacyDraft, legacy: true })}>查看草稿</button>
            <button
              onClick={() => {
                sessionStorage.removeItem(key + '.draft')
                setLegacyDraft(null)
              }}
            >
              忽略草稿
            </button>
          </section>
        )}
        {view?.proposal &&
          suggestion?.proposalId !== view.proposal.key &&
          view.buffer.proposalId !== view.proposal.key &&
          view.buffer.lastAcceptedProposal !== view.proposal.key && (
            <section className="jr-proposal jr-top-banner">
              <b>{view.proposal.mode === 'edit' ? '助手有一份修订草稿' : '助手有一份追加草稿'}</b> · {view.proposal.id}
              <button onClick={() => review({ ...view.proposal, proposalId: view.proposal.key })}>
                审阅草稿
              </button>
              <button
                onClick={async () => {
                  try {
                    await call('dismiss', { proposalId: view.proposal.key })
                    await refresh()
                  } catch (e) {
                    setNotice(e.message)
                  }
                }}
              >
                忽略
              </button>
            </section>
          )}
        <div
          className="jr-layout"
          data-directory-open={directoryVisible}
          data-sidebar-collapsed={sidebarCollapsed}
        >
          <section className="jr-index" id={directoryId} aria-label={space.directoryLabel}>
            <div className="jr-sidebar-actions">
              <button
                type="button"
                className="jr-sidebar-new"
                disabled={!view}
                onClick={openCreateDialog}
              >
                ＋ 新建笔记
              </button>
              <button
                type="button"
                className="lw-primary jr-sidebar-today"
                disabled={!view}
                onClick={() => navigate(view.today, '', { kind: 'end' })}
              >
                写今天
              </button>
            </div>
            <SearchField label={space.searchLabel} placeholder="搜索标题、正文…" value={query} onChange={setQuery} onReveal={showDirectory} />
            <LibraryStripTabs
              className="jr-groups"
              label={space.groupLabel}
              size="sm"
              items={groups.map((g) => ({ id: g, label: g }))}
              activeId={query ? '' : group}
              onSelect={(g) => {
                setQuery('')
                setGroup(g)
              }}
            />
            {!view && !error && <p className="lw-loading" role="status">正在读取{space.itemLabel}…</p>}
            {view && !visible.length && <p className="lw-empty">没有匹配的记录</p>}
            <div className="jr-list">
              {visible.map((r) => (
                <button
                  key={r.id}
                  aria-current={r.id === doc?.id ? 'page' : undefined}
                  onClick={() => navigate(r.id, r.heading)}
                >
                  <strong>{r.title}</strong>
                  {query && (
                    <small>
                      {r.group} · {r.snippet}
                    </small>
                  )}
                </button>
              ))}
            </div>
            {batchControl && (
              <div className="jr-sidebar-foot">
                {batchControl}
                <PromptPin id={space.metaPromptId} label="批量元信息 Prompt" />
              </div>
            )}
          </section>
          {doc && (
            <section className="jr-reader" aria-label={space.readerLabel}>
              <div className="jr-doc-head">
                <button
                  type="button"
                  className="jr-sidebar-toggle"
                  aria-controls={directoryId}
                  aria-expanded={!sidebarCollapsed}
                  aria-label={sidebarCollapsed ? `展开${space.directoryLabel}` : `收起${space.directoryLabel}`}
                  title={sidebarCollapsed ? '展开左侧目录' : '收起左侧目录，释放更多阅读空间'}
                  onClick={toggleSidebar}
                >
                  <SidebarIcon />
                </button>
                <button
                  type="button"
                  className="jr-directory-toggle"
                  ref={directoryToggle}
                  aria-controls={directoryId}
                  aria-expanded={directoryVisible}
                  aria-label={directoryVisible ? `收起${space.directoryLabel}` : `浏览${space.directoryLabel}`}
                  disabled={!view}
                  onClick={() => setDirectoryOpen((open) => !open)}
                >
                  目录
                </button>
                <EditableTitle doc={doc} buffer={view.buffer} onRename={renameDocument} />
                <span className="jr-doc-group">{doc.group}</span>
                <button
                  type="button"
                  className="jr-reveal-btn"
                  data-revealed={revealed ? 'true' : undefined}
                  disabled={revealing}
                  aria-label="在 Finder 中打开所在目录"
                  title={
                    doc.exists || view.buffer?.revision !== null
                      ? `在 Finder 中打开「${doc.title}.md」所在目录`
                      : `在 Finder 中打开「${doc.group}」目录`
                  }
                  onClick={revealInFinder}
                >
                  <FolderIcon />
                  <span>{revealing ? '打开中…' : revealed ? '已打开' : '在 Finder 中打开'}</span>
                </button>
              </div>
              {(provenance.basket || relatedCards.length > 0) && (
                <div className="jr-provenance-bar" aria-label="来源剪藏与关联内容">
                  {provenance.basket && (
                    <button
                      type="button"
                      className="jr-prov-btn is-basket"
                      title={`打开来源剪藏篮「${provenance.basket.title}」`}
                      onClick={() => onOpenClipBasket?.(provenance.basket.id)}
                    >
                      ← 剪藏篮：{provenance.basket.title}
                    </button>
                  )}
                  {provenance.siblings.length > 1 && (
                    <div className="jr-prov-siblings" role="group" aria-label="同一剪藏篮总结的其他笔记">
                      <span className="jr-prov-label">同篮笔记</span>
                      {provenance.siblings.map((sib, idx) => {
                        const isSelf = sib.target === space.id && sib.id === doc.id
                        return (
                          <button
                            key={`${sib.target}:${sib.id}:${idx}`}
                            type="button"
                            className={'jr-prov-chip' + (isSelf ? ' is-current' : '')}
                            aria-current={isSelf ? 'page' : undefined}
                            title={`${sib.targetLabel || sib.target} · ${sib.title}`}
                            onClick={() => {
                              if (isSelf) return
                              if (sib.target === 'research-notes') {
                                onOpenResearchNote?.(sib)
                              } else if (onOpenSiblingNote) {
                                onOpenSiblingNote(sib.target || 'notes', sib.id, sib.title)
                              } else if (sib.target === space.id) {
                                navigate(sib.id)
                              }
                            }}
                          >
                            {sib.target === 'journal' ? '日志·' : sib.target === 'research-notes' ? '研究·' : ''}
                            {sib.title}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {relatedCards.length > 0 && (
                    <div className="jr-prov-siblings" role="group" aria-label="文中引用的馆藏论文">
                      <span className="jr-prov-label">关联论文</span>
                      {relatedCards.slice(0, 4).map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className="jr-prov-chip is-paper"
                          title={`在媒体页打开论文：${c.title}`}
                          onClick={() => openPaper?.(c.id, c.hasPdf ? 'PDF' : '速览')}
                        >
                          {c.hasPdf ? 'PDF·' : ''}{c.title.slice(0, 26)}{c.title.length > 26 ? '…' : ''}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <JournalMetaPanel
                doc={doc}
                metaJob={view.metaJob}
                isGenerating={generatingIds.has(doc.id)}
                isStopping={stoppingIds.has(doc.id)}
                onGenerate={generateDocumentMeta}
                onCancel={cancelDocumentMeta}
                onSaveMeta={saveDocumentMeta}
                onFilterTag={(term) => {
                  setQuery(term)
                  showDirectory()
                }}
              />
              <JournalEditor
                key={doc.id}
                buffer={view.buffer}
                journal={markdown}
                afterSave={refresh}
                deleteLabel={space.deleteLabel}
                requestDelete={(revision) => setDeleteTarget({ id: doc.id, revision })}
                selectionChanged={setSelection}
                selectionFinished={finishPick}
                appendQuote={append}
                quoteAdded={added}
                intent={intent}
                suggestion={suggestion?.id === doc.id ? suggestion : null}
                dismiss={dismiss}
                subbar={
                  linking && (
                    <div className="jr-actions jr-link-bar">
                      <select aria-label="选择已有专题" value={topic} onChange={(e) => setTopic(e.target.value)}>
                        <option value="">选择已有专题</option>
                        {view.topics.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.title}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={!topic}
                        onClick={() =>
                          navigate(topic, '', {
                            kind: 'append',
                            text:
                              (selection ? selection.slice(0, excerptLimit) + '\n\n' : '') +
                              '来源：[[' +
                              doc.id.slice(0, -3) +
                              '|' +
                              doc.title +
                              ']]',
                          })
                        }
                      >
                        插入到专题
                      </button>
                    </div>
                  )
                }
              >
                <QuoteControls {...controls} />
                {excerpts.length > 0 && <button type="button" className="jr-quote-count"
                  title={`在${space.chatLabel}中查看引用`} onClick={() => { setQuotesOpen(true); openAssistant() }}>引用 {excerpts.length}</button>}
                {doc.group !== '专题笔记' && doc.exists && (
                  <button
                    type="button"
                    className="jr-link-toggle"
                    aria-pressed={linking}
                    onClick={() => setLinking(!linking)}
                  >
                    补到专题
                  </button>
                )}
                {quoteError && <span role="alert" className="lw-error">{quoteError}</span>}
              </JournalEditor>
              {(note || doc.backlinks.length > 0 || relatedCards.length > 0) && (
                <div className="jr-footer">
                  {note && (
                    <section className="jr-note">
                      <div className="jr-note-head">
                        <h3>{note.title}</h3>
                        <button type="button" onClick={() => setNote(null)}>关闭研究笔记</button>
                      </div>
                      <Markdown text={note.body} />
                    </section>
                  )}
                  {!!doc.backlinks.length && (
                    <section className="jr-related">
                      <h3>引用这篇记录</h3>
                      <div className="jr-related-list">
                        {doc.backlinks.map((r) => (
                          <button key={r.id} onClick={() => navigate(r.id)}>
                            {r.title}
                          </button>
                        ))}
                      </div>
                    </section>
                  )}
                  {!!relatedCards.length && (
                    <section className="jr-related">
                      <h3>文中引用的馆藏论文</h3>
                      <div className="jr-related-list">
                        {relatedCards.map((c) => (
                          <button key={c.id} onClick={() => openPaper(c.id, '速览')}>
                            {c.title}
                          </button>
                        ))}
                      </div>
                    </section>
                  )}
                </div>
              )}
            </section>
          )}
        </div>
        {createOpen && (
          <DocumentDialog
            label={`新建${space.itemLabel}`}
            title={`新建${space.itemLabel}`}
            closeLabel="取消"
            close={() => { if (!creating) setCreateOpen(false) }}
          >
            <form className="rd-form" onSubmit={createDocument}>
              <label>
                分类
                <select
                  aria-label="新建笔记分类"
                  value={createGroup}
                  disabled={creating}
                  onChange={(e) => setCreateGroup(e.target.value)}
                >
                  {groups.map((g) => (
                    <option key={g} value={g}>{g}</option>
                  ))}
                </select>
              </label>
              <label>
                标题
                <input
                  autoFocus
                  type="text"
                  aria-label="新笔记标题"
                  maxLength={160}
                  placeholder="输入标题（无需 .md 后缀）"
                  value={createTitle}
                  disabled={creating}
                  onChange={(e) => {
                    setCreateTitle(e.target.value)
                    if (createError) setCreateError('')
                  }}
                />
              </label>
              {createError && <p role="alert" className="lw-error">{createError}</p>}
              <div>
                <button type="submit" className="lw-primary" disabled={creating || !createTitle.trim()}>
                  {creating ? '正在创建…' : '创建并编辑'}
                </button>{' '}
                <button type="button" disabled={creating} onClick={() => setCreateOpen(false)}>
                  取消
                </button>
              </div>
            </form>
          </DocumentDialog>
        )}
        {deleteTarget && (
          <DocumentDialog label={`确认${space.deleteLabel}`} title={`删除这篇${space.itemLabel}？`} closeLabel="取消"
            close={() => { if (!deleting) setDeleteTarget(null) }}>
            <p>「{deleteTarget.id}」将移到{space.trashNotice}。</p>
            <button type="button" disabled={deleting} onClick={deleteDocument}>
              {deleting ? '正在删除…' : '确认删除'}
            </button>
          </DocumentDialog>
        )}
      </main>
      {showChat && (
      <PrimaryConversation>
        {view?.root ? (
          <AgentConversation
            key={chat}
            session={session}
            pendingContext={!contextReady || !!syncError}
            workspaceOrigin={{
              workspace: 'library',
              module: space.id === 'notes' ? 'notes' : 'journal',
              label: space.id === 'notes' ? 'Library · 笔记' : 'Library · 日志',
              entityId: docId || '',
              entityTitle: doc?.title || space.shortLabel,
            }}
            workspaceContext={{
              workspace: 'library',
              module: space.id === 'notes' ? 'notes' : 'journal',
              entityId: docId || '',
              entityTitle: doc?.title || space.shortLabel,
              extra: {
                chatSessionId: chat,
                selection: followed,
                excerpts,
              },
            }}
            quickActions={[
              {
                id: `${space.id}-append`,
                label: '总结并追加到本文',
                mode: 'prefill',
                prompt: '整理我们刚才的讨论，用 propose (append) 提交追加草稿到当前文档。',
              },
              {
                id: `${space.id}-revise`,
                label: '润色重构本文',
                mode: 'prefill',
                prompt: '通读当前文档后进行结构化润色与精简，用 propose (mode: "edit") 提交全文修订草稿供 Diff 审阅。',
              },
              {
                id: `${space.id}-create`,
                label: '新建专题笔记',
                mode: 'prefill',
                prompt: '把刚才的要点整理成一篇新的专题笔记，直接创建放入「专题笔记」目录。',
              },
              {
                id: `${space.id}-search`,
                label: '检索相关旧笔记',
                mode: 'prefill',
                prompt: '在当前笔记库中检索与当前主题相关的历史笔记并对比异同。',
              },
            ]}
            contextStrip={
              <>
                <div className="acw-ctx-row">
                  <span className="acw-ctx-tag">{doc?.group || space.shortLabel}</span>
                  <span
                    className="acw-ctx-text is-strong"
                    title={[space.shortLabel, doc?.group, doc?.title].filter(Boolean).join(' · ')}
                  >
                    {doc?.title || `选择一篇${space.itemLabel}即可对话`}
                  </span>
                  <div className="acw-ctx-tools">
                    <PromptPin id={space.chatPromptId} label={`${space.chatLabel} Prompt`} />
                    <QuoteControls {...controls} compact />
                  </div>
                </div>
                {followed && (
                  <div className="acw-ctx-subline" title={followed}>
                    <span className="acw-ctx-tag">选区 {followed.length}字</span>
                    <span>{followed}</span>
                  </div>
                )}
                {quoteError && (
                  <span className="acw-ctx-alert" role="alert">
                    {quoteError}
                  </span>
                )}
                {syncError ? (
                  <span className="acw-ctx-alert" role="alert">
                    引用同步失败 · {syncError}
                    <button
                      type="button"
                      className="acw-ctx-mini-btn"
                      onClick={() => setSyncAttempt((n) => n + 1)}
                    >
                      重试同步
                    </button>
                  </span>
                ) : (
                  docId &&
                  !contextReady && (
                    <span className="acw-ctx-status" role="status">
                      正在同步上下文…
                    </span>
                  )
                )}
              </>
            }
            excerpts={excerpts.map((item, idx) => ({
              id: idx,
              label: `${item.id.replace(/\.md$/, '')} · ${item.text.slice(0, 22)}`,
              text: item.text,
            }))}
            onRemoveExcerpt={(idx) => updateExcerpts(excerpts.filter((_, index) => index !== idx))}
            onClearExcerpts={() => updateExcerpts([])}
          />
        ) : (
          <p className="acw-loading" role="status">
            正在连接{space.chatLabel}…
          </p>
        )}
      </PrimaryConversation>
      )}
    </>
  )
}

export function PaperJournalLinks({ binding, paper, open, openNotes }) {
  const [rows, setRows] = useState([])
  useEffect(() => {
    setRows([])
    if (!paper) return
    const controller = new AbortController()
    const loadSpace = (apiPath, kind) =>
      fetch(apiPath, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: binding, op: 'paperLinks', paper }),
      })
        .then(async (r) => (r.ok ? (await r.json()).map((item) => ({ ...item, kind })) : []))
        .catch(() => [])
    Promise.all([
      loadSpace('api/siling.journal', 'journal'),
      openNotes ? loadSpace('api/siling.notes', 'notes') : Promise.resolve([]),
    ]).then(([journalRows, notesRows]) => {
      if (!controller.signal.aborted) setRows([...journalRows, ...notesRows])
    })
    return () => controller.abort()
  }, [binding, paper, openNotes])
  return rows.length ? (
    <section className="jr-related">
      <h3>引用这篇论文的学习记录</h3>
      {rows.map((r) => (
        <button key={r.kind + ':' + r.id} onClick={() => (r.kind === 'notes' ? openNotes(r.id) : open(r.id))}>
          {r.kind === 'notes' ? `普通笔记 · ${r.title}` : r.title}
        </button>
      ))}
    </section>
  ) : null
}
