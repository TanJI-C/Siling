import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerNews, newsCommand } from '../workspace/library/news.mjs'

test('news merges archived and local dates, reads editions, and preserves independent markers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'siling-news-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const date = '2026-11-01', older = '2026-08-03', local = '2026-11-02'
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://local')
    let data
    if (url.pathname === '/api/daily-reports') {
      const next = url.searchParams.get('page') === '2'
      data = { items: [{ date: next ? older : date, status: 'partial', paper_count: 2 }], has_more: !next }
    } else if (url.pathname.endsWith(older)) {
      data = { status: 'completed', report: { content: { chapters: { '方法': '测试章节' } } } }
    } else if (url.pathname.endsWith(date)) {
      data = { status: 'partial', report: '# 归档版本' }
    } else { res.writeHead(404); res.end(); return }
    res.end(JSON.stringify({ ok: true, data }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const papers = { root, api: 'http://127.0.0.1:' + server.address().port }
  const run = (q) => newsCommand(papers, q)
  const base = join(root, 'data/output/codex')
  for (const day of [date, local]) {
    await mkdir(join(base, day), { recursive: true })
    await writeFile(join(base, day, 'report.md'), '# 日报\n\n本期提要')
  }
  await writeFile(join(base, date, 'report-123000.md'), '# 第二版')
  await writeFile(join(base, date, 'report-draft.md'), '个人草稿')
  await symlink(join(base, date, 'report-draft.md'), join(base, date, 'report-123001.md'))
  assert.deepEqual((await run({ op: 'list' })).rows.map((r) => r.date), [local, date, older])
  const d = await run({ op: 'read', date })
  assert.equal(d.body, '# 归档版本')
  assert.deepEqual(d.files.sort(), ['report-123000.md','report.md'])
  assert.equal((await run({ op: 'read', date, version: 'report-123000.md' })).body, '# 第二版')
  assert.match((await run({ op: 'read', date: older })).body, /测试章节/)
  assert.equal((await run({ op: 'read', date: local })).status, 'local')
  for (const version of ['../report.md', 'report-draft.md', 'report-123001.md'])
    await assert.rejects(run({ op: 'read', date, version }))
  await assert.rejects(run({ op: 'mark', date: '../escape', field: 'read', value: true }))
  await Promise.all(['read','starred'].map((field) => run({ op: 'mark', date, field, value: true })))
  const marked = (await run({ op: 'list' })).rows.find((r) => r.date === date)
  assert.ok(marked.starred && marked.read)
  await run({ op: 'mark', date, field: 'read', value: false })
  const offline = await newsCommand({ root, api: 'http://127.0.0.1:1' }, { op: 'list' })
  assert.equal(offline.warnings.length, 1)
  assert.equal(offline.rows.find((r) => r.date === date).read, false)
  assert.equal(offline.rows.find((r) => r.date === date).starred, true)
})

test('news coalesces catalog reads, bypasses on refresh, and invalidates marks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'news-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const day = '2026-12-01'
  let calls = 0, title = '第一版'
  const server = createServer((_req, res) => {
    calls++
    res.end(JSON.stringify({ ok: true, data: { items: [{ date: day, title }] } }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  let handler
  registerNews({
    connection: { fetch: { register: (route) => { handler = route.fetch } } },
    systemPrompt: { context() {} }, tools: { register() {} },
  }, { root, api: 'http://127.0.0.1:' + server.address().port }, () => true, () => {})
  const send = async (q) => {
    const response = await handler(new Request('http://local/api/siling.news', { method: 'POST', body: JSON.stringify(q) }))
    assert.equal(response.status, 200)
    return response.json()
  }
  await Promise.all([send({ op: 'list' }), send({ op: 'list' })])
  assert.equal(calls, 1)
  title = '第二版'
  assert.equal((await send({ op: 'list', force: true })).rows[0].title, title)
  await send({ op: 'mark', date: day, field: 'read', value: true })
  assert.equal((await send({ op: 'list' })).rows[0].read, true)
  assert.equal(calls, 3)
})
