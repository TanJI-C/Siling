import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  advanceCycleDate,
  computeDriftMetrics,
  computeSubscriptionMetrics,
  looksComplexForAI,
  parseQuickCapture,
} from '../workspace/personal-parser.mjs'
import { PersonalStore, registerPersonal } from '../workspace/personal.mjs'
import { PromptRegistry } from '../workspace/prompts.mjs'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../workspace/personal-cli.mjs', import.meta.url))

test('parseQuickCapture classifies commitments, waiting items, events, subscriptions, and life expiry accurately', () => {
  const today = '2026-12-06' // Sunday

  const commit = parseQuickCapture('下周三前把实验数据发给王老师 p1 #论文', { today })
  assert.equal(commit.recordType, 'item')
  assert.equal(commit.kind, 'commitment')
  assert.equal(commit.fields.direction, 'mine')
  assert.equal(commit.fields.person, '王老师')
  assert.equal(commit.fields.dueDate, '2026-12-09')
  assert.equal(commit.fields.priority, 'high')
  assert.deepEqual(commit.fields.tags, ['论文'])

  const waiting = parseQuickCapture('等 OpenAI 批完 API 额度，3天后还没动静就催一下', { today })
  assert.equal(waiting.recordType, 'item')
  assert.equal(waiting.kind, 'waiting')
  assert.equal(waiting.fields.direction, 'theirs')
  assert.equal(waiting.fields.person, 'OpenAI')
  assert.equal(waiting.fields.dueDate, '2026-12-09')

  const ev = parseQuickCapture('明天下午3点半牙医复诊', { today })
  assert.equal(ev.recordType, 'item')
  assert.equal(ev.kind, 'event')
  assert.equal(ev.fields.dueDate, '2026-12-07')
  assert.equal(ev.fields.dueTime, '15:30')

  const sub = parseQuickCapture('Cursor Pro 每月 20 美元 15号扣款 招行卡', { today })
  assert.equal(sub.recordType, 'subscription')
  assert.equal(sub.fields.name, 'Cursor Pro')
  assert.equal(sub.fields.amount, 20)
  assert.equal(sub.fields.currency, 'USD')
  assert.equal(sub.fields.cycle, 'monthly')
  assert.equal(sub.fields.nextBillingDate, '2026-12-15')
  assert.equal(sub.fields.category, 'AI 与算力')
  assert.equal(sub.fields.account, '招行卡')

  const life = parseQuickCapture('护照明年3月到期，提前2个月提醒换证', { today })
  assert.equal(life.recordType, 'item')
  assert.equal(life.kind, 'life')
  assert.equal(life.fields.dueDate, '2027-03-01')
  assert.equal(life.fields.reminderDays, 60)

  const complex = looksComplexForAI('1. 发报告给王老师\n2. Cursor Pro 每月20美元续费\n3. 周五下午2点组会')
  assert.equal(complex.complex, true)

  // Month-end clamping
  assert.equal(advanceCycleDate('2026-01-31', 'monthly'), '2026-02-28')
  assert.equal(advanceCycleDate('2026-11-30', 'quarterly'), '2027-02-28')
  assert.equal(advanceCycleDate('2024-02-29', 'yearly'), '2025-02-28')
})

