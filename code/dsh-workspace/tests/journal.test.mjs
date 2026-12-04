import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, realpath, readFile, writeFile, symlink, rm } from 'node:fs/promises'
import { Journal } from '../workspace/journal.mjs'
import { registerJournal } from '../workspace/journal-host.mjs'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'library-journal-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const j = new Journal(root)
  for (const dir of ['每日日志', '专题笔记', '外部资料', 'attachments'])
    await mkdir(join(j.base, dir), { recursive: true })
  const id = '每日日志/2026-11-26.md',
    topic = '专题笔记/RL Infra.md'
  await writeFile(
    join(j.base, id),
    '观察 [[RL Infra]]。 ![[x y.png]]\n\n' +
      '[对照](<../专题笔记/RL Infra.md#条件>)\n\n' +
      '[笔记](<../../data/user/notes/views/note-123.md>)\n\n[原文](https://arxiv.org/pdf/2401.12345#page=9)\n',
  )
  await writeFile(join(j.base, topic), '## 条件\n\n保持预算相同。')
  await writeFile(join(j.base, 'attachments/x y.png'), 'asset')
  return { root, j, id, topic }
}
test('journal resolves real Markdown and wiki links, backlinks, search and registered assets', async (t) => {
  const { j, id, topic, root } = await fixture(t)
  await writeFile(join(root, 'private.txt'), 'private')
  await symlink(join(root, 'private.txt'), join(j.base, 'attachments/escape.txt'))
  const c = await j.catalog(),
    d = j.detail(c, id)
  assert.equal(d.links['RL Infra'].id, topic)
  assert.equal(Object.values(d.links).find((x) => x?.anchor)?.anchor, '条件')
  assert.equal(Object.values(d.links).find((x) => x?.kind === 'note').id, 'note-123')
  assert.equal(Object.values(d.links).find((x) => x?.kind === 'web').paper, 'arxiv:2401.12345')
  assert.equal(d.links['x y.png'].image, true)
  assert.equal(j.detail(c, topic).backlinks[0].id, id)
  assert.equal(j.list(c, '预算')[0].id, topic)
  assert.equal((await j.asset('attachments/x y.png')).bytes.toString(), 'asset')
  for (const file of ['attachments/escape.txt', 'attachments/../../private.txt', '每日日志/2026-11-26.md'])
    await assert.rejects(j.asset(file))
})
test('journal creates today once and preserves external and concurrent edits', async (t) => {
  const { j, id } = await fixture(t)
  const today = j.today()
  assert.equal(j.detail(await j.catalog(), today).exists, false)
  assert.deepEqual(
    (await Promise.allSettled(['first', 'second'].map((x) => j.save(today, null, x))))
      .map((x) => x.status)
      .sort(),
    ['fulfilled', 'rejected'],
  )
  const before = j.detail(await j.catalog(), id)
  await writeFile(join(j.base, id), 'edited elsewhere')
  await assert.rejects(j.save(id, before.revision, 'stale'), /已变化/)
  assert.equal(await readFile(join(j.base, id), 'utf8'), 'edited elsewhere')
  await assert.rejects(j.save('../escape.md', null, 'should fail'))
  const after = j.detail(await j.catalog(), id)
  await j.save(id, after.revision, after.body + '\n追加')
  assert.match(await readFile(join(j.base, id), 'utf8'), /edited elsewhere\n追加/)
})
test('journal agent can propose for its own view and GUI alone confirms writes', async (t) => {
  const { j, root, id } = await fixture(t)
  const routes = {},
    sessions = ['library-journal-' + crypto.randomUUID(), 'library-journal-' + crypto.randomUUID()]
  let tool, context
  registerJournal(
    {
      connection: {
        fetch: {
          register: (r) => {
            routes[r.path] = r
          },
        },
      },
      tools: {
        register: (r) => {
          tool = r
        },
      },
      systemPrompt: {
        context: (r) => {
          context = r
        },
      },
    },
    { root },
    (s) => s?.cwd === root,
    (s) => {
      assert.equal(s, 'browser')
    },
  )
  const web = async (chat, op, args = {}) =>
    (
      await routes['/api/library.journal'].fetch(
        new Request('http://local/api/library.journal', {
          method: 'POST',
          body: JSON.stringify({ chat, session: 'browser', op, ...args }),
        }),
      )
    ).json()
  const [one, two] = sessions,
    agent = { session: { id: one, cwd: root } }
  await web(one, 'context', { id, selection: '观察' })
  assert.match(context.text({ agent }), /观察/)
  const snapshot = () => JSON.parse(context.text({ agent }).split('\n').at(-1))
  const excerpts = [{ id, text: '观察' }, { id: '专题笔记/RL Infra.md', text: '保持预算相同。' }]
  await web(one, 'context', { id, excerpts, version: 2 })
  await web(one, 'context', { id, excerpts: [], version: 1 })
  assert.deepEqual(snapshot(), { id, selection: '', excerpts })
  assert.match((await web(one, 'context', { id, excerpts: [{ id, text: '字'.repeat(4001) }] })).error, /4000/)
  assert.deepEqual(snapshot(), { id, selection: '', excerpts })
  assert.equal(context.text({ agent: { session: { id: two, cwd: root } } }), '')
  await tool.execute({ action: 'propose', text: '新假设' }, { agent })
  const v = await web(one, 'view', { id })
  assert.equal(v.proposal.text, '新假设')
  assert.equal((await web(two, 'view', { id })).proposal, null)
  assert.equal((await web(two, 'paperLinks', { paper: 'arxiv:2401.12345' }))[0].id, id)
  assert.doesNotMatch(await readFile(join(j.base, id), 'utf8'), /新假设/)
  await assert.rejects(tool.execute({ action: 'save', id }, { agent }))
  assert.ok(
    (await web(one, 'save', { id, revision: v.doc.revision, body: v.doc.body + '\n' + v.proposal.text }))
      .revision,
  )
  await web(one, 'dismiss', { proposalId: v.proposal.key })
  assert.equal((await web(one, 'view', { id })).proposal, null)
})
