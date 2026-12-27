import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentHub } from '../agent-hub/hub.mjs'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 15 } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

function createControllableProvider(
  id,
  { steerWhileRunning = false, interruptDelayMs = 0, interruptMode = 'normal' } = {},
) {
  const sessions = new Map()
  const activeTurns = new Map()
  const sentInputs = []
  const steeredInputs = []
  const interruptedCalls = []
  let failNextSendError = null
  let failNextInterruptError = null
  let currentInterruptMode = interruptMode
  let hostApi = null
  let seq = 1
  let turnSeq = 1

  return {
    id,
    name: `Mock ${id}`,
    shortName: id,
    protocol: 'mock-queue/1.0',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionRename: 'native',
      sessionArchive: 'overlay',
      streaming: true,
      interrupt: true,
      steerWhileRunning,
      interactiveApproval: true,
      userInputRequests: true,
      modelSelection: true,
    },
    _sentInputs: sentInputs,
    _steeredInputs: steeredInputs,
    _interruptedCalls: interruptedCalls,
    _setFailNextSend(err) {
      failNextSendError = err
    },
    _setFailNextInterrupt(err) {
      failNextInterruptError = err
    },
    _setInterruptMode(mode) {
      currentInterruptMode = mode
    },
    _completeTurn(nativeSessionId, status = 'completed', { registerQuestion = false } = {}) {
      const active = activeTurns.get(nativeSessionId)
      if (!active) throw new Error(`No active turn for ${nativeSessionId}`)
      activeTurns.delete(nativeSessionId)
      const rec = sessions.get(nativeSessionId)
      active.turn.status = status
      if (status === 'completed') {
        const reply = {
          id: `${active.turnId}-a`,
          type: 'assistant_message',
          text: `Done: ${active.input.text}`,
          streaming: false,
        }
        active.turn.items.push(reply)
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'item.upsert',
          turnId: active.turnId,
          item: reply,
        })
      }
      if (rec) rec.status = status === 'failed' ? 'error' : 'idle'
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.completed',
        turnId: active.turnId,
        status,
      })
      if (registerQuestion) {
        hostApi?.registerPendingRequest({
          requestId: `ask-${active.turnId}`,
          kind: 'user_input',
          targetId: 'local',
          nativeSessionId,
          nextTurnReply: true,
          title: '需要确认',
          questions: [{ id: 'q1', header: '确认', question: '是否继续？' }],
        })
      }
    },
    init(api) {
      hostApi = api
    },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true, version: '1.0.0' }
    },
    async getConfig() {
      return {
        source: `mock:${id}`,
        current: { model: `${id}-m1`, effort: 'high', mode: 'default' },
        models: [{ id: `${id}-m1`, name: `${id} Model` }],
        efforts: [{ id: 'high', label: 'High' }],
        modes: [{ id: 'default', name: 'Default' }],
        sandboxes: [],
      }
    },
    async listSessions() {
      return [...sessions.values()]
    },
    async createSession({ cwd, title }) {
      const nativeSessionId = `${id}-s-${seq++}`
      const rec = {
        nativeSessionId,
        title: title || `Session ${nativeSessionId}`,
        cwd: cwd || '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: [],
        config: await this.getConfig(),
      }
      sessions.set(nativeSessionId, rec)
      return rec
    },
    async loadSession(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error(`Missing session ${nativeSessionId}`)
      return {
        ...rec,
        turns: rec.turns.map((t) => ({ ...t, items: t.items.map((i) => ({ ...i })) })),
      }
    },
    async sendPrompt(nativeSessionId, input) {
      if (failNextSendError) {
        const err = failNextSendError
        failNextSendError = null
        throw err
      }
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error(`Missing session ${nativeSessionId}`)
      const turnId = `${id}-t-${turnSeq++}`
      const userItem = {
        id: `${turnId}-u`,
        type: 'user_message',
        text: input.text,
        attachments: input.attachments || [],
      }
      const turn = { id: turnId, status: 'running', items: [userItem] }
      rec.turns.push(turn)
      rec.status = 'running'
      sentInputs.push({ nativeSessionId, turnId, input })
      activeTurns.set(nativeSessionId, { turnId, turn, input })

      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [userItem],
      })
      return { turnId }
    },
    async steer(nativeSessionId, input) {
      steeredInputs.push({ nativeSessionId, input })
      return { ok: true }
    },
    async interrupt(nativeSessionId) {
      interruptedCalls.push(nativeSessionId)
      if (failNextInterruptError) {
        const err = failNextInterruptError
        failNextInterruptError = null
        throw err
      }
      if (!activeTurns.has(nativeSessionId)) return
      if (currentInterruptMode === 'hang') return
      const finishStatus = currentInterruptMode === 'race_completed' ? 'completed' : 'interrupted'
      if (interruptDelayMs > 0) {
        setTimeout(() => {
          if (activeTurns.has(nativeSessionId)) {
            this._completeTurn(nativeSessionId, finishStatus)
          }
        }, interruptDelayMs)
      } else {
        this._completeTurn(nativeSessionId, finishStatus)
      }
    },
  }
}

