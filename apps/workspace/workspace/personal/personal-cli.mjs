#!/usr/bin/env node
import { resolve } from 'node:path'
import { resolveCodeRoot, resolveSilingHome } from '../../siling-paths.mjs'
import { PersonalStore } from './personal.mjs'
import { CYCLE_LABELS, KIND_LABELS } from './personal-parser.mjs'

const DEFAULT_ROOT = resolveSilingHome(resolveCodeRoot(import.meta.url))

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        flags[key] = true
      } else {
        flags[key] = next
        i += 1
      }
    } else {
      positionals.push(arg)
    }
  }
  return { positionals, flags }
}

function usage() {
  return [
    'Usage: node apps/workspace/workspace/personal/personal-cli.mjs <command> [args] [--json] [--root <dir>]',
    '',
    'Commands:',
    '  capture "<text>"          自然语言随手记（自动识别待办/日程/承诺/等待/生活事务/订阅）',
    '  calendar [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--events-only]  查看日历日程、冲突与空闲时段',
    '  schedule "<title>" --date YYYY-MM-DD [--time HH:MM] [--end-time HH:MM] [--duration MIN] [--end-date YYYY-MM-DD] [--all-day] [--location "..."]  直接向日历添加日程',
    '  today                     查看今日简报（日程、聚焦、承诺雷达、近期续费、防偏航提醒）',
    '  list [--kind <k>]         查看未完成事项（支持 todo|event|commitment|waiting|life|inbox|done）',
    '  done <id>                 勾选完成事项（周期事务自动生成下一期）',
    '  snooze <id> [tomorrow|next_week|YYYY-MM-DD]  顺延事项',
    '  subs                      查看账户订阅开销与即将续费',
    '  advance-sub <id>          标记订阅已扣款并顺延到下周期',
    '  drift                     查看主线目标防偏航与近 7 天精力节律',
    '  checkin --energy high|medium|low [--note "..."]  记录今日精力与一句话复盘',
    '  proposals                 列出待确认的 AI 提案',
    '  apply <proposalId>        采纳指定 AI 提案的全部动作',
  ].join('\n')
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const cmd = positionals[0] || ''
  if (!cmd || cmd === 'help' || flags.help) {
    console.log(usage())
    return
  }

  const root = flags.root ? resolve(flags.root) : DEFAULT_ROOT
  const storageDir = flags['storage-dir'] ? resolve(flags['storage-dir']) : undefined
  const store = new PersonalStore(root, { storageDir })
  const asJson = Boolean(flags.json)

  if (cmd === 'capture') {
    const text = positionals.slice(1).join(' ').trim()
    if (!text) throw Error('请提供要记录的内容')
    const overrides = {}
    if (flags.kind) overrides.kind = flags.kind
    if (flags.type) overrides.recordType = flags.type
    if (flags.goal) overrides.goalId = flags.goal
    const res = await store.quickCapture(text, overrides)
    if (asJson) {
      console.log(JSON.stringify({ recordType: res.recordType, created: res.created, signals: res.parsed.signals }, null, 2))
      return
    }
    const label = res.recordType === 'subscription' ? res.created.name : res.created.title
    console.log(`已记入 [${KIND_LABELS[res.recordType === 'subscription' ? 'subscription' : res.created.kind] || '事项'}] ${label}`)
    if (res.parsed.signals.length) console.log('解析标签：' + res.parsed.signals.join(' · '))
    console.log('ID：' + res.created.id)
    return
  }

  if (cmd === 'calendar') {
    const cal = await store.queryCalendar({
      from: flags.from || '',
      to: flags.to || '',
      includeAllKinds: flags['events-only'] ? false : true,
      includeDone: Boolean(flags['include-done']),
      includeSubscriptions: true,
    })
    if (asJson) {
      console.log(JSON.stringify(cal, null, 2))
      return
    }
    console.log(`=== 个人管理 · 日程日历（${cal.from} ~ ${cal.to}）===`)
    if (!cal.events.length) {
      console.log('该时间范围内暂无日历日程。')
    } else {
      for (const ev of cal.events) {
        const timeText = ev.allDay
          ? ev.endDate
            ? `全天至 ${ev.endDate}`
            : '全天'
          : `${ev.dueTime}–${ev.endTime}`
        const loc = ev.location ? ` @${ev.location}` : ''
        const rec = ev.isRecurringPreview ? ' [重复预览]' : ''
        console.log(`- ${ev.dueDate} ${timeText} [${KIND_LABELS[ev.kind] || ev.kind}] ${ev.title}${loc}${rec} (${ev.sourceItemId})`)
      }
    }
    if (cal.conflicts.length) {
      console.log('\n[时间冲突提醒]')
      for (const c of cal.conflicts) {
        console.log(`! ${c.date}: ${c.first.start}–${c.first.end}「${c.first.title}」与 ${c.second.start}–${c.second.end}「${c.second.title}」重叠`)
      }
    }
    return
  }

  if (cmd === 'schedule') {
    const title = positionals.slice(1).join(' ').trim() || flags.title || ''
    if (!title) throw Error('请提供日程标题')
    const res = await store.scheduleEvent({
      title,
      kind: flags.kind || 'event',
      dueDate: flags.date || flags['due-date'] || '',
      endDate: flags['end-date'] || '',
      dueTime: flags.time || flags['start-time'] || '',
      endTime: flags['end-time'] || '',
      durationMin: flags.duration ? Number(flags.duration) : undefined,
      allDay: Boolean(flags['all-day']),
      location: flags.location || '',
      recurrence: flags.recurrence || 'none',
      goalId: flags.goal || '',
      notes: flags.notes || '',
    })
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            event: res.event,
            span: res.span,
            conflicts: res.conflicts,
            duplicateHint: res.duplicateHint,
          },
          null,
          2,
        ),
      )
      return
    }
    const timeLabel = res.event.allDay
      ? res.event.endDate
        ? `全天（至 ${res.event.endDate}）`
        : '全天'
      : `${res.event.dueTime}–${res.span?.endTime || ''}`
    console.log(`已加入日历：${res.event.dueDate} ${timeLabel} ${res.event.title}${res.event.location ? ' @' + res.event.location : ''}`)
    console.log('ID：' + res.event.id)
    if (res.conflicts.length) {
      console.log(
        '时间冲突提醒：' +
          res.conflicts.map((c) => `${c.dueTime}–${c.endTime}「${c.title}」`).join('、'),
      )
    }
    if (res.duplicateHint) console.log('疑似重复：' + res.duplicateHint)
    return
  }

  if (cmd === 'today') {
    const snap = await store.snapshot()
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            today: snap.today,
            todayView: snap.todayView,
            subscriptionMetrics: snap.subscriptionMetrics,
            driftAlerts: snap.driftMetrics.alerts,
          },
          null,
          2,
        ),
      )
      return
    }
    const tv = snap.todayView
    console.log(`=== 个人管理 · 今日简报（${snap.today}）===`)
    console.log(
      `待办 ${tv.openCount} · 收件箱 ${tv.inboxCount} · 逾期 ${tv.overdueCount} · 待审提案 ${tv.pendingProposalCount} · 月订阅 ${snap.subscriptionMetrics.currencySymbol}${snap.subscriptionMetrics.monthlyBurn}`,
    )
    if (tv.todayEvents.length) {
      console.log('\n[今日日程]')
      for (const e of tv.todayEvents) console.log(`- ${e.dueTime || '全天'} ${e.title} (${e.id})`)
    }
    if (tv.focusItems.length) {
      console.log('\n[今日聚焦与到期]')
      for (const i of tv.focusItems.slice(0, 12)) {
        console.log(`- [${i.focusToday ? '★' : ' '}] ${i.title}${i.dueDate ? ' · ' + i.dueDate : ''} (${i.id})`)
      }
    }
    if (tv.commitmentRadar.length) {
      console.log('\n[承诺与等待雷达]')
      for (const c of tv.commitmentRadar) {
        console.log(`- [${KIND_LABELS[c.kind]}] ${c.title}${c.person ? ' · ' + c.person : ''}${c.dueDate ? ' · ' + c.dueDate : ''} (${c.id})`)
      }
    }
    if (snap.subscriptionMetrics.dueSoon.length) {
      console.log('\n[近期续费]')
      for (const s of snap.subscriptionMetrics.dueSoon) {
        console.log(`- ${s.name}: ${s.currency} ${s.amount} · ${s.nextBillingDate} (${s.daysUntil <= 0 ? '已到期' : s.daysUntil + '天后'})`)
      }
    }
    if (snap.driftMetrics.alerts.length) {
      console.log('\n[防偏航提醒]')
      for (const a of snap.driftMetrics.alerts) console.log(`- ${a.text}`)
    }
    return
  }

  if (cmd === 'list') {
    const snap = await store.snapshot()
    const filterKind = flags.kind || ''
    const rows = snap.items.filter((i) => {
      if (filterKind === 'inbox') return i.status === 'inbox'
      if (filterKind === 'done') return i.status === 'done'
      if (filterKind) return i.kind === filterKind && i.status !== 'archived'
      return i.status === 'open' || i.status === 'inbox'
    })
    if (asJson) {
      console.log(JSON.stringify(rows, null, 2))
      return
    }
    if (!rows.length) {
      console.log('暂无匹配事项。')
      return
    }
    for (const i of rows) {
      const tag = i.status === 'done' ? '✓' : i.status === 'inbox' ? '收' : '○'
      console.log(`${tag} [${KIND_LABELS[i.kind]}] ${i.title}${i.dueDate ? ' · ' + i.dueDate : ''}${i.person ? ' · ' + i.person : ''} (${i.id})`)
    }
    return
  }

  if (cmd === 'done') {
    const id = positionals[1]
    if (!id) throw Error('请提供事项 ID')
    const res = await store.toggleDone(id)
    if (asJson) {
      console.log(JSON.stringify({ item: res.item, spawned: res.spawned }, null, 2))
      return
    }
    console.log(`已更新：${res.item.title} -> ${res.item.status}`)
    if (res.spawned) console.log(`已自动生成下一周期：${res.spawned.dueDate} (${res.spawned.id})`)
    return
  }

  if (cmd === 'snooze') {
    const id = positionals[1]
    const target = positionals[2] || 'tomorrow'
    if (!id) throw Error('请提供事项 ID')
    const res = await store.snoozeItem(id, target)
    if (asJson) {
      console.log(JSON.stringify(res.item, null, 2))
      return
    }
    console.log(`已顺延：${res.item.title} -> ${res.item.dueDate || '收件箱'}`)
    return
  }

  if (cmd === 'subs') {
    const snap = await store.snapshot()
    const m = snap.subscriptionMetrics
    if (asJson) {
      console.log(JSON.stringify({ metrics: m, subscriptions: snap.subscriptions }, null, 2))
      return
    }
    console.log(`月固定支出：${m.currencySymbol}${m.monthlyBurn} ｜ 年化：${m.currencySymbol}${m.annualBurn} ｜ 30天内续费：${m.upcoming30Count} 笔`)
    for (const s of snap.subscriptions.filter((x) => x.status !== 'canceled')) {
      console.log(`- ${s.name} | ${s.currency} ${s.amount}/${CYCLE_LABELS[s.cycle] || s.cycle} | 下次 ${s.nextBillingDate || '未设'} | ${s.category} [${s.status}] (${s.id})`)
    }
    return
  }

  if (cmd === 'advance-sub') {
    const id = positionals[1]
    if (!id) throw Error('请提供订阅 ID')
    const res = await store.advanceSubscription(id)
    if (asJson) {
      console.log(JSON.stringify(res.subscription, null, 2))
      return
    }
    console.log(`已推进：${res.subscription.name} -> 下次续费 ${res.subscription.nextBillingDate}`)
    return
  }

  if (cmd === 'drift') {
    const snap = await store.snapshot({ forceLibrary: true })
    if (asJson) {
      console.log(JSON.stringify({ drift: snap.driftMetrics, libraryActivity: snap.libraryActivity }, null, 2))
      return
    }
    const d = snap.driftMetrics
    console.log(`近7天完成 ${d.totalDone7d} 项 · 主线专注度 ${d.focusRatio}% · 未归类杂事 ${d.choreRatio}% · Library近7天笔记改动 ${snap.libraryActivity.edits7d} 篇`)
    for (const g of d.goals) {
      console.log(`- [${g.health}] ${g.title} (${g.area}) · 停滞 ${g.staleDays} 天 · 近7天 ${g.done7d} 项 · Library匹配 ${g.libraryHits7d} 篇`)
    }
    if (d.alerts.length) {
      console.log('\n预警：')
      for (const a of d.alerts) console.log(`! ${a.text}`)
    }
    return
  }

  if (cmd === 'checkin') {
    const res = await store.setCheckin({
      date: flags.date || '',
      energy: flags.energy || 'medium',
      note: flags.note || '',
    })
    if (asJson) {
      console.log(JSON.stringify(res.checkin, null, 2))
      return
    }
    console.log(`已记录 ${res.checkin.date} 精力：${res.checkin.energy}${res.checkin.note ? ' · ' + res.checkin.note : ''}`)
    return
  }

  if (cmd === 'proposals') {
    const snap = await store.snapshot()
    const pending = snap.proposals.filter((p) => p.status === 'pending')
    if (asJson) {
      console.log(JSON.stringify(pending, null, 2))
      return
    }
    if (!pending.length) {
      console.log('当前无待确认 AI 提案。')
      return
    }
    for (const p of pending) {
      console.log(`- ${p.title} (${p.id}) · ${p.actions.length} 条动作`)
      for (const a of p.actions) console.log(`    · [${a.op}] ${a.label}${a.duplicateHint ? ' (疑似重复: ' + a.duplicateHint + ')' : ''}`)
    }
    return
  }

  if (cmd === 'apply') {
    const id = positionals[1]
    if (!id) throw Error('请提供提案 ID')
    const res = await store.applyProposal(id)
    if (asJson) {
      console.log(JSON.stringify({ applied: res.applied, errors: res.errors }, null, 2))
      return
    }
    console.log(`已采纳 ${res.applied.length} 条动作` + (res.errors.length ? `（${res.errors.length} 条失败）` : ''))
    return
  }

  throw Error('未知命令：' + cmd)
}

main().catch((err) => {
  console.error(err.message || String(err))
  process.exit(1)
})
