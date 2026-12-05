import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { queueFixture } from './queue-browser.mjs'

export async function newsFixture(temp, library, dsh) {
  const fixture = await queueFixture(temp, library, dsh)
  const home = join(temp, 'test-codex')
  const task = join(home, 'automations/fixture-news')
  await mkdir(task, { recursive: true })
  await writeFile(join(task, 'automation.toml'), [
    'id = "fixture-news"', 'kind = "cron"', 'name = "测试日报计划"', 'status = "ACTIVE"',
    'rrule = "FREQ=DAILY;BYHOUR=12;BYMINUTE=0"', 'prompt = "data/output/codex archive-report"',
    'cwds = [' + JSON.stringify(fixture.root) + ']',
  ].join('\n'))
  const base = join(fixture.root, 'data/output/codex')
  for (const date of ['2026-11-01', '2026-11-02']) {
    await mkdir(join(base, date), { recursive: true })
    await writeFile(join(base, date, 'report.md'), '# 日报 ' + date + '\n\n[原始报道](https://example.org/news)')
  }
  await writeFile(join(base, 'source-health.json'), JSON.stringify({ sources: { reddit: { state: 'needs_repair' } } }))
  return { ...fixture, api: 'http://127.0.0.1:1', codexHome: home }
}

export async function newsBrowser(page, root) {
  const nav = root.getByRole('navigation', { name: '论文库导航' })
  await nav.getByRole('button', { name: '每日资讯' }).click()
  const main = root.getByRole('main', { name: '每日资讯' })
  const btn = (name) => main.getByRole('button', { name, exact: true })
  const reader = main.getByRole('region', { name: '日报正文' })
  await reader.getByRole('heading', { name: '日报 2026-11-02' }).waitFor()
  assert.equal(await reader.getByRole('link', { name: '原始报道' }).getAttribute('href'), 'https://example.org/news')
  await btn('标为已读').click()
  await btn('标为未读').waitFor()
  await btn('收藏日报').click()
  await btn('取消收藏').waitFor()
  await btn('收藏').click()
  assert.equal(await main.locator('.nw-dates button').count(), 1)
  await btn('全部').click()
  await main.getByRole('searchbox').fill('11-01')
  await reader.getByRole('heading', { name: '日报 2026-11-01' }).waitFor()
  await btn('讨论本期').click()
  const pane = root.locator('[data-conversation-kind="main"]')
  await pane.locator('[data-composer-input]').waitFor()
  const session = await pane.locator('[data-conversation-session]').getAttribute('data-conversation-session')
  const probe = await page.request.post(new URL('api/library.test-news', page.url()).href, { data: { session } })
  const context = await probe.json()
  assert.match(context.snapshot, /2026-11-01/)
  assert.match(JSON.stringify(context.result), /原始报道/)
  await root.getByRole('button', { name: '最小化聊天窗口' }).click()
  await btn('采集与任务').click()
  assert.equal(await main.getByRole('link', { name: '在 Codex 中管理任务' }).getAttribute('href'),
    'codex://automations/fixture-news?automationSource=local&edit=true')
  await main.getByText('待修复', { exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await btn('日报').click()
  await btn('浏览日报 · 1').click()
  await main.getByRole('searchbox').fill('')
  await main.locator('.nw-dates button').filter({ hasText: '2026-11-02' }).click()
  await reader.getByRole('heading', { name: '日报 2026-11-02' }).waitFor()
  assert.equal(await main.locator('.nw-index').isVisible(), false)
  await btn('标为未读').waitFor()
  await page.reload()
  await reader.getByRole('heading', { name: '日报 2026-11-02' }).waitFor()
  await btn('取消收藏').waitFor()
  console.log('Passed: daily news, history, search, reading markers, source health, native task link, mobile navigation and reload.')
}
