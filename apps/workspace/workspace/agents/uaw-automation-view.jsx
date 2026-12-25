/**
 * Unified Automations Center (`UawAutomationView`).
 *
 * Manages scheduled tasks across all runnable Coding Agents (Codex, Antigravity, DSH):
 * - Standalone multi-agent Cron automations (Create / Edit / Enable-Pause / Delete / Run Now / Run History)
 * - Unified visibility & quick actions for Persistent Bot schedules
 * - Read-only discovery of local Codex Desktop automations (`~/.codex/automations/`) with 1-click clone
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isImeComposingEvent } from '../shared/ime-guard.mjs'
import { formatRelativeTime, shortCwd, uawRpc } from './uaw-api.mjs'
import { BotAvatar } from './uaw-bot-studio.jsx'
import {
  CalendarClockIcon,
  ChevronDownIcon,
  CloseIcon,
  CopyIcon,
  EditIcon,
  FolderIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  RuntimeMark,
  SearchIcon,
  SparklesIcon,
  TrashIcon,
} from './uaw-icons.jsx'

const SCHEDULE_PRESETS = [
  { id: 'weekdays', label: '工作日 09:00', cron: '0 9 * * 1-5' },
  { id: 'daily', label: '每天 09:00', cron: '0 9 * * *' },
  { id: 'hourly', label: '每小时整点', cron: '0 * * * *' },
  { id: 'weekly', label: '每周一 10:00', cron: '0 10 * * 1' },
  { id: 'custom', label: '自定义 Cron', cron: '' },
]

const QUICK_TEMPLATES = [
  {
    id: 'repo-health',
    name: '每日仓库状态巡检',
    preset: 'weekdays',
    cron: '0 9 * * 1-5',
    sessionMode: 'new',
    desc: '检查当前工作区未提交改动、分支状态和潜在风险',
    prompt: '请巡检当前工作区的 Git 状态、活跃分支与最近改动，总结需要注意的风险、未提交变更和今日优先事项。',
  },
  {
    id: 'research-digest',
    name: '每日研究与待读整理',
    preset: 'daily',
    cron: '0 9 * * *',
    sessionMode: 'new',
    desc: '汇总待读清单与近期笔记进展，给出今日阅读建议',
    prompt: '请回顾当前工作区近期新增的笔记与待读内容，整理出 3 条今日最值得优先推进的阅读或研究行动项。',
  },
  {
    id: 'weekly-test-sweep',
    name: '每周测试与工作树巡检',
    preset: 'weekly',
    cron: '0 10 * * 1',
    sessionMode: 'new',
    desc: '检查并行 Worktree 清理状态并运行关键回归测试',
    prompt: '请检查当前仓库的 Git worktree 与分支清理状态，运行核心测试套件并汇报失败项或待清理分支。',
  },
]

function validateClientCron(expr = '') {
  const parts = String(expr || '').trim().split(/\s+/)
  if (parts.length !== 5) return 'Cron 表达式需为 5 段（分 时 日 月 周），例如 0 9 * * 1-5'
  const bounds = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ]
  for (let i = 0; i < 5; i++) {
    const segs = parts[i].split(',')
    for (const seg of segs) {
      if (!seg) return `第 ${i + 1} 段 "${parts[i]}" 格式无效`
      const stepParts = seg.split('/')
      if (stepParts.length > 2) return `第 ${i + 1} 段 "${parts[i]}" 步长格式无效`
      if (stepParts.length === 2 && (!/^\d+$/.test(stepParts[1]) || Number(stepParts[1]) <= 0)) {
        return `第 ${i + 1} 段步长必须为正整数`
      }
      const range = stepParts[0]
      if (range === '*') continue
      const [minB, maxB] = bounds[i]
      if (range.includes('-')) {
        const pair = range.split('-')
        if (pair.length !== 2 || !/^\d+$/.test(pair[0]) || !/^\d+$/.test(pair[1])) {
          return `第 ${i + 1} 段范围 "${range}" 格式无效`
        }
        const a = Number(pair[0])
        const b = Number(pair[1])
        if (a < minB || b > maxB || a > b) return `第 ${i + 1} 段范围需在 ${minB}–${maxB} 之间`
      } else {
        if (!/^\d+$/.test(range)) return `第 ${i + 1} 段 "${range}" 需为数字或 *`
        const n = Number(range)
        if (n < minB || n > maxB) return `第 ${i + 1} 段数值需在 ${minB}–${maxB} 之间`
      }
    }
  }
  return ''
}

function formatNextRun(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    const now = new Date()
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    if (sameDay) return `今天 ${hh}:${mm}`
    const tomorrow = new Date(now.getTime() + 86400_000)
    const isTomorrow =
      d.getFullYear() === tomorrow.getFullYear() &&
      d.getMonth() === tomorrow.getMonth() &&
      d.getDate() === tomorrow.getDate()
    if (isTomorrow) return `明天 ${hh}:${mm}`
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
  } catch {
    return ''
  }
}

function shortProviderName(p) {
  if (!p) return ''
  return String(p.name || p.id).replace(/\s+CLI$/i, '')
}

export function UawAutomationView({
  automations = [],
  bots = [],
  providers = [],
  workspaceChoices = [],
  defaultProviderId = 'codex',
  defaultCwd = '',
  onAutomationsUpdated,
  onBotsUpdated,
  onSelectSession,
  onOpenBotStudio,
  onClose,
}) {
  const runnableProviders = useMemo(
    () => providers.filter((p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web'),
    [providers],
  )
  const providerMap = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers])

  const [codexAutomations, setCodexAutomations] = useState([])
  const [loadingList, setLoadingList] = useState(false)
  const [statusFilter, setStatusFilter] = useState('all') // 'all' | 'enabled' | 'paused'
  const [searchText, setSearchText] = useState('')
  const [notice, setNotice] = useState('')
  const [errorMsg, setErrorMsg] = useState('')

  // Editor form state
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingId, setEditingId] = useState('')
  const [formName, setFormName] = useState('')
  const [formProviderId, setFormProviderId] = useState(defaultProviderId || runnableProviders[0]?.id || 'codex')
  const [formCwd, setFormCwd] = useState(defaultCwd || '')
  const [formPreset, setFormPreset] = useState('weekdays')
  const [formCron, setFormCron] = useState('0 9 * * 1-5')
  const [formSessionMode, setFormSessionMode] = useState('new')
  const [formPrompt, setFormPrompt] = useState('')
  const [formEnabled, setFormEnabled] = useState(true)
  const [formSourceRef, setFormSourceRef] = useState('')
  const [saving, setSaving] = useState(false)

  // Per-item busy & confirmation states
  const [runningId, setRunningId] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [expandedRuns, setExpandedRuns] = useState({})
  const [codexExpanded, setCodexExpanded] = useState(true)

  const noticeTimerRef = useRef(null)
  const nameInputRef = useRef(null)

  const showNotice = useCallback((msg) => {
    setNotice(msg)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(''), 2800)
  }, [])

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    }
  }, [])

  const refreshList = useCallback(async () => {
    setLoadingList(true)
    setErrorMsg('')
    try {
      const res = await uawRpc('automations.list', { includeCodex: true })
      if (Array.isArray(res?.automations)) onAutomationsUpdated?.(res.automations)
      if (Array.isArray(res?.codexAutomations)) setCodexAutomations(res.codexAutomations)
    } catch (err) {
      setErrorMsg(err?.message || '无法加载自动化列表')
    } finally {
      setLoadingList(false)
    }
  }, [onAutomationsUpdated])

  useEffect(() => {
    void refreshList()
  }, [refreshList])

  const openCreateForm = useCallback(
    (prefill = null) => {
      setErrorMsg('')
      setEditingId(prefill?.id || '')
      setFormName(prefill?.name || '')
      const preferredPid =
        prefill?.providerId && runnableProviders.some((p) => p.id === prefill.providerId)
          ? prefill.providerId
          : runnableProviders.some((p) => p.id === defaultProviderId)
            ? defaultProviderId
            : runnableProviders[0]?.id || 'codex'
      setFormProviderId(preferredPid)
      setFormCwd(prefill?.cwd !== undefined ? prefill.cwd : defaultCwd || '')
      const preset = prefill?.preset || (SCHEDULE_PRESETS.find((p) => p.cron && p.cron === prefill?.cron)?.id || 'custom')
      setFormPreset(prefill?.cron ? preset : 'weekdays')
      setFormCron(prefill?.cron || '0 9 * * 1-5')
      setFormSessionMode(prefill?.sessionMode === 'reuse' ? 'reuse' : 'new')
      setFormPrompt(prefill?.prompt || '')
      setFormEnabled(prefill?.enabled !== undefined ? Boolean(prefill.enabled) : true)
      setFormSourceRef(prefill?.sourceRef || '')
      setEditorOpen(true)
      setTimeout(() => nameInputRef.current?.focus(), 30)
    },
    [runnableProviders, defaultProviderId, defaultCwd],
  )

  const cronValidationErr = useMemo(() => validateClientCron(formCron), [formCron])

  const handleSubmitForm = async (e) => {
    e.preventDefault()
    if (saving) return
    if (!formName.trim()) {
      setErrorMsg('请填写自动化任务名称')
      return
    }
    if (!formPrompt.trim()) {
      setErrorMsg('请填写到点后发送给 Agent 的任务指令')
      return
    }
    if (cronValidationErr) {
      setErrorMsg(cronValidationErr)
      return
    }
    setSaving(true)
    setErrorMsg('')
    try {
      const res = await uawRpc('automations.save', {
        automation: {
          id: editingId || undefined,
          name: formName.trim(),
          providerId: formProviderId,
          targetId: 'local',
          cwd: formCwd.trim(),
          preset: formPreset,
          cron: formCron.trim(),
          sessionMode: formSessionMode,
          prompt: formPrompt.trim(),
          enabled: formEnabled,
          sourceRef: formSourceRef || null,
        },
      })
      if (Array.isArray(res?.automations)) onAutomationsUpdated?.(res.automations)
      setEditorOpen(false)
      setEditingId('')
      showNotice(editingId ? '已更新自动化任务' : '已创建自动化任务')
    } catch (err) {
      setErrorMsg(err?.message || '保存自动化任务失败')
    } finally {
      setSaving(false)
    }
  }

  const handleToggleAuto = async (auto) => {
    setErrorMsg('')
    try {
      const res = await uawRpc('automations.toggle', { id: auto.id, enabled: !auto.enabled })
      if (Array.isArray(res?.automations)) onAutomationsUpdated?.(res.automations)
      showNotice(!auto.enabled ? `已开启「${auto.name}」` : `已暂停「${auto.name}」`)
    } catch (err) {
      setErrorMsg(err?.message || '切换状态失败')
    }
  }

  const handleRunAutoNow = async (auto) => {
    if (runningId) return
    setRunningId(auto.id)
    setErrorMsg('')
    try {
      const res = await uawRpc('automations.runNow', { id: auto.id })
      if (Array.isArray(res?.automations)) onAutomationsUpdated?.(res.automations)
      showNotice(`已启动「${auto.name}」`)
      if (res?.session?.sessionKey) {
        onSelectSession?.(res.session.sessionKey)
      }
    } catch (err) {
      setErrorMsg(err?.message || '立即运行失败')
    } finally {
      setRunningId('')
    }
  }

  const handleDeleteAuto = async (auto) => {
    setErrorMsg('')
    try {
      const res = await uawRpc('automations.delete', { id: auto.id })
      if (Array.isArray(res?.automations)) onAutomationsUpdated?.(res.automations)
      setConfirmDeleteId('')
      showNotice(`已删除「${auto.name}」`)
    } catch (err) {
      setErrorMsg(err?.message || '删除失败')
    }
  }

  const botScheduleEntries = useMemo(() => {
    const out = []
    for (const bot of bots || []) {
      for (const sch of bot.schedules || []) {
        out.push({ bot, sch })
      }
    }
    return out
  }, [bots])

  const enabledStandaloneCount = useMemo(
    () => (automations || []).filter((a) => a.enabled).length,
    [automations],
  )
  const pausedStandaloneCount = Math.max(0, (automations || []).length - enabledStandaloneCount)
  const enabledBotSchCount = useMemo(
    () => botScheduleEntries.filter(({ bot, sch }) => !bot.paused && sch.enabled).length,
    [botScheduleEntries],
  )

  const query = searchText.trim().toLowerCase()

  const filteredAutomations = useMemo(() => {
    return (automations || []).filter((a) => {
      if (statusFilter === 'enabled' && !a.enabled) return false
      if (statusFilter === 'paused' && a.enabled) return false
      if (query) {
        const hay = [a.name, a.prompt, a.cwd, a.providerId, a.cron].filter(Boolean).join(' ').toLowerCase()
        if (!hay.includes(query)) return false
      }
      return true
    })
  }, [automations, statusFilter, query])

  const filteredBotSchedules = useMemo(() => {
    return botScheduleEntries.filter(({ bot, sch }) => {
      const effectiveOn = !bot.paused && sch.enabled
      if (statusFilter === 'enabled' && !effectiveOn) return false
      if (statusFilter === 'paused' && effectiveOn) return false
      if (query) {
        const hay = [bot.name, sch.name, sch.prompt, sch.cron, bot.providerId].filter(Boolean).join(' ').toLowerCase()
        if (!hay.includes(query)) return false
      }
      return true
    })
  }, [botScheduleEntries, statusFilter, query])

  const filteredCodexAutos = useMemo(() => {
    if (!query) return codexAutomations
    return codexAutomations.filter((c) => {
      const hay = [c.name, c.prompt, c.cwd, c.scheduleLabel].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(query)
    })
  }, [codexAutomations, query])

  const handleRunBotSchedule = async (bot, sch) => {
    const key = `bot:${bot.id}:${sch.id}`
    if (runningId) return
    setRunningId(key)
    setErrorMsg('')
    try {
      const res = await uawRpc('bots.schedules.runNow', { botId: bot.id, scheduleId: sch.id })
      if (Array.isArray(res?.bots)) onBotsUpdated?.(res.bots)
      showNotice(`已唤醒 ${bot.name} 执行「${sch.name}」`)
      if (res?.session?.sessionKey) onSelectSession?.(res.session.sessionKey)
    } catch (err) {
      setErrorMsg(err?.message || '运行 Bot 定时计划失败')
    } finally {
      setRunningId('')
    }
  }

  const handleToggleBotSchedule = async (bot, sch) => {
    setErrorMsg('')
    try {
      const res = await uawRpc('bots.schedules.save', {
        botId: bot.id,
        schedule: { ...sch, enabled: !sch.enabled },
      })
      if (Array.isArray(res?.bots)) onBotsUpdated?.(res.bots)
      showNotice(!sch.enabled ? `已启用「${sch.name}」` : `已停用「${sch.name}」`)
    } catch (err) {
      setErrorMsg(err?.message || '更新 Bot 定时计划失败')
    }
  }

  return (
    <div className="uaw-auto-view" data-uaw-automation-view="">
      <div className="uaw-auto-inner">
        {/* Header */}
        <header className="uaw-auto-header">
          <div className="uaw-auto-title-block">
            <span className="uaw-auto-emblem" aria-hidden="true">
              <CalendarClockIcon size={20} />
            </span>
            <div>
              <h2>自动化</h2>
              <p className="uaw-muted">
                按 Cron 定时调度任意 Coding Agent 自动巡检、总结或执行任务，运行结果实时回流到会话列表。
              </p>
            </div>
          </div>
          <div className="uaw-auto-head-actions">
            <button
              type="button"
              className={'uaw-ghost-icon' + (loadingList ? ' is-spinning' : '')}
              disabled={loadingList}
              title="刷新自动化列表"
              aria-label="刷新自动化列表"
              onClick={() => void refreshList()}
            >
              <RefreshIcon size={15} />
            </button>
            <button
              type="button"
              className="uaw-btn uaw-btn-primary"
              data-uaw-auto-new=""
              onClick={() => (editorOpen && !editingId ? setEditorOpen(false) : openCreateForm())}
            >
              <PlusIcon size={14} />
              <span>新建自动化</span>
            </button>
            {onClose && (
              <button
                type="button"
                className="uaw-ghost-icon"
                title="返回新会话"
                aria-label="关闭自动化视图"
                onClick={onClose}
              >
                <CloseIcon size={15} />
              </button>
            )}
          </div>
        </header>

        {/* Summary & Filter Toolbar */}
        <div className="uaw-auto-toolbar">
          <div className="uaw-auto-filter-pills" role="tablist" aria-label="按状态筛选自动化任务">
            {[
              ['all', `全部 (${automations.length + botScheduleEntries.length})`],
              ['enabled', `已开启 (${enabledStandaloneCount + enabledBotSchCount})`],
              ['paused', `已暂停 (${pausedStandaloneCount + (botScheduleEntries.length - enabledBotSchCount)})`],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={statusFilter === id}
                className={'uaw-auto-filter-pill' + (statusFilter === id ? ' is-active' : '')}
                onClick={() => setStatusFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="uaw-auto-search-wrap">
            <SearchIcon size={13} className="uaw-auto-search-ic" />
            <input
              type="text"
              className="uaw-auto-search-input"
              aria-label="搜索自动化任务"
              placeholder="搜索任务名称、指令或目录…"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposingEvent(e)) return
                if (e.key === 'Escape' && searchText) setSearchText('')
              }}
            />
            {searchText && (
              <button
                type="button"
                className="uaw-auto-search-clear"
                aria-label="清空搜索"
                onClick={() => setSearchText('')}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>
        </div>

        {notice && (
          <div className="uaw-notice is-ok uaw-auto-banner" role="status">
            {notice}
          </div>
        )}
        {errorMsg && (
          <div className="uaw-notice is-error uaw-auto-banner" role="alert">
            <span>{errorMsg}</span>
            <button type="button" className="uaw-ghost-icon is-sm" aria-label="关闭提示" onClick={() => setErrorMsg('')}>
              <CloseIcon size={12} />
            </button>
          </div>
        )}

        {/* Create / Edit Automation Form */}
        {editorOpen && (
          <form className="uaw-auto-editor" data-uaw-auto-form="" onSubmit={handleSubmitForm}>
            <div className="uaw-auto-editor-head">
              <strong>{editingId ? '编辑自动化任务' : '新建自动化任务'}</strong>
              <button
                type="button"
                className="uaw-ghost-icon is-sm"
                aria-label="关闭表单"
                onClick={() => {
                  setEditorOpen(false)
                  setEditingId('')
                }}
              >
                <CloseIcon size={14} />
              </button>
            </div>

            <div className="uaw-auto-form-row">
              <label className="uaw-auto-field">
                <span>任务名称</span>
                <input
                  ref={nameInputRef}
                  type="text"
                  className="uaw-input"
                  data-uaw-auto-name=""
                  placeholder="例如：每日代码库巡检"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                />
              </label>

              <div className="uaw-auto-field">
                <span>执行 Coding Agent</span>
                <div className="uaw-auto-agent-picks" role="radiogroup" aria-label="选择执行 Coding Agent">
                  {runnableProviders.map((p) => {
                    const active = formProviderId === p.id
                    const state = p.status?.state || 'unavailable'
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-uaw-auto-provider={p.id}
                        className={'uaw-auto-agent-btn' + (active ? ' is-active' : '')}
                        onClick={() => setFormProviderId(p.id)}
                      >
                        <RuntimeMark providerId={p.id} size={13} />
                        <span>{shortProviderName(p)}</span>
                        <span className={'uaw-dot is-' + state} aria-hidden="true" />
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="uaw-auto-form-row">
              <label className="uaw-auto-field">
                <span>定时频率</span>
                <div className="uaw-auto-cron-row">
                  <select
                    className="uaw-input"
                    aria-label="频率预设"
                    value={formPreset}
                    onChange={(e) => {
                      const val = e.target.value
                      setFormPreset(val)
                      const found = SCHEDULE_PRESETS.find((x) => x.id === val)
                      if (found?.cron) setFormCron(found.cron)
                    }}
                  >
                    {SCHEDULE_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="uaw-input uaw-mono"
                    aria-label="Cron 表达式"
                    placeholder="0 9 * * 1-5"
                    value={formCron}
                    onChange={(e) => {
                      setFormCron(e.target.value)
                      const matched = SCHEDULE_PRESETS.find((x) => x.cron && x.cron === e.target.value.trim())
                      setFormPreset(matched ? matched.id : 'custom')
                    }}
                  />
                </div>
                {cronValidationErr && <small className="uaw-auto-field-err">{cronValidationErr}</small>}
              </label>

              <label className="uaw-auto-field">
                <span>工作目录（可选）</span>
                <input
                  type="text"
                  className="uaw-input"
                  list="uaw-auto-cwd-options"
                  placeholder="留空为无工作区通用对话"
                  value={formCwd}
                  onChange={(e) => setFormCwd(e.target.value)}
                />
                <datalist id="uaw-auto-cwd-options">
                  {workspaceChoices.slice(0, 12).map((w) => (
                    <option key={w.path} value={w.path}>
                      {w.label}
                    </option>
                  ))}
                </datalist>
              </label>
            </div>

            <label className="uaw-auto-field">
              <span>任务指令（到点后发送给 Agent）</span>
              <textarea
                className="uaw-input uaw-textarea"
                data-uaw-auto-prompt=""
                rows={3}
                placeholder="描述每次触发时希望 Agent 执行的具体任务与输出格式…"
                value={formPrompt}
                onChange={(e) => setFormPrompt(e.target.value)}
              />
            </label>

            <div className="uaw-auto-editor-foot">
              <div className="uaw-auto-editor-opts">
                <div className="uaw-auto-seg" role="radiogroup" aria-label="会话运行策略">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={formSessionMode === 'new'}
                    className={formSessionMode === 'new' ? 'is-active' : ''}
                    onClick={() => setFormSessionMode('new')}
                  >
                    每次新建会话
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={formSessionMode === 'reuse'}
                    className={formSessionMode === 'reuse' ? 'is-active' : ''}
                    onClick={() => setFormSessionMode('reuse')}
                  >
                    复用同一会话
                  </button>
                </div>

                <label className="uaw-auto-enable-check">
                  <input
                    type="checkbox"
                    checked={formEnabled}
                    onChange={(e) => setFormEnabled(e.target.checked)}
                  />
                  <span>保存后立即开启</span>
                </label>
              </div>

              <div className="uaw-auto-editor-btns">
                <button
                  type="button"
                  className="uaw-btn"
                  disabled={saving}
                  onClick={() => {
                    setEditorOpen(false)
                    setEditingId('')
                  }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="uaw-btn uaw-btn-primary"
                  data-uaw-auto-submit=""
                  disabled={saving || Boolean(cronValidationErr)}
                >
                  {saving ? '保存中…' : editingId ? '保存修改' : '创建任务'}
                </button>
              </div>
            </div>
          </form>
        )}

        {/* Section 1: Standalone Multi-Agent Automations */}
        {(automations.length > 0 || !editorOpen) && (
        <section className="uaw-auto-section">
          <div className="uaw-auto-sec-head">
            <h3>工作台定时任务</h3>
            <span className="uaw-auto-sec-count">{filteredAutomations.length}</span>
          </div>

          {automations.length === 0 ? (
            <div className="uaw-auto-empty-stage">
              <div className="uaw-auto-empty-lead">
                <SparklesIcon size={20} />
                <div>
                  <strong>还没有配置工作台自动化任务</strong>
                  <p className="uaw-muted">选择一个常用模板快速开始，或点击右上角新建自定义 Cron 任务。</p>
                </div>
              </div>
              <div className="uaw-auto-tpl-grid">
                {QUICK_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="uaw-auto-tpl-card"
                    onClick={() => openCreateForm({ ...tpl, cwd: defaultCwd })}
                  >
                    <div className="uaw-auto-tpl-top">
                      <strong>{tpl.name}</strong>
                      <code className="uaw-cron-pill">{tpl.cron}</code>
                    </div>
                    <p>{tpl.desc}</p>
                  </button>
                ))}
              </div>
            </div>
          ) : filteredAutomations.length === 0 ? (
            <div className="uaw-auto-empty-filtered">
              <span>当前筛选条件下没有匹配的定时任务</span>
              {(statusFilter !== 'all' || searchText) && (
                <button
                  type="button"
                  className="uaw-mini-btn"
                  onClick={() => {
                    setStatusFilter('all')
                    setSearchText('')
                  }}
                >
                  重置筛选
                </button>
              )}
            </div>
          ) : (
            <div className="uaw-auto-card-list">
              {filteredAutomations.map((auto) => {
                const p = providerMap.get(auto.providerId)
                const isRunningNow = runningId === auto.id
                const runsOpen = Boolean(expandedRuns[auto.id])
                const nextLabel = auto.enabled ? formatNextRun(auto.nextRunAt) : ''
                return (
                  <article
                    key={auto.id}
                    data-automation-id={auto.id}
                    className={'uaw-auto-card' + (auto.enabled ? ' is-enabled' : ' is-paused')}
                  >
                    <div className="uaw-auto-card-head">
                      <div className="uaw-auto-card-title">
                        <span className="uaw-auto-agent-tag" title={p?.name || auto.providerId}>
                          <RuntimeMark providerId={auto.providerId} size={13} />
                          <span>{shortProviderName(p) || auto.providerId}</span>
                        </span>
                        <strong>{auto.name}</strong>
                        <code className="uaw-cron-pill">{auto.cron}</code>
                        <span className={'uaw-pill ' + (auto.enabled ? 'is-ok' : 'is-muted')}>
                          {auto.enabled ? '已开启' : '已暂停'}
                        </span>
                      </div>

                      <div className="uaw-auto-card-actions">
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          data-uaw-auto-run={auto.id}
                          disabled={Boolean(runningId)}
                          onClick={() => void handleRunAutoNow(auto)}
                        >
                          <PlayIcon size={11} />
                          <span>{isRunningNow ? '启动中…' : '立即运行'}</span>
                        </button>
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          onClick={() => void handleToggleAuto(auto)}
                        >
                          {auto.enabled ? <PauseIcon size={11} /> : <PlayIcon size={11} />}
                          <span>{auto.enabled ? '暂停' : '开启'}</span>
                        </button>
                        <button
                          type="button"
                          className="uaw-ghost-icon is-sm"
                          title="编辑任务"
                          aria-label={`编辑 ${auto.name}`}
                          onClick={() => openCreateForm(auto)}
                        >
                          <EditIcon size={13} />
                        </button>
                        {confirmDeleteId === auto.id ? (
                          <span className="uaw-auto-del-confirm">
                            <button
                              type="button"
                              className="uaw-mini-btn is-danger"
                              onClick={() => void handleDeleteAuto(auto)}
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              className="uaw-mini-btn"
                              onClick={() => setConfirmDeleteId('')}
                            >
                              取消
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="uaw-ghost-icon is-sm"
                            title="删除任务"
                            aria-label={`删除 ${auto.name}`}
                            onClick={() => setConfirmDeleteId(auto.id)}
                          >
                            <TrashIcon size={13} />
                          </button>
                        )}
                      </div>
                    </div>

                    <p className="uaw-auto-card-prompt">{auto.prompt}</p>

                    <div className="uaw-auto-card-foot">
                      <div className="uaw-auto-card-meta">
                        {auto.cwd && (
                          <span className="uaw-meta-chip" title={auto.cwd}>
                            <FolderIcon size={11} />
                            <span>{shortCwd(auto.cwd)}</span>
                          </span>
                        )}
                        <span className="uaw-meta-chip">
                          {auto.sessionMode === 'reuse' ? '复用会话' : '独立会话'}
                        </span>
                        {nextLabel && <span className="uaw-muted">下次计划：{nextLabel}</span>}
                        {auto.lastRunAt && (
                          <span className="uaw-muted">
                            上次运行：{formatRelativeTime(auto.lastRunAt)}
                            {auto.lastStatus === 'failed' ? '（失败）' : ''}
                          </span>
                        )}
                      </div>

                      <div className="uaw-auto-card-links">
                        {Array.isArray(auto.runs) && auto.runs.length > 0 && (
                          <button
                            type="button"
                            className="uaw-link-btn"
                            onClick={() =>
                              setExpandedRuns((prev) => ({ ...prev, [auto.id]: !runsOpen }))
                            }
                          >
                            <span>运行记录 ({auto.runs.length})</span>
                          </button>
                        )}
                        {auto.lastSessionKey && (
                          <button
                            type="button"
                            className="uaw-link-btn"
                            onClick={() => onSelectSession?.(auto.lastSessionKey)}
                          >
                            查看会话 →
                          </button>
                        )}
                      </div>
                    </div>

                    {runsOpen && Array.isArray(auto.runs) && auto.runs.length > 0 && (
                      <div className="uaw-auto-runs-list">
                        {auto.runs.slice(0, 8).map((r) => (
                          <div key={r.id} className="uaw-auto-run-row">
                            <span className={'uaw-dot ' + (r.status === 'failed' ? 'is-unavailable' : 'is-ready')} />
                            <span className="uaw-auto-run-time">{formatRelativeTime(r.startedAt)}</span>
                            <span className="uaw-auto-run-st">
                              {r.status === 'failed' ? `失败：${r.error || '未知错误'}` : '已触发'}
                            </span>
                            {r.sessionKey && (
                              <button
                                type="button"
                                className="uaw-link-btn"
                                onClick={() => onSelectSession?.(r.sessionKey)}
                              >
                                打开会话 →
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          )}
        </section>
        )}

        {/* Section 2: Persistent Bot Schedules (Unified View) */}
        {filteredBotSchedules.length > 0 && (
          <section className="uaw-auto-section">
            <div className="uaw-auto-sec-head">
              <h3>常驻 Bot 定时计划</h3>
              <span className="uaw-auto-sec-count">{filteredBotSchedules.length}</span>
            </div>
            <div className="uaw-auto-card-list">
              {filteredBotSchedules.map(({ bot, sch }) => {
                const runKey = `bot:${bot.id}:${sch.id}`
                const effectiveOn = !bot.paused && sch.enabled
                return (
                  <article
                    key={runKey}
                    className={'uaw-auto-card' + (effectiveOn ? ' is-enabled' : ' is-paused')}
                  >
                    <div className="uaw-auto-card-head">
                      <div className="uaw-auto-card-title">
                        <button
                          type="button"
                          className="uaw-auto-bot-chip"
                          title={`打开「${bot.name}」工作室`}
                          onClick={() => onOpenBotStudio?.(bot.id)}
                        >
                          <BotAvatar icon={bot.icon} accent={bot.accent} size={16} paused={bot.paused} />
                          <span>{bot.name}</span>
                        </button>
                        <strong>{sch.name}</strong>
                        <code className="uaw-cron-pill">{sch.cron}</code>
                        <span className={'uaw-pill ' + (effectiveOn ? 'is-ok' : 'is-muted')}>
                          {bot.paused ? 'Bot 已暂停' : sch.enabled ? '已开启' : '已停用'}
                        </span>
                      </div>
                      <div className="uaw-auto-card-actions">
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          disabled={Boolean(runningId) || bot.paused}
                          onClick={() => void handleRunBotSchedule(bot, sch)}
                        >
                          <PlayIcon size={11} />
                          <span>{runningId === runKey ? '启动中…' : '立即运行'}</span>
                        </button>
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          onClick={() => void handleToggleBotSchedule(bot, sch)}
                        >
                          {sch.enabled ? '停用' : '启用'}
                        </button>
                      </div>
                    </div>
                    <p className="uaw-auto-card-prompt">{sch.prompt}</p>
                    {sch.lastRunAt && (
                      <div className="uaw-auto-card-foot">
                        <span className="uaw-muted">上次运行：{formatRelativeTime(sch.lastRunAt)}</span>
                        {sch.lastSessionKey && (
                          <button
                            type="button"
                            className="uaw-link-btn"
                            onClick={() => onSelectSession?.(sch.lastSessionKey)}
                          >
                            查看运行会话 →
                          </button>
                        )}
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          </section>
        )}

        {/* Section 3: Local Codex Desktop Automations (Read-Only Discovery) */}
        {filteredCodexAutos.length > 0 && (
          <section className="uaw-auto-section">
            <button
              type="button"
              className="uaw-auto-sec-toggle"
              aria-expanded={codexExpanded}
              onClick={() => setCodexExpanded((v) => !v)}
            >
              <ChevronDownIcon size={13} className={'uaw-auto-chev' + (codexExpanded ? ' is-open' : '')} />
              <h3>Codex 本地定时任务（只读发现）</h3>
              <span className="uaw-auto-sec-count">{filteredCodexAutos.length}</span>
            </button>

            {codexExpanded && (
              <div className="uaw-auto-card-list">
                {filteredCodexAutos.map((c) => (
                  <article key={c.id} className="uaw-auto-card is-external">
                    <div className="uaw-auto-card-head">
                      <div className="uaw-auto-card-title">
                        <span className="uaw-auto-agent-tag">
                          <RuntimeMark providerId="codex" size={13} />
                          <span>Codex 本地</span>
                        </span>
                        <strong>{c.name}</strong>
                        <code className="uaw-cron-pill">{c.scheduleLabel || c.cron}</code>
                        <span className={'uaw-pill ' + (c.enabled ? 'is-ok' : 'is-muted')}>
                          {c.enabled ? 'ACTIVE' : c.status || 'PAUSED'}
                        </span>
                      </div>
                      <div className="uaw-auto-card-actions">
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          title="将此 Codex 任务配置复制到工作台自动化中管理与试跑"
                          onClick={() =>
                            openCreateForm({
                              name: c.name,
                              providerId: 'codex',
                              cwd: c.cwd,
                              cron: c.cron,
                              prompt: c.prompt,
                              enabled: false,
                              sourceRef: `codex:${c.id}`,
                            })
                          }
                        >
                          <CopyIcon size={11} />
                          <span>克隆到工作台</span>
                        </button>
                      </div>
                    </div>
                    {c.prompt && <p className="uaw-auto-card-prompt">{c.prompt}</p>}
                    {c.cwd && (
                      <div className="uaw-auto-card-foot">
                        <span className="uaw-meta-chip" title={c.cwd}>
                          <FolderIcon size={11} />
                          <span>{shortCwd(c.cwd)}</span>
                        </span>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