test('computeSubscriptionMetrics and computeDriftMetrics calculate burn rates, stale goals, and chore ratios', () => {
  const today = '2026-12-06'
  const subs = [
    { id: 's1', name: 'Cursor Pro', category: 'AI 与算力', amount: 20, currency: 'USD', cycle: 'monthly', nextBillingDate: '2026-12-10', reminderDays: 5, status: 'active' },
    { id: 's2', name: 'iCloud+', category: '云与开发', amount: 21, currency: 'CNY', cycle: 'monthly', nextBillingDate: '2026-12-20', reminderDays: 3, status: 'active' },
    { id: 's3', name: 'Domain', category: '云与开发', amount: 120, currency: 'CNY', cycle: 'yearly', nextBillingDate: '2026-12-15', reminderDays: 14, status: 'cancel_watch' },
    { id: 's4', name: 'Old App', category: '效率软件', amount: 99, currency: 'CNY', cycle: 'monthly', nextBillingDate: '2026-12-08', status: 'canceled' },
  ]
  const m = computeSubscriptionMetrics(subs, { baseCurrency: 'CNY', fxRates: { CNY: 1, USD: 7.2 } }, today)
  assert.equal(m.activeCount, 3)
  assert.equal(m.monthlyBurn, 175) // 144 + 21 + 10
  assert.equal(m.annualBurn, 2100)
  assert.equal(m.upcoming7Count, 1)
  assert.equal(m.upcoming30Count, 3)
  assert.equal(m.cancelWatchCount, 1)
  assert.equal(m.dueSoon.length, 3)

  const goals = [
    { id: 'g1', title: '具身自进化实验', area: '科研', horizon: 'monthly', status: 'active', keywords: ['具身'], createdAt: '2026-11-10T00:00:00Z' },
    { id: 'g2', title: '整理财务与税务', area: '财务', horizon: 'monthly', status: 'active', keywords: [], createdAt: '2026-11-20T00:00:00Z' },
  ]
  const items = [
    { id: 'i1', kind: 'todo', title: '跑消融实验', status: 'done', goalId: 'g1', completedAt: '2026-12-05T10:00:00Z' },
    { id: 'i2', kind: 'life', title: '取快递', status: 'done', goalId: '', completedAt: '2026-12-05T11:00:00Z' },
    { id: 'i3', kind: 'todo', title: '修路由器', status: 'done', goalId: '', completedAt: '2026-12-04T11:00:00Z' },
    { id: 'i4', kind: 'todo', title: '填报销表', status: 'done', goalId: '', completedAt: '2026-12-03T11:00:00Z' },
    { id: 'i5', kind: 'todo', title: '整理发票', status: 'open', goalId: 'g2' },
  ]
  const drift = computeDriftMetrics({
    items,
    goals,
    checkins: [{ date: '2026-12-06', energy: 'high', note: '上午状态好' }],
    libraryActivity: { edits7d: 2, edits14d: 3, recentFiles: [{ title: '具身实验复盘', space: '具身日志', group: '每日日志', updatedDate: '2026-12-06' }] },
    settings: { staleGoalDays: 7 },
    today,
  })
  assert.equal(drift.totalDone7d, 4)
  assert.equal(drift.alignedDone7d, 1)
  assert.equal(drift.choreRatio, 75)
  assert.equal(drift.highChoreAlert, true)
  const g1 = drift.goals.find((g) => g.id === 'g1')
  const g2 = drift.goals.find((g) => g.id === 'g2')
  assert.equal(g1.health, 'on_track')
  assert.equal(g1.libraryHits7d, 1)
  assert.equal(g2.health, 'drifting')
  assert.equal(g2.staleDays, 16)
  assert.equal(drift.alerts.length, 2)
  assert.equal(drift.energyTrack.length, 7)
  assert.equal(drift.energyTrack[6].energy, 'high')
})

