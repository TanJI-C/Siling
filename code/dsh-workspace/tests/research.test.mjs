import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PaperIndex } from '../paper-index/index.mjs'
import { Research } from '../workspace/research.mjs'
import { hash } from '../workspace/paper-catalog.mjs'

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
