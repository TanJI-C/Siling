import test from 'node:test'
import assert from 'node:assert/strict'
import { JournalBuffer } from '../workspace/notes/journal-buffer.mjs'
const initial = { id: 'daily.md', body: 'original', revision: 'r0' }
function memory() {
  const values = new Map()
  return {
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, v),
    removeItem: (k) => values.delete(k),
  }
}
test('rapid edits are saved in order, including typing and undo during an outstanding write', async () => {
  const requests = [],
    resolvers = [],
    storage = memory()
  const buffer = new JournalBuffer(
    'journal',
    initial,
    (op, payload) => {
      assert.equal(op, 'save')
      requests.push(payload)
      return new Promise((done) => resolvers.push(done))
    },
    storage,
  )
  buffer.edit('first')
  const first = buffer.flush()
  buffer.edit('second')
  buffer.edit('original')
  await buffer.flush()
  assert.equal(requests.length, 1)
  resolvers.shift()({ revision: 'r1' })
  await first
  buffer.observe(initial, 0)
  assert.equal(buffer.base, 'first')
  const second = buffer.flush()
  assert.deepEqual([requests[1].revision, requests[1].body], ['r1', 'original'])
  resolvers.shift()({ revision: 'r2' })
  await second
  assert.equal(buffer.text, 'original')
  assert.equal(storage.getItem('journal'), null)
})
test('another writer pauses autosave and recovery keeps both versions', async () => {
  const storage = memory(),
    writes = []
  let remote = initial
  const call = async (op, input) => {
    if (op === 'view') return { doc: remote }
    if (input.revision !== remote.revision) throw Error('changed externally')
    writes.push(input)
    remote = { ...remote, body: input.body, revision: 'r2' }
    return remote
  }
  const buffer = new JournalBuffer('journal', initial, call, storage)
  buffer.edit('我的草稿')
  remote = { ...remote, body: 'external', revision: 'r1' }
  await buffer.flush()
  assert.equal(buffer.conflict.body, 'external')
  assert.equal(buffer.text, '我的草稿')
  const recovered = new JournalBuffer('journal', remote, call, storage)
  assert.equal(recovered.conflict.body, 'external')
  recovered.edit('合并版本')
  await recovered.flush()
  assert.equal(writes.length, 0)
  recovered.resolve(false)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(writes[0].revision, 'r1')
  assert.equal(remote.body, '合并版本')
  assert.equal(storage.getItem('journal'), null)
})
test('opening today or composing text does not create a file; a lost success response is reconciled', async () => {
  const empty = { id: 'today.md', body: '', revision: null }
  let saved = 0
  const buffer = new JournalBuffer(
    'today',
    empty,
    async (op, input) => {
      if (op === 'view') return { doc: { ...empty, body: '输入结束', revision: 'r1' } }
      saved++
      assert.equal(input.revision, null)
      throw Error('connection interrupted')
    },
    memory(),
  )
  await buffer.flush()
  buffer.composing = true
  buffer.edit('输入')
  await buffer.flush()
  assert.equal(saved, 0)
  buffer.edit('输入结束')
  buffer.composing = false
  await buffer.flush()
  assert.equal(saved, 1)
  assert.equal(buffer.dirty, false)
  assert.equal(buffer.revision, 'r1')
})
test('background frontmatter metadata update does not cause false body conflict while typing', async () => {
  const storage = memory()
  const writes = []
  let remote = { id: 'topic.md', body: 'original body', revision: 'raw-r0', bodyRevision: 'body-r0' }
  const call = async (op, input) => {
    if (op === 'view') return { doc: remote }
    assert.equal(input.revision, remote.bodyRevision)
    writes.push(input)
    remote = { ...remote, body: input.body, revision: 'raw-r2', bodyRevision: 'body-r2' }
    return remote
  }
  const buffer = new JournalBuffer('journal-meta', remote, call, storage)
  buffer.edit('original body + typing')
  // Simulate background metadata generation updating YAML frontmatter (raw revision changes, bodyRevision unchanged).
  remote = { ...remote, revision: 'raw-r1' }
  buffer.observe(remote, performance.now())
  assert.equal(buffer.conflict ?? null, null)
  assert.equal(buffer.revision, 'raw-r1')
  assert.equal(buffer.text, 'original body + typing')
  await buffer.flush()
  assert.equal(writes.length, 1)
  assert.equal(buffer.dirty, false)
  assert.equal(buffer.revision, 'raw-r2')
  assert.equal(buffer.bodyRevision, 'body-r2')
})
