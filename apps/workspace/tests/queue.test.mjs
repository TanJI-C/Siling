import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, rm, cp } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { library as source } from './library-root.mjs'
import { queueCommand, registerQueue } from '../workspace/library/queue.mjs'

async function setup(t) {
  const temp = await mkdtemp(join(tmpdir(), 'reading-queue-')),
    root = join(temp, 'Library'),
    folder = join(root, 'papers/待读'),
    file = join(folder, '待读清单.md')
  t.after(() => rm(temp, { recursive: true, force: true }))
  await mkdir(folder, { recursive: true })
  const before =
    '# 待读清单\n\n## 我的清单\n\n<!-- 保留 -->\n\n### 2026-10-04\n\n- [x] [Existing](https://arxiv.org/abs/2401.00001)（原批注） · 读完于 2026-11-01\n\n## 怎样收一条\n\n- [ ] [示例](https://example.org)\n'
  await writeFile(file, before)
  return { temp, root, file, before, run: (args) => queueCommand(root, args) }
}

test('promotes links in place, preserves uploads and annotations, serializes batches', async (t) => {
  const { temp, file, root, before, run } = await setup(t)
  const pdf = join(temp, 'Same name.pdf'),
    second = join(temp, 'two.pdf')
  await writeFile(pdf, 'first PDF')
  await writeFile(second, 'another PDF')
  const task = {
    op: 'add',
    title: 'Existing',
    url: 'https://alphaxiv.org/pdf/2401.00001v3',
    files: [{ path: pdf, name: 'Same name.pdf' }],
    related: [
      {
        title: 'Supplement',
        url: 'https://arxiv.org/abs/2401.99999',
        files: [{ path: second, name: 'Same name.pdf' }],
      },
    ],
  }
  await run(task)
  await run(task)
  let rows = await run({ op: 'list' })
  assert.equal(rows.length, 1)
  assert.ok(rows[0].done)
  assert.match(await readFile(file, 'utf8'), /（原批注） · 读完于 2026-11-01/)
  const main = rows[0].primary.findIndex((s) => s.file),
    related = rows[0].related.findIndex((s) => s.file)
  for (const [group, index, content] of [
    ['primary', main, 'first PDF'],
    ['related', related, 'another PDF'],
  ]) {
    const path = await run({ op: 'material', id: rows[0].id, group, index })
    assert.equal(await readFile(path, 'utf8'), content)
  }
  await run({ op: 'mark', id: rows[0].id, done: false })
  await Promise.all(
    ['A', 'B', 'C'].map((title) => run({ op: 'add', title, url: 'https://example.org/' + title })),
  )
  rows = await run({ op: 'list' })
  assert.equal(rows.length, 4)
  assert.ok(rows.every((r) => !r.done))
  assert.equal((await readFile(file, 'utf8')).split('## 怎样收一条')[1], before.split('## 怎样收一条')[1])
  const entry = resolve(root, 'papers/待读', rows.find((r) => r.title === 'Existing').target)
  await writeFile(entry, (await readFile(entry, 'utf8')) + '\n- [Outside](<../../../../.hidden>)\n')
  await assert.rejects(
    run({ op: 'material', id: rows.find((r) => r.title === 'Existing').id, group: 'related', index: 2 }),
  )
})

test('paper notes link to catalog IDs, ignore secondary papers, retain external note sources and replay', async (t) => {
  const { root, temp, run } = await setup(t)
  await cp(join(source, 'services/library-api/backend'), join(root, 'services/library-api/backend'), { recursive: true })
  await mkdir(join(root, 'data/runtime'), { recursive: true })
  const db = join(root, 'data/runtime/siling.db')
  execFileSync(
    'python3',
    ['-m', 'backend.cli', '--db', db, 'ingest', '--id', 'arxiv:2401.00001', '--title', 'Existing'],
    { cwd: root, env: { ...process.env, PYTHONPATH: join(root, 'services/library-api') } },
  )
  const f = join(temp, 'my notes.md')
  await writeFile(f, 'notes')
  await run({
    op: 'add',
    title: 'Commentary',
    url: 'https://example.org/comment',
    related: [{ title: 'Secondary', url: 'https://arxiv.org/abs/2401.00222' }],
  })
  const row = (await run({ op: 'list' })).find((r) => r.title === 'Existing')
  await run({ op: 'mark', id: row.id, done: false })
  const fields = {
    op: 'organize',
    title: 'The paper',
    url: 'https://alphaxiv.org/pdf/2401.00001v2',
    body: 'notes with evidence',
    files: [{ path: f }],
  }
  await assert.rejects(run({ ...fields, paperId: 'unknown-id' }))
  assert.ok((await run({ op: 'list' })).every((r) => !r.done))
  const receipt = await run(fields)
  assert.equal((await run(fields)).noteId, receipt.noteId)
  const state = (await run({ op: 'list' })).find((r) => r.title === 'Existing')
  assert.ok(state.done)
  assert.deepEqual(state.noteIds, [receipt.noteId])
  const result = JSON.parse(
    execFileSync('python3', ['-m', 'backend.cli', '--db', db, 'notes', 'show', receipt.noteId], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: join(root, 'services/library-api') },
    }),
  )
  assert.deepEqual(result.data.note.paper_ids, ['arxiv:2401.00001'])
  const noteFile = result.data.note.sources.find((s) => s.label === 'my notes.md').path
  assert.equal(await readFile(noteFile, 'utf8'), 'notes')
  assert.equal(
    (await run({ ...fields, title: 'Secondary', url: 'https://arxiv.org/abs/2401.00222' })).matched,
    null,
  )
  assert.equal((await run({ op: 'list' })).find((r) => r.title === 'Commentary').done, false)
})

test('Agent task uses the user-provided file path, rejects unrelated files and other modes', async (t) => {
  const { root, temp } = await setup(t)
  const provided = join(temp, 'user paper.pdf')
  await writeFile(provided, 'user-selected')
  const session = {
    id: 'siling-add-00000000-0000-4000-8000-000000000000',
    deriveMessages: () => [
      {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请收下 "' + provided + '"' }],
      },
    ],
  }
  let tool
  registerQueue(
    {
      systemPrompt: { context() {} },
      connection: { fetch: { register() {} } },
      tools: {
        register(v) {
          tool = v
        },
      },
    },
    { root },
    () => true,
  )
  const execute = (input) => tool.execute(input, { agent: { session } })
  assert.equal(
    JSON.parse(await execute({ action: 'add', title: 'Local paper', files: [provided] })).status,
    '已整理',
  )
  await assert.rejects(
    execute({ action: 'add', title: 'Hidden', files: [join(dirname(provided), 'private.pdf')] }),
    /用户明确/,
  )
  await assert.rejects(execute({ action: 'organize', title: 'Not here' }), /对应/)
})
