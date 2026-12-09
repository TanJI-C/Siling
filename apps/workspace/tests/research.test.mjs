import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PaperIndex } from '../paper-index/index.mjs'
import {
  Research,
  paperIdFromSession,
  registerResearch,
  resolvePaperSession,
  sessionFor,
} from '../workspace/library/research.mjs'
import { hash } from '../workspace/library/paper-catalog.mjs'

test('paper actions fence canceled runs, concurrent edits and evidence paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'paper-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const work = new Research(new PaperIndex(root), {})
  const id = hash('arxiv:2401.12345'),
    paper = {
      id,
      title: 'Reading',
      paperId: 'arxiv:2401.12345',
      urls: [],
      meta: {},
      tags: [],
      managed: [],
      queue: [],
      archive: [],
    }
  work.catalog.items.set(id, paper)
  work.catalog.expires = Infinity
  const act = (op, args) => work.apply({ paper: id, op, ...args })
  const one = await act('begin', { kind: 'impression' })
  await assert.rejects(act('begin', { kind: 'deep' }), /运行中/)
  await act('cancel', { run: one.run })
  await assert.rejects(act('publish', { run: one.run, result: { body: 'late' } }), /已结束/)
  const two = await act('begin', { kind: 'impression' })
  await act('publish', { run: two.run, result: { body: 'New impression' } })
  const initial = await act('detail')
  assert.equal(initial.impression, 'New impression')
  await act('fail', { run: two.run, error: 'turn has ended' })
  assert.equal((await act('detail')).state.rev, initial.state.rev)
  const outcomes = await Promise.allSettled(
    ['A', 'B'].map((text) =>
      act('insight', { rev: initial.state.rev, insight: { type: '待验证假设', text } }),
    ),
  )
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal((await act('detail')).state.insights.length, 1)
  const restart = new Research(new PaperIndex(root), {})
  assert.equal((await restart.state(id)).task.id, two.run)
  const pdf = join(root, 'papers/source.pdf'),
    other = join(root, 'other.pdf')
  await mkdir(join(root, 'papers'))
  await writeFile(other, 'unrelated')
  await symlink(other, pdf)
  assert.equal(await work.catalog.safe(pdf, ['.pdf'], ['papers']), null)
  assert.equal(await readFile(other, 'utf8'), 'unrelated')
})

test('a paper change during a catalog scan is visible to callers waiting on that scan', async () => {
  const catalog = new Research(new PaperIndex('/unused'), {}).catalog
  let release, scans = 0
  const pending = new Promise((resolve) => { release = resolve })
  catalog.scan = async () => {
    scans++
    if (scans === 1) await pending
  }
  const first = catalog.refresh()
  catalog.invalidate()
  const refreshed = catalog.refresh(true)
  release()
  await Promise.all([first, refreshed])
  await catalog.refresh()
  assert.equal(scans, 2)
})

test('PDF reading reuses neighbouring pages and searches past the preview for later matches', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'paper-pages-')))
  const oldPath = process.env.PATH
  t.after(async () => {
    process.env.PATH = oldPath
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, 'papers'))
  await writeFile(join(root, 'papers/source.pdf'), 'fixture')
  await writeFile(join(root, 'pdfinfo'), '#!/bin/sh\necho "Pages: 12"\n', { mode: 0o755 })
  await writeFile(join(root, 'pdftotext'), '#!' + process.execPath + '\n' + `
    const args = process.argv.slice(2)
    const bound = (flag, fallback) => args.includes(flag) ? Number(args[args.indexOf(flag) + 1]) : fallback
    const first = bound('-f', 1), last = bound('-l', 12)
    require('fs').appendFileSync(${JSON.stringify(join(root, 'ranges'))}, first + '-' + last + '\\n')
    for (let page = first; page <= last; page++)
      process.stdout.write('common ' + page + (page === 11 ? ' appendix' : '') + '\\f')
  `, { mode: 0o755 })
  process.env.PATH = root + ':' + oldPath
  const catalog = new Research(new PaperIndex(root), {}).catalog
  const paper = { archive: [], queue: [], urls: [], managed: [{ sources: [{ kind: 'file', path: 'papers/source.pdf' }] }] }
  const first = await catalog.original(paper)
  assert.equal(first.total, 12)
  assert.equal(first.items[0].text, 'common 1')
  assert.equal((await catalog.original(paper, 2)).items[0].locator, 'PDF 第 2 页')
  assert.deepEqual((await catalog.original(paper, 1, 'COMMON')).items.map((unit) => unit.at), [1, 2, 3, 4, 5, 6])
  assert.equal((await catalog.original(paper, 1, 'appendix')).items[0].at, 11)
  assert.equal((await catalog.original(paper, 12)).items[0].text, 'common 12')
  assert.equal(await readFile(join(root, 'ranges'), 'utf8'), '1-8\n1-12\n')
})

