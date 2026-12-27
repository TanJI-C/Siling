import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AgentConversation, PrimaryConversation } from '../shell/agent-workspace.jsx'
import { Markdown } from '../shared/markdown.jsx'
import { PromptPin } from './prompt-inspector.jsx'
import { LibraryStripTabs } from './library-tabs.jsx'
import { subscribeWorkspaceUpdates } from '../agents/uaw-api.mjs'
import { SearchField } from '../shell/workbench.jsx'

const pendingSessions = new Map()

async function retainPaperSession(ctx, sid, root, checkExists, source = 'librarySurveyPaper') {
  if (!pendingSessions.has(sid)) {
    pendingSessions.set(
      sid,
      (async () => {
        if (!(await checkExists()).exists) {
          const created = await ctx.sessions.create({ sessionId: sid, cwd: root })
          if (created !== sid && !(await checkExists()).exists) {
            throw Error('会话未能关联，请重试')
          }
        }
        for (let attempt = 0; attempt < 8; attempt++) {
          await ctx.sessions.refresh()
          if (ctx.sessions.list.getSnapshot().byId[sid]) return
          await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)))
        }
        throw Error('DSH 尚未同步会话目录，请重新连接')
      })().finally(() => pendingSessions.delete(sid)),
    )
  }
  await pendingSessions.get(sid)
  const hold = ctx.sessions.retain(sid, { source, facets: { conversation: true } })
  try {
    await hold.ready
    return hold
  } catch (e) {
    hold.release()
    throw e
  }
}

async function surveyApi(session, op, payload = {}, signal) {
  const res = await fetch('api/siling.survey', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...payload }),
    signal,
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    if (res.status === 404) {
      throw Error('工作台后端尚未加载 /api/siling.survey 接口，请重启 DSH 工作台服务后刷新页面。')
    }
    throw Error(`深度调研接口返回非 JSON 响应（HTTP ${res.status}）`)
  }
  if (!res.ok) throw Error(data?.error || `深度调研操作失败（HTTP ${res.status}）`)
  return data
}

async function researchApi(session, op, payload = {}, signal) {
  const res = await fetch('api/siling.research', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...payload }),
    signal,
  })
  const data = await res.json()
  if (!res.ok) throw Error(data.error || '论文工作台操作失败')
  return data
}

const STATUS_LABELS = {
  running: '调研中',
  ready: '已完成',
  draft: '草稿',
  canceled: '已取消',
  failed: '失败',
}

const PAPER_FILTERS = [
  ['all', '全部'],
  ['unlinked', '未入库'],
  ['downloadable', '可下载 PDF'],
  ['queued', '待读'],
  ['draft', '待审阅'],
  ['noted', '已有笔记'],
]

function todayDate() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

function formatDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10)
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d)
}

function CreateSurveyPanel({
  onCreate,
  onCancel,
  onOpenAssistant,
  canCancel,
  busy,
}) {
  const [topic, setTopic] = useState('')
  const [title, setTitle] = useState('')
  const [focus, setFocus] = useState('')
  const [scope, setScope] = useState('hybrid')
  const [cutoffDate, setCutoffDate] = useState(todayDate)
  const [importOpen, setImportOpen] = useState(false)
  const [importBody, setImportBody] = useState('')

  const effectiveTitle = title.trim() || (topic.trim() ? `${topic.trim()} · Research Landscape Report` : '')

  async function submit(autoRun) {
    if (!topic.trim() && !title.trim()) return
    await onCreate(
      {
        title: effectiveTitle,
        topic: topic.trim() || title.trim(),
        focus: focus.trim(),
        scope,
        cutoffDate: cutoffDate.trim() || todayDate(),
        body: importBody.trim() ? importBody : '',
      },
      autoRun,
    )
  }

  return (
    <section className="sv-create" aria-label="新建深度调研">
      <div className="sv-create-head">
        <div>
          <h1>新建深度调研</h1>
          <p className="lw-sub">
            围绕指定研究方向生成面向科研决策的 <strong>Research Landscape &amp; Open Problems Report</strong>
            ，自动整合本地论文库与外部检索，并将报告提及的论文直接联动到下载入库、精读笔记和跨论文比较。
          </p>
        </div>
        <PromptPin id="survey.report" label="深度调研 Prompt" />
      </div>

      <form
        className="sv-create-form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit(!importBody.trim())
        }}
      >
        <label className="sv-field">
          <span>研究方向 / 调研主题 *</span>
          <input
            autoFocus
            required
            placeholder="例如：VLA 视觉语言动作模型与世界模型融合 / Agentic RL 奖励验证"
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
          />
        </label>

        <label className="sv-field">
          <span>报告标题（可选，留空自动生成）</span>
          <input
            placeholder={topic.trim() ? `${topic.trim()} · Research Landscape Report` : '自定义报告标题'}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>

        <label className="sv-field">
          <span>重点关注问题 / 调研约束（可选）</span>
          <textarea
            rows={3}
            placeholder="例如：重点对比离散动作 token 与连续 Flow Matching 范式、梳理真机泛化瓶颈与可比评测口径，并标注最值得投入的 3 个开放问题…"
            value={focus}
            onChange={(e) => setFocus(e.target.value)}
          />
        </label>

        <div className="sv-field-row">
          <label className="sv-field">
            <span>检索范围</span>
            <select value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="hybrid">本地论文库 + 外部学术检索（推荐）</option>
              <option value="local">仅基于本地论文库馆藏</option>
            </select>
          </label>
          <label className="sv-field">
            <span>调研时间截止点</span>
            <input type="date" value={cutoffDate} onChange={(e) => setCutoffDate(e.target.value)} />
          </label>
        </div>

        <details className="sv-import-box" open={importOpen} onToggle={(e) => setImportOpen(e.currentTarget.open)}>
          <summary>或者直接粘贴已有调研报告 Markdown（自动抽取论文做一键联动）</summary>
          <textarea
            rows={8}
            placeholder="在此粘贴已有的 Research Landscape Report Markdown；创建后会自动识别其中的 arXiv / OpenReview / DOI / PDF 论文链接并匹配本地馆藏…"
            value={importBody}
            onChange={(e) => setImportBody(e.target.value)}
          />
        </details>

        <p className="sv-chat-hint" role="note">
          <span>
            调研围绕右侧统一 <strong>「调研对话」</strong> 窗口进行，运行时（DSH / Codex / Antigravity）、模型、推理强度与权限均在对话窗口底部设置。也可以直接在右侧对话输入研究方向启动调研。
          </span>
          {onOpenAssistant && (
            <button type="button" onClick={onOpenAssistant}>
              打开调研对话
            </button>
          )}
        </p>

        <div className="sv-create-actions">
          <button
            type="submit"
            className="lw-primary"
            disabled={busy || (!topic.trim() && !title.trim())}
          >
            {busy ? '正在准备…' : importBody.trim() ? '保存并抽取关联论文' : '创建并在对话中开始调研'}
          </button>
          {!importBody.trim() && (
            <button
              type="button"
              disabled={busy || (!topic.trim() && !title.trim())}
              onClick={() => void submit(false)}
            >
              仅创建空白报告
            </button>
          )}
          {canCancel && (
            <button type="button" disabled={busy} onClick={onCancel}>
              取消
            </button>
          )}
        </div>
      </form>

      <div className="sv-framework-preview" aria-label="调研框架预览">
        <strong>默认报告结构（可在「Prompt 管理 → 深度调研」随时自定义）</strong>
        <ol>
          <li>Executive Summary — 快速建立研究直觉与核心矛盾</li>
          <li>Research Evolution — 范式演进、技术继承与实质突破</li>
          <li>Research Landscape &amp; Frontier — 技术版图、Trade-off 与前沿争议</li>
          <li>Fundamental Challenges &amp; Open Problems — 四类核心瓶颈拆解</li>
          <li>Established Knowledge &amp; Research Lessons — 必继承经验与避坑清单</li>
          <li>Evaluation &amp; Evidence — Benchmark 合理性与证据质量审视</li>
          <li>Research Opportunities — 优先级排序的下一步研究切入点</li>
        </ol>
      </div>
    </section>
  )
}

