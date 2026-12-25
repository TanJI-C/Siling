import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createImeCompositionTracker, isImeComposingEvent } from '../shared/ime-guard.mjs'
import { Calendar } from 'fullcalendar'
import dayGridPlugin from 'fullcalendar/daygrid'
import timeGridPlugin from 'fullcalendar/timegrid'
import listPlugin from 'fullcalendar/list'
import interactionPlugin, { Draggable } from 'fullcalendar/interaction'
import breezyThemePlugin from 'fullcalendar/themes/breezy'
import zhCnLocale from 'fullcalendar/locales/zh-cn'
import {
  addDays,
  CURRENCY_SYMBOLS,
  CYCLE_LABELS,
  detectTimeConflicts,
  expandCalendarWindow,
  isValidDateStr,
  KIND_LABELS,
  minutesToTime,
  timeToMinutes,
  weekdayLabel,
} from './personal-parser.mjs'

const KIND_COLORS = {
  event: '#3b82f6',
  todo: '#10b981',
  commitment: '#d97706',
  waiting: '#8b5cf6',
  life: '#0ea5e9',
  subscription: '#ec4899',
}

const VIEW_OPTIONS = [
  { id: 'dayGridDay', timeline: 'timeGridDay', label: '日', period: '当日' },
  { id: 'dayGridWeek', timeline: 'timeGridWeek', label: '周', period: '当周' },
  { id: 'dayGridMonth', label: '月', period: '当月' },
  { id: 'listWeek', label: '列表', period: '当周' },
]

const DURATION_PRESETS = [
  { min: 30, label: '30分' },
  { min: 60, label: '1小时' },
  { min: 90, label: '1.5小时' },
  { min: 120, label: '2小时' },
  { min: 180, label: '3小时' },
]

const RECURRENCE_LABELS = {
  none: '不重复',
  daily: '每天',
  weekly: '每周',
  biweekly: '每两周',
  monthly: '每月',
  quarterly: '每季',
  yearly: '每年',
}

