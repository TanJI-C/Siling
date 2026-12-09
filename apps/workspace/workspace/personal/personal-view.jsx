import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { subscribeWorkspaceUpdates, uawRpc } from '../agents/uaw-api.mjs'
import { AgentConversation, PrimaryConversation, useAgentPage } from '../shell/agent-workspace.jsx'
import { createImeCompositionTracker } from '../shell/ime-guard.mjs'
import { PromptInspectBanner, PromptPin, usePromptInspector } from '../library/prompt-inspector.jsx'
import { SearchField, WorkspaceFrame, WorkspaceToolbarActions, WorkspaceSwitcher } from '../shell/workbench.jsx'
import {
  computeEventSpan,
  CURRENCY_SYMBOLS,
  CYCLE_LABELS,
  diffDays,
  KIND_LABELS,
  weekdayLabel,
} from './personal-parser.mjs'
import { PersonalCalendar } from './personal-calendar.jsx'

export async function personalApi(session, op, payload = {}, signal) {
  const res = await fetch('api/siling.personal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...payload }),
    signal,
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || '个人管理服务暂不可用')
  return data
}

const TABS = [
  { id: 'today', label: '今日' },
  { id: 'calendar', label: '日程日历' },
  { id: 'tasks', label: '事项与承诺' },
  { id: 'subs', label: '订阅与生活' },
  { id: 'goals', label: '目标与防偏航' },
]

const TASK_FILTERS = [
  { id: 'inbox', label: '收件箱' },
  { id: 'open', label: '全部进行中' },
  { id: 'todo', label: '待办' },
  { id: 'event', label: '日程' },
  { id: 'commitment', label: '承诺 · 我欠谁' },
  { id: 'waiting', label: '等待 · 谁欠我' },
  { id: 'life', label: '生活事务' },
  { id: 'done', label: '已完成' },
]

