import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { StorageHost } from '../workspace/personal/storage-host.mjs'

test('storage worker handles simulated external volumes, changing files and recovery', async () => {
  await promisify(execFile)('python3', ['-B', fileURLToPath(new URL('./personal_storage_test.py', import.meta.url))])
})

const req = (host = '127.0.0.1') => new Request('http://' + host + '/api/siling.personal', {
  method: 'POST', headers: { 'content-type': 'application/json', host, origin: 'http://' + host },
})

test('storage GUI consumes session-scoped plans once and refuses remote and direct calls', async () => {
  const host = new StorageHost('/unused')
  const commands = []
  host.invoke = async q => {
    commands.push(q)
    return q.op === 'prepare' ? { action: 'trash', items: [{ id: 'original' }] } : {}
  }
  const call = (op, more = {}, session = 'one') => host.handle(req(), session, { op, ...more })
  const action = { action: 'trash', approved: true }
  await assert.rejects(host.handle(req('example.org'), 'one', { op: 'view' }), /本机/)
  await assert.rejects(call('trash', action))
  await assert.rejects(call('confirm', { ...action, plan: { items: [] } }))
  const preview = await call('prepare', action)
  await assert.rejects(call('confirm', { ...action, token: preview.token }, 'two'))
  const next = await call('prepare', action)
  await call('mark', { field: 'keep' })
  await assert.rejects(call('confirm', { ...action, token: next.token }))
  const last = await call('prepare', action)
  await call('confirm', { ...action, token: last.token, plan: { items: [] } })
  assert.deepEqual(commands.at(-1).plan.items, [{ id: 'original' }])
  await assert.rejects(call('confirm', { ...action, token: last.token }))
  assert.equal(commands.filter(q => q.op === 'confirm').length, 1)
})

test('storage host opens without an external disk, tracks daily alerts, and exposes a redacted summary', async t => {
  const root = await mkdtemp(join(tmpdir(), 'storage-host-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const host = new StorageHost(root)
  const call = (op, more) => host.handle(req(), 'one', { op, ...more })
  const data = await call('view')
  assert.equal(data.config.days, 90)
  assert.equal(data.config.reserve, 5)
  assert.equal(data.drive.online, false)
  assert.equal(data.config.auto, false)
  await call('settings', { config: { warning: 1000000 } })
  assert.ok((await call('warning')).low)
  assert.equal((await call('warning')).low, false)
  const summary = await host.invoke({ op: 'summary' })
  assert.equal(summary.index, undefined)
  assert.equal(summary.copy.bytes, 0)
  assert.match(summary.trip, /指定工作目录/)
})
