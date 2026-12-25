/**
 * End-to-End Browser & Visual Verification for Personal Manager Interactive Calendar + Agent Calendar Operations:
 * 1. Today tab integrated calendar (`今日日程 · 日历表`), creating event via modal, view switching (Day -> Week wide -> Month)
 * 2. Real `personal_manager` DSH tool (`schedule`, `calendar`, `propose` with `reschedule_item`) + AgentHub context injection (`upcomingCalendar14d`)
 * 3. Live UI sync toast (`定位到日历`), conflict badge, and Proposal confirmation resolving conflicts
 * 4. Full-viewport `日程日历` tab, unscheduled tasks tray scheduling, event editing with live conflict banner, Esc close, reload persistence
 * 5. Light & Dark (`body[data-ds-dark-theme]`) themes, plus narrow `1024×768` + docked `AgentChatWindow` layout check
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { library } from './library-root.mjs'
import { addDays, todayInShanghai } from '../workspace/personal/personal-parser.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const worktreeRoot = fileURLToPath(new URL('../../..', import.meta.url))

function resolveDshDir() {
  if (process.env.SILING_DSH_CHECKOUT) return process.env.SILING_DSH_CHECKOUT
  const direct = join(library, 'code', 'deepseek-harness')
  if (existsSync(join(direct, 'apps/web/package.json'))) return direct
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: worktreeRoot,
    encoding: 'utf8',
  }).trim()
  return join(dirname(common), 'code', 'deepseek-harness')
}

const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) await mkdir(shotsDir, { recursive: true })

const temp = await mkdtemp(join(tmpdir(), 'personal-calendar-e2e-'))
const tempHome = join(temp, 'home')
const dshHome = join(temp, 'dsh-home')
const tempLib = join(temp, 'library')
const probePath = join(temp, 'probe.mjs')
const overlay = join(temp, 'patch.json')

await mkdir(tempHome, { recursive: true })
await mkdir(dshHome, { recursive: true })
await mkdir(join(tempLib, 'papers/待读'), { recursive: true })
await mkdir(join(tempLib, '具身学习日志/每日日志'), { recursive: true })
await mkdir(join(tempLib, '普通笔记/专题笔记'), { recursive: true })
await writeFile(join(tempLib, 'papers/待读/待读清单.md'), '| [ ] | Sample Paper | link |\n')

const today = todayInShanghai()
const tomorrow = addDays(today, 1)
const nextWeek = addDays(today, 6)
const inTwoDays = addDays(today, 2)
const billingDate = inTwoDays.slice(0, 7) === today.slice(0, 7) ? inTwoDays : addDays(today, -1)

await writeFile(
  probePath,
  `
export const inject = ['agents', 'sessionController', 'tools', 'connection', 'systemPrompt', 'agentHub']
export function apply(ctx) {
  ctx.connection.fetch.register({
    path: '/api/siling.test-personal-calendar',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const { session, cwd, today, tomorrow, nextWeek } = await request.json()
        let agent = ctx.agents.get(session)
        if (!agent) {
          await ctx.sessionController.create({ sessionId: session, cwd }).catch(() => {})
          const resolved = await ctx.sessionController.resolveAgent(session).catch(() => null)
          agent = resolved?.agent || ctx.agents.get(session)
        }
        if (!agent) return Response.json({ error: 'no active agent for ' + session }, { status: 400 })
        const assembly = await ctx.systemPrompt.assemble({ agent, signal: request.signal })
        const declared = assembly.tools.some((t) => t.name === 'personal_manager')

        const runTool = async (id, args) => {
          const res = await ctx.tools.execute({
            agent,
            signal: request.signal,
            calls: [{ type: 'tool-call', id, name: 'personal_manager', arguments: JSON.stringify(args) }],
          })
          const list = Array.isArray(res) ? res : res?.results || res?.outcomes || [res]
          const first = list[0]
          const raw =
            first?.result?.value ??
            first?.result?.content?.[0]?.text ??
            first?.output?.text ??
            first?.output?.value ??
            first?.output ??
            first?.value ??
            first?.content?.[0]?.text
          if (typeof raw === 'string') {
            try {
              return JSON.parse(raw)
            } catch {
              return { raw, first }
            }
          }
          return raw || first || res
        }

        const sched1 = await runTool('tc-sched-1', {
          action: 'schedule',
          event: {
            title: '和王老师讨论实验',
            dueDate: today,
            dueTime: '14:00',
            endTime: '15:30',
            location: '502会议室',
            recurrence: 'weekly',
          },
        })
        const sched2 = await runTool('tc-sched-2', {
          action: 'schedule',
          event: {
            title: '冲突评审会',
            dueDate: today,
            dueTime: '15:00',
            endTime: '16:00',
            location: '腾讯会议',
          },
        })
        const cal = await runTool('tc-cal', {
          action: 'calendar',
          from: today,
          to: nextWeek,
        })
        const prop = await runTool('tc-prop', {
          action: 'propose',
          title: '解决今日日历时间冲突',
          summary: '将冲突评审会顺延至明天上午空闲时段',
          source: 'calendar_plan',
          actions: [
            {
              op: 'reschedule_item',
              label: '冲突评审会 → 明天 10:00–11:00',
              reason: '避开 14:00–15:30 论文讨论',
              payload: { id: sched2.id, dueDate: tomorrow, dueTime: '10:00', durationMin: 60 },
            },
            {
              op: 'delete_item',
              label: '示例删除测试（应默认不勾选）',
              reason: '安全门禁验证',
              payload: { id: sched1.id },
            },
          ],
        })
        const afterAssembly = await ctx.systemPrompt.assemble({ agent, signal: request.signal })
        const contextText = afterAssembly.contexts.find((c) => c.name === 'siling:personal')?.text || ''
        const bridgeRes = await ctx.agentHub.executeWorkspaceAction({
          workspace: 'personal',
          action: 'calendar',
          args: { from: today, to: nextWeek },
        })
        return Response.json({
          declared,
          sched1,
          sched2,
          cal,
          prop,
          hasUpcomingCtx: contextText.includes('upcomingCalendar14d') && contextText.includes('和王老师讨论实验'),
          bridgeEventCount: bridgeRes?.events?.length || 0,
        })
      } catch (err) {
        return Response.json({ error: String(err?.stack || err) }, { status: 500 })
      }
    },
  })
}
`,
)

await writeFile(
  overlay,
  JSON.stringify([
    { id: 'ui-settings-models', config: { credentialOnboarding: false } },
    {
      insert: [
        {
          id: 'siling-paper-index',
          name: join(pluginDir, 'paper-index/index.mjs'),
          config: { root: tempLib },
        },
        {
          id: 'unified-agent-hub',
          name: join(pluginDir, 'agent-hub/index.mjs'),
          config: { defaultCwd: tempLib },
        },
        {
          id: 'unified-agent-dsh',
          name: join(pluginDir, 'agent-plugins/dsh/index.mjs'),
        },
        {
          id: 'siling-workspace',
          name: join(pluginDir, 'workspace/index.mjs'),
        },
        {
          id: 'personal-cal-probe',
          name: probePath,
        },
      ],
    },
  ]),
)

const dshProc = spawn(
  process.execPath,
  [
    '--import',
    'tsx/esm',
    'apps/cli/src/bin.ts',
    '--patch',
    overlay,
    '--profile',
    'web',
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--no-open',
  ],
  {
    cwd: dshDir,
    env: {
      ...process.env,
      HOME: tempHome,
      DSH_HOME: dshHome,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)

let logs = ''
const urlPromise = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`DSH startup timed out:\n${logs}`)), 30_000)
  const onData = (chunk) => {
    logs += chunk.toString('utf8')
    const match = logs.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/m)
    if (match) {
      clearTimeout(timer)
      resolve(match[1])
    }
  }
  dshProc.stdout.on('data', onData)
  dshProc.stderr.on('data', onData)
  dshProc.on('exit', (code) => {
    clearTimeout(timer)
    reject(new Error(`DSH exited early (${code}):\n${logs}`))
  })
})

let browser
const pageErrors = []

async function shot(page, filename) {
  if (!shotsDir) return
  await page.screenshot({ path: join(shotsDir, filename), fullPage: false })
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 2,
    `${label}: horizontal overflow detected (${metrics.scrollWidth} > ${metrics.innerWidth})`,
  )
}

async function assertOverviewFits(calendar, label) {
  const overflowing = await calendar.locator('.pmw-cal-surface').evaluate((surface) =>
    [...surface.querySelectorAll('*')].filter((el) => el.clientHeight
      && /auto|scroll/.test(getComputedStyle(el).overflowY)
      && el.scrollHeight > el.clientHeight + 1
    ).map((el) => ({ visible: el.clientHeight, content: el.scrollHeight })),
  )
  assert.deepEqual(overflowing, [], `${label} must fit without scrolling the calendar`)
}

try {
  const entryUrl = await urlPromise
  browser = await chromium.launch(
    process.platform === 'darwin' ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] } : { headless: true },
  )
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('personal.calendar.todayView')) sessionStorage.setItem('personal.calendar.todayView', 'timeGridDay')
    if (!sessionStorage.getItem('personal.calendar.fullView')) sessionStorage.setItem('personal.calendar.fullView', 'timeGridWeek')
  })
  page.setDefaultTimeout(15_000)
  page.on('pageerror', (e) => pageErrors.push(e.message))

  await page.goto(entryUrl, { waitUntil: 'domcontentloaded' })
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 4000 }).catch(() => {})
  if (await welcome.isVisible().catch(() => false)) {
    await welcome.click()
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  }

  // Navigate to Personal Manager via topbar WorkspaceSwitcher in Agent 工作台
  await page.locator('[data-uaw-workspace]').waitFor({ timeout: 20_000 })
  await page.locator('.uaw-topbar .lw-ws-option', { hasText: '个人管家' }).click()

  const root = page.locator('[data-personal-workspace]')
  await root.waitFor()

  // Seed a realistic unscheduled todo & a subscription via Personal Manager UI/API first
  const nav = root.getByRole('navigation', { name: '个人管理导航' })
  await nav.getByRole('button', { name: /订阅与生活/ }).click()
  await root.getByRole('button', { name: '＋ 新增订阅' }).click()
  await root.getByPlaceholder('如：Cursor Pro / iCloud+').fill('Cursor Pro')
  await root.getByPlaceholder('20').fill('20')
  await root.locator('form select').first().selectOption('USD')
  await root.locator('form input[type="date"]').fill(billingDate)
  await root.getByRole('button', { name: '保存订阅' }).click()
  await root.getByText('Cursor Pro').first().waitFor()

  await nav.getByRole('button', { name: /事项与承诺/ }).click()
  await root.getByRole('button', { name: '＋ 新增事项' }).click()
  await root.getByPlaceholder('如：把实验数据发给王老师 / 下午3点看牙').fill('整理消融实验对比表')
  await root.getByRole('button', { name: '保存事项' }).click()
  await root.getByText('整理消融实验对比表').first().waitFor()

  // Return to Today tab -> verify integrated calendar renders cleanly
  await nav.getByRole('button', { name: /今日/ }).click()
  const compactCal = root.locator('[data-personal-calendar="compact"]')
  await compactCal.waitFor()
  await compactCal.locator('.pmw-fc-host').waitFor()
  await compactCal.getByText('当天暂无安排').waitFor()

  // 1. Create a calendar event right from Today's calendar
  await compactCal.getByRole('button', { name: '＋ 安排日程' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  await dialog.getByPlaceholder(/和王老师讨论实验/).fill('上午论文精读与复盘')
  await dialog.locator('input[type="time"]').first().fill('09:30')
  await dialog.getByRole('button', { name: '1.5小时' }).click()
  await dialog.getByPlaceholder(/502会议室/).fill('305实验室')
  await dialog.getByRole('button', { name: '加入日历' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await compactCal.getByText(/上午论文精读与复盘/).first().waitFor()

  for (const [title, start] of [['清晨出发', '00:15'], ['夜间返程', '23:30']]) {
    await compactCal.getByRole('button', { name: '＋ 安排日程' }).click()
    await dialog.getByPlaceholder(/和王老师讨论实验/).fill(title)
    await dialog.locator('input[type="time"]').first().fill(start)
    await dialog.getByRole('button', { name: '加入日历' }).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  await compactCal.getByText('23:30–次日 00:30', { exact: true }).waitFor()
  assert.deepEqual(await compactCal.locator('.pmw-entry-day .pmw-fc-chip-title').allTextContents(), [
    '清晨出发', '上午论文精读与复盘', '夜间返程',
  ])
  await assertOverviewFits(compactCal, 'Day overview')
  await assertNoHorizontalOverflow(page, 'Today Day calendar')
  await shot(page, '01-today-day-light.png')

  await compactCal.getByRole('button', { name: '下一周期' }).click()
  await compactCal.getByText('前一日 23:30–00:30', { exact: true }).waitFor()
  await compactCal.getByRole('button', { name: '今天', exact: true }).click()
  await compactCal.getByRole('button', { name: '时间轴', exact: true }).click()
  await compactCal.locator('.pmw-fc-tg-card').first().waitFor()
  await compactCal.getByRole('button', { name: '返回概览' }).click()
  await compactCal.locator('.pmw-entry-day').first().waitFor()

  // Verify Left-Right layout (calendar strictly on left, focus/radar on right) AND 0px shift across Day/Week/Month/List
  const calCard = root.locator('.pmw-today-cal-card')
  const viewSwitch = compactCal.getByRole('group', { name: '日历视图切换' })
  const focusCard = root.locator('.pmw-today-focus-card')
  const radarCol = root.locator('.pmw-col-radar')
  const baseCardBox = await calCard.boundingBox()
  const baseSwitchBox = await viewSwitch.boundingBox()
  const baseFocusBox = await focusCard.boundingBox()
  const baseRadarBox = await radarCol.boundingBox()
  assert.ok(
    baseCardBox.x + baseCardBox.width <= baseRadarBox.x + 2 && Math.abs(baseCardBox.y - baseRadarBox.y) <= 2,
    `Today page must use left-calendar / right-panel layout (cal=${JSON.stringify(baseCardBox)}, radar=${JSON.stringify(baseRadarBox)})`,
  )

  for (const label of ['周', '月', '列表', '日']) {
    await viewSwitch.getByRole('button', { name: label, exact: true }).click()
    await page.waitForTimeout(180)
    const cardBox = await calCard.boundingBox()
    const switchBox = await viewSwitch.boundingBox()
    const focusBox = await focusCard.boundingBox()
    const radarBox = await radarCol.boundingBox()
    if (label !== '列表') await assertOverviewFits(compactCal, label)
    assert.ok(
      Math.abs(cardBox.width - baseCardBox.width) <= 1 && Math.abs(cardBox.height - baseCardBox.height) <= 1,
      `Calendar card jumped in "${label}" view: ${JSON.stringify(baseCardBox)} -> ${JSON.stringify(cardBox)}`,
    )
    assert.ok(
      Math.abs(switchBox.x - baseSwitchBox.x) <= 1 && Math.abs(switchBox.y - baseSwitchBox.y) <= 1,
      `View-switch controls jumped in "${label}" view: ${JSON.stringify(baseSwitchBox)} -> ${JSON.stringify(switchBox)}`,
    )
    assert.ok(
      Math.abs(focusBox.x - baseFocusBox.x) <= 1 && Math.abs(focusBox.y - baseFocusBox.y) <= 1 && Math.abs(radarBox.x - baseRadarBox.x) <= 1,
      `Right-column cards jumped in "${label}" view: focus ${JSON.stringify(baseFocusBox)}->${JSON.stringify(focusBox)}`,
    )
    if (label === '周') {
      assert.equal(await compactCal.locator('.pmw-fc-dayhdr').count(), 7)
      await compactCal.locator('.pmw-entry-week').getByText('夜间返程').waitFor()
      await assertNoHorizontalOverflow(page, 'Today Week left-column calendar')
      await shot(page, '02-today-week-wide.png')
    }
  }

  // 2. Open Agent Chat Window, verify ✦ 安排日程 quick action, and exercise real Agent personal_manager calendar tools
  await page.locator('[data-acw-launcher]').click()
  const pmPanel = page.getByRole('complementary', { name: '个人管家' })
  await pmPanel.waitFor()
  await pmPanel.getByRole('button', { name: '✦ 安排日程' }).waitFor()

  // Switch back to Day view before Agent schedules today's events so both events are visible on Today + Calendar
  await compactCal.getByRole('group', { name: '日历视图切换' }).getByRole('button', { name: '日', exact: true }).click()

  // Extract personal DSH session ID from Agent Chat or create one by triggering the DSH pill
  const dshPill = pmPanel.getByRole('button', { name: 'DSH', exact: true })
  if (await dshPill.isVisible().catch(() => false)) {
    await dshPill.click()
  }
  await page.waitForTimeout(400)

  // Read the active personal session ID via /api/siling.personal view
  const viewRes = await page.evaluate(async () => {
    const r = await fetch('api/siling.personal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: 'native-clipper', op: 'view', force: true }),
    })
    return r.json()
  })
  const personalChatSession = viewRes.chatSessionId
  assert.match(personalChatSession, /^siling-personal-/)

  // Ensure DSH session exists in ctx.agents via uawRpc sessions.create if needed
  await page.evaluate(
    async ({ sid, cwd }) => {
      await fetch('api/uaw.rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'sessions.create',
          params: { providerId: 'dsh', targetId: 'local', sessionId: sid, cwd },
        }),
      })
    },
    { sid: personalChatSession, cwd: tempLib },
  )
  await page.waitForTimeout(300)

  // Invoke real personal_manager tool: schedule (x2 with conflict), calendar query, propose reschedule, context check, AgentHub bridge check
  const probeResp = await page.request.post(new URL('api/siling.test-personal-calendar', page.url()).href, {
    data: { session: personalChatSession, cwd: tempLib, today, tomorrow, nextWeek },
  })
  assert.equal(probeResp.status(), 200, await probeResp.text())
  const probed = await probeResp.json()
  assert.equal(probed.declared, true, 'personal_manager tool must be declared in personal session')
  assert.equal(probed.sched1?.status, '已加入日历', `unexpected sched1: ${JSON.stringify(probed.sched1)}`)
  assert.equal(probed.sched2.conflicts.length, 1, 'overlapping schedule must report 1 conflict')
  assert.ok(probed.cal.events.length >= 3, 'calendar tool must return scheduled events')
  assert.equal(probed.cal.conflicts.length, 1, 'calendar tool must detect 1 time conflict')
  assert.equal(probed.hasUpcomingCtx, true, 'siling:personal context must inject upcomingCalendar14d')
  assert.ok(probed.bridgeEventCount >= 3, 'AgentHub bridge must return calendar events')

  // Wait for UI polling to surface Agent-added events, live sync toast, conflict badge, and Proposal card
  await root.getByText('解决今日日历时间冲突').waitFor({ timeout: 8000 })
  await compactCal.getByText(/和王老师讨论实验/).first().waitFor({ timeout: 8000 })
  await compactCal.getByText(/冲突评审会/).first().waitFor({ timeout: 8000 })
  await compactCal.getByText(/1 处时间冲突/).waitFor({ timeout: 8000 })
  await root.locator('.pmw-cal-agent-toast').waitFor({ timeout: 8000 })

  // Minimize floating chat briefly to capture clean screenshot of Agent sync toast + Proposal + Conflict calendar
  await pmPanel.getByRole('button', { name: /最小化/ }).click()
  await page.waitForTimeout(200)
  await shot(page, '03-agent-sync-and-proposal.png')

  // Adding events or a conflict must not push the toolbar or enlarge the card.
  const toolbarBox = await compactCal.locator('.pmw-cal-toolbar').boundingBox()
  assert.ok(toolbarBox && toolbarBox.height <= 36, `Compact toolbar should stay single-line and tight (got ${toolbarBox?.height}px)`)
  const compactCardBoxNow = await root.locator('.pmw-today-cal-card').boundingBox()
  assert.ok(
    compactCardBoxNow && Math.abs(compactCardBoxNow.height - baseCardBox.height) <= 1,
    `Calendar height changed after scheduling events: ${baseCardBox.height} -> ${compactCardBoxNow?.height}`,
  )

  // Verify delete_item in Proposal is unchecked by default (safety gate)
  const deleteRow = root.locator('.pmw-proposal-list li', { hasText: '示例删除测试' })
  await deleteRow.waitFor()
  assert.equal(await deleteRow.locator('input[type="checkbox"]').isChecked(), false, 'delete_item must be unchecked by default')

  // Apply Agent reschedule proposal -> calendar jumps to tomorrow to show rescheduled 冲突评审会; clicking 今天 confirms 和王老师讨论实验 was NOT deleted!
  await root.getByRole('button', { name: /采纳已选/ }).click()
  await root.getByText('解决今日日历时间冲突').waitFor({ state: 'hidden' })
  await compactCal.getByText(/冲突评审会/).first().waitFor({ timeout: 6000 })
  await compactCal.getByRole('button', { name: '今天', exact: true }).click()
  await compactCal.getByText(/1 处时间冲突/).waitFor({ state: 'hidden', timeout: 6000 })
  await compactCal.getByText(/和王老师讨论实验/).first().waitFor({ timeout: 6000 })

  // 3. Switch to full-viewport 日程日历 tab via 完整日历 ↗
  await compactCal.getByRole('button', { name: /完整日历/ }).click()
  const fullCal = root.locator('[data-personal-calendar="full"]')
  await fullCal.waitFor()
  await page.waitForTimeout(300)

  // Verify unscheduled tray shows our todo and clicking 排期 schedules it
  const tray = fullCal.getByRole('complementary', { name: '待排期事项托盘' })
  await tray.waitFor()
  await tray.getByText('整理消融实验对比表').waitFor()
  await tray.locator('.pmw-cal-drag-card', { hasText: '整理消融实验对比表' }).getByRole('button', { name: '排期' }).click()
  await dialog.waitFor()
  await dialog.locator('input[type="time"]').first().fill('16:30')
  await dialog.getByRole('button', { name: '保存修改' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await fullCal.locator('.pmw-fc-host').getByText(/整理消融实验对比表/).first().waitFor()

  // Verify early-morning 01:30–02:30 event renders cleanly (slotMinTime === '00:00:00')
  await fullCal.getByRole('button', { name: '＋ 安排日程' }).click()
  await dialog.waitFor()
  await dialog.getByPlaceholder(/和王老师讨论实验/).fill('凌晨海外组会')
  await dialog.locator('input[type="time"]').first().fill('01:30')
  await dialog.getByRole('button', { name: '1小时' }).click()
  await dialog.getByRole('button', { name: '加入日历' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await fullCal.locator('.pmw-fc-host').getByText(/凌晨海外组会/).first().waitFor({ state: 'attached' })

  await assertOverviewFits(fullCal, 'Full week')
  await assertNoHorizontalOverflow(page, 'Full calendar week view light')
  await shot(page, '04-full-calendar-week-light.png')

  // Click an existing event on the calendar -> test live conflict warning inside EventEditorModal -> Esc closes cleanly
  await fullCal.locator('.pmw-fc-host').getByText(/和王老师讨论实验/).first().click()
  await dialog.waitFor()
  // Temporarily change start time to 09:30 to verify live conflict warning against 上午论文精读与复盘
  await dialog.locator('input[type="time"]').first().fill('09:30')
  await dialog.getByText(/时间冲突提醒/).waitFor()
  await shot(page, '05-event-editor-modal-conflict.png')
  // Press Esc to cancel without saving bad conflict time
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  // Test Month view and List view
  await fullCal.getByRole('group', { name: '日历视图切换' }).getByRole('button', { name: '月', exact: true }).click()
  await page.waitForTimeout(250)
  await fullCal.locator('.pmw-fc-host').getByText(/Cursor Pro/).first().waitFor()
  await assertOverviewFits(fullCal, 'Full month')
  await shot(page, '06-full-calendar-month-light.png')

  // 4. Test Dark Mode (`body[data-ds-dark-theme]`)
  await fullCal.getByRole('group', { name: '日历视图切换' }).getByRole('button', { name: '周', exact: true }).click()
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
  await page.waitForTimeout(300)
  const colorScheme = await fullCal.locator('.pmw-fc-host').getAttribute('data-color-scheme')
  assert.equal(colorScheme, 'dark', 'FullCalendar v7 host must sync data-color-scheme="dark"')
  await shot(page, '07-full-calendar-week-dark.png')

  // 5. Test Narrow viewport (1024×768) + Docked AgentChatWindow squeezed state (back in light mode)
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.locator('[data-acw-launcher]').click()
  await pmPanel.waitFor()
  await pmPanel.getByRole('button', { name: '吸附停靠到右侧' }).click()
  await page.waitForTimeout(350)
  await assertNoHorizontalOverflow(page, 'Narrow 1024x768 docked full calendar')
  await assertOverviewFits(fullCal, 'Narrow docked week')
  await shot(page, '08-narrow-docked-calendar.png')

  // 6. Reload persistence check
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.reload()
  await root.waitFor()
  await root.locator('[data-personal-calendar="full"]').waitFor()
  await root.locator('.pmw-fc-host').getByText(/和王老师讨论实验/).first().waitFor()
  await root.locator('.pmw-fc-host').getByText(/上午论文精读与复盘/).first().waitFor()

  // A busy last day of a six-row month must still fit in a short Today card.
  if (await pmPanel.isVisible()) await pmPanel.getByRole('button', { name: /最小化/ }).click()
  await nav.getByRole('button', { name: /今日/ }).click()
  await page.setViewportSize({ width: 760, height: 560 })
  const monthEnd = '2026-03-31'
  await compactCal.getByRole('button', { name: '＋ 安排日程' }).click()
  await dialog.getByPlaceholder(/和王老师讨论实验/).fill('月底汇总')
  await dialog.locator('input[type="date"]').first().fill(monthEnd)
  await dialog.getByRole('button', { name: '加入日历' }).click()
  await dialog.waitFor({ state: 'hidden' })
  for (const hour of ['06', '07', '08', '09', '11', '12', '13', '14', '19', '22']) {
    const response = await page.request.post(new URL('api/siling.personal', page.url()).href, {
      data: { session: personalChatSession, op: 'scheduleEvent', event: {
        title: `月底安排 ${hour}`, dueDate: monthEnd, dueTime: hour + ':15', durationMin: 30,
      } },
    })
    assert.ok(response.ok())
  }
  await viewSwitch.getByRole('button', { name: '月', exact: true }).click()
  const monthCells = compactCal.locator('[role="cell"][data-date]')
  const lastCell = monthCells.last()
  await compactCal.getByText(/当月 \d+ 项安排/).waitFor()
  const syncNotice = root.getByRole('button', { name: '关闭同步提示' })
  if (await syncNotice.isVisible()) await syncNotice.click()
  assert.equal(await monthCells.count(), 31)
  assert.equal(await lastCell.getAttribute('data-date'), monthEnd)
  await assertOverviewFits(compactCal, 'Six-row month in a short window')
  await assertNoHorizontalOverflow(page, 'Short window with month overview')
  const more = lastCell.getByRole('button').filter({ hasText: /^\+\d+/ })
  await more.waitFor()
  const monthEndBox = await more.boundingBox()
  const mobileNav = await root.locator('.lw-ws-switch').boundingBox()
  assert.ok(monthEndBox.y + monthEndBox.height <= mobileNav.y + 1, 'Month end must be visible above the mobile navigation')
  await shot(page, '09-busy-month-compact.png')
  await more.click()
  const dayDetails = page.locator(`[role="dialog"][data-date="${monthEnd}"]`)
  await dayDetails.getByText('月底安排 22', { exact: true }).click()
  await dialog.getByRole('heading', { name: '编辑日程安排' }).waitFor()
  await dialog.getByRole('button', { name: '关闭日程窗口' }).click()

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`)
  console.log('Passed: Personal Manager Calendar E2E (Today compact/wide, Full Calendar, Unscheduled tray, Event modal conflict + Esc, Agent schedule/calendar/propose sync, Light/Dark, Narrow Docked, Reload).')
} catch (err) {
  if (pageErrors.length) console.error('Page errors:', pageErrors)
  throw err
} finally {
  await browser?.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true }).catch(() => {})
}