test('registerResearch cancel op aborts the live agent and marks the task canceled', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'paper-cancel-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const routes = {}
  const canceled = []
  const paperId = hash('arxiv:2401.12345')
  const sid = sessionFor(paperId)
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    systemPrompt: { context: () => {} },
    tools: { register: () => {} },
    sessions: new Map(),
    agents: new Map([
      [
        sid,
        {
          cancel(cause) {
            canceled.push(cause)
          },
        },
      ],
    ]),
  }
  const index = new PaperIndex(root)
  const work = new Research(index, mockCtx)
  work.catalog.items.set(paperId, {
    id: paperId,
    title: 'Cancelable Paper',
    paperId: 'arxiv:2401.12345',
    urls: [],
    meta: {},
    tags: [],
    managed: [],
    queue: [],
    archive: [],
  })
  work.catalog.expires = Infinity
  registerResearch(mockCtx, index, () => true, () => {}, undefined, { work })
  const post = async (op, args = {}) =>
    (
      await routes['/api/siling.research'].fetch(
        new Request('http://local/api/siling.research', {
          method: 'POST',
          body: JSON.stringify({ session: 'browser', op, paper: paperId, ...args }),
        }),
      )
    ).json()

  const started = await post('begin', { kind: 'impression' })
  assert.ok(started.run)
  const stopRes = await post('cancel', { run: started.run })
  assert.equal(stopRes.canceled, true)
  assert.deepEqual(canceled, [{ kind: 'user' }])
  const detail = await post('detail')
  assert.equal(detail.state.task.status, 'canceled')
  // Duplicate cancel is a no-op and does not re-cancel the agent.
  const second = await post('cancel', { run: started.run })
  assert.equal(second.canceled, undefined)
  assert.equal(canceled.length, 1)
  // Dismissing a canceled task clears the persisted banner cleanly.
  const dismissed = await post('dismissTask', { run: started.run })
  assert.equal(dismissed.dismissed, true)
  assert.equal((await post('detail')).state.task, undefined)
})

test('registerResearch supports multiple paper session threads per paper', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'paper-multi-thread-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const index = new PaperIndex(root)
  const paperId = hash('arxiv:2505.99999')
  const primarySid = sessionFor(paperId)
  const extraSid = `${primarySid}-11111111-2222-3333-4444-555555555555`
  assert.equal(paperIdFromSession(primarySid), paperId)
  assert.equal(paperIdFromSession(extraSid), paperId)
  assert.equal(paperIdFromSession('siling-general-11111111-2222-3333-4444-555555555555'), '')
  assert.equal(resolvePaperSession(paperId, extraSid), extraSid)
  assert.equal(resolvePaperSession(paperId, 'siling-paper-000000000000000000000000'), primarySid)

  const routes = {}
  const contexts = {}
  const tools = {}
  const canceled = []
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    systemPrompt: { context: (c) => { contexts[c.name] = c } },
    tools: { register: (tool) => { tools[tool.name] = tool } },
    agents: {
      get: (sid) => ({ cancel: (reason) => canceled.push({ sid, reason }) }),
    },
    sessions: {
      get: (sid) => (sid === extraSid ? { id: extraSid } : null),
    },
    sessionQuery: {
      listSessions: async () => [{ header: { id: extraSid } }],
      readSession: async (sid) => ({
        events:
          sid === extraSid
            ? [{ seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'extra thread question' }] } }]
            : [],
      }),
    },
  }
  const work = new Research(index, mockCtx)
  work.catalog.items.set(paperId, {
    id: paperId,
    title: 'Multi-Thread Paper',
    paperId: 'arxiv:2505.99999',
    urls: [],
    meta: {},
    tags: [],
    managed: [],
    queue: [],
    archive: [],
  })
  work.catalog.expires = Infinity
  registerResearch(mockCtx, index, () => true, () => {}, undefined, { work })

  const post = async (op, args = {}) =>
    (
      await routes['/api/siling.research'].fetch(
        new Request('http://local/api/siling.research', {
          method: 'POST',
          body: JSON.stringify({ session: 'browser', op, paper: paperId, ...args }),
        }),
      )
    ).json()

  assert.equal((await post('sessionExists', { chat: primarySid })).exists, false)
  assert.equal((await post('sessionExists', { chat: extraSid })).exists, true)

  const disc = await post('discussion', { chat: extraSid })
  assert.equal(disc.total, 1)
  assert.equal(disc.items[0].text, 'extra thread question')

  const started = await post('begin', { kind: 'impression', chat: extraSid })
  await post('cancel', { run: started.run, chat: extraSid })
  assert.deepEqual(canceled, [{ sid: extraSid, reason: { kind: 'user' } }])

  const promptText = contexts['siling:paper'].text({ agent: { session: { id: extraSid } } })
  assert.match(promptText, new RegExp(paperId))

  const toolOut = JSON.parse(
    await tools.siling_research.execute({ op: 'discussion' }, { agent: { session: { id: extraSid } } }),
  )
  assert.equal(toolOut.items[0].text, 'extra thread question')
})