export function SurveyView({
  binding,
  folder,
  ctx,
  SessionProvider,
  renderSlot,
  initialSurveyId = '',
  openPaper,
  openJournal,
  openNotes,
  refreshCatalog,
  comparePapers,
  primaryVisible = false,
  sendPrompt,
  prefillComposer,
  interruptChat,
  openAssistant,
  onSurveyChange,
}) {
  const storageKey = 'siling.survey.active'
  const draftChatKey = 'siling.survey.draftChat'
  const [items, setItems] = useState(null)
  const [activeId, setActiveId] = useState(() => initialSurveyId || sessionStorage.getItem(storageKey) || '')
  const [creating, setCreating] = useState(false)
  const [detail, setDetail] = useState(null)
  const [tab, setTab] = useState('调研报告')
  const [listQuery, setListQuery] = useState('')
  const [indexOpen, setIndexOpen] = useState(false)
  const [draftChatId, setDraftChatId] = useState(() => {
    try {
      const saved = sessionStorage.getItem(draftChatKey)
      if (saved && /^library-survey-new-[a-f0-9-]{36}$/.test(saved)) return saved
      const next = 'library-survey-new-' + crypto.randomUUID()
      sessionStorage.setItem(draftChatKey, next)
      return next
    } catch {
      return 'library-survey-new-' + crypto.randomUUID()
    }
  })
  const [pinnedChatBySurvey, setPinnedChatBySurvey] = useState({})

  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyCreate, setBusyCreate] = useState(false)

  // Report editing & supplement
  const [editing, setEditing] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editBody, setEditBody] = useState('')
  const [savingBody, setSavingBody] = useState(false)
  const [supplementOpen, setSupplementOpen] = useState(false)
  const [supplementText, setSupplementText] = useState('')
  const [selection, setSelection] = useState('')

  // Unified chat-driven survey run controls
  const [chatRunning, setChatRunning] = useState(false)
  const [pendingDispatch, setPendingDispatch] = useState(null) // { surveyId, kind, focus, force }
  const [pendingRun, setPendingRun] = useState(null) // { surveyId, runId, kind }
  const [canceling, setCanceling] = useState(false)
  const pendingRunRef = useRef(null)
  const chatRunningRef = useRef(false)
  const prevChatRunningRef = useRef(false)
  const chatSawRunningForRunRef = useRef('')
  const dispatchInFlightRef = useRef(false)
  const showCreatorRef = useRef(false)
  const draftChatIdRef = useRef(draftChatId)
  draftChatIdRef.current = draftChatId

  // Paper linkage states
  const [paperFilter, setPaperFilter] = useState('all')
  const [paperQuery, setPaperQuery] = useState('')
  const [selectedKeys, setSelectedKeys] = useState([])
  const [paperJobs, setPaperJobs] = useState({}) // paperKey -> { stage, kind, catalogId, runId, message, error }
  const [batchProgress, setBatchProgress] = useState(null) // { action, done, total, current, errors }
  const [exportBusy, setExportBusy] = useState('')

  const reportHostRef = useRef(null)
  const detailStampRef = useRef('')
  const detailSeqRef = useRef(0)
  const aliveRef = useRef(true)

  const rotateDraftChatId = useCallback(() => {
    const next = 'library-survey-new-' + crypto.randomUUID()
    try {
      sessionStorage.setItem(draftChatKey, next)
    } catch {
      // ignore storage error
    }
    setDraftChatId(next)
    return next
  }, [])

  const call = useCallback((op, payload = {}, signal) => surveyApi(binding, op, payload, signal), [binding])

  const loadList = useCallback(async () => {
    try {
      const res = await call('list')
      if (!aliveRef.current) return
      setItems(res.items || [])
      setError('')
      setActiveId((prev) => {
        if (prev && res.items.some((x) => x.id === prev)) return prev
        if (initialSurveyId && res.items.some((x) => x.id === initialSurveyId)) return initialSurveyId
        return res.items[0]?.id || ''
      })
    } catch (e) {
      if (aliveRef.current) setError(e.message)
    }
  }, [call, initialSurveyId])

  useEffect(() => {
    aliveRef.current = true
    void loadList()
    return () => {
      aliveRef.current = false
    }
  }, [loadList])

  useEffect(() => {
    if (activeId) sessionStorage.setItem(storageKey, activeId)
    else sessionStorage.removeItem(storageKey)
    onSurveyChange?.(activeId)
  }, [activeId, onSurveyChange])

  const pullDetail = useCallback(
    async (force = false) => {
      if (!activeId || creating) return
      const seq = ++detailSeqRef.current
      const res = await call('detail', { id: activeId, stamp: force ? '' : detailStampRef.current })
      if (!aliveRef.current || seq !== detailSeqRef.current || res.unchanged) return
      detailStampRef.current = res.stamp
      setDetail(res)
    },
    [activeId, creating, call],
  )

  useEffect(() => {
    detailStampRef.current = ''
    setDetail(null)
    setEditing(false)
    setSelection('')
    setSelectedKeys([])
    setSupplementOpen(false)
    setSupplementText('')
    if (!activeId || creating) return
    const pullNow = () => pullDetail().catch((e) => aliveRef.current && setError(e.message))
    pullNow()
    const timer = setInterval(() => {
      if (!document.hidden) pullNow()
    }, 2200)
    return () => {
      clearInterval(timer)
    }
  }, [activeId, creating, pullDetail])

  // Real-time sync for survey creation (from unified chat) & updates across tabs
  useEffect(() => {
    return subscribeWorkspaceUpdates({ workspace: 'library', module: 'survey' }, (ev) => {
      if (!aliveRef.current) return
      const action = ev?.action || ''
      const entityId = ev?.entityId || ''
      if (action === 'survey.create' && entityId && showCreatorRef.current) {
        // Keep the live draft chat session mounted while revealing the newly created report on the left
        const liveDraftId = draftChatIdRef.current
        setPinnedChatBySurvey((prev) => ({ ...prev, [entityId]: liveDraftId }))
        setCreating(false)
        setActiveId(entityId)
        setTab('调研报告')
        void loadList()
        return
      }
      if (['survey.create', 'survey.publish', 'survey.updateMeta', 'survey.begin', 'survey.cancel', 'survey.fail', 'survey.turnEnd'].includes(action)) {
        void loadList()
      }
      if (!creating && activeId && (!entityId || entityId === activeId)) {
        pullDetail(true).catch(() => {})
      }
    })
  }, [activeId, creating, loadList, pullDetail])

  // Sync view & selection context to Host for 调研对话
  useEffect(() => {
    if (!activeId || creating) return
    call('context', { id: activeId, view: tab, selection }).catch(() => {})
  }, [activeId, creating, tab, selection, call])

  const task = detail?.survey?.task
  const running = task?.status === 'running'
  const busyRun = !!pendingRun || running

  const handleChatRunningChange = useCallback((isRunning) => {
    const next = Boolean(isRunning)
    chatRunningRef.current = next
    setChatRunning(next)
  }, [])

  // Track when chat enters running state for the active chat-dispatched survey run,
  // and settle non-DSH runs (Codex/Antigravity) cleanly if the turn ends without publishing.
  useEffect(() => {
    const wasRunning = prevChatRunningRef.current
    prevChatRunningRef.current = chatRunning
    if (chatRunning && running && task?.via === 'chat' && task?.id) {
      chatSawRunningForRunRef.current = task.id
      return
    }
    if (
      wasRunning &&
      !chatRunning &&
      running &&
      task?.via === 'chat' &&
      task?.id &&
      chatSawRunningForRunRef.current === task.id &&
      activeId
    ) {
      const targetId = activeId
      const targetRunId = task.id
      chatSawRunningForRunRef.current = ''
      const timer = setTimeout(async () => {
        if (!aliveRef.current || chatRunningRef.current) return
        try {
          const fresh = await call('detail', { id: targetId, stamp: '' })
          if (!aliveRef.current) return
          if (fresh?.survey?.task?.status === 'running' && fresh.survey.task.id === targetRunId) {
            await call('fail', {
              id: targetId,
              run: targetRunId,
              error: '本轮对话已结束但尚未发布报告，请在右侧「调研对话」查看详情、调整模型或继续让 Agent 发布。',
            }).catch(() => {})
            await pullDetail(true).catch(() => {})
            await loadList()
          } else {
            detailStampRef.current = fresh.stamp
            setDetail(fresh)
            await loadList()
          }
        } catch {
          // ignore transient refresh error
        }
      }, 300)
      return () => clearTimeout(timer)
    }
  }, [chatRunning, running, task?.via, task?.id, activeId, call, pullDetail, loadList])

  const requestSurveyRun = useCallback(
    (targetSurveyId, kind = 'report', extraFocus = '', { force = false } = {}) => {
      if (!targetSurveyId || pendingRunRef.current || dispatchInFlightRef.current) return
      setError('')
      setNotice('')
      openAssistant?.()
      setPendingDispatch({
        surveyId: targetSurveyId,
        kind,
        focus: extraFocus || '',
        force,
      })
    },
    [openAssistant],
  )

  const startSurveyRun = useCallback(
    (kind = 'report', extraFocus = '', opts = {}) => {
      if (!activeId) return
      requestSurveyRun(activeId, kind, extraFocus, opts)
    },
    [activeId, requestSurveyRun],
  )

  // Flush queued survey run once the target survey's unified AgentConversation is active & visible
  useEffect(() => {
    if (!pendingDispatch || creating || activeId !== pendingDispatch.surveyId || !primaryVisible) return
    if (detail?.survey?.id !== pendingDispatch.surveyId) return
    if (dispatchInFlightRef.current) return

    const req = pendingDispatch
    setPendingDispatch(null)
    dispatchInFlightRef.current = true
    const current = { surveyId: req.surveyId, kind: req.kind, runId: '' }
    pendingRunRef.current = current
    setPendingRun(current)
    let runId = ''

    const sendWithRetry = async (promptText) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        if (!aliveRef.current) return false
        const res = sendPrompt?.(promptText)
        if (res !== undefined) {
          await res
          return true
        }
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      throw Error('调研对话窗口尚未就绪，请打开右侧「调研对话」后重试。')
    }

    ;(async () => {
      try {
        const res = await call('begin', {
          id: req.surveyId,
          kind: req.kind,
          focus: req.focus || undefined,
          via: 'chat',
          force: req.force || undefined,
        })
        runId = res.run
        current.runId = runId
        setPendingRun({ ...current })
        await sendWithRetry(res.prompt)
        setSupplementOpen(false)
        setSupplementText('')
        await pullDetail(true).catch(() => {})
        await loadList()
      } catch (e) {
        if (runId) {
          await call('fail', { id: req.surveyId, run: runId, error: e?.message || '发送失败' }).catch(() => {})
        }
        if (!e?.__errorDisplayed && aliveRef.current) {
          setError(e?.message || '发起深度调研失败')
        }
        await pullDetail(true).catch(() => {})
        await loadList()
      } finally {
        dispatchInFlightRef.current = false
        if (pendingRunRef.current === current) {
          pendingRunRef.current = null
          if (aliveRef.current) setPendingRun(null)
        }
      }
    })()
  }, [pendingDispatch, creating, activeId, primaryVisible, detail?.survey?.id, call, sendPrompt, pullDetail, loadList])

  async function cancelSurveyRun() {
    if (canceling || !activeId) return
    setCanceling(true)
    setError('')
    const targetRun = pendingRunRef.current?.runId || (running ? task?.id : '')
    try {
      await Promise.resolve(interruptChat?.()).catch(() => {})
      if (targetRun) {
        await call('cancel', { id: activeId, run: targetRun }).catch(() => {})
      }
      chatSawRunningForRunRef.current = ''
      await pullDetail(true)
      await loadList()
    } catch (e) {
      setError(e.message)
    } finally {
      setCanceling(false)
    }
  }

  async function handleCreate(payload, autoRun) {
    if (busyCreate) return
    setBusyCreate(true)
    setError('')
    setNotice('')
    try {
      const created = await call('create', payload)
      await loadList()
      detailStampRef.current = created.stamp
      setDetail(created)
      setActiveId(created.survey.id)
      setCreating(false)
      setTab(payload.body && created.papers.length > 0 ? '关联论文' : '调研报告')
      if (autoRun) {
        setNotice('已创建调研主题，正在发送到右侧「调研对话」执行…')
        requestSurveyRun(created.survey.id, 'report', payload.focus || '')
      } else {
        setNotice(
          payload.body
            ? `已导入报告并抽取 ${created.papers.length} 篇关联论文。`
            : '已创建空白调研报告，点击「在对话中开始调研」即可启动。',
        )
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setBusyCreate(false)
    }
  }

  async function handleSaveBody() {
    if (!detail || savingBody) return
    setSavingBody(true)
    setError('')
    try {
      const next = await call('save', {
        id: detail.survey.id,
        rev: detail.survey.rev,
        title: editTitle.trim() || detail.survey.title,
        body: editBody,
      })
      detailStampRef.current = next.stamp
      setDetail(next)
      setEditing(false)
      setNotice(`已保存报告正文，共识别 ${next.papers.length} 篇关联论文。`)
      await loadList()
    } catch (e) {
      setError(e.message)
    } finally {
      setSavingBody(false)
    }
  }

  async function handleDelete() {
    if (!detail) return
    if (!window.confirm(`确定将调研报告「${detail.survey.title}」移入回收站？`)) return
    setError('')
    try {
      await call('delete', { id: detail.survey.id })
      setDetail(null)
      setActiveId('')
      setNotice('已将调研报告移入 data/user/surveys/.trash/。')
      await loadList()
    } catch (e) {
      setError(e.message)
    }
  }

  // ── Paper Linkage Actions ──
  const updateJob = useCallback((paperKey, patch) => {
    setPaperJobs((prev) => ({
      ...prev,
      [paperKey]: patch ? { ...(prev[paperKey] || {}), ...patch } : undefined,
    }))
  }, [])

  async function handleDownloadPaper(paper) {
    updateJob(paper.paperKey, { stage: 'downloading', error: '', message: '正在下载 PDF 并解析入库…' })
    setError('')
    try {
      const res = await call('downloadPaper', { paper })
      const warn = [res.processError, res.queueError].filter(Boolean).join('；')
      updateJob(paper.paperKey, {
        stage: 'done',
        catalogId: res.catalogId || paper.catalogId,
        error: '',
        message: res.processed
          ? '已下载 PDF 并完成正文解析入库'
          : warn
            ? `已下载 PDF（${warn}）`
            : '已下载 PDF 并加入论文库',
      })
      await Promise.all([pullDetail(true), refreshCatalog?.(true)])
      return res
    } catch (e) {
      updateJob(paper.paperKey, { stage: 'error', error: e.message, message: '' })
      return null
    }
  }

  async function handleQueuePaper(paper) {
    updateJob(paper.paperKey, { stage: 'queueing', error: '', message: '正在加入待读清单…' })
    setError('')
    try {
      const res = await call('queuePaper', { paper })
      updateJob(paper.paperKey, {
        stage: 'done',
        catalogId: res.catalogId || paper.catalogId,
        error: '',
        message: res.queueStatus === '已在清单' ? '已在待读清单中' : '已加入待读清单',
      })
      await Promise.all([pullDetail(true), refreshCatalog?.(true)])
      return res
    } catch (e) {
      updateJob(paper.paperKey, { stage: 'error', error: e.message, message: '' })
      return null
    }
  }

  async function handleGenerateNote(paper, kind = 'note') {
    const label = kind === 'impression' ? 'First Impression' : '研究笔记'
    updateJob(paper.paperKey, {
      stage: 'preparing',
      kind,
      error: '',
      message: paper.hasPdf ? `正在连接论文会话并启动${label}…` : '正在下载入库论文并准备生成…',
    })
    setError('')
    let tempHold = null
    let catalogId = paper.catalogId
    let runId = ''
    try {
      const ensured = await call('ensurePaper', { paper, downloadIfPossible: !paper.hasPdf })
      catalogId = ensured.catalogId
      const sid = 'siling-paper-' + catalogId
      updateJob(paper.paperKey, {
        stage: 'connecting',
        kind,
        catalogId,
        error: '',
        message: ensured.downloadWarning
          ? `已按链接入库（${ensured.downloadWarning}），正在启动${label}…`
          : `正在启动「${label}」生成…`,
      })
      tempHold = await retainPaperSession(
        ctx,
        sid,
        folder,
        () => researchApi(binding, 'sessionExists', { paper: catalogId }),
        'librarySurveyPaper',
      )
      const dir = await ctx.modelDirectories.directoryFor(sid).load()
      if (dir.status === 'ready' && !dir.groups.some((g) => g.models.length)) {
        throw Error('请先在 DSH 模型设置中配置可用提供商，再生成笔记。')
      }
      const began = await researchApi(binding, 'begin', { paper: catalogId, kind })
      runId = began.run
      updateJob(paper.paperKey, {
        stage: 'running',
        kind,
        catalogId,
        runId,
        error: '',
        message: `Agent 正在生成${label}（可点「打开论文页」实时查看）…`,
      })
      const promptRes = await tempHold.binding.session.prompt(
        [{ type: 'text', text: began.prompt }],
        'queue',
        undefined,
        runId,
      )
      if (promptRes?.ok === false) {
        throw Error(promptRes.error?.message || 'DSH 未接收生成请求，请检查论文会话模型设置')
      }
      await Promise.all([pullDetail(true), refreshCatalog?.(true)])
    } catch (e) {
      if (runId && catalogId) {
        await researchApi(binding, 'fail', { paper: catalogId, run: runId, error: e.message }).catch(() => {})
      }
      updateJob(paper.paperKey, { stage: 'error', kind, catalogId, error: e.message, message: '' })
    } finally {
      tempHold?.release()
    }
  }

  async function handleCancelPaperAction(paper) {
    const job = paperJobs[paper.paperKey]
    const catalogId = job?.catalogId || paper.catalogId
    if (!catalogId) return
    try {
      const targetRun = job?.runId
      if (targetRun) {
        await researchApi(binding, 'cancel', { paper: catalogId, run: targetRun })
      } else {
        const d = await researchApi(binding, 'detail', { paper: catalogId })
        if (d?.state?.task?.status === 'running') {
          await researchApi(binding, 'cancel', { paper: catalogId, run: d.state.task.id })
        }
      }
      updateJob(paper.paperKey, { stage: 'canceled', error: '', message: '已停止生成' })
      await Promise.all([pullDetail(true), refreshCatalog?.(true)])
    } catch (e) {
      updateJob(paper.paperKey, { stage: 'error', error: e.message, message: '' })
    }
  }

  // Clear local running indicator once backend reports task finished
  useEffect(() => {
    if (!detail?.papers?.length) return
    setPaperJobs((prev) => {
      let changed = false
      const next = { ...prev }
      for (const p of detail.papers) {
        const job = prev[p.paperKey]
        if (job?.stage === 'running' && !p.taskRunning) {
          changed = true
          next[p.paperKey] = {
            ...job,
            stage: 'done',
            message: p.hasDraft
              ? '笔记草稿已生成，请点击「审阅笔记」确认保存'
              : p.hasNote
                ? '已完成更新，可查看笔记'
                : '生成流程已结束',
          }
        }
      }
      return changed ? next : prev
    })
  }, [detail?.papers])

  async function handleBatchDownload() {
    if (!detail || batchProgress) return
    const targets = detail.papers.filter((p) => selectedKeys.includes(p.paperKey) && !p.hasPdf && (p.downloadable || p.url))
    if (!targets.length) {
      setNotice('所选论文均已下载 PDF 或缺少可下载链接。')
      return
    }
    const errors = []
    setBatchProgress({ action: 'download', done: 0, total: targets.length, current: targets[0].title, errors: [] })
    for (let i = 0; i < targets.length; i++) {
      const p = targets[i]
      setBatchProgress({ action: 'download', done: i, total: targets.length, current: p.title, errors: [...errors] })
      const ok = await handleDownloadPaper(p)
      if (!ok) errors.push(p.title)
    }
    setBatchProgress(null)
    setNotice(
      errors.length
        ? `批量下载完成：成功 ${targets.length - errors.length}/${targets.length} 篇（失败：${errors.slice(0, 3).join('、')}${errors.length > 3 ? '…' : ''}）`
        : `已一键下载并入库 ${targets.length} 篇论文。`,
    )
  }

  async function handleBatchQueue() {
    if (!detail || batchProgress) return
    const targets = detail.papers.filter((p) => selectedKeys.includes(p.paperKey) && !p.queued && p.url)
    if (!targets.length) {
      setNotice('所选论文均已在待读清单中或缺少链接。')
      return
    }
    const errors = []
    setBatchProgress({ action: 'queue', done: 0, total: targets.length, current: targets[0].title, errors: [] })
    for (let i = 0; i < targets.length; i++) {
      const p = targets[i]
      setBatchProgress({ action: 'queue', done: i, total: targets.length, current: p.title, errors: [...errors] })
      const ok = await handleQueuePaper(p)
      if (!ok) errors.push(p.title)
    }
    setBatchProgress(null)
    setNotice(`已将 ${targets.length - errors.length}/${targets.length} 篇论文加入待读清单。`)
  }

  async function handleCompareSelected() {
    if (!detail || batchProgress) return
    const targets = detail.papers.filter((p) => selectedKeys.includes(p.paperKey)).slice(0, 4)
    if (targets.length < 2) {
      setError('请至少勾选 2 篇论文进入并排比较（最多 4 篇）。')
      return
    }
    setError('')
    setBatchProgress({ action: 'compare', done: 0, total: targets.length, current: '准备论文库条目…', errors: [] })
    const catalogIds = []
    try {
      for (let i = 0; i < targets.length; i++) {
        const p = targets[i]
        setBatchProgress({ action: 'compare', done: i, total: targets.length, current: p.title, errors: [] })
        if (p.catalogId) {
          catalogIds.push(p.catalogId)
        } else {
          const ensured = await call('ensurePaper', { paper: p, downloadIfPossible: false })
          catalogIds.push(ensured.catalogId)
        }
      }
      await refreshCatalog?.(true)
      await comparePapers?.(catalogIds)
    } catch (e) {
      setError(e.message)
    } finally {
      setBatchProgress(null)
    }
  }

  async function handleExportNote() {
    if (!detail || exportBusy) return
    setExportBusy('note')
    setError('')
    try {
      const res = await call('exportNote', { id: detail.survey.id })
      setNotice(
        `已归档至 Library 笔记库（${res.noteId} · r${res.noteRevision}）` +
          (res.viewError ? ` · Markdown 视图待修复：${res.viewError}` : ''),
      )
      await pullDetail(true)
      await loadList()
    } catch (e) {
      setError(e.message)
    } finally {
      setExportBusy('')
    }
  }

  async function handleExportJournal(target) {
    if (!detail || exportBusy) return
    setExportBusy(target)
    setError('')
    try {
      const res = await call('exportJournal', { id: detail.survey.id, target })
      setNotice(`已导出到${target === 'notes' ? '普通笔记' : '具身日志'}「专题笔记 / ${res.title}」。`)
      await pullDetail(true)
      await loadList()
    } catch (e) {
      setError(e.message)
    } finally {
      setExportBusy('')
    }
  }

  const visibleItems = useMemo(() => {
    const rows = items || []
    const q = listQuery.trim().toLowerCase()
    if (!q) return rows
    return rows.filter((r) => [r.title, r.topic, r.focus, r.cutoffDate].join(' ').toLowerCase().includes(q))
  }, [items, listQuery])

  const filteredPapers = useMemo(() => {
    const list = detail?.papers || []
    const q = paperQuery.trim().toLowerCase()
    return list.filter((p) => {
      if (paperFilter === 'unlinked' && p.inCatalog) return false
      if (paperFilter === 'downloadable' && (p.hasPdf || !p.downloadable)) return false
      if (paperFilter === 'queued' && !p.queued) return false
      if (paperFilter === 'draft' && !p.hasDraft) return false
      if (paperFilter === 'noted' && !p.hasNote) return false
      if (!q) return true
      return [p.title, p.arxivId, p.paperId, p.venue, p.section, p.role, p.whyMatters, ...(p.authors || [])]
        .join(' ')
        .toLowerCase()
        .includes(q)
    })
  }, [detail?.papers, paperFilter, paperQuery])

  const paperFilterCounts = useMemo(() => {
    const list = detail?.papers || []
    return {
      all: list.length,
      unlinked: list.filter((p) => !p.inCatalog).length,
      downloadable: list.filter((p) => !p.hasPdf && p.downloadable).length,
      queued: list.filter((p) => p.queued).length,
      draft: list.filter((p) => p.hasDraft).length,
      noted: list.filter((p) => p.hasNote).length,
    }
  }, [detail?.papers])

  const showCreator = creating || (items !== null && items.length === 0)
  showCreatorRef.current = showCreator
  const effectiveChatSessionId =
    showCreator || !activeId
      ? draftChatId
      : pinnedChatBySurvey[activeId] || 'siling-survey-' + activeId

  return (
    <>
      <main className="lw-main sv-root" aria-label="深度调研工作台">
        {error && (
          <div role="alert" className="lw-error">
            {error}{' '}
            <button
              type="button"
              onClick={() => {
                setError('')
                void loadList()
                void pullDetail(true)
              }}
            >
              重试
            </button>
          </div>
        )}
        {notice && (
          <div className="lw-notice">
            <span role="status">{notice}</span>
            <button type="button" aria-label="收起提示" onClick={() => setNotice('')}>
              ×
            </button>
          </div>
        )}

        <button
          type="button"
          className="sv-mobile-toggle"
          aria-expanded={indexOpen}
          onClick={() => setIndexOpen((v) => !v)}
        >
          调研目录 · {items?.length ?? 0}
        </button>

        <div className="sv-layout" data-index-open={indexOpen || undefined}>
          <aside className="sv-sidebar" aria-label="调研报告目录">
            <div className="sv-sidebar-head">
              <button
                type="button"
                className="lw-primary sv-new-btn"
                onClick={() => {
                  rotateDraftChatId()
                  setPendingDispatch(null)
                  setCreating(true)
                  setIndexOpen(false)
                  setError('')
                  setNotice('')
                  openAssistant?.()
                }}
              >
                ＋ 新建深度调研
              </button>
            </div>
            <SearchField
              label="检索调研报告"
              placeholder="筛选调研主题或标题"
              value={listQuery}
              onChange={setListQuery}
              onReveal={() => setIndexOpen(true)}
            />
            {!items ? (
              <p className="lw-loading" role="status">
                正在读取调研目录…
              </p>
            ) : (
              <div className="sv-list">
                {visibleItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="sv-list-item"
                    aria-current={!showCreator && item.id === activeId ? 'page' : undefined}
                    onClick={() => {
                      setPendingDispatch(null)
                      setCreating(false)
                      setActiveId(item.id)
                      setIndexOpen(false)
                      setError('')
                      setNotice('')
                    }}
                  >
                    <div className="sv-list-row">
                      <strong>{item.title}</strong>
                      <span className="sv-status-badge" data-status={item.status}>
                        {STATUS_LABELS[item.status] || item.status}
                      </span>
                    </div>
                    <div className="sv-list-meta">
                      <span>{item.paperCount} 篇论文</span>
                      <span>·</span>
                      <span>{item.cutoffDate || formatDate(item.updatedAt)}</span>
                    </div>
                  </button>
                ))}
                {!visibleItems.length && (
                  <p className="lw-empty">
                    {items.length ? '没有匹配的调研报告。' : '还没有调研报告，在右侧新建第一份领域全景调研。'}
                  </p>
                )}
              </div>
            )}
          </aside>

          <section className="sv-content" aria-label="调研工作区">
            {showCreator ? (
              <CreateSurveyPanel
                busy={busyCreate}
                canCancel={(items?.length || 0) > 0}
                onCancel={() => setCreating(false)}
                onOpenAssistant={primaryVisible ? undefined : () => openAssistant?.()}
                onCreate={handleCreate}
              />
            ) : !detail ? (
              <p className="lw-loading" role="status">
                正在打开调研报告…
              </p>
            ) : (
              <>
                <header className="sv-head">
                  <div className="sv-head-top">
                    <div className="sv-title-block">
                      <h1>{detail.survey.title}</h1>
                      <div className="sv-meta-line">
                        <span>范围：{detail.survey.scope === 'local' ? '仅本地论文库' : '本地论文库 + 外部检索'}</span>
                        <span>·</span>
                        <span>截止：{detail.survey.cutoffDate || '—'}</span>
                        <span>·</span>
                        <span>更新于 {formatDate(detail.survey.updatedAt)}</span>
                        {detail.survey.exported?.noteId && (
                          <>
                            <span>·</span>
                            <span>笔记库 {detail.survey.exported.noteId}</span>
                          </>
                        )}
                      </div>
                      {detail.survey.focus && <p className="sv-focus-line">关注重点：{detail.survey.focus}</p>}
                    </div>
                  </div>

                  <div className="rd-actionbar sv-actionbar">
                    {busyRun ? (
                      <button
                        type="button"
                        className="lw-stop-btn"
                        disabled={canceling}
                        onClick={cancelSurveyRun}
                      >
                        {canceling ? '停止中…' : '停止调研'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="lw-primary"
                        disabled={chatRunning}
                        title={chatRunning ? '右侧调研对话正在运行，可先等待或停止' : '发送到右侧统一「调研对话」执行（模型与运行时在对话窗设置）'}
                        onClick={() => startSurveyRun('report')}
                      >
                        {detail.body.trim() ? '在对话中重新调研' : '在对话中开始调研'}
                      </button>
                    )}
                    <PromptPin id="survey.report" label="深度调研 Prompt" />

                    {detail.body.trim() && !busyRun && (
                      <button
                        type="button"
                        disabled={chatRunning}
                        aria-pressed={supplementOpen}
                        onClick={() => setSupplementOpen((v) => !v)}
                      >
                        补充 / 深化调研
                      </button>
                    )}

                    <button type="button" disabled={!folder} onClick={() => openAssistant?.()}>
                      {primaryVisible ? '聚焦调研对话' : '打开调研对话'}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        if (!editing) {
                          setEditTitle(detail.survey.title)
                          setEditBody(detail.body)
                          setTab('调研报告')
                        }
                        setEditing((v) => !v)
                      }}
                    >
                      {editing ? '退出编辑' : '编辑正文'}
                    </button>

                    <button
                      type="button"
                      disabled={!!exportBusy || !detail.body.trim()}
                      onClick={handleExportNote}
                    >
                      {exportBusy === 'note'
                        ? '归档中…'
                        : detail.survey.exported?.noteId
                          ? '更新笔记库'
                          : '归档至笔记库'}
                    </button>

                    <select
                      aria-label="导出到专题笔记"
                      value=""
                      disabled={!!exportBusy || !detail.body.trim()}
                      onChange={(e) => {
                        if (e.target.value) void handleExportJournal(e.target.value)
                      }}
                    >
                      <option value="">导出到专题…</option>
                      <option value="journal">具身日志 / 专题笔记</option>
                      <option value="notes">普通笔记 / 专题笔记</option>
                    </select>

                    {detail.survey.exported?.journalId && (
                      <button
                        type="button"
                        className="lw-link"
                        onClick={() => openJournal?.(detail.survey.exported.journalId)}
                      >
                        在具身日志打开 ↗
                      </button>
                    )}
                    {detail.survey.exported?.notesDocId && (
                      <button
                        type="button"
                        className="lw-link"
                        onClick={() => openNotes?.(detail.survey.exported.notesDocId)}
                      >
                        在普通笔记打开 ↗
                      </button>
                    )}

                    <button type="button" onClick={handleDelete}>
                      删除
                    </button>
                  </div>

                  {supplementOpen && (
                    <form
                      className="sv-supplement-bar"
                      onSubmit={(e) => {
                        e.preventDefault()
                        if (supplementText.trim()) startSurveyRun('supplement', supplementText.trim())
                      }}
                    >
                      <input
                        autoFocus
                        placeholder="输入要补充或深化的技术路线、时间段、对比问题或新论文线索…"
                        value={supplementText}
                        onChange={(e) => setSupplementText(e.target.value)}
                      />
                      <button type="submit" className="lw-primary" disabled={!supplementText.trim() || busyRun || chatRunning}>
                        发送到对话补充调研
                      </button>
                    </form>
                  )}

                  {task && task.status !== 'done' && (
                    <div className="rd-task" role="status" data-running={busyRun}>
                      <span>
                        {task.kind === 'supplement' ? '补充调研' : '深度调研'} ·{' '}
                        {busyRun ? '已在「调研对话」运行中…' : task.status === 'canceled' ? '已取消' : '执行失败'}{' '}
                        {!busyRun && task.error}
                      </span>
                      <div className="sv-task-actions">
                        {busyRun ? (
                          <>
                            <button type="button" onClick={() => openAssistant?.()}>
                              查看实时对话
                            </button>
                            <button type="button" className="lw-stop-btn" disabled={canceling} onClick={cancelSurveyRun}>
                              {canceling ? '停止中…' : '取消调研'}
                            </button>
                          </>
                        ) : (
                          <>
                            <button type="button" onClick={() => openAssistant?.()}>
                              在对话中调整模型
                            </button>
                            <button
                              type="button"
                              disabled={chatRunning}
                              onClick={() => startSurveyRun(task.kind || 'report', task.focus || '', { force: true })}
                            >
                              重试调研
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </header>

                <LibraryStripTabs
                  label="调研视图"
                  items={[
                    { id: '调研报告', label: '调研报告' },
                    { id: '关联论文', label: '关联论文', count: detail.stats.totalPapers },
                  ]}
                  activeId={tab}
                  onSelect={setTab}
                />

                {tab === '调研报告' && (
                  <div
                    className="sv-report-pane"
                    ref={reportHostRef}
                    onMouseUp={() => {
                      if (editing) return
                      const sel = window.getSelection()
                      if (sel && !sel.isCollapsed && reportHostRef.current?.contains(sel.anchorNode)) {
                        const t = sel.toString().trim()
                        if (t) setSelection(t.slice(0, 3000))
                      }
                    }}
                  >
                    {detail.stats.totalPapers > 0 && !editing && (
                      <div className="sv-linkage-strip">
                        <span>
                          已自动识别 <strong>{detail.stats.totalPapers}</strong> 篇论文：
                          {detail.stats.inCatalog} 篇在库 · {detail.stats.downloaded} 篇已下载 PDF ·{' '}
                          {detail.stats.withNote} 篇已有笔记
                          {detail.stats.withDraft > 0 ? ` · ${detail.stats.withDraft} 篇待审阅` : ''}
                        </span>
                        <button type="button" onClick={() => setTab('关联论文')}>
                          一键下载 / 生成笔记 →
                        </button>
                      </div>
                    )}

                    {selection && !editing && (
                      <div className="rd-selection">
                        <span>选区 · {selection.slice(0, 72)}</span>
                        <button type="button" onClick={() => openAssistant?.()}>
                          在调研对话追问
                        </button>
                        <button
                          type="button"
                          disabled={chatRunning || busyRun}
                          onClick={() => {
                            setSupplementOpen(true)
                            setSupplementText(`请深入展开并补充文献证据：${selection.slice(0, 200)}`)
                          }}
                        >
                          基于选区深化调研
                        </button>
                        <button type="button" aria-label="清除选区" onClick={() => setSelection('')}>
                          ×
                        </button>
                      </div>
                    )}

                    {editing ? (
                      <div className="sv-editor-wrap">
                        <label className="lw-label">
                          报告标题
                          <input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
                        </label>
                        <textarea
                          className="rd-editor sv-editor"
                          aria-label="调研报告 Markdown 正文"
                          value={editBody}
                          onChange={(e) => setEditBody(e.target.value)}
                        />
                        <div className="rd-tools">
                          <button
                            type="button"
                            className="lw-primary"
                            disabled={savingBody}
                            onClick={handleSaveBody}
                          >
                            {savingBody ? '保存中…' : '保存正文并重新抽取论文'}
                          </button>
                          <button type="button" disabled={savingBody} onClick={() => setEditing(false)}>
                            取消
                          </button>
                        </div>
                      </div>
                    ) : detail.body.trim() ? (
                      <Markdown outline text={detail.body} />
                    ) : (
                      <div className="sv-empty-report">
                        <p>
                          这份调研报告还没有正文。点击上方「在对话中开始调研」，或直接在右侧「调研对话」窗口选好运行时与模型后发起调研，报告与关联论文将自动同步到这里；也可点「编辑正文」手动粘贴内容。
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {tab === '关联论文' && (
                  <section className="sv-papers-pane" aria-label="报告关联论文与联动操作">
                    <div className="sv-paper-toolbar">
                      <div className="sv-filter-pills" role="group" aria-label="筛选关联论文">
                        {PAPER_FILTERS.map(([key, label]) => (
                          <button
                            key={key}
                            type="button"
                            className="pm-pill"
                            aria-pressed={paperFilter === key}
                            onClick={() => setPaperFilter(key)}
                          >
                            {label} <small>{paperFilterCounts[key]}</small>
                          </button>
                        ))}
                      </div>
                      <input
                        className="sv-paper-search"
                        type="search"
                        aria-label="搜索关联论文"
                        placeholder="按标题、作者、arXiv 或章节筛选…"
                        value={paperQuery}
                        onChange={(e) => setPaperQuery(e.target.value)}
                      />
                    </div>

                    {filteredPapers.length > 0 && (
                      <div className="sv-batch-bar">
                        <label className="sv-select-all">
                          <input
                            type="checkbox"
                            checked={
                              filteredPapers.length > 0 &&
                              filteredPapers.every((p) => selectedKeys.includes(p.paperKey))
                            }
                            onChange={(e) =>
                              setSelectedKeys(e.target.checked ? filteredPapers.map((p) => p.paperKey) : [])
                            }
                          />{' '}
                          全选当前（{selectedKeys.length} / {filteredPapers.length}）
                        </label>
                        <div className="sv-batch-actions">
                          <button
                            type="button"
                            disabled={!selectedKeys.length || !!batchProgress}
                            onClick={handleBatchDownload}
                          >
                            一键批量下载
                          </button>
                          <button
                            type="button"
                            disabled={!selectedKeys.length || !!batchProgress}
                            onClick={handleBatchQueue}
                          >
                            批量加入待读
                          </button>
                          <button
                            type="button"
                            disabled={selectedKeys.length < 2 || selectedKeys.length > 4 || !!batchProgress}
                            title="勾选 2–4 篇论文直接进入论文比较矩阵"
                            onClick={handleCompareSelected}
                          >
                            并排比较选中（2–4篇）
                          </button>
                          {selectedKeys.length > 0 && (
                            <button type="button" onClick={() => setSelectedKeys([])}>
                              清空勾选
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {batchProgress && (
                      <p className="rd-task" role="status" data-running="true">
                        批量处理进度 {batchProgress.done + 1} / {batchProgress.total} · {batchProgress.current}
                      </p>
                    )}

                    <div className="sv-paper-list">
                      {filteredPapers.map((paper) => {
                        const job = paperJobs[paper.paperKey]
                        const isDownloading = job?.stage === 'downloading'
                        const isQueueing = job?.stage === 'queueing'
                        const isGenerating =
                          ['preparing', 'connecting', 'running'].includes(job?.stage) || !!paper.taskRunning
                        const busyItem = isDownloading || isQueueing || isGenerating
                        const checked = selectedKeys.includes(paper.paperKey)
                        const metaParts = [
                          paper.authors?.slice(0, 3).join(', ') + (paper.authors?.length > 3 ? ' et al.' : ''),
                          paper.year,
                          paper.venue,
                          paper.paperId || (paper.arxivId ? 'arxiv:' + paper.arxivId : ''),
                          paper.section ? '章节：' + paper.section : '',
                        ].filter(Boolean)

                        return (
                          <article key={paper.paperKey} className="sv-paper-card">
                            <div className="sv-paper-head">
                              <input
                                type="checkbox"
                                aria-label={'选择论文 ' + paper.title}
                                checked={checked}
                                onChange={(e) =>
                                  setSelectedKeys((prev) =>
                                    e.target.checked
                                      ? [...new Set([...prev, paper.paperKey])]
                                      : prev.filter((k) => k !== paper.paperKey),
                                  )
                                }
                              />
                              <div className="sv-paper-title-wrap">
                                <div className="sv-paper-title-row">
                                  {paper.inCatalog ? (
                                    <button
                                      type="button"
                                      className="lw-link sv-paper-title"
                                      onClick={() => openPaper?.(paper.catalogId, paper.hasNote ? '笔记' : '速览')}
                                    >
                                      {paper.title}
                                    </button>
                                  ) : (
                                    <strong className="sv-paper-title">{paper.title}</strong>
                                  )}
                                  <div className="sv-paper-badges">
                                    <span className="sv-pill" data-kind={paper.inCatalog ? 'ok' : 'muted'}>
                                      {paper.cardStatus}
                                    </span>
                                    {paper.hasPdf && (
                                      <span className="sv-pill" data-kind="pdf">
                                        PDF 已本地化
                                      </span>
                                    )}
                                    {paper.hasMarkdown && (
                                      <span className="sv-pill" data-kind="ok">
                                        已解析
                                      </span>
                                    )}
                                    {paper.role && <span className="sv-pill">{paper.role}</span>}
                                  </div>
                                </div>
                                <div className="sv-paper-meta">
                                  <span>{metaParts.join(' · ') || '报告引用论文'}</span>
                                  {paper.url && (
                                    <a href={paper.url} target="_blank" rel="noreferrer">
                                      原文链接 ↗
                                    </a>
                                  )}
                                </div>
                              </div>
                            </div>

                            {(paper.whyMatters || paper.summary) && (
                              <p className="sv-paper-why">{paper.whyMatters || paper.summary}</p>
                            )}

                            {job?.error && (
                              <p className="sv-paper-msg" data-kind="error" role="alert">
                                {job.error}
                              </p>
                            )}
                            {!job?.error && (job?.message || paper.taskRunning) && (
                              <p className="sv-paper-msg" data-kind={job?.stage === 'done' ? 'ok' : 'info'} role="status">
                                {job?.message ||
                                  (paper.taskRunning === 'impression'
                                    ? 'Agent 正在后台生成 First Impression（可点「打开论文工作台」实时查看）…'
                                    : 'Agent 正在后台生成研究笔记（可点「打开论文工作台」实时查看）…')}
                              </p>
                            )}

                            <div className="sv-paper-actions">
                              {paper.hasPdf ? (
                                <button
                                  type="button"
                                  onClick={() => openPaper?.(paper.catalogId, '原文')}
                                >
                                  阅读本地原文 ↗
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busyItem || (!paper.downloadable && !paper.url)}
                                  onClick={() => void handleDownloadPaper(paper)}
                                >
                                  {isDownloading
                                    ? '下载解析中…'
                                    : paper.downloadable
                                      ? '一键下载入库'
                                      : '尝试下载 PDF'}
                                </button>
                              )}

                              {!paper.queued && paper.url && (
                                <button
                                  type="button"
                                  disabled={busyItem}
                                  onClick={() => void handleQueuePaper(paper)}
                                >
                                  {isQueueing ? '加入中…' : '加入待读'}
                                </button>
                              )}

                              {isGenerating ? (
                                <button
                                  type="button"
                                  className="lw-stop-btn"
                                  onClick={() => void handleCancelPaperAction(paper)}
                                >
                                  停止生成
                                </button>
                              ) : paper.hasDraft ? (
                                <button
                                  type="button"
                                  className="lw-primary"
                                  onClick={() => openPaper?.(paper.catalogId, '笔记')}
                                >
                                  审阅待存笔记 ↗
                                </button>
                              ) : paper.hasNote ? (
                                <>
                                  <button
                                    type="button"
                                    className="lw-primary"
                                    onClick={() => openPaper?.(paper.catalogId, '笔记')}
                                  >
                                    查看笔记 ↗
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyItem || !folder}
                                    onClick={() => void handleGenerateNote(paper, 'note')}
                                  >
                                    更新笔记
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="lw-primary"
                                    disabled={busyItem || !folder}
                                    onClick={() => void handleGenerateNote(paper, 'note')}
                                  >
                                    一键生成笔记
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyItem || !folder}
                                    onClick={() => void handleGenerateNote(paper, 'impression')}
                                  >
                                    生成速览
                                  </button>
                                </>
                              )}

                              {paper.inCatalog && (
                                <button
                                  type="button"
                                  onClick={() => openPaper?.(paper.catalogId, '速览')}
                                >
                                  打开论文工作台 ↗
                                </button>
                              )}
                            </div>
                          </article>
                        )
                      })}

                      {!filteredPapers.length && (
                        <p className="lw-empty">
                          {detail.papers.length
                            ? '当前筛选条件下没有论文。'
                            : '报告正文尚未包含可识别的论文链接或引用（支持 arXiv、OpenReview、ACL、DOI 与直接 PDF 链接）。发起深度调研或编辑正文加入链接后将自动出现在这里。'}
                        </p>
                      )}
                    </div>
                  </section>
                )}
              </>
            )}
          </section>
        </div>
      </main>

      <PrimaryConversation>
        <div className="lw-chat-body">
          <AgentConversation
            key={effectiveChatSessionId}
            session={{ id: effectiveChatSessionId, root: folder || '' }}
            onRunningChange={handleChatRunningChange}
            workspaceOrigin={{
              workspace: 'library',
              module: 'survey',
              label: 'Library · 调研',
              entityId: showCreator ? '' : activeId || '',
              entityTitle: showCreator ? '新建深度调研' : detail?.survey?.title || '',
            }}
            workspaceContext={{
              workspace: 'library',
              module: 'survey',
              entityId: showCreator ? '' : activeId || '',
              entityTitle: showCreator ? '新建深度调研' : detail?.survey?.title || '',
              extra: { view: showCreator ? '新建' : tab, selection: showCreator ? '' : selection },
            }}
            placeholder={
              showCreator || !activeId
                ? '输入研究方向即可新建并启动调研…'
                : '追问、补充论文、修订报告或切模型重试…'
            }
            quickActions={
              showCreator || !activeId
                ? [
                    {
                      id: 'survey-new-direct',
                      label: '直接发起深度调研',
                      mode: 'prefill',
                      prompt: '请帮我围绕以下方向创建并开展一份完整的深度调研报告（Research Landscape & Open Problems Report）：\n',
                    },
                    {
                      id: 'survey-list-existing',
                      label: '查看已有调研',
                      mode: 'send',
                      prompt: '列出我已有的深度调研报告，帮我概括进展与覆盖缺口。',
                    },
                    {
                      id: 'survey-search-local',
                      label: '检索本地馆藏',
                      mode: 'prefill',
                      prompt: '先检索我本地论文库中与以下方向相关的论文：\n',
                    },
                  ]
                : [
                    {
                      id: 'survey-revise',
                      label: '修订并更新报告',
                      mode: 'prefill',
                      prompt: '先通读当前调研报告，按我的要求修订后用 publish 同步更新报告正文与论文清单。',
                    },
                    {
                      id: 'survey-add-papers',
                      label: '补充关联论文',
                      mode: 'prefill',
                      prompt: '检索与本调研方向相关的最新论文或馆藏论文，并用 addPapers 追加到关联论文清单。',
                    },
                    {
                      id: 'survey-open-problems',
                      label: '梳理开放问题',
                      mode: 'prefill',
                      prompt: '基于当前调研报告提炼最值得切入的 3 个开放研究问题与验证路径。',
                    },
                    {
                      id: 'survey-export-journal',
                      label: '导出至专题笔记',
                      mode: 'send',
                      prompt: '请将当前深度调研报告导出到「具身学习日志」的专题笔记目录。',
                    },
                  ]
            }
            contextStrip={
              <>
                <div className="acw-ctx-row">
                  <span className="acw-ctx-tag">深度调研</span>
                  <span
                    className="acw-ctx-text is-strong"
                    title={showCreator || !activeId ? '新建深度调研 · 直接在对话中发起' : detail?.survey?.title || '深度调研报告'}
                  >
                    {showCreator || !activeId
                      ? '新建调研（可直接在对话发起）'
                      : detail?.survey?.title || '深度调研报告'}
                  </span>
                  <div className="acw-ctx-tools">
                    <PromptPin id={showCreator || !activeId ? 'survey.report' : 'survey.chat'} label={showCreator || !activeId ? '深度调研 Prompt' : '调研对话 Prompt'} />
                  </div>
                </div>
                {!showCreator && selection && (
                  <div className="acw-ctx-subline" title={selection}>
                    <span className="acw-ctx-tag">选区</span>
                    <span>
                      {selection.slice(0, 80)}
                      {selection.length > 80 ? '…' : ''}
                    </span>
                  </div>
                )}
              </>
            }
          />
        </div>
      </PrimaryConversation>
    </>
  )
}