test('registerPersonal handles HTTP CRUD, recurring rollover, Library bridge, live prompt injection, and Proposal confirmation gate', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'personal-manager-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'repo')
  await mkdir(join(root, '具身学习日志/每日日志'), { recursive: true })
  await mkdir(join(root, '普通笔记/专题笔记'), { recursive: true })
  await mkdir(join(root, 'papers/待读'), { recursive: true })
  await writeFile(join(root, '具身学习日志/每日日志/2026-12-06-具身实验.md'), '# 具身实验\n今天验证了 VLA reward。\n')
  await writeFile(join(root, 'papers/待读/待读清单.md'), '| [ ] | Sample Paper | link |\n| [x] | Done Paper | link |\n')

  const prompts = new PromptRegistry(root, { codexSkillsDir: '' })
  await prompts.saveOverride('personal.chat', 'CUSTOM_PERSONAL_PROMPT_OVERRIDE')

  const routes = {}
  const tools = {}
  const contexts = {}
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: (tool) => { tools[tool.name] = tool } },
    systemPrompt: { context: (c) => { contexts[c.name] = c } },
  }
  const papers = { root }
  const belongs = (s) => s?.cwd === root
  const scope = (sid) => {
    if (sid !== 'ok-session') throw Error('unauthorized')
    return sid
  }

  registerPersonal(mockCtx, papers, belongs, scope, {
    prompts,
    storageDir: join(root, 'data/user/personal-manager'),
    todayProvider: () => '2026-12-06',
  })

  const api = async (op, body = {}, session = 'ok-session') => {
    const res = await routes['/api/library.personal'].fetch(
      new Request('http://local/api/library.personal', {
        method: 'POST',
        body: JSON.stringify({ session, op, ...body }),
      }),
    )
    return { status: res.status, data: await res.json() }
  }

  // Initial view exposes shared-base Library activity
  const initial = await api('view', { force: true })
  assert.equal(initial.status, 200)
  assert.equal(initial.data.libraryActivity.unreadPapers, 1)
  assert.ok(initial.data.libraryActivity.edits7d >= 1)

  // Quick capture a recurring life item and a subscription
  const capLife = await api('quickCapture', { text: '每月15号换净水器滤芯' })
  assert.equal(capLife.status, 200)
  assert.equal(capLife.data.recordType, 'item')
  assert.equal(capLife.data.created.kind, 'life')
  assert.equal(capLife.data.created.recurrence, 'monthly')
  assert.equal(capLife.data.created.dueDate, '2026-12-15')

  // Completing recurring item spawns next month's item automatically
  const doneRes = await api('toggleDone', { id: capLife.data.created.id })
  assert.equal(doneRes.status, 200)
  assert.equal(doneRes.data.item.status, 'done')
  assert.ok(doneRes.data.spawned)
  assert.equal(doneRes.data.spawned.dueDate, '2027-01-15')
  assert.equal(doneRes.data.spawned.status, 'open')

  // Quick capture subscription & advance billing date
  const capSub = await api('quickCapture', { text: 'Claude Pro 每月 20 美元 10号扣款' })
  assert.equal(capSub.status, 200)
  assert.equal(capSub.data.recordType, 'subscription')
  const adv = await api('advanceSubscription', { id: capSub.data.created.id })
  assert.equal(adv.status, 200)
  assert.equal(adv.data.subscription.lastPaidDate, '2026-12-06')
  assert.equal(adv.data.subscription.nextBillingDate, '2027-01-10')

  // Overview Markdown projection is written with YAML frontmatter
  const overviewMd = await readFile(join(root, 'data/user/personal-manager/overview.md'), 'utf8')
  assert.match(overviewMd, /^---\ntype: daily/)
  assert.match(overviewMd, /个人管理实时概览/)

  // System prompt context must return synchronously (DSH contract) and inject live override + snapshot
  const chatSid = initial.data.chatSessionId
  const injected = contexts['library:personal'].text({ agent: { session: { id: chatSid, cwd: root } } })
  assert.equal(typeof injected, 'string')
  assert.ok(injected.includes('CUSTOM_PERSONAL_PROMPT_OVERRIDE'))
  assert.ok(injected.includes('Claude Pro'))

  // Agent can directly capture a single unambiguous natural-language entry via personal_manager(action: "capture")
  const agentExec = { agent: { session: { id: chatSid, cwd: root } } }
  const capToolRaw = await tools.personal_manager.execute(
    {
      action: 'capture',
      text: '明天下午4点牙医复诊',
    },
    agentExec,
  )
  const capToolRes = JSON.parse(capToolRaw)
  assert.equal(capToolRes.status, '已记入')
  assert.equal(capToolRes.recordType, 'item')
  assert.ok(capToolRes.id)
  const afterCapView = await api('view', { force: true })
  const capItem = afterCapView.data.items.find((i) => i.id === capToolRes.id)
  assert.equal(capItem?.kind, 'event')
  assert.equal(capItem?.dueTime, '16:00')

  // Agent proposes a batch with one new commitment, one duplicate subscription, and one energy checkin
  const propRaw = await tools.personal_manager.execute(
    {
      action: 'propose',
      title: '拆解聊天记录与账单',
      summary: '识别出 1 条承诺、1 条疑似重复订阅、1 条精力复盘',
      source: 'triage',
      actions: [
        {
          op: 'add_item',
          label: '周五前把对比表发给张老师',
          reason: '聊天中明确答应',
          payload: { kind: 'commitment', title: '把对比表发给张老师', person: '张老师', dueDate: '2026-12-11', focusToday: true },
        },
        {
          op: 'add_subscription',
          label: 'Claude Pro $20/月',
          reason: '账单文本',
          payload: { name: 'Claude Pro', amount: 20, currency: 'USD', cycle: 'monthly' },
        },
        {
          op: 'log_checkin',
          label: '记录今日精力为充沛',
          payload: { energy: 'high', note: '晚间复盘完成' },
        },
      ],
    },
    agentExec,
  )
  const propRes = JSON.parse(propRaw)
  assert.equal(propRes.actionCount, 3)
  assert.equal(propRes.duplicates.length, 1)
  assert.equal(propRes.duplicates[0].duplicateHint, 'Claude Pro')

  // Before GUI confirmation, commitment is NOT written yet
  const beforeApply = await api('view', { force: true })
  assert.ok(!beforeApply.data.items.some((i) => i.title === '把对比表发给张老师'))
  assert.equal(beforeApply.data.todayView.pendingProposalCount, 1)

  // Apply only the non-duplicate actions (commitment + checkin)
  const pendingProp = beforeApply.data.proposals.find((p) => p.id === propRes.proposalId)
  const selectedIds = pendingProp.actions.filter((a) => !a.duplicateHint).map((a) => a.id)
  const applied = await api('applyProposal', { proposalId: pendingProp.id, actionIds: selectedIds })
  assert.equal(applied.status, 200)
  assert.equal(applied.data.applied.length, 2)
  assert.ok(applied.data.snapshot.items.some((i) => i.title === '把对比表发给张老师' && i.person === '张老师'))
  assert.equal(applied.data.snapshot.subscriptions.length, 1, 'duplicate subscription should not have been added')
  assert.equal(applied.data.snapshot.todayView.todayCheckin?.energy, 'high')
})

test('personal-cli.mjs shares the same state file and syncs seamlessly with PersonalStore', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'personal-cli-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const storageDir = join(base, 'pm-data')

  const cap = await execFileAsync(process.execPath, [
    CLI_PATH,
    'capture',
    '明天上午10点组会',
    '--root',
    base,
    '--storage-dir',
    storageDir,
    '--json',
  ])
  const capJson = JSON.parse(cap.stdout)
  assert.equal(capJson.recordType, 'item')
  assert.equal(capJson.created.kind, 'event')
  assert.equal(capJson.created.dueTime, '10:00')

  // PersonalStore sees CLI changes via mtime reload
  const store = new PersonalStore(base, { storageDir })
  const snap1 = await store.snapshot()
  assert.equal(snap1.items.length, 1)

  // Another external CLI write while store is already loaded in memory
  await execFileAsync(process.execPath, [
    CLI_PATH,
    'checkin',
    '--energy',
    'medium',
    '--note',
    'CLI同步测试',
    '--root',
    base,
    '--storage-dir',
    storageDir,
  ])
  const snap2 = await store.snapshot()
  assert.equal(snap2.checkins[0]?.note, 'CLI同步测试')
})