const ENERGY_OPTIONS = [
  { id: 'high', label: '充沛', dot: 'high' },
  { id: 'medium', label: '正常', dot: 'medium' },
  { id: 'low', label: '偏低', dot: 'low' },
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

const GOAL_AREA_OPTIONS = ['科研', '工作', '生活', '健康', '财务', '个人成长']
const GOAL_HORIZON_LABELS = {
  weekly: '本周',
  monthly: '本月',
  quarterly: '本季',
  ongoing: '长期',
}

const PROPOSAL_SOURCE_LABELS = {
  triage: '收件箱整理',
  morning_plan: '晨间规划',
  evening_review: '晚间收尾',
  bill_import: '账单拆解',
  drift_check: '防偏航体检',
  calendar_plan: '日程排期',
  chat: 'AI 提案',
}

const PROPOSAL_OP_LABELS = {
  add_item: '新增',
  update_item: '更新',
  reschedule_item: '改期',
  complete_item: '完成',
  snooze_item: '顺延',
  delete_item: '删除',
  add_subscription: '新增订阅',
  update_subscription: '更新订阅',
  add_goal: '新增目标',
  log_checkin: '记录精力',
}

const AI_RITUALS = [
  {
    id: 'schedule',
    label: '✦ 安排日程',
    prompt:
      '帮我查看日历空闲时间并安排日程：\n',
  },
  {
    id: 'capture',
    label: '✦ 随手记/拆解',
    prompt:
      '帮我随手记并拆解以下内容：\n',
  },
  {
    id: 'morning',
    label: '✦ 晨间规划',
    prompt:
      '帮我做今天的晨间规划（提案 source: morning_plan）。',
  },
  {
    id: 'evening',
    label: '✦ 晚间收尾',
    prompt:
      '帮我做一分钟晚间收尾，核对进展、精力和顺延意向（source: evening_review）。',
  },
  {
    id: 'triage',
    label: '✦ 整理收件箱',
    prompt:
      '整理收件箱（source: triage）。',
  },
  {
    id: 'bills',
    label: '✦ 贴账单录入',
    prompt:
      '核对已有订阅并录入以下账单（source: bill_import）：\n',
  },
  {
    id: 'sub_audit',
    label: '✦ 订阅体检',
    prompt:
      '检查订阅是否有可精简、降级或待取消的服务。',
  },
  {
    id: 'drift',
    label: '✦ 防偏航体检',
    prompt:
      '帮我做目标防偏航体检（source: drift_check）。',
  },
]

function formatMoney(amount, currency = 'CNY') {
  const sym = CURRENCY_SYMBOLS[currency] || `${currency} `
  const n = Number(amount) || 0
  return `${sym}${n % 1 === 0 ? n.toFixed(0) : n.toFixed(2)}`
}

function formatDateBadge(dateStr, today) {
  if (!dateStr) return null
  const delta = diffDays(today, dateStr)
  if (delta === null) return { text: dateStr, tone: 'neutral' }
  if (delta < 0) return { text: `逾期 ${Math.abs(delta)} 天`, tone: 'danger' }
  if (delta === 0) return { text: '今天', tone: 'accent' }
  if (delta === 1) return { text: '明天', tone: 'warn' }
  if (delta <= 7) return { text: `${delta} 天后 · ${weekdayLabel(dateStr)}`, tone: 'neutral' }
  return { text: dateStr.slice(5), tone: 'neutral' }
}

function fillAgentComposer(text) {
  const pane = document.querySelector('[data-personal-workspace] .lw-conversation-pane[data-conversation-kind="main"]')
  if (!pane) return false
  const input =
    pane.querySelector('[data-composer-input]') ||
    pane.querySelector('textarea') ||
    pane.querySelector('[contenteditable="true"]')
  if (!input) return false
  input.focus()
  if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (setter) setter.call(input, text)
    else input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
  if (input.isContentEditable) {
    input.textContent = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
  return false
}

function formatProposalScheduleBadge(act) {
  const p = act?.payload
  if (!p || typeof p !== 'object') return ''
  const date = p.dueDate || p.date || (typeof p.start === 'string' ? p.start.slice(0, 10) : '')
  const time =
    p.allDay === true
      ? '全天'
      : p.dueTime ||
        p.startTime ||
        (typeof p.start === 'string' && p.start.length >= 16 ? p.start.slice(11, 16) : '')
  const endTime =
    p.endTime || (typeof p.end === 'string' && p.end.length >= 16 ? p.end.slice(11, 16) : '')
  const loc = p.location ? ` · ${p.location}` : ''
  if (!date && !time) return ''
  const timePart = time ? (endTime ? ` ${time}–${endTime}` : ` ${time}`) : ''
  const durPart = !endTime && p.durationMin && time && time !== '全天' ? ` (${p.durationMin}分)` : ''
  return `${date}${timePart}${durPart}${loc}`.trim()
}

function ProposalBanner({ proposals, onApply, onDismiss, busy }) {
  const [selectedMap, setSelectedMap] = useState({})
  const pending = proposals.filter((p) => p.status === 'pending')

  useEffect(() => {
    setSelectedMap((prev) => {
      const next = { ...prev }
      for (const p of pending) {
        if (!next[p.id]) {
          next[p.id] = new Set(
            p.actions
              .filter((a) => !a.duplicateHint && a.op !== 'delete_item')
              .map((a) => a.id),
          )
        }
      }
      return next
    })
  }, [proposals])

  if (!pending.length) return null

  return (
    <section className="pmw-proposals" aria-label="AI 待确认提案">
      {pending.map((prop) => {
        const checked = selectedMap[prop.id] || new Set()
        const toggle = (actId) => {
          setSelectedMap((prev) => {
            const copy = new Set(prev[prop.id] || [])
            if (copy.has(actId)) copy.delete(actId)
            else copy.add(actId)
            return { ...prev, [prop.id]: copy }
          })
        }
        return (
          <div className="pmw-proposal-card" key={prop.id}>
            <div className="pmw-proposal-head">
              <div>
                <span className="pmw-badge pmw-badge-accent">
                  {PROPOSAL_SOURCE_LABELS[prop.source] || 'AI 提案'}
                </span>
                <strong>{prop.title}</strong>
                {prop.summary && <p className="pmw-proposal-summary">{prop.summary}</p>}
              </div>
              <div className="pmw-proposal-actions">
                <button
                  type="button"
                  className="lw-primary"
                  disabled={busy || checked.size === 0}
                  onClick={() => onApply(prop.id, [...checked])}
                >
                  采纳已选 ({checked.size})
                </button>
                <button type="button" disabled={busy} onClick={() => onDismiss(prop.id)}>
                  忽略
                </button>
              </div>
            </div>
            <ul className="pmw-proposal-list">
              {prop.actions.map((act) => {
                const sched = formatProposalScheduleBadge(act)
                return (
                  <li key={act.id} className={act.duplicateHint ? 'is-dup' : ''}>
                    <label>
                      <input
                        type="checkbox"
                        checked={checked.has(act.id)}
                        onChange={() => toggle(act.id)}
                      />
                      <span className={'pmw-op-tag' + (act.op === 'delete_item' ? ' is-danger' : '')}>
                        {PROPOSAL_OP_LABELS[act.op] || act.op}
                      </span>
                      <span className="pmw-act-label">{act.label}</span>
                    </label>
                    {sched && <span className="pmw-chip pmw-chip-event">{sched}</span>}
                    {act.conflictHint && (
                      <span className="pmw-dup-hint">⚠ 时间冲突：{act.conflictHint}</span>
                    )}
                    {act.op === 'delete_item' && (
                      <span className="pmw-dup-hint">删除操作默认不勾选，请确认后手动勾选</span>
                    )}
                    {act.duplicateHint && (
                      <span className="pmw-dup-hint">疑似与「{act.duplicateHint}」重复（已默认取消勾选）</span>
                    )}
                    {act.reason && <span className="pmw-act-reason">{act.reason}</span>}
                  </li>
                )
              })}
            </ul>
          </div>
        )
      })}
    </section>
  )
}

function ItemRow({ item, today, goalsById, goals, onToggleDone, onUpdate, onSnooze, onDelete, busy }) {
  const [expanded, setExpanded] = useState(false)
  const [draft, setDraft] = useState(null)

  const openEdit = () => {
    if (expanded) {
      setExpanded(false)
      setDraft(null)
    } else {
      setDraft({
        title: item.title,
        kind: item.kind,
        status: item.status,
        priority: item.priority,
        dueDate: item.dueDate || '',
        endDate: item.endDate || '',
        dueTime: item.dueTime || '',
        durationMin: item.durationMin || '',
        location: item.location || '',
        person: item.person || '',
        recurrence: item.recurrence || 'none',
        goalId: item.goalId || '',
        notes: item.notes || '',
      })
      setExpanded(true)
    }
  }

  const badge = formatDateBadge(item.dueDate, today)
  const span = computeEventSpan(item)
  const goal = item.goalId ? goalsById.get(item.goalId) : null
  const isDone = item.status === 'done'

  return (
    <div className={'pmw-item' + (isDone ? ' is-done' : '') + (item.focusToday ? ' is-focus' : '')}>
      <div className="pmw-item-row">
        <input
          type="checkbox"
          className="pmw-check"
          aria-label={'完成 ' + item.title}
          checked={isDone}
          disabled={busy}
          onChange={() => onToggleDone(item.id)}
        />
        <button type="button" className="pmw-item-main" onClick={openEdit}>
          <span className="pmw-item-title">
            {item.priority === 'high' && !isDone && <i className="pmw-prio-dot" title="高优先级" />}
            {item.title}
          </span>
          <span className="pmw-item-meta">
            {item.kind !== 'todo' && (
              <span className={'pmw-chip pmw-chip-' + item.kind}>{KIND_LABELS[item.kind]}</span>
            )}
            {item.dueTime && (
              <span className="pmw-chip">
                {span?.endTime ? `${item.dueTime}–${span.endTime}` : item.dueTime}
              </span>
            )}
            {badge && <span className={'pmw-chip pmw-tone-' + badge.tone}>{badge.text}</span>}
            {item.endDate && item.endDate > item.dueDate && (
              <span className="pmw-chip">至 {item.endDate.slice(5)}</span>
            )}
            {item.location && <span className="pmw-chip">地点:{item.location}</span>}
            {item.person && (
              <span className="pmw-chip">{item.kind === 'waiting' ? `等 ${item.person}` : `@${item.person}`}</span>
            )}
            {item.recurrence && item.recurrence !== 'none' && (
              <span className="pmw-chip">↻ {RECURRENCE_LABELS[item.recurrence] || item.recurrence}</span>
            )}
            {goal && <span className="pmw-chip pmw-chip-goal">{goal.title}</span>}
          </span>
        </button>
        {!isDone && (
          <div className="pmw-row-actions">
            <button
              type="button"
              className={'pmw-icon-btn' + (item.focusToday ? ' is-active' : '')}
              title={item.focusToday ? '取消今日聚焦' : '设为今日聚焦'}
              aria-label={item.focusToday ? '取消今日聚焦' : '设为今日聚焦'}
              disabled={busy}
              onClick={() => onUpdate(item.id, { focusToday: !item.focusToday, status: 'open' })}
            >
              ★
            </button>
            <button
              type="button"
              className="pmw-mini-btn"
              title="顺延到明天"
              disabled={busy}
              onClick={() => onSnooze(item.id, 'tomorrow')}
            >
              推明天
            </button>
          </div>
        )}
      </div>

      {expanded && draft && (
        <div className="pmw-inline-editor">
          <div className="pmw-edit-grid">
            <label className="pmw-edit-wide">
              标题
              <input
                value={draft.title}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              />
            </label>
            <label>
              类型
              <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
                <option value="todo">待办</option>
                <option value="event">日程</option>
                <option value="commitment">承诺 · 我欠谁</option>
                <option value="waiting">等待 · 谁欠我</option>
                <option value="life">生活事务</option>
              </select>
            </label>
            <label>
              日期
              <input
                type="date"
                value={draft.dueDate}
                onChange={(e) => setDraft({ ...draft, dueDate: e.target.value })}
              />
            </label>
            <label>
              时间
              <input
                type="time"
                value={draft.dueTime}
                onChange={(e) => setDraft({ ...draft, dueTime: e.target.value })}
              />
            </label>
            <label>
              时长（分钟）
              <input
                type="number"
                min="5"
                max="720"
                step="15"
                placeholder="60"
                value={draft.durationMin}
                onChange={(e) => setDraft({ ...draft, durationMin: e.target.value })}
              />
            </label>
            <label>
              地点
              <input
                placeholder="如：502会议室 / Zoom"
                value={draft.location}
                onChange={(e) => setDraft({ ...draft, location: e.target.value })}
              />
            </label>
            <label>
              对象 / 人物
              <input
                placeholder="如：王老师"
                value={draft.person}
                onChange={(e) => setDraft({ ...draft, person: e.target.value })}
              />
            </label>
            <label>
              优先级
              <select value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value })}>
                <option value="high">高</option>
                <option value="normal">普通</option>
                <option value="low">低</option>
              </select>
            </label>
            <label>
              重复周期
              <select value={draft.recurrence} onChange={(e) => setDraft({ ...draft, recurrence: e.target.value })}>
                {Object.entries(RECURRENCE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label>
              关联主线目标
              <select value={draft.goalId} onChange={(e) => setDraft({ ...draft, goalId: e.target.value })}>
                <option value="">不关联（杂事/独立事项）</option>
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
                placeholder="补充上下文、链接或完成标准…"
                value={draft.notes}
                onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
              />
            </label>
          </div>
          <div className="pmw-edit-foot">
            <button
              type="button"
              className="lw-primary"
              disabled={busy || !draft.title.trim()}
              onClick={async () => {
                await onUpdate(item.id, draft)
                setExpanded(false)
              }}
            >
              保存修改
            </button>
            <button type="button" onClick={() => setExpanded(false)}>
              收起
            </button>
            <button
              type="button"
              className="pmw-danger-btn"
              disabled={busy}
              onClick={() => onDelete(item.id)}
            >
              删除
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function SubscriptionRow({ sub, today, onAdvance, onUpdate, onDelete, busy }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(null)
  const delta = sub.nextBillingDate ? diffDays(today, sub.nextBillingDate) : null
  const countdown =
    delta === null
      ? '未设日期'
      : delta < 0
        ? `已过期 ${Math.abs(delta)} 天`
        : delta === 0
          ? '今日扣费'
          : `${delta} 天后`
  const tone = delta !== null && delta <= 0 ? 'danger' : delta !== null && delta <= 7 ? 'warn' : 'neutral'

  return (
    <div className={'pmw-sub-row' + (sub.status === 'cancel_watch' ? ' is-watch' : '') + (sub.status === 'canceled' ? ' is-canceled' : '')}>
      <div className="pmw-sub-line">
        <div className="pmw-sub-info" onClick={() => {
          if (editing) {
            setEditing(false)
            setDraft(null)
          } else {
            setDraft({ ...sub })
            setEditing(true)
          }
        }}>
          <div className="pmw-sub-title-line">
            <strong>{sub.name}</strong>
            <span className="pmw-chip">{sub.category}</span>
            {sub.status === 'cancel_watch' && <span className="pmw-chip pmw-tone-danger">待取消</span>}
            {sub.status === 'paused' && <span className="pmw-chip">已暂停</span>}
            {sub.account && <span className="pmw-chip">{sub.account}</span>}
          </div>
          <div className="pmw-sub-meta">
            <span>下次：{sub.nextBillingDate || '未设'}</span>
            {sub.lastPaidDate && <span>上次扣款：{sub.lastPaidDate}</span>}
            {sub.notes && <span>{sub.notes}</span>}
          </div>
        </div>
        <div className="pmw-sub-right">
          <div className="pmw-sub-price">
            <strong>{formatMoney(sub.amount, sub.currency)}</strong>
            <small>/{CYCLE_LABELS[sub.cycle] || sub.cycle}</small>
          </div>
          {sub.status !== 'canceled' && (
            <span className={'pmw-chip pmw-tone-' + tone}>{countdown}</span>
          )}
          <div className="pmw-row-actions">
            {sub.status !== 'canceled' && (
              <button
                type="button"
                className="pmw-mini-btn"
                title="标记本次已扣款，自动推算下个扣费日"
                disabled={busy}
                onClick={() => onAdvance(sub.id)}
              >
                已扣款→下期
              </button>
            )}
            <button
              type="button"
              className="pmw-mini-btn"
              disabled={busy}
              onClick={() =>
                onUpdate(sub.id, {
                  status: sub.status === 'cancel_watch' ? 'active' : 'cancel_watch',
                })
              }
            >
              {sub.status === 'cancel_watch' ? '恢复续费' : '标待取消'}
            </button>
          </div>
        </div>
      </div>

      {editing && draft && (
        <div className="pmw-inline-editor">
          <div className="pmw-edit-grid">
            <label>
              服务名称
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label>
              金额
              <input
                type="number"
                step="0.01"
                value={draft.amount}
                onChange={(e) => setDraft({ ...draft, amount: Number(e.target.value) })}
              />
            </label>
            <label>
              币种
              <select value={draft.currency} onChange={(e) => setDraft({ ...draft, currency: e.target.value })}>
                {['CNY', 'USD', 'EUR', 'HKD', 'JPY', 'GBP'].map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label>
              周期
              <select value={draft.cycle} onChange={(e) => setDraft({ ...draft, cycle: e.target.value })}>
                {Object.entries(CYCLE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label>
              下次续费日
              <input
                type="date"
                value={draft.nextBillingDate || ''}
                onChange={(e) => setDraft({ ...draft, nextBillingDate: e.target.value })}
              />
            </label>
            <label>
              分类
              <input value={draft.category || ''} onChange={(e) => setDraft({ ...draft, category: e.target.value })} />
            </label>
            <label>
              账户 / 付款方式
              <input
                placeholder="如：招行卡 / 个人邮箱"
                value={draft.account || ''}
                onChange={(e) => setDraft({ ...draft, account: e.target.value })}
              />
            </label>
            <label>
              状态
              <select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value })}>
                <option value="active">启用</option>
                <option value="cancel_watch">待取消</option>
                <option value="paused">已暂停</option>
                <option value="canceled">已取消</option>
              </select>
            </label>
            <label className="pmw-edit-wide">
              备注
              <input value={draft.notes || ''} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} />
            </label>
          </div>
          <div className="pmw-edit-foot">
            <button
              type="button"
              className="lw-primary"
              disabled={busy || !draft.name.trim()}
              onClick={async () => {
                await onUpdate(sub.id, draft)
                setEditing(false)
              }}
            >
              保存
            </button>
            <button type="button" onClick={() => setEditing(false)}>
              收起
            </button>
            <button
              type="button"
              className="pmw-danger-btn"
              disabled={busy}
              onClick={() => onDelete(sub.id)}
            >
              删除
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export function PersonalDesk({ binding, ctx, ordinary, onLibrary, onAgents, onMail, SessionProvider, renderSlot }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState(() => sessionStorage.getItem('personal.tab') || 'today')
  const [checkinNote, setCheckinNote] = useState('')
  const [taskFilter, setTaskFilter] = useState('open')
  const [taskGoalFilter, setTaskGoalFilter] = useState('')
  const [taskSearch, setTaskSearch] = useState('')
  const [showTaskAdd, setShowTaskAdd] = useState(false)
  const [taskDraft, setTaskDraft] = useState({
    title: '',
    kind: 'todo',
    dueDate: '',
    dueTime: '',
    durationMin: '',
    location: '',
    person: '',
    priority: 'normal',
    recurrence: 'none',
    goalId: '',
  })
  const [calendarFocus, setCalendarFocus] = useState(null)
  const [agentCalendarNotice, setAgentCalendarNotice] = useState(null)
  const [showSubAdd, setShowSubAdd] = useState(false)
  const [showFxEdit, setShowFxEdit] = useState(false)
  const [subDraft, setSubDraft] = useState({
    name: '',
    amount: '',
    currency: 'CNY',
    cycle: 'monthly',
    nextBillingDate: '',
    category: 'AI 与算力',
    account: '',
  })
  const [showGoalAdd, setShowGoalAdd] = useState(false)
  const [goalDraft, setGoalDraft] = useState({
    title: '',
    area: '科研',
    horizon: 'monthly',
    targetNote: '',
    keywordsText: '',
  })

  const revisionRef = useRef(null)
  const aliveRef = useRef(true)
  const knownItemSigRef = useRef(null)
  const focusSeqRef = useRef(0)
  const inFlightOpsRef = useRef(0)
  const checkinImeRef = useRef(null)
  if (!checkinImeRef.current) checkinImeRef.current = createImeCompositionTracker()
  const checkinIme = checkinImeRef.current
  const clearCalendarFocus = useCallback(() => setCalendarFocus(null), [])

  const focusCalendarItem = useCallback((itemOrDate, { openFullTab = false } = {}) => {
    const date = typeof itemOrDate === 'string' ? itemOrDate : itemOrDate?.dueDate || ''
    const time = typeof itemOrDate === 'string' ? '' : itemOrDate?.dueTime || ''
    const itemId = typeof itemOrDate === 'string' ? '' : itemOrDate?.id || ''
    focusSeqRef.current += 1
    setCalendarFocus({ seq: focusSeqRef.current, date, time, itemId })
    if (openFullTab) {
      setTab('calendar')
      sessionStorage.setItem('personal.tab', 'calendar')
    }
  }, [])

  const recordKnownItems = useCallback((items = []) => {
    const map = new Map()
    for (const it of items) {
      map.set(it.id, `${it.dueDate || ''}|${it.dueTime || ''}|${it.durationMin || ''}|${it.endDate || ''}`)
    }
    knownItemSigRef.current = map
  }, [])

  const [activeChatOverride, setActiveChatOverrideState] = useState(
    () => sessionStorage.getItem('personal.activeChat') || '',
  )
  const setActiveChatOverride = useCallback((next) => {
    setActiveChatOverrideState(next)
    if (next) sessionStorage.setItem('personal.activeChat', next)
    else sessionStorage.removeItem('personal.activeChat')
  }, [])
  const effectiveChatId = activeChatOverride || data?.chatSessionId || ''

  const agent = useAgentPage(data?.root || '', '个人管家')
  const inspector = usePromptInspector()

  useEffect(() => {
    return inspector.registerHandlers({
      onOpenPrompt(promptId) {
        sessionStorage.setItem('siling.pendingSection', 'prompts')
        if (promptId) sessionStorage.setItem('siling.pendingPrompt', promptId)
        onLibrary?.()
      },
      onLocateSlot() {
        return ''
      },
    })
  }, [inspector, onLibrary])

  const switchTab = (next) => {
    setTab(next)
    sessionStorage.setItem('personal.tab', next)
  }

  const pull = useCallback(
    async (force = false, signal) => {
      const res = await personalApi(
        binding,
        'view',
        force ? { force: true } : { revision: revisionRef.current ?? undefined },
        signal,
      )
      if (!aliveRef.current || res.unchanged) return
      if (!force && revisionRef.current != null && Number.isSafeInteger(res.revision) && res.revision <= revisionRef.current) {
        return
      }
      const prevMap = knownItemSigRef.current
      if (prevMap && inFlightOpsRef.current === 0 && Array.isArray(res.items)) {
        const changed = res.items.find((it) => {
          if (!it.dueDate || it.status === 'archived') return false
          const sig = `${it.dueDate || ''}|${it.dueTime || ''}|${it.durationMin || ''}|${it.endDate || ''}`
          const prevSig = prevMap.get(it.id)
          if (prevSig === undefined) return it.kind === 'event' || Boolean(it.dueTime)
          return prevSig !== sig
        })
        if (changed) {
          const span = computeEventSpan(changed)
          setAgentCalendarNotice({
            id: changed.id,
            title: changed.title,
            dueDate: changed.dueDate,
            dueTime: changed.dueTime || '',
            endTime: span?.endTime || '',
            location: changed.location || '',
          })
        }
      }
      if (Array.isArray(res.items)) recordKnownItems(res.items)
      revisionRef.current = res.revision
      setData(res)
      setCheckinNote((prev) => (prev ? prev : res.todayView?.todayCheckin?.note || ''))
    },
    [binding, recordKnownItems],
  )

  useEffect(() => {
    aliveRef.current = true
    const ac = new AbortController()
    pull(true, ac.signal).catch((e) => {
      if (!ac.signal.aborted) setError(e.message)
    })
    const timer = setInterval(() => {
      pull(false).catch(() => {})
    }, 2600)
    const onSettingsChanged = () => {
      pull(true).catch(() => {})
    }
    const unsubWs = subscribeWorkspaceUpdates({ workspace: 'personal' }, () => {
      pull(true).catch(() => {})
    })
    window.addEventListener('siling:personal-settings-changed', onSettingsChanged)
    return () => {
      aliveRef.current = false
      ac.abort()
      clearInterval(timer)
      unsubWs()
      window.removeEventListener('siling:personal-settings-changed', onSettingsChanged)
    }
  }, [pull])

  const applySnapshot = useCallback(
    (res) => {
      const snap = res?.snapshot || res
      if (snap && snap.items) {
        recordKnownItems(snap.items)
        revisionRef.current = snap.revision
        setData(snap)
      }
    },
    [recordKnownItems],
  )

  const runOp = useCallback(
    async (op, payload = {}) => {
      inFlightOpsRef.current += 1
      setBusy(true)
      setError('')
      try {
        const res = await personalApi(binding, op, payload)
        applySnapshot(res)
        if (op === 'applyProposal' || op === 'scheduleEvent' || op === 'updateItem' || op === 'deleteItem') {
          setAgentCalendarNotice(null)
        }
        return res
      } catch (e) {
        setError(e.message)
        throw e
      } finally {
        inFlightOpsRef.current = Math.max(0, inFlightOpsRef.current - 1)
        if (aliveRef.current) setBusy(false)
      }
    },
    [binding, applySnapshot],
  )

  const [historySessionOverride, setHistorySessionOverride] = useState(null)

  const createPersonalChatSession = useCallback(async () => {
    setActiveChatOverride('')
    setHistorySessionOverride(null)
    const res = await runOp('newChat')
    const nextId = res?.chatSessionId || res?.snapshot?.chatSessionId
    if (nextId) {
      const created = await uawRpc('sessions.create', {
        providerId: 'dsh',
        targetId: 'local',
        sessionId: nextId,
        cwd: res?.snapshot?.root || data?.root || '',
        workspaceOrigin: { workspace: 'personal', module: 'personal', label: '个人管家' },
      })
      return created
    }
    return null
  }, [runOp, data?.root, setActiveChatOverride])

  useEffect(() => {
    agent.registerPrimary?.(
      {
        sessionId: effectiveChatId,
        kind: 'personal',
        scopeLabel: '仅个人管家对话',
        newLabel: '新建个人管家对话',
      },
      {
        onNewSession: ({ providerId } = {}) => {
          if (!providerId || providerId === 'dsh') {
            void createPersonalChatSession()
          }
        },
        onOpenSession: (id, meta) => {
          if (meta?.sessionKey) {
            setHistorySessionOverride({
              id: id || '',
              sessionKey: meta.sessionKey,
              providerId: meta.providerId || 'dsh',
            })
            if (meta.providerId === 'dsh' && id) setActiveChatOverride(id)
          } else if (meta?.kind === 'personal' && id) {
            setActiveChatOverride(id)
          }
        },
      },
    )
  }, [agent, effectiveChatId, createPersonalChatSession, setActiveChatOverride])

  const today = data?.today || ''
  const goals = data?.goals || []
  const goalsById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals])

  const filteredTasks = useMemo(() => {
    const items = data?.items || []
    const q = taskSearch.trim().toLowerCase()
    return items.filter((i) => {
      if (i.status === 'archived') return false
      if (taskFilter === 'inbox' && i.status !== 'inbox') return false
      else if (taskFilter === 'open' && i.status !== 'open' && i.status !== 'inbox') return false
      else if (taskFilter === 'done' && i.status !== 'done') return false
      else if (['todo', 'event', 'commitment', 'waiting', 'life'].includes(taskFilter)) {
        if (i.kind !== taskFilter || i.status === 'done') return false
      }
      if (taskGoalFilter && i.goalId !== taskGoalFilter) return false
      if (q) {
        const hay = `${i.title} ${i.notes || ''} ${i.person || ''} ${(i.tags || []).join(' ')}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [data?.items, taskFilter, taskGoalFilter, taskSearch])

  const sortedSubs = useMemo(() => {
    return [...(data?.subscriptions || [])].sort((a, b) => {
      if (a.status === 'canceled' && b.status !== 'canceled') return 1
      if (b.status === 'canceled' && a.status !== 'canceled') return -1
      return (a.nextBillingDate || '9999-99-99').localeCompare(b.nextBillingDate || '9999-99-99')
    })
  }, [data?.subscriptions])

  const tv = data?.todayView
  const subM = data?.subscriptionMetrics
  const drift = data?.driftMetrics
  const libAct = data?.libraryActivity
  const todayEnergy = tv?.todayCheckin?.energy || ''

  return (
    <>
      <header className="lw-top rd-catalog-bar">
        <WorkspaceSwitcher
          active="personal"
          onOrdinary={ordinary}
          onLibrary={onLibrary}
          onAgents={onAgents}
          onMail={onMail}
          onPersonal={() => switchTab('today')}
          compact
        />
        <nav className="lw-nav" aria-label="个人管理导航">
          {TABS.map((t) => {
            let count = 0
            let dot = false
            if (t.id === 'today' && tv) count = tv.pendingProposalCount || tv.overdueCount
            if (t.id === 'calendar' && tv) count = tv.todayEvents.length
            if (t.id === 'tasks' && tv) count = tv.inboxCount || tv.openCount
            if (t.id === 'subs' && subM) count = subM.upcoming7Count
            if (t.id === 'goals' && drift) dot = drift.alerts.length > 0
            return (
              <button
                key={t.id}
                type="button"
                aria-current={tab === t.id ? 'page' : undefined}
                onClick={() => switchTab(t.id)}
              >
                {t.label}
                {count > 0 && <small>{count}</small>}
                {dot && <i className="pmw-nav-dot" aria-label="有防偏航提醒" />}
              </button>
            )
          })}
        </nav>
        <div className="rd-tools">
          <PromptPin id="personal.chat" label="个人管家 Prompt" />
          <WorkspaceToolbarActions workspace="personal" />
        </div>
      </header>

      <WorkspaceFrame className="pmw-shell">
        <PromptInspectBanner />
        <main className={'lw-main pmw-main' + (tab === 'calendar' ? ' is-calendar-full' : '')}>
          {error && (
            <div role="alert" className="lw-error">
              {error}{' '}
              <button
                type="button"
                onClick={() => {
                  setError('')
                  pull(true).catch((e) => setError(e.message))
                }}
              >
                重试
              </button>
            </div>
          )}

          {agentCalendarNotice && (
            <div className="pmw-cal-agent-toast" role="status">
              <span>
                日历已同步更新：<strong>{agentCalendarNotice.title}</strong>
                {' · '}
                {agentCalendarNotice.dueDate}
                {agentCalendarNotice.dueTime
                  ? ` ${agentCalendarNotice.dueTime}${agentCalendarNotice.endTime ? '–' + agentCalendarNotice.endTime : ''}`
                  : ' 全天'}
                {agentCalendarNotice.location ? ` · ${agentCalendarNotice.location}` : ''}
              </span>
              <div className="pmw-row-actions">
                <button
                  type="button"
                  className="lw-primary pmw-mini-btn"
                  onClick={() => {
                    focusCalendarItem(agentCalendarNotice, { openFullTab: tab !== 'today' && tab !== 'calendar' })
                    setAgentCalendarNotice(null)
                  }}
                >
                  定位到日历
                </button>
                <button
                  type="button"
                  className="pmw-mini-btn"
                  aria-label="关闭同步提示"
                  onClick={() => setAgentCalendarNotice(null)}
                >
                  ✕
                </button>
              </div>
            </div>
          )}

          {!data ? (
            <p className="lw-loading" role="status">
              正在读取个人管理工作区…
            </p>
          ) : (
            <>
              <ProposalBanner
                proposals={data.proposals || []}
                busy={busy}
                onApply={async (proposalId, actionIds) => {
                  const res = await runOp('applyProposal', { proposalId, actionIds })
                  if (Array.isArray(res?.errors) && res.errors.length > 0) {
                    setError(
                      `部分提案动作未能执行：${res.errors.map((e) => e.error).join('；')}`,
                    )
                  }
                  const calAct = (res?.applied || []).find((a) => a.dueDate)
                  if (calAct) {
                    const updatedItem = (res?.snapshot?.items || []).find((it) => it.id === calAct.id)
                    focusCalendarItem(updatedItem || calAct.dueDate)
                  }
                }}
                onDismiss={(proposalId) => runOp('dismissProposal', { proposalId })}
              />

              {tab === 'today' && (
                <div className="pmw-today">
                  <section className="pmw-brief-bar">
                    <div className="pmw-brief-date">
                      <h1>
                        {today} <span>{weekdayLabel(today)}</span>
                      </h1>
                      <div className="pmw-energy-bar" role="group" aria-label="今日精力记录">
                        <span className="pmw-muted-label">今日精力</span>
                        {ENERGY_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            className="pmw-energy-pill"
                            aria-pressed={todayEnergy === opt.id}
                            disabled={busy}
                            onClick={() => runOp('setCheckin', { energy: opt.id, note: checkinNote })}
                          >
                            <i className={'pmw-dot pmw-dot-' + opt.dot} />
                            {opt.label}
                          </button>
                        ))}
                        <input
                          className="pmw-energy-note"
                          aria-label="今日一句复盘或阻断记录"
                          placeholder="记一句今天状态或阻断（回车保存）…"
                          value={checkinNote}
                          onChange={(e) => setCheckinNote(e.target.value)}
                          onCompositionStart={checkinIme.onCompositionStart}
                          onCompositionUpdate={checkinIme.onCompositionUpdate}
                          onCompositionEnd={checkinIme.onCompositionEnd}
                          onBlur={checkinIme.reset}
                          onKeyDown={(e) => {
                            if (checkinIme.shouldIgnoreKeyDown(e)) return
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void runOp('setCheckin', {
                                energy: todayEnergy || 'medium',
                                note: checkinNote,
                              })
                            }
                          }}
                        />
                      </div>
                    </div>
                  </section>

                  <div className="pmw-today-grid">
                    <section className="pmw-card pmw-today-cal-card" aria-label="今日日程日历表">
                      <PersonalCalendar
                        mode="compact"
                        todayEventCount={tv.todayEvents.length}
                        items={data.items || []}
                        subscriptions={data.subscriptions || []}
                        goals={goals}
                        today={today}
                        busy={busy}
                        focusRequest={calendarFocus}
                        onClearFocusRequest={clearCalendarFocus}
                        onExpandFull={(date) => focusCalendarItem(date || today, { openFullTab: true })}
                        onJumpSubs={() => switchTab('subs')}
                        onScheduleEvent={(event) => runOp('scheduleEvent', { event })}
                        onUpdateItem={(id, patch) => runOp('updateItem', { id, patch })}
                        onToggleDone={(id) => runOp('toggleDone', { id })}
                        onSnooze={(id, target) => runOp('snoozeItem', { id, target })}
                        onDelete={(id) => runOp('deleteItem', { id })}
                      />
                    </section>

                    <aside className="pmw-col-radar">
                      <section className="pmw-card pmw-today-focus-card">
                        <header className="pmw-card-head">
                          <h2>今日聚焦与到期</h2>
                          <small>
                            已聚焦 {tv.focusCount} / 建议 ≤{data.settings.dailyFocusLimit}
                            {tv.inboxCount > 0 ? ` · 收件箱 ${tv.inboxCount}` : ''}
                          </small>
                        </header>
                        {tv.focusItems.length ? (
                          <div className="pmw-list">
                            {tv.focusItems.map((item) => (
                              <ItemRow
                                key={item.id}
                                item={item}
                                today={today}
                                goalsById={goalsById}
                                goals={goals}
                                busy={busy}
                                onToggleDone={(id) => runOp('toggleDone', { id })}
                                onUpdate={(id, patch) => runOp('updateItem', { id, patch })}
                                onSnooze={(id, target) => runOp('snoozeItem', { id, target })}
                                onDelete={(id) => runOp('deleteItem', { id })}
                              />
                            ))}
                          </div>
                        ) : (
                          <p className="pmw-empty">
                            今天很清爽。可以在「事项与承诺」给核心事项点 ★ 聚焦，或在右下角「个人管家」中点击「✦ 晨间规划」让 AI 帮你挑出今日 3 件事。
                          </p>
                        )}
                      </section>
                      <section className="pmw-card">
                        <header className="pmw-card-head">
                          <h2>承诺与等待雷达</h2>
                          <small>{tv.commitmentRadar.length} 项</small>
                        </header>
                        {tv.commitmentRadar.length ? (
                          <div className="pmw-list">
                            {tv.commitmentRadar.map((item) => (
                              <ItemRow
                                key={item.id}
                                item={item}
                                today={today}
                                goalsById={goalsById}
                                goals={goals}
                                busy={busy}
                                onToggleDone={(id) => runOp('toggleDone', { id })}
                                onUpdate={(id, patch) => runOp('updateItem', { id, patch })}
                                onSnooze={(id, target) => runOp('snoozeItem', { id, target })}
                                onDelete={(id) => runOp('deleteItem', { id })}
                              />
                            ))}
                          </div>
                        ) : (
                          <p className="pmw-empty">近期无未闭环的「我欠谁 / 谁欠我」。在右下角「个人管家」随手发一句「下周三发报告给李老师」或「等财务审批 3天后催」会自动进雷达。</p>
                        )}
                      </section>

                      <section className="pmw-card">
                        <header className="pmw-card-head">
                          <h2>近期续费与生活到期</h2>
                          <small>月固定 {subM.currencySymbol}{subM.monthlyBurn}</small>
                        </header>
                        {subM.dueSoon.length || tv.lifeDueSoon.length ? (
                          <div className="pmw-radar-feed">
                            {subM.dueSoon.map((s) => (
                              <div key={s.id} className="pmw-radar-row">
                                <div>
                                  <strong>{s.name}</strong>
                                  <small>
                                    {formatMoney(s.amount, s.currency)}/{CYCLE_LABELS[s.cycle]} · {s.nextBillingDate}
                                  </small>
                                </div>
                                <div className="pmw-radar-right">
                                  <span className={'pmw-chip pmw-tone-' + (s.daysUntil <= 0 ? 'danger' : 'warn')}>
                                    {s.daysUntil <= 0 ? '已到期' : `${s.daysUntil}天后`}
                                  </span>
                                  <button
                                    type="button"
                                    className="pmw-mini-btn"
                                    disabled={busy}
                                    onClick={() => runOp('advanceSubscription', { id: s.id })}
                                  >
                                    已扣款
                                  </button>
                                </div>
                              </div>
                            ))}
                            {tv.lifeDueSoon.map((l) => (
                              <div key={l.id} className="pmw-radar-row">
                                <div>
                                  <strong>{l.title}</strong>
                                  <small>生活事务 · {l.dueDate}</small>
                                </div>
                                <div className="pmw-radar-right">
                                  <span className={'pmw-chip pmw-tone-' + (l.daysUntil <= 0 ? 'danger' : 'neutral')}>
                                    {l.daysUntil <= 0 ? '已到期' : `${l.daysUntil}天后`}
                                  </span>
                                  <button
                                    type="button"
                                    className="pmw-mini-btn"
                                    disabled={busy}
                                    onClick={() => runOp('toggleDone', { id: l.id })}
                                  >
                                    完成
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="pmw-empty">未来 14 天暂无即将扣费的订阅或到期生活事务。</p>
                        )}
                      </section>

                      {drift.alerts.length > 0 && (
                        <section className="pmw-card pmw-card-warn">
                          <header className="pmw-card-head">
                            <h2>防偏航提醒</h2>
                            <button type="button" className="lw-link" onClick={() => switchTab('goals')}>
                              查看目标 →
                            </button>
                          </header>
                          <ul className="pmw-alert-list">
                            {drift.alerts.map((a, i) => (
                              <li key={i}>{a.text}</li>
                            ))}
                          </ul>
                        </section>
                      )}
                    </aside>
                  </div>
                </div>
              )}

              {tab === 'calendar' && (
                <section className="pmw-cal-page" aria-label="完整日程日历">
                  <PersonalCalendar
                    mode="full"
                    items={data.items || []}
                    subscriptions={data.subscriptions || []}
                    goals={goals}
                    today={today}
                    busy={busy}
                    focusRequest={calendarFocus}
                    onClearFocusRequest={clearCalendarFocus}
                    onJumpSubs={() => switchTab('subs')}
                    onScheduleEvent={(event) => runOp('scheduleEvent', { event })}
                    onUpdateItem={(id, patch) => runOp('updateItem', { id, patch })}
                    onToggleDone={(id) => runOp('toggleDone', { id })}
                    onSnooze={(id, target) => runOp('snoozeItem', { id, target })}
                    onDelete={(id) => runOp('deleteItem', { id })}
                  />
                </section>
              )}

              {tab === 'tasks' && (
                <section className="pmw-section">
                  <div className="pmw-toolbar">
                    <div className="pmw-filter-pills" role="group" aria-label="事项筛选">
                      {TASK_FILTERS.map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          aria-pressed={taskFilter === f.id}
                          onClick={() => setTaskFilter(f.id)}
                        >
                          {f.label}
                          {f.id === 'inbox' && tv.inboxCount > 0 && <small>{tv.inboxCount}</small>}
                        </button>
                      ))}
                    </div>
                    <div className="pmw-toolbar-right">
                      <SearchField
                        label="搜索事项"
                        placeholder="搜索标题、人物或标签"
                        value={taskSearch}
                        onChange={setTaskSearch}
                      />
                      {goals.length > 0 && (
                        <select
                          aria-label="按主线目标筛选"
                          value={taskGoalFilter}
                          onChange={(e) => setTaskGoalFilter(e.target.value)}
                        >
                          <option value="">全部目标</option>
                          {goals.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.title}
                            </option>
                          ))}
                        </select>
                      )}
                      <button
                        type="button"
                        className="lw-primary"
                        onClick={() => setShowTaskAdd((v) => !v)}
                      >
                        {showTaskAdd ? '收起表单' : '＋ 新增事项'}
                      </button>
                      {taskFilter === 'done' && (
                        <button type="button" disabled={busy} onClick={() => runOp('archiveDone')}>
                          归档已完成
                        </button>
                      )}
                    </div>
                  </div>

                  {showTaskAdd && (
                    <form
                      className="pmw-card pmw-inline-editor"
                      onSubmit={async (e) => {
                        e.preventDefault()
                        await runOp('addItem', { item: taskDraft })
                        setTaskDraft({
                          title: '',
                          kind: 'todo',
                          dueDate: '',
                          dueTime: '',
                          durationMin: '',
                          location: '',
                          person: '',
                          priority: 'normal',
                          recurrence: 'none',
                          goalId: '',
                        })
                        setShowTaskAdd(false)
                      }}
                    >
                      <div className="pmw-edit-grid">
                        <label className="pmw-edit-wide">
                          标题
                          <input
                            required
                            placeholder="如：把实验数据发给王老师 / 下午3点看牙"
                            value={taskDraft.title}
                            onChange={(e) => setTaskDraft({ ...taskDraft, title: e.target.value })}
                          />
                        </label>
                        <label>
                          类型
                          <select
                            value={taskDraft.kind}
                            onChange={(e) => setTaskDraft({ ...taskDraft, kind: e.target.value })}
                          >
                            <option value="todo">待办</option>
                            <option value="event">日程</option>
                            <option value="commitment">承诺 · 我欠谁</option>
                            <option value="waiting">等待 · 谁欠我</option>
                            <option value="life">生活事务</option>
                          </select>
                        </label>
                        <label>
                          日期
                          <input
                            type="date"
                            value={taskDraft.dueDate}
                            onChange={(e) => setTaskDraft({ ...taskDraft, dueDate: e.target.value })}
                          />
                        </label>
                        <label>
                          时间
                          <input
                            type="time"
                            value={taskDraft.dueTime}
                            onChange={(e) => setTaskDraft({ ...taskDraft, dueTime: e.target.value })}
                          />
                        </label>
                        <label>
                          时长（分钟）
                          <input
                            type="number"
                            min="5"
                            max="720"
                            step="15"
                            placeholder="60"
                            value={taskDraft.durationMin}
                            onChange={(e) => setTaskDraft({ ...taskDraft, durationMin: e.target.value })}
                          />
                        </label>
                        <label>
                          地点
                          <input
                            placeholder="如：502会议室 / Zoom"
                            value={taskDraft.location}
                            onChange={(e) => setTaskDraft({ ...taskDraft, location: e.target.value })}
                          />
                        </label>
                        <label>
                          对象 / 人物
                          <input
                            placeholder="如：王老师"
                            value={taskDraft.person}
                            onChange={(e) => setTaskDraft({ ...taskDraft, person: e.target.value })}
                          />
                        </label>
                        <label>
                          优先级
                          <select
                            value={taskDraft.priority}
                            onChange={(e) => setTaskDraft({ ...taskDraft, priority: e.target.value })}
                          >
                            <option value="high">高</option>
                            <option value="normal">普通</option>
                            <option value="low">低</option>
                          </select>
                        </label>
                        <label>
                          重复周期
                          <select
                            value={taskDraft.recurrence}
                            onChange={(e) => setTaskDraft({ ...taskDraft, recurrence: e.target.value })}
                          >
                            {Object.entries(RECURRENCE_LABELS).map(([k, v]) => (
                              <option key={k} value={k}>
                                {v}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          关联主线目标
                          <select
                            value={taskDraft.goalId}
                            onChange={(e) => setTaskDraft({ ...taskDraft, goalId: e.target.value })}
                          >
                            <option value="">不关联</option>
                            {goals.map((g) => (
                              <option key={g.id} value={g.id}>
                                {g.title}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <div className="pmw-edit-foot">
                        <button type="submit" className="lw-primary" disabled={busy || !taskDraft.title.trim()}>
                          保存事项
                        </button>
                        <button type="button" onClick={() => setShowTaskAdd(false)}>
                          取消
                        </button>
                      </div>
                    </form>
                  )}

                  <div className="pmw-card">
                    {filteredTasks.length ? (
                      <div className="pmw-list">
                        {filteredTasks.map((item) => (
                          <ItemRow
                            key={item.id}
                            item={item}
                            today={today}
                            goalsById={goalsById}
                            goals={goals}
                            busy={busy}
                            onToggleDone={(id) => runOp('toggleDone', { id })}
                            onUpdate={(id, patch) => runOp('updateItem', { id, patch })}
                            onSnooze={(id, target) => runOp('snoozeItem', { id, target })}
                            onDelete={(id) => runOp('deleteItem', { id })}
                          />
                        ))}
                      </div>
                    ) : (
                      <p className="pmw-empty">当前筛选下暂无事项。点击「＋ 新增事项」或直接在右下角「个人管家」中随手发一句即可添加。</p>
                    )}
                  </div>
                </section>
              )}

              {tab === 'subs' && (
                <section className="pmw-section">
                  <div className="pmw-kpi-grid">
                    <div className="pmw-kpi">
                      <span>折合月固定支出</span>
                      <strong>
                        {subM.currencySymbol}
                        {subM.monthlyBurn}
                      </strong>
                      <small>{subM.activeCount} 项活跃订阅 · 基准币种 {subM.baseCurrency}</small>
                    </div>
                    <div className="pmw-kpi">
                      <span>年化固定支出</span>
                      <strong>
                        {subM.currencySymbol}
                        {subM.annualBurn}
                      </strong>
                      <small>
                        {subM.cancelWatchCount > 0 ? `其中 ${subM.cancelWatchCount} 项标记待取消` : '无待取消风险项'}
                      </small>
                    </div>
                    <div className="pmw-kpi">
                      <span>未来 30 天续费</span>
                      <strong>
                        {subM.upcoming30Count} 笔 · {subM.currencySymbol}
                        {subM.upcoming30Amount}
                      </strong>
                      <small>7 天内 {subM.upcoming7Count} 笔</small>
                    </div>
                  </div>

                  {subM.categories.length > 0 && (
                    <div className="pmw-cat-strip" aria-label="订阅分类占比">
                      {subM.categories.map((c) => (
                        <span key={c.name} className="pmw-chip">
                          {c.name} · {subM.currencySymbol}
                          {c.monthly}/月 ({c.share}%)
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="pmw-toolbar">
                    <div className="pmw-toolbar-left">
                      <button type="button" className="lw-primary" onClick={() => setShowSubAdd((v) => !v)}>
                        {showSubAdd ? '收起表单' : '＋ 新增订阅'}
                      </button>
                    </div>
                    <button type="button" onClick={() => setShowFxEdit((v) => !v)}>
                      汇率设置
                    </button>
                  </div>

                  {showFxEdit && (
                    <div className="pmw-card pmw-inline-editor">
                      <div className="pmw-edit-grid">
                        {Object.entries(data.settings.fxRates || {}).map(([code, rate]) => (
                          <label key={code}>
                            1 {code} = ? CNY
                            <input
                              type="number"
                              step="0.01"
                              defaultValue={rate}
                              onBlur={(e) => {
                                const val = Number(e.target.value)
                                if (val > 0 && val !== rate) {
                                  void runOp('updateSettings', {
                                    settings: { fxRates: { [code]: val } },
                                  })
                                }
                              }}
                            />
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {showSubAdd && (
                    <form
                      className="pmw-card pmw-inline-editor"
                      onSubmit={async (e) => {
                        e.preventDefault()
                        await runOp('addSubscription', {
                          subscription: {
                            ...subDraft,
                            amount: Number(subDraft.amount) || 0,
                          },
                        })
                        setSubDraft({
                          name: '',
                          amount: '',
                          currency: 'CNY',
                          cycle: 'monthly',
                          nextBillingDate: '',
                          category: 'AI 与算力',
                          account: '',
                        })
                        setShowSubAdd(false)
                      }}
                    >
                      <div className="pmw-edit-grid">
                        <label>
                          服务名称
                          <input
                            required
                            placeholder="如：Cursor Pro / iCloud+"
                            value={subDraft.name}
                            onChange={(e) => setSubDraft({ ...subDraft, name: e.target.value })}
                          />
                        </label>
                        <label>
                          金额
                          <input
                            required
                            type="number"
                            step="0.01"
                            placeholder="20"
                            value={subDraft.amount}
                            onChange={(e) => setSubDraft({ ...subDraft, amount: e.target.value })}
                          />
                        </label>
                        <label>
                          币种
                          <select
                            value={subDraft.currency}
                            onChange={(e) => setSubDraft({ ...subDraft, currency: e.target.value })}
                          >
                            {['CNY', 'USD', 'EUR', 'HKD', 'JPY', 'GBP'].map((c) => (
                              <option key={c} value={c}>
                                {c}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          周期
                          <select
                            value={subDraft.cycle}
                            onChange={(e) => setSubDraft({ ...subDraft, cycle: e.target.value })}
                          >
                            {Object.entries(CYCLE_LABELS).map(([k, v]) => (
                              <option key={k} value={k}>
                                {v}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          下次续费日
                          <input
                            type="date"
                            value={subDraft.nextBillingDate}
                            onChange={(e) => setSubDraft({ ...subDraft, nextBillingDate: e.target.value })}
                          />
                        </label>
                        <label>
                          分类
                          <input
                            value={subDraft.category}
                            onChange={(e) => setSubDraft({ ...subDraft, category: e.target.value })}
                          />
                        </label>
                        <label>
                          账户 / 付款方式
                          <input
                            placeholder="招行卡 / 支付宝"
                            value={subDraft.account}
                            onChange={(e) => setSubDraft({ ...subDraft, account: e.target.value })}
                          />
                        </label>
                      </div>
                      <div className="pmw-edit-foot">
                        <button type="submit" className="lw-primary" disabled={busy || !subDraft.name.trim()}>
                          保存订阅
                        </button>
                        <button type="button" onClick={() => setShowSubAdd(false)}>
                          取消
                        </button>
                      </div>
                    </form>
                  )}

                  <div className="pmw-card">
                    {sortedSubs.length ? (
                      <div className="pmw-list">
                        {sortedSubs.map((sub) => (
                          <SubscriptionRow
                            key={sub.id}
                            sub={sub}
                            today={today}
                            busy={busy}
                            onAdvance={(id) => runOp('advanceSubscription', { id })}
                            onUpdate={(id, patch) => runOp('updateSubscription', { id, patch })}
                            onDelete={(id) => runOp('deleteSubscription', { id })}
                          />
                        ))}
                      </div>
                    ) : (
                      <p className="pmw-empty">
                        暂无订阅记录。点击「＋ 新增订阅」，或在右下角「个人管家」粘贴账单/扣费记录并选择「✦ 贴账单录入」即可批量导入。
                      </p>
                    )}
                  </div>
                </section>
              )}

              {tab === 'goals' && (
                <section className="pmw-section">
                  <div className="pmw-kpi-grid">
                    <div className="pmw-kpi">
                      <span>近 7 天主线专注度</span>
                      <strong>
                        {drift.totalDone7d > 0 ? `${drift.focusRatio}% 主线` : '暂无完成数据'}
                      </strong>
                      <div className="pmw-ratio-bar" aria-hidden="true">
                        <div style={{ width: `${drift.focusRatio}%` }} />
                      </div>
                      <small>
                        主线推进 {drift.alignedDone7d} 项 · 未挂靠杂事 {drift.unalignedDone7d} 项
                      </small>
                    </div>
                    <div className="pmw-kpi">
                      <span>近 7 天精力节律</span>
                      <div className="pmw-energy-strip">
                        {drift.energyTrack.map((d) => (
                          <div
                            key={d.date}
                            className="pmw-energy-day"
                            title={`${d.date} · 完成 ${d.doneCount} 项${d.note ? ' · ' + d.note : ''}`}
                          >
                            <i className={'pmw-dot pmw-dot-' + (d.energy || 'none')} />
                            <small>{d.label}</small>
                          </div>
                        ))}
                      </div>
                      <small>悬停查看每日完成数与复盘备注</small>
                    </div>
                    <div className="pmw-kpi">
                      <span>Library 底座联动信号</span>
                      <strong>{libAct?.edits7d || 0} 篇近 7 天笔记改动</strong>
                      <small>
                        14 天内 {libAct?.edits14d || 0} 篇 · 待读论文 {libAct?.unreadPapers || 0} 篇
                      </small>
                    </div>
                  </div>

                  <div className="pmw-toolbar">
                    <div className="pmw-toolbar-left">
                      <button type="button" className="lw-primary" onClick={() => setShowGoalAdd((v) => !v)}>
                        {showGoalAdd ? '收起' : '＋ 新建主线目标'}
                      </button>
                    </div>
                    <small className="pmw-muted-label">建议同时保持 3–5 个活跃主线目标 · 在右下角「个人管家」可随时发起「✦ 防偏航体检」</small>
                  </div>

                  {showGoalAdd && (
                    <form
                      className="pmw-card pmw-inline-editor"
                      onSubmit={async (e) => {
                        e.preventDefault()
                        const keywords = goalDraft.keywordsText
                          .split(/[,，\s]+/)
                          .map((s) => s.trim())
                          .filter(Boolean)
                        await runOp('addGoal', {
                          goal: {
                            title: goalDraft.title,
                            area: goalDraft.area,
                            horizon: goalDraft.horizon,
                            targetNote: goalDraft.targetNote,
                            keywords,
                          },
                        })
                        setGoalDraft({
                          title: '',
                          area: '科研',
                          horizon: 'monthly',
                          targetNote: '',
                          keywordsText: '',
                        })
                        setShowGoalAdd(false)
                      }}
                    >
                      <div className="pmw-edit-grid">
                        <label className="pmw-edit-wide">
                          目标名称
                          <input
                            required
                            placeholder="如：完成具身自进化实验与初稿"
                            value={goalDraft.title}
                            onChange={(e) => setGoalDraft({ ...goalDraft, title: e.target.value })}
                          />
                        </label>
                        <label>
                          领域
                          <select
                            value={goalDraft.area}
                            onChange={(e) => setGoalDraft({ ...goalDraft, area: e.target.value })}
                          >
                            {GOAL_AREA_OPTIONS.map((a) => (
                              <option key={a} value={a}>
                                {a}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          周期
                          <select
                            value={goalDraft.horizon}
                            onChange={(e) => setGoalDraft({ ...goalDraft, horizon: e.target.value })}
                          >
                            {Object.entries(GOAL_HORIZON_LABELS).map(([k, v]) => (
                              <option key={k} value={k}>
                                {v}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="pmw-edit-wide">
                          Library 关联关键词（可选，逗号分隔，用于自动计入对应笔记/日志活跃度）
                          <input
                            placeholder="如：具身, VLA, Harness"
                            value={goalDraft.keywordsText}
                            onChange={(e) => setGoalDraft({ ...goalDraft, keywordsText: e.target.value })}
                          />
                        </label>
                        <label className="pmw-edit-wide">
                          成功标准 / 备注
                          <input
                            placeholder="如：跑通 3 组消融实验并完成方法章节"
                            value={goalDraft.targetNote}
                            onChange={(e) => setGoalDraft({ ...goalDraft, targetNote: e.target.value })}
                          />
                        </label>
                      </div>
                      <div className="pmw-edit-foot">
                        <button type="submit" className="lw-primary" disabled={busy || !goalDraft.title.trim()}>
                          创建目标
                        </button>
                        <button type="button" onClick={() => setShowGoalAdd(false)}>
                          取消
                        </button>
                      </div>
                    </form>
                  )}

                  <div className="pmw-goals-list">
                    {drift.goals.length ? (
                      drift.goals.map((g) => {
                        const rawGoal = goalsById.get(g.id)
                        const healthLabel =
                          g.health === 'drifting'
                            ? `停滞 ${g.staleDays} 天`
                            : g.health === 'slowing'
                              ? `放缓 · ${g.staleDays} 天未推进`
                              : g.health === 'no_tasks'
                                ? '尚未拆解待办'
                                : g.health === 'done'
                                  ? '已达成'
                                  : g.health === 'paused'
                                    ? '已暂停'
                                    : '正常推进'
                        const healthTone =
                          g.health === 'drifting'
                            ? 'danger'
                            : g.health === 'slowing' || g.health === 'no_tasks'
                              ? 'warn'
                              : 'accent'
                        return (
                          <div key={g.id} className="pmw-card pmw-goal-card">
                            <div className="pmw-goal-head">
                              <div>
                                <span className="pmw-chip">{g.area}</span>
                                <span className="pmw-chip">{GOAL_HORIZON_LABELS[g.horizon] || g.horizon}</span>
                                <strong>{g.title}</strong>
                              </div>
                              <div className="pmw-row-actions">
                                <span className={'pmw-chip pmw-tone-' + healthTone}>{healthLabel}</span>
                                <button
                                  type="button"
                                  className="pmw-mini-btn"
                                  onClick={() => {
                                    setTaskDraft((prev) => ({ ...prev, goalId: g.id }))
                                    setShowTaskAdd(true)
                                    switchTab('tasks')
                                  }}
                                >
                                  ＋ 记任务
                                </button>
                                <button
                                  type="button"
                                  className="pmw-mini-btn"
                                  disabled={busy}
                                  onClick={() =>
                                    runOp('updateGoal', {
                                      id: g.id,
                                      patch: { status: g.status === 'active' ? 'done' : 'active' },
                                    })
                                  }
                                >
                                  {g.status === 'active' ? '标完成' : '重激活'}
                                </button>
                                <button
                                  type="button"
                                  className="pmw-mini-btn pmw-danger-btn"
                                  disabled={busy}
                                  onClick={() => runOp('deleteGoal', { id: g.id })}
                                >
                                  删
                                </button>
                              </div>
                            </div>
                            {rawGoal?.targetNote && <p className="pmw-goal-note">{rawGoal.targetNote}</p>}
                            <div className="pmw-ratio-bar" aria-hidden="true">
                              <div style={{ width: `${g.progressPct}%` }} />
                            </div>
                            <div className="pmw-goal-foot">
                              <span>
                                待办 {g.openCount} · 已完成 {g.doneCount}（近 7 天 +{g.done7d}）
                              </span>
                              {g.libraryHits7d > 0 && <span>Library 关联笔记近 7 天 +{g.libraryHits7d} 篇</span>}
                              {g.lastActivityDate && <span>最近推进：{g.lastActivityDate}</span>}
                            </div>
                          </div>
                        )
                      })
                    ) : (
                      <div className="pmw-card">
                        <p className="pmw-empty">
                          还没有设置主线目标。立下 2–3 个本月/本季最重要的主线目标后，系统会自动追踪停滞天数与杂事占比，帮你防偏航。
                        </p>
                      </div>
                    )}
                  </div>
                </section>
              )}
            </>
          )}
        </main>

        <PrimaryConversation>
          {data && (
            <AgentConversation
              active={agent.primaryVisible}
              key={historySessionOverride?.sessionKey || effectiveChatId}
              session={{
                id: historySessionOverride?.id || effectiveChatId,
                sessionKey: historySessionOverride?.sessionKey || '',
                providerId: historySessionOverride?.providerId || '',
                existing: Boolean(activeChatOverride || historySessionOverride),
                root: data.root,
              }}
              workspaceOrigin={{
                workspace: 'personal',
                module: 'personal',
                label: '个人管家',
              }}
              workspaceContext={{
                workspace: 'personal',
                module: 'personal',
              }}
              contextStrip={
                <div className="acw-ctx-row">
                  <span className="acw-ctx-tag">个人管家</span>
                  <span
                    className="acw-ctx-text"
                    title="自动同步今日及未来 14 天日历、时间冲突、承诺、订阅、目标停滞与 Library 活跃度"
                  >
                    自动同步今日及未来 14 天日历、时间冲突、承诺、订阅、目标停滞与 Library 活跃度
                  </span>
                  <div className="acw-ctx-tools">
                    <PromptPin id="personal.chat" label="个人管家 Prompt" />
                  </div>
                </div>
              }
              quickActions={AI_RITUALS.map((r) => ({
                id: r.id,
                label: r.label,
                mode: 'prefill',
                prompt: r.prompt,
              }))}
              onNewSession={async ({ providerId }) => {
                setHistorySessionOverride(null)
                if (providerId === 'dsh') {
                  const created = await createPersonalChatSession()
                  if (created?.sessionKey) {
                    return { sessionKey: created.sessionKey }
                  }
                  return { handled: true }
                }
                return null
              }}
            />
          )}
        </PrimaryConversation>
      </WorkspaceFrame>
    </>
  )
}