const DEFAULT_LAYERS = {
  events: true,
  tasks: true,
  lifeAndSubs: true,
  done: false,
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatLocalDate(dt) {
  if (!(dt instanceof Date) || Number.isNaN(dt.getTime())) return ''
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`
}

function formatLocalTime(dt) {
  if (!(dt instanceof Date) || Number.isNaN(dt.getTime())) return ''
  return `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`
}

function extractPatchFromFcRange(start, end, allDay) {
  const dueDate = formatLocalDate(start)
  if (!dueDate) return null
  if (allDay) {
    let endDate = ''
    if (end instanceof Date && !Number.isNaN(end.getTime())) {
      const inclusiveEnd = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1)
      const endStr = formatLocalDate(inclusiveEnd)
      if (endStr && endStr > dueDate) endDate = endStr
    }
    return {
      dueDate,
      endDate,
      dueTime: '',
      durationMin: null,
      allDay: true,
    }
  }
  const dueTime = formatLocalTime(start)
  let durationMin = 60
  if (end instanceof Date && !Number.isNaN(end.getTime())) {
    const diffMin = Math.round((end.getTime() - start.getTime()) / 60_000)
    if (diffMin >= 5) durationMin = Math.min(720, diffMin)
  }
  return {
    dueDate,
    endDate: '',
    dueTime,
    durationMin,
    allDay: false,
  }
}

function buildNowWithToday(todayStr) {
  const now = new Date()
  if (isValidDateStr(todayStr)) {
    return `${todayStr}T${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`
  }
  return now
}

function loadSavedLayers() {
  try {
    const raw = sessionStorage.getItem('personal.calendar.layers')
    if (!raw) return DEFAULT_LAYERS
    const parsed = JSON.parse(raw)
    return {
      events: parsed.events !== false,
      tasks: parsed.tasks !== false,
      lifeAndSubs: parsed.lifeAndSubs !== false,
      done: Boolean(parsed.done),
    }
  } catch {
    return DEFAULT_LAYERS
  }
}

function readDarkScheme() {
  return typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme')
}

function buildEventDraft(seed = {}, today = '') {
  const dueDate = seed.dueDate || today || ''
  const allDay = typeof seed.allDay === 'boolean' ? seed.allDay : !seed.dueTime
  const dueTime = allDay ? '' : seed.dueTime || '09:00'
  const durationMin = allDay ? null : Math.min(720, Math.max(5, Number(seed.durationMin) || 60))
  const startMin = dueTime ? timeToMinutes(dueTime) : null
  const endTotal = startMin !== null && durationMin ? startMin + durationMin : null
  const endTime = endTotal !== null ? minutesToTime(endTotal % 1440) : '10:00'
  return {
    id: seed.id || '',
    isRecurringPreview: Boolean(seed.isRecurringPreview),
    title: seed.title || '',
    kind: seed.kind || 'event',
    status: seed.status || 'open',
    dueDate,
    endDate: allDay ? seed.endDate || '' : '',
    dueTime,
    endTime,
    durationMin: durationMin || 60,
    allDay,
    location: seed.location || '',
    person: seed.person || '',
    priority: seed.priority || 'normal',
    recurrence: seed.recurrence || 'none',
    goalId: seed.goalId || '',
    notes: seed.notes || '',
  }
}

function EventEditorModal({
  draft,
  items,
  goals,
  busy,
  onClose,
  onSave,
  onToggleDone,
  onSnooze,
  onUnschedule,
  onDelete,
}) {
  const [form, setForm] = useState(draft)
  const [localError, setLocalError] = useState('')
  const titleRef = useRef(null)
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()
  const ime = imeRef.current
  const isEdit = Boolean(draft?.id)

  useEffect(() => {
    setForm(draft)
    setLocalError('')
  }, [draft])

  useEffect(() => {
    const prevFocus = document.activeElement
    const timer = requestAnimationFrame(() => {
      titleRef.current?.focus()
    })
    return () => {
      cancelAnimationFrame(timer)
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
        prevFocus.focus()
      }
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !isImeComposingEvent(e)) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const liveConflicts = useMemo(() => {
    if (!form || form.allDay || !form.dueDate || !form.dueTime) return []
    return detectTimeConflicts(
      {
        dueDate: form.dueDate,
        dueTime: form.dueTime,
        durationMin: Number(form.durationMin) || 60,
        allDay: false,
      },
      items,
      form.id || '',
    )
  }, [form, items])

  if (!form) return null

  const updateStartTime = (nextTime) => {
    const sMin = timeToMinutes(nextTime)
    const dur = Math.min(720, Math.max(5, Number(form.durationMin) || 60))
    const nextEnd = sMin !== null ? minutesToTime((sMin + dur) % 1440) : form.endTime
    setForm((prev) => ({ ...prev, dueTime: nextTime, endTime: nextEnd, allDay: false }))
  }

  const updateEndTime = (nextEnd) => {
    const sMin = timeToMinutes(form.dueTime)
    const eMin = timeToMinutes(nextEnd)
    if (sMin !== null && eMin !== null) {
      let diff = eMin - sMin
      if (diff <= 0) {
        const overnight = eMin + 1440 - sMin
        if (overnight >= 5 && overnight <= 720) diff = overnight
      }
      if (diff >= 5) {
        const clampedDur = Math.min(720, diff)
        const alignedEnd = minutesToTime((sMin + clampedDur) % 1440)
        setForm((prev) => ({ ...prev, endTime: alignedEnd, durationMin: clampedDur }))
        return
      }
    }
    setForm((prev) => ({ ...prev, endTime: nextEnd }))
  }

  const applyDurationPreset = (mins) => {
    const baseStart = form.dueTime || '09:00'
    const sMin = timeToMinutes(baseStart)
    const nextEnd = sMin !== null ? minutesToTime((sMin + mins) % 1440) : '10:00'
    setForm((prev) => ({
      ...prev,
      allDay: false,
      dueTime: baseStart,
      durationMin: mins,
      endTime: nextEnd,
    }))
  }

  const isOvernight = useMemo(() => {
    if (!form || form.allDay) return false
    const sMin = timeToMinutes(form.dueTime)
    const dur = Number(form.durationMin) || 0
    return sMin !== null && sMin + dur > 1440
  }, [form])

  const runFooterAction = async (fn, fallbackMsg) => {
    setLocalError('')
    try {
      await fn()
      onClose()
    } catch (err) {
      setLocalError(err?.message || fallbackMsg)
    }
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!form.title.trim()) {
      setLocalError('请填写日程标题')
      titleRef.current?.focus()
      return
    }
    if (!isValidDateStr(form.dueDate)) {
      setLocalError('请选择有效的开始日期')
      return
    }
    let resolvedDuration = null
    if (!form.allDay) {
      if (!form.dueTime) {
        setLocalError('请选择开始时间，或勾选全天')
        return
      }
      const sMin = timeToMinutes(form.dueTime)
      const eMin = timeToMinutes(form.endTime)
      if (sMin !== null && eMin !== null) {
        let diff = eMin - sMin
        if (diff <= 0) {
          const overnight = eMin + 1440 - sMin
          if (overnight >= 5 && overnight <= 720) diff = overnight
        }
        if (diff < 5 || diff > 720) {
          setLocalError('结束时间需晚于开始时间（或跨午夜不超过 12 小时）')
          return
        }
        resolvedDuration = diff
      } else {
        resolvedDuration = Math.min(720, Math.max(5, Number(form.durationMin) || 60))
      }
    } else if (form.endDate && form.endDate < form.dueDate) {
      setLocalError('结束日期不能早于开始日期')
      return
    }

    setLocalError('')
    const payload = {
      title: form.title.trim(),
      kind: form.kind,
      status: form.status === 'inbox' ? 'open' : form.status,
      dueDate: form.dueDate,
      endDate: form.allDay && form.endDate > form.dueDate ? form.endDate : '',
      dueTime: form.allDay ? '' : form.dueTime,
      durationMin: form.allDay ? null : resolvedDuration,
      allDay: Boolean(form.allDay),
      location: form.location.trim(),
      person: form.person.trim(),
      priority: form.priority,
      recurrence: form.recurrence,
      goalId: form.goalId,
      notes: form.notes,
    }
    try {
      await onSave(form.id, payload)
      onClose()
    } catch (err) {
      setLocalError(err?.message || '保存失败，请重试')
    }
  }

  return (
    <div
      className="pmw-cal-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="pmw-cal-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pmw-cal-modal-title"
      >
        <header className="pmw-cal-modal-head">
          <div>
            <h3 id="pmw-cal-modal-title">{isEdit ? '编辑日程安排' : '新建日历日程'}</h3>
            {form.isRecurringPreview && (
              <p className="pmw-cal-modal-sub">当前点击的是重复日程的后续预览，修改将应用于主日程</p>
            )}
          </div>
          <button type="button" className="pmw-cal-close-btn" aria-label="关闭日程窗口" onClick={onClose}>
            ✕
          </button>
        </header>

        <form
          className="pmw-cal-modal-form"
          onSubmit={handleSubmit}
          onCompositionStart={ime.onCompositionStart}
          onCompositionUpdate={ime.onCompositionUpdate}
          onCompositionEnd={ime.onCompositionEnd}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && ime.shouldIgnoreKeyDown(e)) {
              e.preventDefault()
            }
          }}
        >
          <div className="pmw-cal-modal-body">
            {localError && (
              <div className="pmw-cal-modal-error" role="alert">
                {localError}
              </div>
            )}

            {liveConflicts.length > 0 && (
              <div className="pmw-cal-conflict-banner" role="status">
                <strong>时间冲突提醒：</strong>
                {liveConflicts
                  .slice(0, 2)
                  .map((c) => `${c.dueTime}–${c.endTime}「${c.title}」`)
                  .join('、')}
                {liveConflicts.length > 2 ? ` 等 ${liveConflicts.length} 项` : ''}
              </div>
            )}

            <label className="pmw-cal-field pmw-cal-field-wide">
              <span>日程标题</span>
              <input
                ref={titleRef}
                required
                placeholder="如：和王老师讨论实验 / 牙医复诊 / 深度写作时间块"
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                onBlur={ime.reset}
              />
            </label>

            <div className="pmw-cal-row-inline">
              <label className="pmw-cal-check-toggle">
                <input
                  type="checkbox"
                  checked={Boolean(form.allDay)}
                  onChange={(e) => {
                    const checked = e.target.checked
                    setForm((prev) => ({
                      ...prev,
                      allDay: checked,
                      dueTime: checked ? '' : prev.dueTime || '09:00',
                      endTime: checked ? '' : prev.endTime || '10:00',
                      durationMin: checked ? null : prev.durationMin || 60,
                    }))
                  }}
                />
                <span>全天日程</span>
              </label>

              {!form.allDay && (
                <div className="pmw-cal-dur-presets" role="group" aria-label="快捷时长">
                  {DURATION_PRESETS.map((p) => (
                    <button
                      key={p.min}
                      type="button"
                      className={'pmw-cal-dur-chip' + (Number(form.durationMin) === p.min ? ' is-active' : '')}
                      onClick={() => applyDurationPreset(p.min)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="pmw-edit-grid">
              <label>
                开始日期
                <input
                  type="date"
                  required
                  value={form.dueDate}
                  onChange={(e) => {
                    const nextDate = e.target.value
                    setForm((prev) => ({
                      ...prev,
                      dueDate: nextDate,
                      endDate: prev.endDate && nextDate && prev.endDate < nextDate ? '' : prev.endDate,
                    }))
                  }}
                />
              </label>

              {form.allDay ? (
                <label>
                  结束日期（跨日可选）
                  <input
                    type="date"
                    min={form.dueDate || undefined}
                    value={form.endDate}
                    onChange={(e) => setForm({ ...form, endDate: e.target.value })}
                  />
                </label>
              ) : (
                <>
                  <label>
                    开始时间
                    <input
                      type="time"
                      value={form.dueTime}
                      onChange={(e) => updateStartTime(e.target.value)}
                    />
                  </label>
                  <label>
                    结束时间{isOvernight ? '（次日）' : ''}
                    <input
                      type="time"
                      value={form.endTime}
                      onChange={(e) => updateEndTime(e.target.value)}
                    />
                  </label>
                </>
              )}

              <label>
                类型
                <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                  <option value="event">日程</option>
                  <option value="todo">待办（时间块）</option>
                  <option value="commitment">承诺 · 我欠谁</option>
                  <option value="waiting">等待 · 谁欠我</option>
                  <option value="life">生活事务</option>
                </select>
              </label>

              <label>
                地点 / 会议链接
                <input
                  placeholder="如：502会议室 / Zoom"
                  value={form.location}
                  onChange={(e) => setForm({ ...form, location: e.target.value })}
                />
              </label>

              <label>
                重复周期
                <select value={form.recurrence} onChange={(e) => setForm({ ...form, recurrence: e.target.value })}>
                  {Object.entries(RECURRENCE_LABELS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                优先级
                <select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>
                  <option value="high">高</option>
                  <option value="normal">普通</option>
                  <option value="low">低</option>
                </select>
              </label>

              <label>
                关联人物
                <input
                  placeholder="如：王老师"
                  value={form.person}
                  onChange={(e) => setForm({ ...form, person: e.target.value })}
                />
              </label>

              <label>
                关联主线目标
                <select value={form.goalId} onChange={(e) => setForm({ ...form, goalId: e.target.value })}>
                  <option value="">不关联</option>
                  {goals.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.title}
                    </option>
                  ))}
                </select>
              </label>

              <label className="pmw-edit-wide">
                备注
                <textarea
                  rows={2}
                  placeholder="议程、准备资料或链接…"
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                />
              </label>
            </div>
          </div>

          <footer className="pmw-cal-modal-foot">
            <div className="pmw-cal-foot-left">
              <button type="submit" className="lw-primary" disabled={busy}>
                {isEdit ? '保存修改' : '加入日历'}
              </button>
              {isEdit && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => runFooterAction(() => onToggleDone(form.id), '切换完成状态失败，请重试')}
                  >
                    {form.status === 'done' ? '恢复进行中' : '标已完成'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => runFooterAction(() => onSnooze(form.id, 'tomorrow'), '顺延失败，请重试')}
                  >
                    推明天
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    title="移除日历日期与时间，退回待排期列表"
                    onClick={() => runFooterAction(() => onUnschedule(form.id), '退回待排期失败，请重试')}
                  >
                    退回待排期
                  </button>
                </>
              )}
              <button type="button" onClick={onClose}>
                取消
              </button>
            </div>
            {isEdit && (
              <button
                type="button"
                className="pmw-danger-btn"
                disabled={busy}
                onClick={() => runFooterAction(() => onDelete(form.id), '删除失败，请重试')}
              >
                删除
              </button>
            )}
          </footer>
        </form>
      </div>
    </div>
  )
}

function SubscriptionDetailModal({ sub, onClose, onJumpSubs }) {
  const primaryBtnRef = useRef(null)

  useEffect(() => {
    if (!sub) return
    const prevFocus = document.activeElement
    const raf = requestAnimationFrame(() => primaryBtnRef.current?.focus())
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !isImeComposingEvent(e)) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('keydown', onKeyDown)
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
        prevFocus.focus()
      }
    }
  }, [sub, onClose])

  if (!sub) return null
  const sym = CURRENCY_SYMBOLS[sub.currency] || `${sub.currency} `
  return (
    <div
      className="pmw-cal-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="pmw-cal-modal pmw-cal-modal-sm" role="dialog" aria-modal="true" aria-labelledby="pmw-sub-cal-title">
        <header className="pmw-cal-modal-head">
          <h3 id="pmw-sub-cal-title">订阅续费提醒 · {sub.name}</h3>
          <button type="button" className="pmw-cal-close-btn" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="pmw-cal-modal-body">
          <p className="pmw-cal-sub-detail">
            预计扣费日：<strong>{sub.date}</strong>（{weekdayLabel(sub.date)}）
          </p>
          <p className="pmw-cal-sub-detail">
            金额与周期：<strong>{sym}{sub.amount}</strong> / {CYCLE_LABELS[sub.cycle] || sub.cycle}
            {sub.category ? ` · ${sub.category}` : ''}
          </p>
          {sub.status === 'cancel_watch' && (
            <p className="pmw-cal-conflict-banner">该订阅已标记「待取消」，请确认是否需要提前退订。</p>
          )}
        </div>
        <footer className="pmw-cal-modal-foot">
          <div className="pmw-cal-foot-left">
            <button
              ref={primaryBtnRef}
              type="button"
              className="lw-primary"
              onClick={() => {
                onClose()
                onJumpSubs?.()
              }}
            >
              去「订阅与生活」管理 →
            </button>
            <button type="button" onClick={onClose}>
              关闭
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}

function DayTimeStrip({ events, date }) {
  return (
    <div className="pmw-day-strip" aria-hidden="true">
      <div className="pmw-day-strip-track">
        {events.map((event) => {
          if (event.allDay) return null
          const start = event.dueDate < date ? 0 : timeToMinutes(event.dueTime)
          const end = event.end.slice(0, 10) > date ? 1440 : timeToMinutes(event.endTime)
          return (
            <i
              key={event.id}
              style={{
                left: `${(start / 1440) * 100}%`,
                width: `${((end - start) / 1440) * 100}%`,
                backgroundColor: KIND_COLORS[event.kind],
              }}
            />
          )
        })}
      </div>
      <div className="pmw-day-strip-labels">
        {['00:00', '06:00', '12:00', '18:00', '24:00'].map((time) => <span key={time}>{time}</span>)}
      </div>
    </div>
  )
}

export function PersonalCalendar({
  mode = 'compact',
  items = [],
  subscriptions = [],
  goals = [],
  today = '',
  busy = false,
  focusRequest = null,
  onClearFocusRequest,
  onViewChange,
  onExpandFull,
  onJumpSubs,
  onScheduleEvent,
  onUpdateItem,
  onToggleDone,
  onSnooze,
  onDelete,
}) {
  const storageViewKey = mode === 'full' ? 'personal.calendar.fullView' : 'personal.calendar.todayView'
  const [viewType, setViewType] = useState(() => {
    const saved = sessionStorage.getItem(storageViewKey)
    // Earlier versions stored timeGridDay/Week for the day/week tabs.
    return VIEW_OPTIONS.find((v) => v.id === saved || v.timeline === saved)?.id
      || (mode === 'full' ? 'dayGridWeek' : 'dayGridDay')
  })
  const [showTimeline, setShowTimeline] = useState(false)
  const selectedView = VIEW_OPTIONS.find((v) => v.id === viewType)
  const activeView = (showTimeline && selectedView.timeline) || viewType
  const [layers, setLayers] = useState(loadSavedLayers)
  const [titleText, setTitleText] = useState('')
  const [visibleRange, setVisibleRange] = useState(() => {
    const date = today || formatLocalDate(new Date())
    return { from: date, to: date }
  })
  const [showTray, setShowTray] = useState(mode === 'full')
  const [trayFilter, setTrayFilter] = useState('all')
  const [modalDraft, setModalDraft] = useState(null)
  const [selectedSub, setSelectedSub] = useState(null)
  const [statusNotice, setStatusNotice] = useState('')
  const [highlightId, setHighlightId] = useState('')
  const [isDark, setIsDark] = useState(readDarkScheme)

  const wrapRef = useRef(null)
  const calHostRef = useRef(null)
  const calApiRef = useRef(null)
  const trayRef = useRef(null)
  const lastFocusSeqRef = useRef(0)
  const userToggledTrayRef = useRef(false)
  const highlightTimerRef = useRef(null)

  const triggerHighlight = useCallback((itemId, ms = 4200) => {
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
    setHighlightId(itemId || '')
    if (itemId) {
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null
        setHighlightId('')
      }, ms)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    }
  }, [])

  const itemsById = useMemo(() => new Map(items.map((it) => [it.id, it])), [items])

  const callbacksRef = useRef({})
  callbacksRef.current = {
    itemsById,
    today,
    onUpdateItem,
    setModalDraft,
    setSelectedSub,
    setTitleText,
    setVisibleRange,
    setStatusNotice,
  }

  // Store the period separately from the temporary time-grid editor.
  useEffect(() => {
    onViewChange?.(activeView)
    sessionStorage.setItem(storageViewKey, viewType)
  }, [activeView, viewType, onViewChange, storageViewKey])

  // Persist layer filters
  const toggleLayer = useCallback((key) => {
    setLayers((prev) => {
      const next = { ...prev, [key]: !prev[key] }
      try {
        sessionStorage.setItem('personal.calendar.layers', JSON.stringify(next))
      } catch {
        // ignore storage quota errors
      }
      return next
    })
  }, [])

  // Track DSH host dark/light theme attribute live
  useEffect(() => {
    const syncTheme = () => setIsDark(readDarkScheme())
    syncTheme()
    const obs = new MutationObserver(syncTheme)
    if (document.body) {
      obs.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    }
    return () => obs.disconnect()
  }, [])

  // Compute calendar window events & conflicts
  const calendarWindow = useMemo(() => {
    const includeKinds = []
    if (layers.events) includeKinds.push('event')
    if (layers.tasks) includeKinds.push('todo', 'commitment', 'waiting')
    if (layers.lifeAndSubs) includeKinds.push('life')
    if (!includeKinds.length) {
      return { events: [], subscriptionDates: [], conflicts: [], freeBusy: [] }
    }
    return expandCalendarWindow({
      items,
      subscriptions,
      from: visibleRange.from,
      to: visibleRange.to,
      includeKinds,
      includeDone: layers.done,
      includeSubscriptions: layers.lifeAndSubs,
      includeRecurringPreview: true,
    })
  }, [items, subscriptions, visibleRange, layers])

  // Convert window records into FullCalendar v7 EventInput array
  const fcEvents = useMemo(() => {
    const out = []
    for (const ev of calendarWindow.events) {
      const classes = ['pmw-fc-ev', `pmw-fc-kind-${ev.kind}`]
      if (ev.status === 'done') classes.push('pmw-fc-done')
      if (ev.isRecurringPreview) classes.push('pmw-fc-recurring-preview')
      if (ev.priority === 'high' && ev.status !== 'done') classes.push('pmw-fc-high')
      if (highlightId && ev.sourceItemId === highlightId) classes.push('pmw-fc-highlight')
      out.push({
        id: ev.id,
        title: ev.recurrence !== 'none' ? `↻ ${ev.title}` : ev.title,
        start: ev.start,
        end: ev.end,
        allDay: ev.allDay,
        editable: !ev.isRecurringPreview,
        startEditable: !ev.isRecurringPreview,
        durationEditable: !ev.isRecurringPreview,
        color: KIND_COLORS[ev.kind] || KIND_COLORS.event,
        className: classes.join(' '),
        extendedProps: {
          recordType: 'item',
          itemId: ev.sourceItemId,
          isRecurringPreview: ev.isRecurringPreview,
          kind: ev.kind,
          location: ev.location,
          status: ev.status,
          dueTime: ev.dueTime,
          endTime: ev.endTime,
        },
      })
    }
    for (const sub of calendarWindow.subscriptionDates) {
      const sym = CURRENCY_SYMBOLS[sub.currency] || `${sub.currency} `
      out.push({
        id: `pm-sub-cal-${sub.id}-${sub.date}`,
        title: `¥ 续费: ${sub.name} (${sym}${sub.amount})`,
        start: sub.date,
        end: addDays(sub.date, 1),
        allDay: true,
        editable: false,
        color: KIND_COLORS.subscription,
        className: 'pmw-fc-ev pmw-fc-sub',
        extendedProps: {
          recordType: 'subscription',
          sub,
        },
      })
    }
    return out
  }, [calendarWindow, highlightId])

  // Unscheduled tasks tray (for full mode drag-and-drop time-blocking)
  const unscheduledItems = useMemo(() => {
    const list = items.filter((it) => {
      if (it.status !== 'open' && it.status !== 'inbox') return false
      const hasTimedSlot = Boolean(it.dueDate && it.dueTime)
      if (hasTimedSlot) return false
      if (trayFilter === 'focus') return Boolean(it.focusToday)
      if (trayFilter === 'inbox') return it.status === 'inbox' || !it.dueDate
      return !it.dueDate || it.kind !== 'event'
    })
    return list.sort((a, b) => {
      if (a.focusToday !== b.focusToday) return a.focusToday ? -1 : 1
      if (!a.dueDate && b.dueDate) return -1
      if (a.dueDate && !b.dueDate) return 1
      return (b.updatedAt || '').localeCompare(a.updatedAt || '')
    })
  }, [items, trayFilter])

  // Mount FullCalendar v7 once
  useEffect(() => {
    const host = calHostRef.current
    if (!host) return

    const cal = new Calendar(host, {
      plugins: [dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, breezyThemePlugin],
      locale: zhCnLocale,
      firstDay: 1,
      headerToolbar: false,
      initialView: activeView,
      initialDate: callbacksRef.current.today || undefined,
      now: () => buildNowWithToday(callbacksRef.current.today),
      nowIndicator: true,
      disallowAmbigTitle: true,
      editable: true,
      selectable: true,
      selectMirror: true,
      droppable: true,
      dayMaxEvents: 3,
      views: {
        dayGrid: {
          dayMaxEvents: true,
          eventOrder: '-allDay,start,title',
          eventOrderStrict: true,
          nextDayThreshold: '00:00:00',
          dayHeaderInnerClass: 'pmw-overview-header',
        },
        dayGridDay: { dayHeaders: false },
        dayGridMonth: {
          fixedWeekCount: false,
          showNonCurrentDates: false,
          dayCellTopClass: 'pmw-month-date',
          dayCellTopInnerClass: 'pmw-month-date-label',
          dayCellFormat: { day: 'numeric' },
        },
      },
      moreLinkText: (n) => `+${n} 项`,
      popoverClass: 'pmw-cal-day-popover',
      eventInteractive: true,
      allDaySlot: true,
      slotDuration: '00:30:00',
      snapDuration: '00:15:00',
      slotMinTime: '00:00:00',
      slotMaxTime: '24:00:00',
      scrollTime: '08:30:00',
      scrollTimeReset: false,
      slotHeaderFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
      eventTimeFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
      dayHeaderContent(info) {
        const wdNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
        const wd = wdNames[info.date.getDay()] || info.weekdayText || ''
        if (info.inPopover) {
          return `${info.date.getMonth() + 1}月${info.date.getDate()}日 ${wd}`
        }
        if (info.view.type === 'dayGridMonth') {
          return wd
        }
        const wrap = document.createElement('span')
        wrap.className = 'pmw-fc-dayhdr' + (info.isToday ? ' is-today' : '')
        const wdEl = document.createElement('span')
        wdEl.className = 'pmw-fc-dayhdr-wd'
        wdEl.textContent = wd
        const numEl = document.createElement('span')
        numEl.className = 'pmw-fc-dayhdr-num'
        numEl.textContent = String(info.date.getDate())
        wrap.append(wdEl, numEl)
        return { domNodes: [wrap] }
      },
      eventContent(info) {
        const props = info.event.extendedProps || {}
        const view = info.view.type
        const isTimeGridTimed = view.startsWith('timeGrid') && !info.event.allDay
        if (isTimeGridTimed) {
          const box = document.createElement('div')
          box.className = 'pmw-fc-tg-card'
          if (info.timeText) {
            const tEl = document.createElement('div')
            tEl.className = 'pmw-fc-tg-time'
            tEl.textContent = info.timeText
            box.append(tEl)
          }
          const titleEl = document.createElement('div')
          titleEl.className = 'pmw-fc-tg-title'
          titleEl.textContent = info.event.title
          box.append(titleEl)
          if (props.location) {
            const locEl = document.createElement('div')
            locEl.className = 'pmw-fc-tg-loc'
            locEl.textContent = props.location
            box.append(locEl)
          }
          return { domNodes: [box] }
        }
        const row = document.createElement('div')
        row.className = 'pmw-fc-chip-card'
        const isDay = view === 'dayGridDay'
        const isWeek = view === 'dayGridWeek'
        const shortTime = info.isStart ? props.dueTime : `至 ${props.endTime}`
        if (isDay || isWeek) {
          row.classList.add(isDay ? 'pmw-entry-day' : 'pmw-entry-week')
          row.style.setProperty('--pmw-entry-color', info.color)
          const startDay = info.event.startStr.slice(0, 10)
          const endDay = info.event.endStr.slice(0, 10)
          const continues = isDay && startDay < formatLocalDate(info.view.currentStart)
          const start = (continues ? '前一日 ' : '') + props.dueTime
          const end = (endDay > startDay && !continues ? '次日 ' : '') + props.endTime
          const range = info.event.allDay ? '全天' : `${start}–${end}`
          const time = document.createElement('span')
          time.className = 'pmw-fc-chip-time'
          time.textContent = isDay || info.event.allDay ? range : shortTime
          row.title = [range, info.event.title, props.location].filter(Boolean).join(' · ')
          row.append(time)
        } else if (view === 'dayGridMonth') {
          row.title = [info.event.allDay ? '全天' : shortTime, info.event.title].join(' · ')
        }
        const titleEl = document.createElement('span')
        titleEl.className = 'pmw-fc-chip-title'
        titleEl.textContent = info.event.title
        row.append(titleEl)
        if (isDay && props.location) {
          const location = document.createElement('span')
          location.className = 'pmw-entry-location'
          location.textContent = props.location
          row.append(location)
        }
        if (view === 'dayGridMonth' && !info.isNarrow && !info.event.allDay && props.dueTime) {
          const tEl = document.createElement('span')
          tEl.className = 'pmw-fc-chip-time'
          tEl.textContent = shortTime
          row.append(tEl)
        }
        return { domNodes: [row] }
      },
      colorScheme: readDarkScheme() ? 'dark' : 'light',
      height: '100%',
      events: fcEvents,
      datesSet(info) {
        callbacksRef.current.setTitleText(info.view.title || '')
        const fromStr = formatLocalDate(info.view.currentStart)
        const end = info.view.currentEnd
        const endDate = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1)
        const toStr = formatLocalDate(endDate)
        if (fromStr && toStr) {
          callbacksRef.current.setVisibleRange((prev) =>
            prev.from === fromStr && prev.to === toStr ? prev : { from: fromStr, to: toStr },
          )
        }
      },
      dateClick(info) {
        const dueDate = formatLocalDate(info.date)
        if (!dueDate) return
        const isAllDay = Boolean(info.allDay)
        const dueTime = isAllDay ? '' : formatLocalTime(info.date)
        callbacksRef.current.setModalDraft(
          buildEventDraft(
            {
              kind: 'event',
              dueDate,
              dueTime,
              durationMin: 60,
              allDay: isAllDay,
            },
            callbacksRef.current.today,
          ),
        )
      },
      select(info) {
        const patch = extractPatchFromFcRange(info.start, info.end, info.allDay)
        cal.unselect()
        if (!patch) return
        callbacksRef.current.setModalDraft(
          buildEventDraft(
            {
              kind: 'event',
              ...patch,
            },
            callbacksRef.current.today,
          ),
        )
      },
      eventClick(info) {
        const props = info.event.extendedProps || {}
        if (props.recordType === 'subscription' && props.sub) {
          callbacksRef.current.setSelectedSub(props.sub)
          return
        }
        const item = callbacksRef.current.itemsById.get(props.itemId)
        if (!item) return
        callbacksRef.current.setModalDraft(
          buildEventDraft(
            {
              ...item,
              isRecurringPreview: Boolean(props.isRecurringPreview),
            },
            callbacksRef.current.today,
          ),
        )
      },
      async eventDrop(info) {
        const props = info.event.extendedProps || {}
        if (props.recordType !== 'item' || props.isRecurringPreview) {
          info.revert()
          return
        }
        const patch = extractPatchFromFcRange(info.event.start, info.event.end, info.event.allDay)
        if (!patch) {
          info.revert()
          return
        }
        try {
          await callbacksRef.current.onUpdateItem(props.itemId, {
            ...patch,
            status: props.status === 'inbox' ? 'open' : undefined,
          })
          const timeText = patch.allDay ? '全天' : `${patch.dueTime} (${patch.durationMin}分钟)`
          callbacksRef.current.setStatusNotice(`已改期至 ${patch.dueDate} ${timeText}`)
        } catch {
          info.revert()
        }
      },
      async eventResize(info) {
        const props = info.event.extendedProps || {}
        if (props.recordType !== 'item' || props.isRecurringPreview) {
          info.revert()
          return
        }
        const patch = extractPatchFromFcRange(info.event.start, info.event.end, info.event.allDay)
        if (!patch) {
          info.revert()
          return
        }
        try {
          await callbacksRef.current.onUpdateItem(props.itemId, patch)
          const label = patch.allDay
            ? patch.endDate
              ? `${patch.dueDate} 至 ${patch.endDate}`
              : patch.dueDate
            : `${patch.dueTime} · ${patch.durationMin}分钟`
          callbacksRef.current.setStatusNotice(`已调整时长：${label}`)
        } catch {
          info.revert()
        }
      },
      async eventReceive(info) {
        const itemId = info.draggedEl?.dataset?.pmItemId
        const patch = extractPatchFromFcRange(info.event.start, info.event.end, info.event.allDay)
        // Always remove the temporary dropped mirror; authoritative state re-renders via events prop
        info.event.remove()
        if (!itemId || !patch) return
        try {
          await callbacksRef.current.onUpdateItem(itemId, {
            ...patch,
            status: 'open',
          })
          callbacksRef.current.setStatusNotice(
            `已排入日历：${patch.dueDate} ${patch.allDay ? '全天' : patch.dueTime}`,
          )
        } catch {
          // error surfaced by runOp
        }
      },
    })

    cal.render()
    calApiRef.current = cal

    return () => {
      cal.destroy()
      calApiRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  // Sync events into FullCalendar without remounting
  useEffect(() => {
    const cal = calApiRef.current
    if (!cal) return
    cal.setOption('events', fcEvents)
  }, [fcEvents])

  // Sync colorScheme live
  useEffect(() => {
    const cal = calApiRef.current
    if (!cal) return
    cal.setOption('colorScheme', isDark ? 'dark' : 'light')
  }, [isDark])

  // Sync viewType cleanly without changing outer calendar height
  useEffect(() => {
    const cal = calApiRef.current
    if (!cal) return
    if (cal.view?.type !== activeView) {
      cal.changeView(activeView)
    }
  }, [activeView])

  // Auto-collapse unscheduled tray when container narrows (e.g. docked Agent Chat on 1024px)
  useEffect(() => {
    if (mode !== 'full' || !wrapRef.current || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width || 0
      if (!w) return
      if (w < 860 && !userToggledTrayRef.current) {
        setShowTray(false)
      } else if (w >= 960 && !userToggledTrayRef.current) {
        setShowTray(true)
      }
    })
    ro.observe(wrapRef.current)
    return () => ro.disconnect()
  }, [mode])

  // Bind FullCalendar Draggable to unscheduled tasks tray
  useEffect(() => {
    if (mode !== 'full' || !showTray || !trayRef.current) return
    const draggable = new Draggable(trayRef.current, {
      itemSelector: '.pmw-cal-drag-card',
      eventData(el) {
        return {
          title: el.dataset.pmItemTitle || '日程',
          duration: '01:00',
        }
      },
    })
    return () => draggable.destroy()
  }, [mode, showTray])

  // Handle external focus/locate requests (e.g., Agent added or updated an event)
  useEffect(() => {
    if (!focusRequest || !focusRequest.seq || focusRequest.seq === lastFocusSeqRef.current) return
    lastFocusSeqRef.current = focusRequest.seq
    const cal = calApiRef.current
    if (cal && isValidDateStr(focusRequest.date)) {
      cal.gotoDate(focusRequest.date)
      if (focusRequest.time && cal.view?.type?.startsWith('timeGrid')) {
        try {
          cal.scrollToTime(focusRequest.time + ':00')
        } catch {
          // ignore scroll out of range
        }
      }
    }
    if (focusRequest.itemId) {
      triggerHighlight(focusRequest.itemId, 4200)
    }
    onClearFocusRequest?.()
  }, [focusRequest, onClearFocusRequest, triggerHighlight])

  // Auto-dismiss transient status notice
  useEffect(() => {
    if (!statusNotice) return
    const timer = setTimeout(() => setStatusNotice(''), 3400)
    return () => clearTimeout(timer)
  }, [statusNotice])

  const openQuickCreate = () => {
    const cal = calApiRef.current
    const activeDate = cal ? formatLocalDate(cal.getDate()) : today
    setModalDraft(
      buildEventDraft(
        {
          kind: 'event',
          dueDate: isValidDateStr(activeDate) ? activeDate : today,
          dueTime: '10:00',
          durationMin: 60,
          allDay: false,
        },
        today,
      ),
    )
  }

  const handleSaveModal = async (existingId, payload) => {
    if (existingId) {
      await onUpdateItem(existingId, payload)
      setStatusNotice(`已更新「${payload.title}」`)
    } else {
      const res = await onScheduleEvent(payload)
      const createdId = res?.event?.id || ''
      if (createdId) {
        triggerHighlight(createdId, 3200)
      }
      if (calApiRef.current && payload.dueDate) {
        calApiRef.current.gotoDate(payload.dueDate)
      }
      setStatusNotice(
        `已加入日历：${payload.dueDate}${payload.allDay ? ' 全天' : ' ' + payload.dueTime}「${payload.title}」`,
      )
    }
  }

  const handleUnschedule = async (id) => {
    await onUpdateItem(id, { dueDate: '', endDate: '', dueTime: '', durationMin: null, allDay: true })
    setStatusNotice('已移出日历，退回待排期事项')
  }

  const conflictCount = calendarWindow.conflicts.length
  const emptyDay = activeView === 'dayGridDay' && !fcEvents.length

  return (
    <div
      ref={wrapRef}
      className={'pmw-cal-wrap' + (mode === 'full' ? ' is-full' : ' is-compact')}
      data-personal-calendar={mode}
    >
      <div className="pmw-cal-toolbar">
        <div className="pmw-cal-nav">
          {mode === 'full' && (
            <button
              type="button"
              className="pmw-cal-tray-toggle"
              aria-pressed={showTray}
              onClick={() => {
                userToggledTrayRef.current = true
                setShowTray((v) => !v)
              }}
              title="展开或收起待排期事项托盘（可拖入日历）"
            >
              待排期 <small>{unscheduledItems.length}</small>
            </button>
          )}
          <div className="pmw-cal-nav-group" role="group" aria-label="日历日期切换">
            <button
              type="button"
              className="pmw-mini-btn"
              onClick={() => {
                const cal = calApiRef.current
                if (cal) {
                  if (isValidDateStr(today)) cal.gotoDate(today)
                  else cal.today()
                }
              }}
            >
              今天
            </button>
            <button
              type="button"
              className="pmw-mini-btn"
              aria-label="上一周期"
              onClick={() => calApiRef.current?.prev()}
            >
              ‹
            </button>
            <button
              type="button"
              className="pmw-mini-btn"
              aria-label="下一周期"
              onClick={() => calApiRef.current?.next()}
            >
              ›
            </button>
          </div>
          <strong className="pmw-cal-title" data-calendar-title>
            {titleText || today}
          </strong>
          {mode === 'full' && conflictCount > 0 && (
            <span
              className="pmw-chip pmw-tone-warn"
              title={calendarWindow.conflicts
                .map((c) => `${c.date} ${c.first.start}「${c.first.title}」与「${c.second.title}」冲突`)
                .join('\n')}
            >
              ⚠ {conflictCount} 处时间冲突
            </span>
          )}
        </div>

        <div className="pmw-cal-controls">
          <div className="pmw-cal-view-switch" role="group" aria-label="日历视图切换">
            {VIEW_OPTIONS.map((v) => (
              <button
                key={v.id}
                type="button"
                aria-pressed={viewType === v.id}
                onClick={() => {
                  setShowTimeline(false)
                  setViewType(v.id)
                }}
              >
                {v.label}
              </button>
            ))}
          </div>

          <button type="button" className="lw-primary pmw-cal-add-btn" disabled={busy} onClick={openQuickCreate}>
            ＋ 安排日程
          </button>

          {mode === 'compact' && onExpandFull && (
            <button
              type="button"
              className="pmw-mini-btn pmw-cal-expand-btn"
              aria-label="完整日历"
              title="打开完整日程日历"
              onClick={() => {
                const current = calApiRef.current ? formatLocalDate(calApiRef.current.getDate()) : today
                onExpandFull(current)
              }}
            >
              完整 ↗
            </button>
          )}
        </div>
      </div>

      <div className="pmw-cal-subbar">
        <div className="pmw-cal-layers" role="group" aria-label="日历图层筛选">
          <label className={'pmw-cal-layer-pill' + (layers.events ? ' is-active' : '')}>
            <input
              className="pmw-sr-only"
              type="checkbox"
              checked={layers.events}
              onChange={() => toggleLayer('events')}
            />
            <i className="pmw-cal-dot" style={{ background: KIND_COLORS.event }} />
            <span>日程</span>
          </label>
          <label className={'pmw-cal-layer-pill' + (layers.tasks ? ' is-active' : '')}>
            <input
              className="pmw-sr-only"
              type="checkbox"
              checked={layers.tasks}
              onChange={() => toggleLayer('tasks')}
            />
            <i className="pmw-cal-dot" style={{ background: KIND_COLORS.todo }} />
            <span>待办与承诺</span>
          </label>
          <label className={'pmw-cal-layer-pill' + (layers.lifeAndSubs ? ' is-active' : '')}>
            <input
              className="pmw-sr-only"
              type="checkbox"
              checked={layers.lifeAndSubs}
              onChange={() => toggleLayer('lifeAndSubs')}
            />
            <i className="pmw-cal-dot" style={{ background: KIND_COLORS.subscription }} />
            <span>生活与订阅</span>
          </label>
          <label className={'pmw-cal-layer-pill' + (layers.done ? ' is-active' : '')}>
            <input
              className="pmw-sr-only"
              type="checkbox"
              checked={layers.done}
              onChange={() => toggleLayer('done')}
            />
            <span>含已完成</span>
          </label>
        </div>

        <div className="pmw-cal-sub-right">
          {mode === 'compact' && conflictCount > 0 && (
            <span
              className="pmw-chip pmw-tone-warn pmw-cal-conflict-pill"
              title={calendarWindow.conflicts
                .map((c) => `${c.date} ${c.first.start}「${c.first.title}」与「${c.second.title}」冲突`)
                .join('\n')}
            >
              ⚠ {conflictCount} 处时间冲突
            </span>
          )}
          {(statusNotice || !emptyDay) && (
            <span className="pmw-cal-hint" role="status">
              {statusNotice || `${selectedView.period} ${fcEvents.length} 项安排`}
            </span>
          )}
          {selectedView.timeline && (
            <button
              type="button"
              className="pmw-mini-btn pmw-cal-timeline-toggle"
              onClick={() => setShowTimeline((shown) => !shown)}
              title={showTimeline ? '查看整个时段的安排' : '按时间格拖选、移动或调整日程时长'}
            >
              {showTimeline ? '返回概览' : '时间轴'}
            </button>
          )}
        </div>
      </div>

      <div className="pmw-cal-stage">
        {mode === 'full' && showTray && (
          <aside className="pmw-cal-tray" aria-label="待排期事项托盘">
            <div className="pmw-cal-tray-head">
              <strong>待排期事项</strong>
              <div className="pmw-cal-tray-tabs" role="group" aria-label="待排期筛选">
                <button
                  type="button"
                  aria-pressed={trayFilter === 'all'}
                  onClick={() => setTrayFilter('all')}
                >
                  全部
                </button>
                <button
                  type="button"
                  aria-pressed={trayFilter === 'focus'}
                  onClick={() => setTrayFilter('focus')}
                >
                  聚焦
                </button>
                <button
                  type="button"
                  aria-pressed={trayFilter === 'inbox'}
                  onClick={() => setTrayFilter('inbox')}
                >
                  未定日
                </button>
              </div>
            </div>
            <p className="pmw-cal-tray-tip">
              点「排期」选择时间{activeView.startsWith('timeGrid') && '，或拖动事项到时间格'}
              {activeView.startsWith('dayGrid') && '，或拖到日期安排全天事项'}
            </p>
            <div className="pmw-cal-unscheduled-list" ref={trayRef}>
              {unscheduledItems.length ? (
                unscheduledItems.slice(0, 40).map((it) => (
                  <div
                    key={it.id}
                    className="pmw-cal-drag-card"
                    data-pm-item-id={it.id}
                    data-pm-item-title={it.title}
                  >
                    <div className="pmw-cal-drag-main">
                      <span className="pmw-cal-drag-title">
                        {it.focusToday && <span className="pmw-cal-star">★</span>}
                        {it.title}
                      </span>
                      <span className="pmw-cal-drag-meta">
                        <span className={'pmw-chip pmw-chip-' + it.kind}>{KIND_LABELS[it.kind]}</span>
                        {it.dueDate && <span className="pmw-chip">{it.dueDate.slice(5)}</span>}
                        {it.person && <span className="pmw-chip">@{it.person}</span>}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="pmw-mini-btn"
                      onClick={() =>
                        setModalDraft(
                          buildEventDraft(
                            {
                              ...it,
                              dueDate: it.dueDate || today,
                              dueTime: it.dueTime || '10:00',
                              durationMin: it.durationMin || 60,
                              allDay: false,
                            },
                            today,
                          ),
                        )
                      }
                    >
                      排期
                    </button>
                  </div>
                ))
              ) : (
                <p className="pmw-empty">暂无待排期事项。所有待办都已安排好时段，或在「个人管家」对话中直接录入。</p>
              )}
            </div>
          </aside>
        )}

        <div className="pmw-cal-surface">
          {activeView === 'dayGridDay' && visibleRange.from === visibleRange.to && (
            <DayTimeStrip events={calendarWindow.events} date={visibleRange.from} />
          )}
          <div className="pmw-cal-canvas">
            <div className="pmw-fc-host" ref={calHostRef} />
            {emptyDay && (
              <p className="pmw-day-empty" role="status">
                {layers.events && layers.tasks && layers.lifeAndSubs ? '当天暂无安排' : '当前筛选下暂无安排'}
              </p>
            )}
          </div>
        </div>
      </div>

      {modalDraft && (
        <EventEditorModal
          draft={modalDraft}
          items={items}
          goals={goals}
          busy={busy}
          onClose={() => setModalDraft(null)}
          onSave={handleSaveModal}
          onToggleDone={onToggleDone}
          onSnooze={onSnooze}
          onUnschedule={handleUnschedule}
          onDelete={onDelete}
        />
      )}

      {selectedSub && (
        <SubscriptionDetailModal
          sub={selectedSub}
          onClose={() => setSelectedSub(null)}
          onJumpSubs={onJumpSubs}
        />
      )}
    </div>
  )
}
