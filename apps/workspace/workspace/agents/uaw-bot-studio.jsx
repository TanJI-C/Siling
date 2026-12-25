/**
 * Persistent Bots UI:
 * - BotAvatar: refined vector squircle emblem with curated accent tones
 * - CreateBotModal: template gallery + custom Bot creator
 * - BotStudioView: full-stage Bot command center with 4 clean tabs:
 *   1. 话题与子任务 (Home Chat + prioritized Sub-topics + nested Worktree Workers)
 *   2. 工作项 Items (tracked deliverables + inline Needs-You decision cards + auto journal on close)
 *   3. 人格与记忆 (SOUL.md / MEMORY.md / memory/ / journal/ editor + hash-anchored Tidy-up proposal)
 *   4. 定时计划 (Cron / preset schedules + manual Run Now trigger)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { formatRelativeTime, shortCwd, uawRpc } from './uaw-api.mjs'
import {
  AlertCircleIcon,
  BellIcon,
  BookOpenIcon,
  BotIcon,
  CalendarClockIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  CompassIcon,
  CopyIcon,
  CornerDownRightIcon,
  FolderIcon,
  ForkIcon,
  GitBranchIcon,
  HomeIcon,
  ListChecksIcon,
  MessageSquareIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  RuntimeMark,
  ShieldIcon,
  SparklesIcon,
  TrashIcon,
  WrenchIcon,
} from './uaw-icons.jsx'

const ACCENT_STYLES = {
  indigo: { fg: '#4f6bed', bg: 'rgba(79, 107, 237, 0.13)', border: 'rgba(79, 107, 237, 0.28)' },
  emerald: { fg: '#059669', bg: 'rgba(16, 185, 129, 0.13)', border: 'rgba(16, 185, 129, 0.28)' },
  amber: { fg: '#d97706', bg: 'rgba(217, 119, 6, 0.14)', border: 'rgba(217, 119, 6, 0.30)' },
  violet: { fg: '#7c3aed', bg: 'rgba(124, 58, 237, 0.13)', border: 'rgba(124, 58, 237, 0.28)' },
  cyan: { fg: '#0891b2', bg: 'rgba(8, 145, 178, 0.13)', border: 'rgba(8, 145, 178, 0.28)' },
  rose: { fg: '#e11d48', bg: 'rgba(225, 29, 72, 0.12)', border: 'rgba(225, 29, 72, 0.26)' },
}

const BOT_ICON_OPTIONS = [
  { id: 'bot', label: '助手', Icon: BotIcon },
  { id: 'shield', label: '评审', Icon: ShieldIcon },
  { id: 'compass', label: '科研', Icon: CompassIcon },
  { id: 'wrench', label: '修复', Icon: WrenchIcon },
  { id: 'sparkles', label: '简报', Icon: SparklesIcon },
]

const ITEM_STATUS_META = {
  needs_you: { label: '等你拍板', tone: 'warn' },
  working: { label: '推进中', tone: 'info' },
  waiting: { label: '等待外部', tone: 'muted' },
  planned: { label: '计划中', tone: 'muted' },
  done: { label: '已完成', tone: 'ok' },
  canceled: { label: '已取消', tone: 'muted' },
}

const SCHEDULE_PRESETS = [
  { id: 'weekdays', label: '工作日 09:00', cron: '0 9 * * 1-5' },
  { id: 'daily', label: '每天 09:00', cron: '0 9 * * *' },
  { id: 'hourly', label: '每小时整点', cron: '0 * * * *' },
  { id: 'weekly', label: '每周一 10:00', cron: '0 10 * * 1' },
  { id: 'custom', label: '自定义 Cron', cron: '' },
]

export function BotAvatar({ icon = 'bot', accent = 'indigo', size = 24, paused = false, className = '' }) {
  const palette = ACCENT_STYLES[accent] || ACCENT_STYLES.indigo
  const found = BOT_ICON_OPTIONS.find((x) => x.id === icon) || BOT_ICON_OPTIONS[0]
  const Glyph = found.Icon
  const iconSize = Math.max(12, Math.round(size * 0.56))
  return (
    <span
      className={'uaw-bot-avatar' + (paused ? ' is-paused' : '') + (className ? ` ${className}` : '')}
      style={{
        width: `${size}px`,
        height: `${size}px`,
        '--uaw-bot-fg': palette.fg,
        '--uaw-bot-bg': palette.bg,
        '--uaw-bot-border': palette.border,
      }}
      aria-hidden="true"
    >
      <Glyph size={iconSize} />
    </span>
  )
}

/* ============================================================================
 * CreateBotModal — Template Gallery + Custom Bot Builder
 * ============================================================================ */