test('AgentHub queues messages while running, auto-drains FIFO on completion, and supports edit/reorder/remove/clear', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-queue-test-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), enableBridgeServer: false })
  await hub.init()

  const queueEvents = []
  const unsub = hub.subscribe((ev) => {
    if (ev.type === 'session.queue') queueEvents.push(ev.payload)
  })
  const provider = createControllableProvider('agy', { steerWhileRunning: false })
  const dispose = hub.registerProvider(provider)

  try {
    const created = await hub.createSession({ providerId: 'agy', cwd: temp, title: 'Queue Demo' })
    const key = created.sessionKey
    const nativeId = created.nativeSessionId

    // 1. Enqueue while idle dispatches immediately (no race condition)
    const first = await hub.enqueuePrompt(key, { text: 'First task' })
    assert.equal(first.queued, false)
    assert.equal(first.dispatched, true)
    assert.equal(provider._sentInputs.length, 1)
    assert.equal(hub.isSessionBusy(key), true)

    // 2. While running, enqueue 3 messages
    const q1 = await hub.enqueuePrompt(key, {
      text: 'Second task (draft)',
      references: [{ path: 'src/app.js', name: 'app.js' }],
    })
    const q2 = await hub.enqueuePrompt(key, { text: 'Third task' })
    const q3 = await hub.enqueuePrompt(key, { text: 'Fourth task to remove' })
    assert.equal(q1.queued, true)
    assert.equal(q2.queued, true)
    assert.equal(q3.queued, true)
    assert.equal(hub.getQueuedMessages(key).length, 3)

    // loadSession & listAllSessions expose queue metadata
    const loaded = await hub.loadSession(key)
    assert.equal(loaded.queuedMessages.length, 3)
    assert.equal(loaded.queuedMessages[0].references[0].path, 'src/app.js')
    const listed = await hub.listAllSessions({ targetId: 'local' })
    const rows = Array.isArray(listed) ? listed : listed.sessions || []
    assert.equal(rows.find((s) => s.sessionKey === key)?.queuedCount, 3)

    // 3. Edit q1, remove q3, move q2 to front (index 0)
    await hub.updateQueuedPrompt(key, q1.item.id, { text: 'Second task (edited)' })
    const removed = hub.removeQueuedPrompt(key, q3.item.id)
    assert.equal(removed.removed.text, 'Fourth task to remove')
    hub.reorderQueuedPrompt(key, q2.item.id, 0)

    const ordered = hub.getQueuedMessages(key)
    assert.deepEqual(
      ordered.map((x) => x.text),
      ['Third task', 'Second task (edited)'],
    )

    // 4. Complete Turn 1 -> auto-dispatches 'Third task'
    provider._completeTurn(nativeId, 'completed')
    const sentSecond = await waitFor(() => provider._sentInputs.length === 2)
    assert.equal(sentSecond, true)
    assert.equal(provider._sentInputs[1].input.text, 'Third task')
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Second task (edited)'],
    )

    // 5. Complete Turn 2 -> auto-dispatches 'Second task (edited)' with references preserved
    provider._completeTurn(nativeId, 'completed')
    const sentThird = await waitFor(() => provider._sentInputs.length === 3)
    assert.equal(sentThird, true)
    assert.equal(provider._sentInputs[2].input.text, 'Second task (edited)')
    assert.equal(provider._sentInputs[2].input.references[0].path, 'src/app.js')
    assert.equal(hub.getQueuedMessages(key).length, 0)

    // 6. Complete Turn 3 -> session returns idle and queue stays empty
    provider._completeTurn(nativeId, 'completed')
    await sleep(60)
    assert.equal(hub.isSessionBusy(key), false)
    assert.equal(hub.getQueuedMessages(key).length, 0)
    assert.ok(queueEvents.length >= 6)
  } finally {
    unsub()
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('AgentHub pauses queue on interrupt or pending question, supports manual sendNow, steer, and error rollback', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-queue-pause-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), enableBridgeServer: false })
  await hub.init()

  const queueEvents = []
  const unsub = hub.subscribe((ev) => {
    if (ev.type === 'session.queue') queueEvents.push(ev.payload)
  })
  const agy = createControllableProvider('agy', { steerWhileRunning: false })
  const codex = createControllableProvider('codex', { steerWhileRunning: true })
  const d1 = hub.registerProvider(agy)
  const d2 = hub.registerProvider(codex)

  try {
    // --- Part A: Interrupt pauses queue; sendQueuedPromptNow resumes ---
    const s1 = await hub.createSession({ providerId: 'agy', cwd: temp })
    await hub.sendPrompt(s1.sessionKey, { text: 'Long running task' })
    const mA = await hub.enqueuePrompt(s1.sessionKey, { text: 'Follow-up A' })
    const mB = await hub.enqueuePrompt(s1.sessionKey, { text: 'Follow-up B' })

    // Interrupting must NOT auto-fire Follow-up A
    await hub.interruptSession(s1.sessionKey)
    await sleep(90)
    assert.equal(agy._sentInputs.length, 1)
    assert.equal(hub.getQueuedMessages(s1.sessionKey).length, 2)

    // Error during manual dispatch restores item back into queue
    agy._setFailNextSend(new Error('temporary disconnect'))
    await assert.rejects(() => hub.sendQueuedPromptNow(s1.sessionKey, mA.item.id), /temporary disconnect/)
    assert.deepEqual(
      hub.getQueuedMessages(s1.sessionKey).map((x) => x.text),
      ['Follow-up A', 'Follow-up B'],
    )

    // Manual sendNow succeeds and completes with pending question -> Follow-up B stays paused
    const resumed = await hub.sendQueuedPromptNow(s1.sessionKey, mA.item.id)
    assert.equal(resumed.dispatched, true)
    assert.equal(agy._sentInputs.length, 2)
    assert.equal(agy._sentInputs[1].input.text, 'Follow-up A')

    agy._completeTurn(s1.nativeSessionId, 'completed', { registerQuestion: true })
    await sleep(90)
    assert.equal(agy._sentInputs.length, 2, 'Queue must stay paused while an ask_question request is pending')
    assert.equal(hub.getQueuedMessages(s1.sessionKey).length, 1)

    // Clear queue removes remaining paused item
    hub.clearQueuedPrompts(s1.sessionKey)
    assert.equal(hub.getQueuedMessages(s1.sessionKey).length, 0)

    // --- Part B: Steer-capable provider can steer a queued item mid-turn ---
    const s2 = await hub.createSession({ providerId: 'codex', cwd: temp })
    await hub.sendPrompt(s2.sessionKey, { text: 'Codex main turn' })
    const qSteer = await hub.enqueuePrompt(s2.sessionKey, { text: 'Steer hint from queue' })
    assert.equal(hub.getQueuedMessages(s2.sessionKey).length, 1)

    const steered = await hub.sendQueuedPromptNow(s2.sessionKey, qSteer.item.id, { mode: 'steer' })
    assert.equal(steered.steered, true)
    assert.equal(codex._steeredInputs.length, 1)
    assert.equal(codex._steeredInputs[0].input.text, 'Steer hint from queue')
    assert.equal(hub.getQueuedMessages(s2.sessionKey).length, 0)

    // Auto-drain error recovery puts item back and emits error in session.queue
    await hub.enqueuePrompt(s2.sessionKey, { text: 'Will fail once' })
    codex._setFailNextSend(new Error('upstream timeout'))
    codex._completeTurn(s2.nativeSessionId, 'completed')
    const sawErr = await waitFor(() => queueEvents.some((e) => e.sessionKey === s2.sessionKey && e.error))
    assert.equal(sawErr, true)
    assert.deepEqual(
      hub.getQueuedMessages(s2.sessionKey).map((x) => x.text),
      ['Will fail once'],
    )
  } finally {
    unsub()
    d1()
    d2()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('AgentHub supports preempting active turns (composer & queued items), front enqueue, race safety, and rollback', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-queue-preempt-'))
  const hub = new AgentHub({
    defaultCwd: temp,
    dataDir: join(temp, 'uaw'),
    enableBridgeServer: false,
    preemptTimeoutMs: 120,
  })
  await hub.init()

  const agy = createControllableProvider('agy', { steerWhileRunning: false, interruptDelayMs: 25 })
  const dispose = hub.registerProvider(agy)

  try {
    const s = await hub.createSession({ providerId: 'agy', cwd: temp, title: 'Preempt Demo' })
    const key = s.sessionKey
    const nativeId = s.nativeSessionId

    // 1. Start Turn 1, queue Q1 (back) and Q0 (front)
    await hub.sendPrompt(key, { text: 'Turn 1 slow' })
    const q1 = await hub.enqueuePrompt(key, { text: 'Queued normal' })
    const q0 = await hub.enqueuePrompt(key, { text: 'Queued front', position: 'front' })
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued front', 'Queued normal'],
    )

    // 2. Composer preemptPrompt interrupts Turn 1 (async 25ms) and sends immediately without draining Q0/Q1
    const preemptRes = await hub.preemptPrompt(key, { text: 'Urgent composer cut-in' })
    assert.equal(preemptRes.preempted, true)
    assert.equal(preemptRes.dispatched, true)
    assert.equal(agy._interruptedCalls.length, 1)
    assert.equal(agy._sentInputs.length, 2)
    assert.equal(agy._sentInputs[1].input.text, 'Urgent composer cut-in')
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued front', 'Queued normal'],
    )

    // 3. Completing preempted turn resumes auto-draining Q0 ('Queued front')
    agy._completeTurn(nativeId, 'completed')
    const drainedQ0 = await waitFor(() => agy._sentInputs.length === 3)
    assert.equal(drainedQ0, true)
    assert.equal(agy._sentInputs[2].input.text, 'Queued front')
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued normal'],
    )

    // 4. Add Q2, then preempt with Q2 (non-head item!) via sendQueuedPromptNow(mode: 'preempt')
    const q2 = await hub.enqueuePrompt(key, { text: 'Queued cut-in item' })
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued normal', 'Queued cut-in item'],
    )
    const cutRes = await hub.sendQueuedPromptNow(key, q2.item.id, { mode: 'preempt' })
    assert.equal(cutRes.preempted, true)
    assert.equal(cutRes.dispatched, true)
    assert.equal(agy._sentInputs.length, 4)
    assert.equal(agy._sentInputs[3].input.text, 'Queued cut-in item')
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued normal'],
    )

    // 5. Race condition: turn finishes with `completed` right during preemption -> must NOT double-drain Q1!
    const q3 = await hub.enqueuePrompt(key, { text: 'Queued after race' })
    agy._setInterruptMode('race_completed')
    const autoPreemptRes = await hub.sendQueuedPromptNow(key, q3.item.id, { mode: 'auto' })
    assert.equal(autoPreemptRes.preempted, true)
    assert.equal(agy._sentInputs.length, 5)
    assert.equal(agy._sentInputs[4].input.text, 'Queued after race')
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued normal'],
    )
    agy._setInterruptMode('normal')

    // 6. Error rollback on interrupt failure
    agy._setFailNextInterrupt(new Error('cancel rpc failed'))
    await assert.rejects(
      () => hub.sendQueuedPromptNow(key, q1.item.id, { mode: 'preempt' }),
      /cancel rpc failed/,
    )
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued normal'],
    )

    // 7. Error rollback on sendPrompt failure after interrupt
    agy._setFailNextSend(new Error('send failed after cancel'))
    await assert.rejects(
      () => hub.sendQueuedPromptNow(key, q1.item.id, { mode: 'preempt' }),
      /send failed after cancel/,
    )
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued normal'],
    )

    // 8. Error rollback on interrupt timeout
    await hub.sendPrompt(key, { text: 'Stuck turn' })
    agy._setInterruptMode('hang')
    await assert.rejects(
      () => hub.sendQueuedPromptNow(key, q1.item.id, { mode: 'preempt' }),
      /停止超时/,
    )
    assert.deepEqual(
      hub.getQueuedMessages(key).map((x) => x.text),
      ['Queued normal'],
    )
    agy._setInterruptMode('normal')
    agy._completeTurn(nativeId, 'interrupted')
  } finally {
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})