export function CreateBotModal({
  open,
  templates = [],
  accents = [],
  providers = [],
  workspaceChoices = [],
  defaultProviderId = 'codex',
  defaultCwd = '',
  onClose,
  onCreated,
}) {
  const runnableProviders = useMemo(
    () => providers.filter((p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web'),
    [providers],
  )
  const [step, setStep] = useState('templates') // 'templates' | 'custom'
  const [selectedTplId, setSelectedTplId] = useState('')
  const [name, setName] = useState('')
  const [purpose, setPurpose] = useState('')
  const [accent, setAccent] = useState('indigo')
  const [icon, setIcon] = useState('bot')
  const [providerId, setProviderId] = useState(defaultProviderId || 'codex')
  const [boundCwd, setBoundCwd] = useState(defaultCwd || '')
  const [soul, setSoul] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setStep('templates')
    setSelectedTplId('')
    setName('')
    setPurpose('')
    setAccent('indigo')
    setIcon('bot')
    setProviderId(defaultProviderId || runnableProviders[0]?.id || 'codex')
    setBoundCwd(defaultCwd || '')
    setSoul('')
    setError('')
  }, [open, defaultProviderId, defaultCwd])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape' && !submitting) onClose?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, submitting, onClose])

  if (!open) return null

  const applyTemplate = (tpl) => {
    setSelectedTplId(tpl.id)
    setName(tpl.id === 'blank' ? '' : tpl.name)
    setPurpose(tpl.id === 'blank' ? '' : tpl.shortDesc)
    setAccent(tpl.accent || 'indigo')
    setIcon(tpl.icon || 'bot')
    setSoul(tpl.soul || '')
    setStep('custom')
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!name.trim()) {
      setError('请给常驻 Bot 起一个名字')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const res = await uawRpc('bots.create', {
        name: name.trim(),
        purpose: purpose.trim(),
        templateId: selectedTplId && selectedTplId !== 'blank' ? selectedTplId : '',
        providerId,
        defaultCwd: boundCwd.trim(),
        accent,
        icon,
        soul: soul.trim(),
      })
      onCreated?.(res)
      onClose?.()
    } catch (err) {
      setError(err?.message || '创建 Bot 失败')
    } finally {
      setSubmitting(false)
    }
  }

  const accentList = accents.length
    ? accents
    : Object.entries(ACCENT_STYLES).map(([id, v]) => ({ id, label: id, color: v.fg }))

  return createPortal(
    <div className="uaw-modal-backdrop" onClick={() => !submitting && onClose?.()}>
      <div
        className="uaw-modal uaw-bot-create-modal"
        role="dialog"
        aria-modal="true"
        aria-label="创建常驻 Bot"
        data-uaw-create-bot-modal=""
        onClick={(e) => e.stopPropagation()}
      >
        <header className="uaw-modal-head">
          <div className="uaw-modal-title-row">
            <BotAvatar icon={icon} accent={accent} size={34} />
            <div>
              <h3>创建常驻 Bot</h3>
              <p className="uaw-muted">
                每个 Bot 拥有独立目录（<code>SOUL.md</code>、<code>MEMORY.md</code> 与工作日志），直接运行在你的原生 CLI 之上。
              </p>
            </div>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose} disabled={submitting}>
            <CloseIcon size={15} />
          </button>
        </header>

        <div className="uaw-bot-modal-tabs">
          <div className="uaw-seg-control">
            <button
              type="button"
              className={'uaw-seg-btn' + (step === 'templates' ? ' is-active' : '')}
              onClick={() => setStep('templates')}
            >
              精选模板 ({templates.length})
            </button>
            <button
              type="button"
              className={'uaw-seg-btn' + (step === 'custom' ? ' is-active' : '')}
              onClick={() => setStep('custom')}
            >
              配置详情
            </button>
          </div>
        </div>

        {step === 'templates' ? (
          <div className="uaw-modal-body">
            <div className="uaw-bot-tpl-grid">
              {templates.map((tpl) => {
                const isBlank = tpl.id === 'blank'
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    className={
                      'uaw-bot-tpl-card' +
                      (selectedTplId === tpl.id ? ' is-selected' : '') +
                      (isBlank ? ' is-wide-blank' : '')
                    }
                    data-bot-template={tpl.id}
                    onClick={() => applyTemplate(tpl)}
                  >
                    {isBlank ? (
                      <>
                        <BotAvatar icon={tpl.icon} accent={tpl.accent} size={34} />
                        <div className="uaw-bot-tpl-blank-copy">
                          <strong>{tpl.name}</strong>
                          <p>{tpl.shortDesc}</p>
                        </div>
                        <span className="uaw-bot-tpl-blank-cta">
                          <span>自定义</span>
                          <ChevronRightIcon size={14} />
                        </span>
                      </>
                    ) : (
                      <>
                        <div className="uaw-bot-tpl-head">
                          <BotAvatar icon={tpl.icon} accent={tpl.accent} size={32} />
                          <span className="uaw-bot-tpl-cat">{tpl.category}</span>
                        </div>
                        <strong>{tpl.name}</strong>
                        <p>{tpl.shortDesc}</p>
                        {tpl.schedules?.length > 0 && (
                          <span className="uaw-bot-tpl-meta">
                            <CalendarClockIcon size={11} />
                            <span>含 {tpl.schedules.length} 条预设定时计划（默认关闭）</span>
                          </span>
                        )}
                      </>
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        ) : (
          <form className="uaw-modal-body" onSubmit={handleSubmit}>
            <div className="uaw-form-grid-2">
              <label className="uaw-field">
                <span>Bot 名称</span>
                <input
                  className="uaw-input"
                  autoFocus
                  placeholder="例如：架构守卫、论文追踪员"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>

              <div className="uaw-field">
                <span>底层原生运行时</span>
                <div className="uaw-provider-pills">
                  {runnableProviders.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={'uaw-provider-pill' + (providerId === p.id ? ' is-selected' : '')}
                      onClick={() => setProviderId(p.id)}
                    >
                      <RuntimeMark providerId={p.id} size={13} />
                      <span>{p.shortName || p.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="uaw-form-grid-2">
              <div className="uaw-field">
                <span>图标与徽标色</span>
                <div className="uaw-bot-appearance-row">
                  <div className="uaw-icon-pick-row">
                    {BOT_ICON_OPTIONS.map(({ id, label, Icon }) => (
                      <button
                        key={id}
                        type="button"
                        className={'uaw-icon-pick-btn' + (icon === id ? ' is-selected' : '')}
                        title={label}
                        onClick={() => setIcon(id)}
                      >
                        <Icon size={14} />
                      </button>
                    ))}
                  </div>
                  <div className="uaw-swatch-row">
                    {accentList.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        className={'uaw-swatch-btn' + (accent === a.id ? ' is-selected' : '')}
                        style={{ '--swatch': a.color }}
                        title={a.label}
                        onClick={() => setAccent(a.id)}
                      />
                    ))}
                  </div>
                </div>
              </div>

              <label className="uaw-field">
                <span>绑定主工作区目录</span>
                <input
                  className="uaw-input uaw-mono"
                  list="uaw-bot-cwd-list"
                  placeholder="/path/to/repo"
                  value={boundCwd}
                  onChange={(e) => setBoundCwd(e.target.value)}
                />
                <datalist id="uaw-bot-cwd-list">
                  {workspaceChoices.map((w) => (
                    <option key={w.path} value={w.path}>
                      {w.label}
                    </option>
                  ))}
                </datalist>
              </label>
            </div>

            <label className="uaw-field">
              <span>一句话定位</span>
              <input
                className="uaw-input"
                placeholder="简要说明它负责什么、什么时候向你汇报"
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
              />
            </label>

            <label className="uaw-field">
              <span>初始 SOUL.md（可选，留空自动按定位生成）</span>
              <textarea
                className="uaw-input uaw-textarea uaw-mono"
                rows={5}
                placeholder="# Bot 名称&#10;&#10;描述它的职责、工作风格与红线…"
                value={soul}
                onChange={(e) => setSoul(e.target.value)}
              />
            </label>

            {error && <div className="uaw-notice is-error">{error}</div>}

            <footer className="uaw-modal-foot">
              <button type="button" className="uaw-btn" onClick={() => setStep('templates')} disabled={submitting}>
                返回模板
              </button>
              <button type="submit" className="uaw-btn uaw-btn-primary" disabled={submitting}>
                {submitting ? '正在创建…' : '创建并进入工作室'}
              </button>
            </footer>
          </form>
        )}
      </div>
    </div>,
    document.body,
  )
}

/* ============================================================================
 * BotStudioView — Main Stage Command Center for a Persistent Bot
 * ============================================================================ */

export function BotStudioView({
  bot,
  providers = [],
  onSelectSession,
  onOpenBotHome,
  onOpenSubtopicModal,
  onBotUpdated,
  onBotDeleted,
  onItemsUpdated,
  onCloseStudio,
}) {
  const [tab, setTab] = useState('chats') // 'chats' | 'items' | 'memory' | 'schedules'
  const [chatTree, setChatTree] = useState(null)
  const [loadingTree, setLoadingTree] = useState(false)

  // Memory & SOUL state
  const [filesBundle, setFilesBundle] = useState(null)
  const [activeFilePath, setActiveFilePath] = useState('SOUL.md')
  const [fileDraft, setFileDraft] = useState('')
  const [fileDirty, setFileDirty] = useState(false)
  const [savingFile, setSavingFile] = useState(false)
  const [tidyPlan, setTidyPlan] = useState(null)
  const [tidyBusy, setTidyBusy] = useState(false)

  // Items state
  const [itemFilter, setItemFilter] = useState('open') // 'open' | 'needs_you' | 'all'
  const [newItemOpen, setNewItemOpen] = useState(false)
  const [newItemTitle, setNewItemTitle] = useState('')
  const [newItemDone, setNewItemDone] = useState('')
  const [newItemAsk, setNewItemAsk] = useState('')
  const [newItemStatus, setNewItemStatus] = useState('working')
  const [answerDrafts, setAnswerDrafts] = useState({})
  const answerImeRef = useRef(null)
  if (!answerImeRef.current) answerImeRef.current = createImeCompositionTracker()
  const answerIme = answerImeRef.current

  // Schedules state
  const [newSchOpen, setNewSchOpen] = useState(false)
  const [schName, setSchName] = useState('')
  const [schPreset, setSchPreset] = useState('weekdays')
  const [schCron, setSchCron] = useState('0 9 * * 1-5')
  const [schPrompt, setSchPrompt] = useState('')
  const [runningSchId, setRunningSchId] = useState('')

  const [toast, setToast] = useState('')
  const [openingHome, setOpeningHome] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const notify = useCallback((msg) => {
    setToast(msg)
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 2600)
  }, [])

  const loadChatTree = useCallback(async () => {
    if (!bot?.id) return
    setLoadingTree(true)
    try {
      const res = await uawRpc('bots.chatTree', { botId: bot.id })
      setChatTree(res)
    } catch {
      // ignore
    } finally {
      setLoadingTree(false)
    }
  }, [bot?.id])

  const loadFiles = useCallback(
    async (selectPath = null) => {
      if (!bot?.id) return
      try {
        const res = await uawRpc('bots.files.list', { botId: bot.id })
        setFilesBundle(res)
        const target = selectPath || activeFilePath || 'SOUL.md'
        if (target === 'SOUL.md') {
          setFileDraft(res.soul || '')
          setFileDirty(false)
        } else if (target === 'MEMORY.md') {
          setFileDraft(res.memory || '')
          setFileDirty(false)
        } else {
          const single = await uawRpc('bots.files.read', { botId: bot.id, path: target })
          setFileDraft(single.content || '')
          setFileDirty(false)
        }
      } catch {
        // ignore
      }
    },
    [bot?.id, activeFilePath],
  )

  useEffect(() => {
    if (!bot?.id) return
    setConfirmDelete(false)
    setTidyPlan(null)
    void loadChatTree()
    void loadFiles('SOUL.md')
    setActiveFilePath('SOUL.md')
  }, [bot?.id])

  if (!bot) return null

  const providerMeta = providers.find((p) => p.id === bot.providerId)
  const chats = chatTree?.chats || []
  const items = chatTree?.items || []
  const visibleItems = items.filter((it) => {
    if (itemFilter === 'needs_you') return it.status === 'needs_you'
    if (itemFilter === 'open') return it.status !== 'done' && it.status !== 'canceled'
    return true
  })
  const needsYouItemsCount = items.filter((it) => it.status === 'needs_you').length
  const openItemsCount = items.filter((it) => it.status !== 'done' && it.status !== 'canceled').length

  const selectMemoryFile = async (relPath) => {
    setActiveFilePath(relPath)
    setTidyPlan(null)
    if (relPath === 'SOUL.md' && filesBundle) {
      setFileDraft(filesBundle.soul || '')
      setFileDirty(false)
      return
    }
    if (relPath === 'MEMORY.md' && filesBundle) {
      setFileDraft(filesBundle.memory || '')
      setFileDirty(false)
      return
    }
    try {
      const single = await uawRpc('bots.files.read', { botId: bot.id, path: relPath })
      setFileDraft(single.content || '')
      setFileDirty(false)
    } catch (err) {
      notify(err?.message || '读取文件失败')
    }
  }

  const handleSaveFile = async () => {
    setSavingFile(true)
    try {
      await uawRpc('bots.files.write', { botId: bot.id, path: activeFilePath, content: fileDraft })
      setFileDirty(false)
      await loadFiles(activeFilePath)
      notify(`已保存 ${activeFilePath}`)
    } catch (err) {
      notify(err?.message || '保存失败')
    } finally {
      setSavingFile(false)
    }
  }

  const handleCreateItem = async (e) => {
    e.preventDefault()
    if (!newItemTitle.trim()) return
    try {
      const res = await uawRpc('items.create', {
        ownerBotId: bot.id,
        sessionKey: bot.homeSessionKey || null,
        title: newItemTitle.trim(),
        doneMeans: newItemDone.trim(),
        status: newItemAsk.trim() ? 'needs_you' : newItemStatus,
        question: newItemAsk.trim() ? { prompt: newItemAsk.trim(), options: [] } : null,
      })
      onItemsUpdated?.(res.items)
      setNewItemTitle('')
      setNewItemDone('')
      setNewItemAsk('')
      setNewItemOpen(false)
      await loadChatTree()
      notify(`已创建工作项 #${res.item.number}`)
    } catch (err) {
      notify(err?.message || '创建工作项失败')
    }
  }

  const handleUpdateItemStatus = async (item, status) => {
    try {
      const res = await uawRpc('items.update', {
        itemId: item.id,
        status,
        expectedVersion: item.version,
      })
      onItemsUpdated?.(res.items)
      await loadChatTree()
      if (res.journalEntry) {
        await loadFiles(activeFilePath)
        notify(`已完成 #${item.number}，已自动归档至 ${res.journalEntry.file}`)
      } else {
        notify(`已更新 #${item.number} 状态`)
      }
    } catch (err) {
      notify(err?.message || '更新失败')
    }
  }

  const handleAnswerItem = async (item, optionIndex = null) => {
    const answerText = (answerDrafts[item.id] || '').trim()
    try {
      const res = await uawRpc('items.answer', {
        itemId: item.id,
        answerText,
        optionIndex,
        sendToSession: Boolean(item.sessionKey),
      })
      onItemsUpdated?.(res.items)
      setAnswerDrafts((prev) => ({ ...prev, [item.id]: '' }))
      await loadChatTree()
      notify(res.delivered ? '已回复并自动发送至对应会话' : '已记录决策并恢复推进')
    } catch (err) {
      notify(err?.message || '提交回复失败')
    }
  }

  const handleAddSchedule = async (e) => {
    e.preventDefault()
    if (!schName.trim() || !schPrompt.trim()) return
    try {
      const res = await uawRpc('bots.schedules.save', {
        botId: bot.id,
        schedule: {
          name: schName.trim(),
          preset: schPreset,
          cron: schCron.trim() || '0 9 * * 1-5',
          prompt: schPrompt.trim(),
          enabled: false,
        },
      })
      onBotUpdated?.(res.bots)
      setSchName('')
      setSchPrompt('')
      setNewSchOpen(false)
      notify('已添加定时计划（默认关闭，确认后开启）')
    } catch (err) {
      notify(err?.message || '保存定时计划失败')
    }
  }

  const handleToggleSchedule = async (sch) => {
    try {
      const res = await uawRpc('bots.schedules.save', {
        botId: bot.id,
        schedule: { ...sch, enabled: !sch.enabled },
      })
      onBotUpdated?.(res.bots)
      notify(!sch.enabled ? `已启用「${sch.name}」` : `已暂停「${sch.name}」`)
    } catch (err) {
      notify(err?.message || '切换失败')
    }
  }

  const handleRunScheduleNow = async (sch) => {
    setRunningSchId(sch.id)
    try {
      const res = await uawRpc('bots.schedules.runNow', { botId: bot.id, scheduleId: sch.id })
      onBotUpdated?.(res.bots)
      if (res.session?.sessionKey) {
        onSelectSession?.(res.session.sessionKey)
      }
    } catch (err) {
      notify(err?.message || '立即运行失败')
    } finally {
      setRunningSchId('')
    }
  }

  return (
    <div className="uaw-bot-studio" data-uaw-bot-studio={bot.id}>
      <div className="uaw-bot-studio-inner">
        {/* Hero Header Card */}
        <section className="uaw-bot-hero-card">
          <div className="uaw-bot-hero-top">
            <div className="uaw-bot-hero-id">
              <BotAvatar icon={bot.icon} accent={bot.accent} size={46} paused={bot.paused} />
              <div className="uaw-bot-hero-copy">
                <div className="uaw-bot-hero-name-row">
                  <h2>{bot.name}</h2>
                  {bot.paused && <span className="uaw-pill is-muted">已暂停</span>}
                  {needsYouItemsCount > 0 && (
                    <span className="uaw-pill is-warn">
                      <BellIcon size={11} />
                      <span>{needsYouItemsCount} 项等你拍板</span>
                    </span>
                  )}
                </div>
                <p className="uaw-bot-hero-desc">{bot.soulDescription || bot.purpose || '常驻本地 Agent Bot'}</p>
                <div className="uaw-bot-hero-meta">
                  <span className="uaw-meta-chip">
                    <RuntimeMark providerId={bot.providerId} size={12} />
                    <span>{providerMeta?.name || bot.providerId}</span>
                  </span>
                  {bot.defaultCwd && (
                    <span className="uaw-meta-chip" title={bot.defaultCwd}>
                      <FolderIcon size={12} />
                      <span>{shortCwd(bot.defaultCwd)}</span>
                    </span>
                  )}
                  <span className="uaw-meta-chip" title={bot.homeDir}>
                    <BookOpenIcon size={12} />
                    <span>{bot.memoryLineCount || 0} 条长期记忆</span>
                  </span>
                </div>
              </div>
            </div>

            <div className="uaw-bot-hero-actions">
              <button
                type="button"
                className="uaw-btn uaw-btn-primary"
                disabled={openingHome}
                onClick={async () => {
                  setOpeningHome(true)
                  try {
                    await onOpenBotHome?.(bot.id)
                  } finally {
                    setOpeningHome(false)
                  }
                }}
              >
                <HomeIcon size={14} />
                <span>{openingHome ? '打开中…' : '打开主对话'}</span>
              </button>
              <button
                type="button"
                className="uaw-btn"
                onClick={() => onOpenSubtopicModal?.({ bot, parentSession: null })}
              >
                <PlusIcon size={14} />
                <span>新子话题</span>
              </button>
              <button
                type="button"
                className="uaw-ghost-icon"
                title={bot.paused ? '恢复 Bot 运行' : '暂停 Bot 定时任务'}
                onClick={async () => {
                  const res = await uawRpc('bots.update', { botId: bot.id, paused: !bot.paused })
                  onBotUpdated?.(res.bots)
                  notify(bot.paused ? '已恢复 Bot' : '已暂停 Bot')
                }}
              >
                {bot.paused ? <PlayIcon size={14} /> : <PauseIcon size={14} />}
              </button>
              <button type="button" className="uaw-ghost-icon" title="返回工作台" onClick={onCloseStudio}>
                <CloseIcon size={15} />
              </button>
            </div>
          </div>

          {/* 4 Segmented Navigation Tabs */}
          <div className="uaw-bot-studio-tabs" role="tablist">
            {[
              ['chats', '话题与子任务', chats.length, MessageSquareIcon],
              ['items', '工作项', openItemsCount, ListChecksIcon],
              ['memory', 'SOUL 与记忆', filesBundle?.facts?.length ?? bot.memoryLineCount ?? 0, BookOpenIcon],
              ['schedules', '定时计划', (bot.schedules || []).length, CalendarClockIcon],
            ].map(([id, label, count, TabIcon]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                data-uaw-bot-tab={id}
                className={'uaw-bot-tab-btn' + (tab === id ? ' is-active' : '')}
                onClick={() => setTab(id)}
              >
                <TabIcon size={14} />
                <span>{label}</span>
                {count > 0 && (
                  <span className={'uaw-bot-tab-count' + (id === 'items' && needsYouItemsCount > 0 ? ' is-warn' : '')}>
                    {count}
                  </span>
                )}
              </button>
            ))}
          </div>
        </section>

        {toast && (
          <div className="uaw-bot-toast" role="status">
            {toast}
          </div>
        )}

        {/* TAB 1: CHATS & NESTED WORKERS */}
        {tab === 'chats' && (
          <section className="uaw-bot-panel">
            <div className="uaw-bot-panel-head">
              <div>
                <h3>话题树（Home 置顶 · Needs You 优先）</h3>
                <p className="uaw-muted">主对话长期常驻，专项任务拆为子话题或独立 Worktree Worker 并行执行。</p>
              </div>
              <button
                type="button"
                className={'uaw-ghost-icon' + (loadingTree ? ' is-spinning' : '')}
                disabled={loadingTree}
                title="刷新"
                aria-label="刷新话题树"
                onClick={() => void loadChatTree()}
              >
                <RefreshIcon size={14} />
              </button>
            </div>

            {chats.length === 0 ? (
              <div className="uaw-bot-empty">
                <HomeIcon size={22} />
                <strong>尚未启动对话</strong>
                <p>点击上方「打开主对话」唤醒 {bot.name}，它会自动加载 SOUL.md 与 MEMORY.md。</p>
              </div>
            ) : (
              <div className="uaw-bot-chat-list">
                {chats.map((chat) => (
                  <div key={chat.sessionKey} className={'uaw-bot-chat-card' + (chat.isHome ? ' is-home' : '')}>
                    <button
                      type="button"
                      className="uaw-bot-chat-row"
                      onClick={() => onSelectSession?.(chat.sessionKey)}
                    >
                      <span className="uaw-bot-chat-ic">
                        {chat.isHome ? (
                          <HomeIcon size={14} />
                        ) : chat.topicKind === 'automation' ? (
                          <CalendarClockIcon size={14} />
                        ) : (
                          <MessageSquareIcon size={14} />
                        )}
                      </span>
                      <div className="uaw-bot-chat-copy">
                        <div className="uaw-bot-chat-title-row">
                          <strong>{chat.title}</strong>
                          {chat.isHome && <span className="uaw-pill is-accent">Home</span>}
                          {chat.status === 'running' && <span className="uaw-pill is-info">运行中</span>}
                          {(chat.status === 'waiting_approval' || chat.status === 'waiting_input') && (
                            <span className="uaw-pill is-warn">等你确认</span>
                          )}
                          {chat.runningWorkers > 0 && (
                            <span className="uaw-pill is-info">{chat.runningWorkers} 个子任务运行中</span>
                          )}
                        </div>
                        <small className="uaw-muted">
                          {chat.preview || (chat.isHome ? `与 ${bot.name} 的长期主对话` : '点击进入继续对话')}
                          {' · '}
                          {formatRelativeTime(chat.updatedAt || chat.createdAt)}
                        </small>
                      </div>
                      <ChevronRightIcon size={14} className="uaw-muted" />
                    </button>

                    {chat.workers?.length > 0 && (
                      <div className="uaw-bot-workers-nested">
                        {chat.workers.map((w) => (
                          <button
                            key={w.sessionKey}
                            type="button"
                            className="uaw-bot-worker-row"
                            onClick={() => onSelectSession?.(w.sessionKey)}
                          >
                            <CornerDownRightIcon size={12} />
                            {w.worktreePath ? <GitBranchIcon size={12} /> : <ForkIcon size={12} />}
                            <span className="uaw-bot-worker-title">{w.title}</span>
                            {w.worktreePath && (
                              <code className="uaw-wt-chip-mini">{shortCwd(w.worktreePath)}</code>
                            )}
                            <span className="uaw-muted">{formatRelativeTime(w.updatedAt || w.createdAt)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* TAB 2: TRACKED WORK ITEMS & NEEDS-YOU DECISIONS */}
        {tab === 'items' && (
          <section className="uaw-bot-panel">
            <div className="uaw-bot-panel-head">
              <div className="uaw-seg-control">
                {[
                  ['open', `进行中 (${openItemsCount})`],
                  ['needs_you', `等你拍板 (${needsYouItemsCount})`],
                  ['all', `全部 (${items.length})`],
                ].map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={'uaw-seg-btn' + (itemFilter === id ? ' is-active' : '')}
                    onClick={() => setItemFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button type="button" className="uaw-btn" onClick={() => setNewItemOpen((v) => !v)}>
                <PlusIcon size={13} />
                <span>新建工作项</span>
              </button>
            </div>

            {newItemOpen && (
              <form className="uaw-bot-inline-form" onSubmit={handleCreateItem}>
                <div className="uaw-form-grid-2">
                  <input
                    className="uaw-input"
                    autoFocus
                    placeholder="工作项标题（例如：排查 Worktree 清理竞态）"
                    value={newItemTitle}
                    onChange={(e) => setNewItemTitle(e.target.value)}
                  />
                  <input
                    className="uaw-input"
                    placeholder="完成标准 Done means（可选）"
                    value={newItemDone}
                    onChange={(e) => setNewItemDone(e.target.value)}
                  />
                </div>
                <div className="uaw-form-grid-2">
                  <input
                    className="uaw-input"
                    placeholder="如需主人决策，填写提问（填写后自动置为等你拍板）"
                    value={newItemAsk}
                    onChange={(e) => setNewItemAsk(e.target.value)}
                  />
                  <div className="uaw-inline-form-actions">
                    <select
                      className="uaw-input"
                      value={newItemStatus}
                      onChange={(e) => setNewItemStatus(e.target.value)}
                    >
                      <option value="working">推进中</option>
                      <option value="planned">计划中</option>
                      <option value="needs_you">等你拍板</option>
                    </select>
                    <button type="submit" className="uaw-btn uaw-btn-primary">
                      添加
                    </button>
                  </div>
                </div>
              </form>
            )}

            {visibleItems.length === 0 ? (
              <div className="uaw-bot-empty">
                <CheckCircleIcon size={22} />
                <strong>暂无符合条件的工作项</strong>
                <p>将交付物登记为工作项，完成关闭后会自动在 <code>memory/journal/</code> 留档。</p>
              </div>
            ) : (
              <div className="uaw-items-list">
                {visibleItems.map((it) => {
                  const stMeta = ITEM_STATUS_META[it.status] || { label: it.status, tone: 'muted' }
                  const isClosed = it.status === 'done' || it.status === 'canceled'
                  return (
                    <div
                      key={it.id}
                      className={'uaw-item-card' + (it.status === 'needs_you' ? ' is-needs-you' : '')}
                    >
                      <div className="uaw-item-head">
                        <span className="uaw-item-num">#{it.number}</span>
                        <span className={'uaw-pill is-' + stMeta.tone}>{stMeta.label}</span>
                        <strong className="uaw-item-title">{it.title}</strong>
                        <div className="uaw-item-actions">
                          {!isClosed ? (
                            <button
                              type="button"
                              className="uaw-mini-btn"
                              onClick={() => void handleUpdateItemStatus(it, 'done')}
                            >
                              <CheckIcon size={12} />
                              <span>标记完成</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="uaw-mini-btn"
                              onClick={() => void handleUpdateItemStatus(it, 'working')}
                            >
                              重新打开
                            </button>
                          )}
                        </div>
                      </div>

                      {it.doneMeans && <p className="uaw-item-sub">完成标准：{it.doneMeans}</p>}

                      {it.status === 'needs_you' && (
                        <div className="uaw-item-decision-box">
                          {it.question?.prompt && (
                            <div className="uaw-item-question">
                              <AlertCircleIcon size={14} />
                              <span>{it.question.prompt}</span>
                            </div>
                          )}
                          {Array.isArray(it.question?.options) && it.question.options.length > 0 && (
                            <div className="uaw-item-options">
                              {it.question.options.map((opt, idx) => (
                                <button
                                  key={idx}
                                  type="button"
                                  className={
                                    'uaw-option-pill' + (it.question.recommended === idx ? ' is-rec' : '')
                                  }
                                  onClick={() => void handleAnswerItem(it, idx)}
                                >
                                  <span>{opt}</span>
                                  {it.question.recommended === idx && <small>推荐</small>}
                                </button>
                              ))}
                            </div>
                          )}
                          <div className="uaw-item-reply-row">
                            <input
                              className="uaw-input"
                              placeholder="输入你的决策并直接发给 Bot…"
                              value={answerDrafts[it.id] || ''}
                              onChange={(e) =>
                                setAnswerDrafts((prev) => ({ ...prev, [it.id]: e.target.value }))
                              }
                              onCompositionStart={answerIme.onCompositionStart}
                              onCompositionUpdate={answerIme.onCompositionUpdate}
                              onCompositionEnd={answerIme.onCompositionEnd}
                              onBlur={answerIme.reset}
                              onKeyDown={(e) => {
                                if (answerIme.shouldIgnoreKeyDown(e)) return
                                if (e.key === 'Enter' && (answerDrafts[it.id] || '').trim()) {
                                  e.preventDefault()
                                  void handleAnswerItem(it)
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="uaw-btn uaw-btn-primary"
                              disabled={!(answerDrafts[it.id] || '').trim()}
                              onClick={() => void handleAnswerItem(it)}
                            >
                              确认回复
                            </button>
                          </div>
                        </div>
                      )}

                      {it.links?.length > 0 && (
                        <div className="uaw-item-links">
                          {it.links.map((l, idx) => (
                            <button
                              key={`${l.kind}:${l.ref}:${idx}`}
                              type="button"
                              className="uaw-meta-chip is-clickable"
                              onClick={() => {
                                if (l.kind === 'session') onSelectSession?.(l.ref)
                              }}
                            >
                              {l.kind === 'worktree' ? <GitBranchIcon size={11} /> : <ForkIcon size={11} />}
                              <span>{l.label || l.ref}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {/* TAB 3: SOUL.md, MEMORY.md, JOURNALS & SAFE TIDY-UP */}
        {tab === 'memory' && (
          <section className="uaw-bot-panel uaw-bot-memory-layout">
            <aside className="uaw-bot-file-rail">
              <div className="uaw-rail-group-label">核心文件</div>
              {['SOUL.md', 'MEMORY.md'].map((fp) => (
                <button
                  key={fp}
                  type="button"
                  className={'uaw-rail-file' + (activeFilePath === fp ? ' is-active' : '')}
                  onClick={() => void selectMemoryFile(fp)}
                >
                  <BookOpenIcon size={13} />
                  <span>{fp}</span>
                </button>
              ))}

              {(filesBundle?.topicFiles || []).length > 0 && (
                <>
                  <div className="uaw-rail-group-label">专题记忆</div>
                  {filesBundle.topicFiles.map((fp) => (
                    <button
                      key={fp}
                      type="button"
                      className={'uaw-rail-file' + (activeFilePath === fp ? ' is-active' : '')}
                      onClick={() => void selectMemoryFile(fp)}
                    >
                      <span>{fp.replace(/^memory\//, '')}</span>
                    </button>
                  ))}
                </>
              )}

              {(filesBundle?.journalFiles || []).length > 0 && (
                <>
                  <div className="uaw-rail-group-label">自动工作日志</div>
                  {filesBundle.journalFiles.map((fp) => (
                    <button
                      key={fp}
                      type="button"
                      className={'uaw-rail-file' + (activeFilePath === fp ? ' is-active' : '')}
                      onClick={() => void selectMemoryFile(fp)}
                    >
                      <span>{fp.replace(/^memory\/journal\//, '')}</span>
                    </button>
                  ))}
                </>
              )}

              <div className="uaw-rail-footer">
                <button
                  type="button"
                  className="uaw-mini-btn"
                  title={bot.homeDir}
                  onClick={() => {
                    navigator.clipboard?.writeText(bot.homeDir || '').then(() => notify('已复制 Bot 主目录路径'))
                  }}
                >
                  <CopyIcon size={12} />
                  <span>复制主目录</span>
                </button>
              </div>
            </aside>

            <div className="uaw-bot-editor-col">
              <div className="uaw-bot-editor-head">
                <strong>{activeFilePath}</strong>
                <div className="uaw-bot-editor-actions">
                  {activeFilePath === 'MEMORY.md' && (
                    <button
                      type="button"
                      className="uaw-btn"
                      disabled={tidyBusy}
                      onClick={async () => {
                        setTidyBusy(true)
                        try {
                          const plan = await uawRpc('bots.memory.tidyPreview', { botId: bot.id })
                          setTidyPlan(plan)
                        } catch (err) {
                          notify(err?.message || '生成整理预览失败')
                        } finally {
                          setTidyBusy(false)
                        }
                      }}
                    >
                      <SparklesIcon size={13} />
                      <span>安全整理检查</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="uaw-btn uaw-btn-primary"
                    disabled={!fileDirty || savingFile}
                    onClick={() => void handleSaveFile()}
                  >
                    {savingFile ? '保存中…' : fileDirty ? '保存修改' : '已同步'}
                  </button>
                </div>
              </div>

              {tidyPlan && activeFilePath === 'MEMORY.md' && (
                <div className="uaw-tidy-card">
                  <div className="uaw-tidy-head">
                    <strong>
                      记忆安全整理提案（共 {tidyPlan.totalFacts} 条 · 受保护规则 {tidyPlan.protectedCount} 条 · 单次上限 ≤25%）
                    </strong>
                    <button type="button" className="uaw-ghost-icon is-sm" onClick={() => setTidyPlan(null)}>
                      <CloseIcon size={12} />
                    </button>
                  </div>
                  {tidyPlan.accepted.length === 0 ? (
                    <p className="uaw-muted">未检测到可安全合并的重复记忆条目，MEMORY.md 当前很整洁。</p>
                  ) : (
                    <>
                      <p className="uaw-muted">发现 {tidyPlan.accepted.length} 组可合并的重复事实（受保护的主人规则行不会被改动）：</p>
                      <ul className="uaw-tidy-preview-list">
                        {tidyPlan.accepted.map((op, idx) => (
                          <li key={idx}>
                            {op.op === 'merge' ? (
                              <>
                                <span className="uaw-tidy-tag is-keep">保留</span>
                                <span className="uaw-tidy-text">{op.kept}</span>
                                <span className="uaw-tidy-tag is-drop">去重 {op.dropped?.length || 1} 条</span>
                              </>
                            ) : (
                              <>
                                <span className="uaw-tidy-tag is-drop">{op.op}</span>
                                <span className="uaw-tidy-text">{op.preview || op.topic}</span>
                              </>
                            )}
                          </li>
                        ))}
                      </ul>
                      <div className="uaw-tidy-actions">
                        <button
                          type="button"
                          className="uaw-btn uaw-btn-primary"
                          onClick={async () => {
                            await uawRpc('bots.memory.tidyApply', { botId: bot.id })
                            setTidyPlan(null)
                            await loadFiles('MEMORY.md')
                            notify('已应用记忆整理')
                          }}
                        >
                          确认应用整理
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              <textarea
                className="uaw-bot-md-editor"
                value={fileDraft}
                onChange={(e) => {
                  setFileDraft(e.target.value)
                  setFileDirty(true)
                }}
                spellCheck={false}
              />

              {activeFilePath === 'MEMORY.md' && (filesBundle?.facts || []).length > 0 && (
                <div className="uaw-memory-facts-bar">
                  <div className="uaw-rail-group-label">已索引事实行（可一键遗忘归档）</div>
                  <div className="uaw-memory-facts-list">
                    {filesBundle.facts.slice(0, 12).map((f) => (
                      <div key={f.ref} className="uaw-memory-fact-row">
                        <code className="uaw-fact-ref">{f.ref}</code>
                        <span className="uaw-fact-text">{f.text}</span>
                        {f.protected && <span className="uaw-pill is-muted">受保护</span>}
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          title="从 MEMORY.md 移除并归档到 memory/archive.md"
                          onClick={async () => {
                            await uawRpc('bots.memory.forget', { botId: bot.id, fact: f.ref })
                            await loadFiles('MEMORY.md')
                            notify(`已归档遗忘 ${f.ref}`)
                          }}
                        >
                          遗忘
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {/* TAB 4: SCHEDULES */}
        {tab === 'schedules' && (
          <section className="uaw-bot-panel">
            <div className="uaw-bot-panel-head">
              <div>
                <h3>定时自动化计划</h3>
                <p className="uaw-muted">按 Cron 自动唤醒 Bot 在独立子话题中执行巡检与汇报，支持随时手动试跑。</p>
              </div>
              <button type="button" className="uaw-btn" onClick={() => setNewSchOpen((v) => !v)}>
                <PlusIcon size={13} />
                <span>新增计划</span>
              </button>
            </div>

            {newSchOpen && (
              <form className="uaw-bot-inline-form" onSubmit={handleAddSchedule}>
                <div className="uaw-form-grid-2">
                  <input
                    className="uaw-input"
                    autoFocus
                    placeholder="计划名称（例如：每周 Worktree 巡检）"
                    value={schName}
                    onChange={(e) => setSchName(e.target.value)}
                  />
                  <div className="uaw-inline-form-actions">
                    <select
                      className="uaw-input"
                      value={schPreset}
                      onChange={(e) => {
                        const val = e.target.value
                        setSchPreset(val)
                        const p = SCHEDULE_PRESETS.find((x) => x.id === val)
                        if (p?.cron) setSchCron(p.cron)
                      }}
                    >
                      {SCHEDULE_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                    <input
                      className="uaw-input uaw-mono"
                      placeholder="0 9 * * 1-5"
                      value={schCron}
                      onChange={(e) => setSchCron(e.target.value)}
                    />
                  </div>
                </div>
                <textarea
                  className="uaw-input uaw-textarea"
                  rows={2}
                  placeholder="到点后发送给 Bot 的任务指令…"
                  value={schPrompt}
                  onChange={(e) => setSchPrompt(e.target.value)}
                />
                <div className="uaw-inline-form-actions is-end">
                  <button type="button" className="uaw-btn" onClick={() => setNewSchOpen(false)}>
                    取消
                  </button>
                  <button type="submit" className="uaw-btn uaw-btn-primary">
                    保存计划
                  </button>
                </div>
              </form>
            )}

            {(bot.schedules || []).length === 0 ? (
              <div className="uaw-bot-empty">
                <CalendarClockIcon size={22} />
                <strong>尚未配置定时计划</strong>
                <p>添加一个每日或每周计划，让 {bot.name} 定期巡检仓库、整理待读或汇总进展。</p>
              </div>
            ) : (
              <div className="uaw-schedules-list">
                {(bot.schedules || []).map((sch) => (
                  <div key={sch.id} className={'uaw-schedule-card' + (sch.enabled ? ' is-enabled' : '')}>
                    <div className="uaw-schedule-head">
                      <div className="uaw-schedule-title">
                        <strong>{sch.name}</strong>
                        <code className="uaw-cron-pill">{sch.cron}</code>
                        <span className={'uaw-pill ' + (sch.enabled ? 'is-ok' : 'is-muted')}>
                          {sch.enabled ? '已启用' : '未启用'}
                        </span>
                      </div>
                      <div className="uaw-schedule-actions">
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          disabled={runningSchId === sch.id || bot.paused}
                          onClick={() => void handleRunScheduleNow(sch)}
                        >
                          <PlayIcon size={11} />
                          <span>{runningSchId === sch.id ? '启动中…' : '立即运行'}</span>
                        </button>
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          onClick={() => void handleToggleSchedule(sch)}
                        >
                          {sch.enabled ? '停用' : '启用'}
                        </button>
                        <button
                          type="button"
                          className="uaw-ghost-icon is-sm"
                          title="删除计划"
                          onClick={async () => {
                            const res = await uawRpc('bots.schedules.delete', {
                              botId: bot.id,
                              scheduleId: sch.id,
                            })
                            onBotUpdated?.(res.bots)
                          }}
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>
                    </div>
                    <p className="uaw-schedule-prompt">{sch.prompt}</p>
                    {sch.lastRunAt && (
                      <div className="uaw-schedule-foot">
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
                  </div>
                ))}
              </div>
            )}

            {/* Danger Zone: Delete Bot */}
            <div className="uaw-bot-danger-foot">
              {!confirmDelete ? (
                <button type="button" className="uaw-link-btn is-danger" onClick={() => setConfirmDelete(true)}>
                  删除此常驻 Bot…
                </button>
              ) : (
                <div className="uaw-bot-delete-confirm">
                  <span>确定删除「{bot.name}」？（本地 SOUL.md/MEMORY.md 文件默认保留在磁盘上）</span>
                  <button type="button" className="uaw-mini-btn" onClick={() => setConfirmDelete(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="uaw-mini-btn is-danger"
                    onClick={async () => {
                      const res = await uawRpc('bots.delete', { botId: bot.id, removeFiles: false })
                      onBotDeleted?.(res.bots, bot.id)
                    }}
                  >
                    确认删除
                  </button>
                </div>
              )}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
