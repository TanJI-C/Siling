import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { normalizeTurn, settleTurnItems } from '../agent-hub/contract.mjs'
import { AgentHub } from '../agent-hub/hub.mjs'
import { AntigravityProvider } from '../agent-plugins/antigravity/index.mjs'
import { applyLiveEventToSession } from '../workspace/agents/uaw-api.mjs'
import { extractSessionCommands } from '../workspace/agents/uaw-inspector-helpers.mjs'
import {
  isItemEffectivelyRunning,
  segmentTurnItems,
} from '../workspace/agents/uaw-timeline-groups.mjs'

test('segmentTurnItems never marks process groups or items running after turn ends', () => {
  const dirtyCompletedTurnItems = [
    { id: 'u1', type: 'user_message', text: 'Run stress tests' },
    { id: 'r1', type: 'reasoning', text: 'Inspecting', streaming: true },
    { id: 't1', type: 'tool_call', name: 'edit_file', title: 'edit_file', status: 'running' },
    { id: 'c1', type: 'command_execution', command: 'npm test', status: 'in_progress' },
    { id: 'a1', type: 'assistant_message', text: 'Unit and concurrency stress tests passed.', streaming: true },
    { id: 'r2', type: 'reasoning', text: 'Checking Playwright', streaming: true },
    { id: 't2', type: 'tool_call', name: 'edit_file', title: 'edit_file', status: 'pending' },
    { id: 'a2', type: 'assistant_message', text: 'Full Chromium stress suite passed.', streaming: true },
  ]

  for (const detailMode of ['compact', 'standard', 'detailed', 'verbose']) {
    const segs = segmentTurnItems(dirtyCompletedTurnItems, {
      detailMode,
      isTurnRunning: false,
      isLatestTurn: true,
    })
    for (const seg of segs) {
      assert.equal(seg.running, false, `detailMode=${detailMode} must not mark completed segment running`)
      if (seg.kind === 'process_group') {
        assert.equal(seg.runningLabel, '')
        assert.ok(seg.runningFlags.every((f) => f === false))
      }
    }
  }
})

test('segmentTurnItems only marks actively executing trailing step as running during a live turn', () => {
  // Multi-phase running turn: earlier groups followed by assistant messages must NOT blink,
  // and stale earlier items superseded by later reasoning/text must NOT hijack runningLabel.
  const multiPhaseRunningItems = [
    { id: 'u1', type: 'user_message', text: 'Fix and verify' },
    { id: 'r1', type: 'reasoning', text: 'Phase 1 thought', streaming: true },
    { id: 't1', type: 'tool_call', name: 'edit_file', title: 'edit_file', status: 'running' },
    { id: 'c1', type: 'command_execution', command: 'npm test', status: 'completed' },
    { id: 'a1', type: 'assistant_message', text: 'Phase 1 passed.', streaming: false },
    { id: 'r2', type: 'reasoning', text: 'Phase 2 thought', streaming: true },
    { id: 't2', type: 'tool_call', name: 'edit_file', title: 'edit_file', status: 'running' },
    { id: 'a2', type: 'assistant_message', text: 'Phase 2 passed.', streaming: false },
    { id: 'r3', type: 'reasoning', text: 'Phase 3 thought', streaming: true },
    { id: 't3', type: 'tool_call', name: 'edit_file', title: 'edit_file', status: 'running' },
    { id: 'r4', type: 'reasoning', text: 'Phase 3b thought', streaming: true },
    { id: 'c3', type: 'command_execution', command: 'node test.mjs', status: 'running' },
  ]

  const segs = segmentTurnItems(multiPhaseRunningItems, {
    detailMode: 'standard',
    isTurnRunning: true,
    isLatestTurn: true,
  })
  const groups = segs.filter((s) => s.kind === 'process_group')
  assert.equal(groups.length, 3)

  // Groups 1 & 2 are followed by assistant messages -> already finished, never blinking
  assert.equal(groups[0].running, false)
  assert.equal(groups[0].runningLabel, '')
  assert.ok(groups[0].runningFlags.every((f) => f === false))

  assert.equal(groups[1].running, false)
  assert.equal(groups[1].runningLabel, '')
  assert.ok(groups[1].runningFlags.every((f) => f === false))

  // Group 3 is trailing: stale t3 before r4 is superseded; r4 is superseded by c3; only c3 is active
  assert.equal(groups[2].running, true)
  assert.equal(groups[2].runningLabel, '执行命令 · node test.mjs')
  assert.deepEqual(groups[2].runningFlags, [false, false, false, true])

  // Once final assistant text starts streaming after the group, the group stops blinking
  const streamingReplyItems = [
    ...multiPhaseRunningItems,
    { id: 'a3', type: 'assistant_message', text: 'All tests passed.', streaming: true },
  ]
  const segsDuringReply = segmentTurnItems(streamingReplyItems, {
    detailMode: 'standard',
    isTurnRunning: true,
    isLatestTurn: true,
  })
  const groupsDuringReply = segsDuringReply.filter((s) => s.kind === 'process_group')
  assert.ok(groupsDuringReply.every((g) => g.running === false))
  assert.equal(segsDuringReply[segsDuringReply.length - 1].kind, 'item')
  assert.equal(segsDuringReply[segsDuringReply.length - 1].running, true)
})

test('isItemEffectivelyRunning keeps parallel trailing tools active while settling superseded items', () => {
  const parallelItems = [
    { id: 'u1', type: 'user_message', text: 'Parallel reads' },
    { id: 'r1', type: 'reasoning', text: 'Thinking', streaming: true },
    { id: 't1', type: 'tool_call', name: 'read_a', status: 'running' },
    { id: 't2', type: 'tool_call', name: 'read_b', status: 'completed' },
  ]
  assert.equal(isItemEffectivelyRunning(parallelItems, 1, true), false, 'reasoning superseded by tool calls')
  assert.equal(isItemEffectivelyRunning(parallelItems, 2, true), true, 't1 still running in trailing tool batch')
  assert.equal(isItemEffectivelyRunning(parallelItems, 3, true), false, 't2 already completed')
  assert.equal(isItemEffectivelyRunning(parallelItems, 2, false), false, 'never running when turn stopped')

  const segs = segmentTurnItems(parallelItems, { detailMode: 'standard', isTurnRunning: true, isLatestTurn: true })
  const grp = segs.find((s) => s.kind === 'process_group')
  assert.equal(grp.running, true)
  assert.equal(grp.runningLabel, 'read_a')
  assert.deepEqual(grp.runningFlags, [false, true, false])
})

test('normalizeTurn and settleTurnItems settle stale running/streaming flags on non-running turns', () => {
  const completed = normalizeTurn({
    id: 'turn-done',
    status: 'completed',
    items: [
      { id: 'r1', type: 'reasoning', text: 'plan', streaming: true },
      { id: 't1', type: 'tool_call', name: 'edit_file', status: 'running' },
      { id: 't2', type: 'tool_call', name: 'bad_tool', status: 'failed' },
      { id: 'c1', type: 'command_execution', command: 'ls', status: 'in_progress' },
      { id: 'a1', type: 'assistant_message', text: 'done', streaming: true },
    ],
  })
  assert.equal(completed.items[0].streaming, false)
  assert.equal(completed.items[1].status, 'completed')
  assert.equal(completed.items[2].status, 'failed')
  assert.equal(completed.items[3].status, 'completed')
  assert.equal(completed.items[4].streaming, false)

  const interrupted = settleTurnItems([{ id: 'c1', type: 'command_execution', command: 'sleep 10', status: 'running' }], 'interrupted')
  assert.equal(interrupted[0].status, 'interrupted')

  const running = normalizeTurn({
    id: 'turn-live',
    status: 'running',
    items: [{ id: 't1', type: 'tool_call', name: 'edit_file', status: 'running', streaming: false }],
  })
  assert.equal(running.items[0].status, 'running')
})

test('applyLiveEventToSession settles tool statuses, prior streaming text, and orphaned running turns', () => {
  let session = {
    sessionKey: 'antigravity:local:s1',
    providerId: 'antigravity',
    status: 'idle',
    turns: [],
  }

  session = applyLiveEventToSession(session, {
    type: 'turn.started',
    turnId: 't-1',
    initialItems: [{ id: 'u-1', type: 'user_message', text: 'edit' }],
  })
  session = applyLiveEventToSession(session, {
    type: 'item.delta',
    turnId: 't-1',
    itemId: 'r-1',
    itemType: 'reasoning',
    field: 'text',
    delta: 'thinking...',
  })
  assert.equal(session.turns[0].items.find((i) => i.id === 'r-1').streaming, true)

  session = applyLiveEventToSession(session, {
    type: 'item.upsert',
    turnId: 't-1',
    item: { id: 'tool-1', type: 'tool_call', name: 'edit_file', title: 'edit_file', status: 'running' },
  })
  assert.equal(session.turns[0].items.find((i) => i.id === 'r-1').streaming, false)
  assert.equal(session.turns[0].items.find((i) => i.id === 'tool-1').status, 'running')

  session = applyLiveEventToSession(session, {
    type: 'item.delta',
    turnId: 't-1',
    itemId: 'a-1',
    itemType: 'assistant_message',
    field: 'text',
    delta: 'Done!',
  })
  session = applyLiveEventToSession(session, {
    type: 'turn.completed',
    turnId: 't-1',
    status: 'completed',
  })

  assert.equal(session.status, 'idle')
  assert.equal(session.turns[0].status, 'completed')
  assert.equal(session.turns[0].items.find((i) => i.id === 'tool-1').status, 'completed')
  assert.equal(session.turns[0].items.find((i) => i.id === 'a-1').streaming, false)

  // Starting a new turn also settles any orphaned earlier running turn
  session.turns.push({
    id: 'orphan-turn',
    status: 'running',
    items: [{ id: 'orphan-tool', type: 'tool_call', name: 'edit_file', status: 'running' }],
  })
  session = applyLiveEventToSession(session, {
    type: 'turn.started',
    turnId: 't-2',
    initialItems: [{ id: 'u-2', type: 'user_message', text: 'next' }],
  })
  const orphan = session.turns.find((t) => t.id === 'orphan-turn')
  assert.equal(orphan.status, 'completed')
  assert.equal(orphan.items[0].status, 'completed')
})

test('AntigravityProvider settles open tool calls on subsequent message/thought and preserves file_change on diff updates', () => {
  const agy = new AntigravityProvider({ appDataDir: 'mock-dir', idleTimeoutMs: 0 })
  const emitted = []
  agy.hostApi = {
    emitSessionEvent(targetId, sessionId, event) {
      emitted.push(event)
    },
  }
  agy.sessions.set('local:s-acp', {
    cwd: '/repo',
    title: 'ACP Test',
    activeTurnId: 'turn-1',
    replayCollector: null,
    commands: [],
    config: null,
    turns: [],
  })

  // 1. edit_file starts running, then receives diff update, then a follow-up update without diffs
  agy._handleNotification('local', 'session/update', {
    sessionId: 's-acp',
    update: { sessionUpdate: 'tool_call', toolCallId: 'call-diff', title: 'edit_file', kind: 'edit', status: 'in_progress' },
  })
  agy._handleNotification('local', 'session/update', {
    sessionId: 's-acp',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-diff',
      status: 'completed',
      content: [{ type: 'diff', path: 'a.js', oldText: 'a', newText: 'b' }],
    },
  })
  agy._handleNotification('local', 'session/update', {
    sessionId: 's-acp',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-diff', rawOutput: 'ok' },
  })
  const lastDiffEv = emitted.filter((e) => e.item?.id === 'call-diff').at(-1)
  assert.equal(lastDiffEv.item.type, 'file_change')
  assert.equal(lastDiffEv.item.status, 'completed')

  // 2. edit_file starts running and never receives completed status; next agent_message_chunk settles it
  agy._handleNotification('local', 'session/update', {
    sessionId: 's-acp',
    update: { sessionUpdate: 'tool_call', toolCallId: 'call-stuck', title: 'edit_file', kind: 'edit', status: 'in_progress' },
  })
  agy._handleNotification('local', 'session/update', {
    sessionId: 's-acp',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Updated file.' } },
  })
  const settledEv = emitted.filter((e) => e.item?.id === 'call-stuck').at(-1)
  assert.equal(settledEv.item.status, 'completed')

  // 3. tool_call_update with rawOutput and no status settles to completed
  agy._handleNotification('local', 'session/update', {
    sessionId: 's-acp',
    update: { sessionUpdate: 'tool_call', toolCallId: 'call-raw', title: 'edit_file', status: 'in_progress' },
  })
  agy._handleNotification('local', 'session/update', {
    sessionId: 's-acp',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-raw', rawOutput: { ok: true } },
  })
  const rawSettledEv = emitted.filter((e) => e.item?.id === 'call-raw').at(-1)
  assert.equal(rawSettledEv.item.status, 'completed')
})

test('extractSessionCommands never marks historical or completed-turn commands as running', () => {
  const completedSession = {
    status: 'idle',
    turns: [
      {
        id: 't1',
        status: 'completed',
        items: [
          { id: 'c1', type: 'command_execution', command: 'npm test', status: 'running' },
          { id: 'c2', type: 'command_execution', command: 'npm run build' },
        ],
      },
    ],
  }
  const cmds = extractSessionCommands(completedSession)
  assert.equal(cmds.length, 2)
  assert.equal(cmds[0].running, false)
  assert.equal(cmds[0].status, 'completed')
  assert.equal(cmds[1].running, false)
  assert.equal(cmds[1].status, 'completed')

  const runningSession = {
    status: 'running',
    turns: [
      {
        id: 't1',
        status: 'running',
        items: [
          { id: 'c1', type: 'command_execution', command: 'npm test', status: 'running' },
          { id: 'a1', type: 'assistant_message', text: 'Tests passed, now building...' },
          { id: 'c2', type: 'command_execution', command: 'npm run build', status: 'running' },
        ],
      },
    ],
  }
  const liveCmds = extractSessionCommands(runningSession)
  assert.equal(liveCmds[0].running, false, 'earlier command before assistant message is done')
  assert.equal(liveCmds[1].running, true, 'trailing command in running turn stays running')
})

test('AgentHub settles running tool statuses on turn.completed and heals stale disk cache on read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-running-hub-test-'))
  try {
    const hub = new AgentHub({ defaultCwd: dir, dataDir: dir, autoWarmup: false })
    await hub.init()

    const sessionKey = 'antigravity:local:sess-1'
    hub._handleProviderSessionEvent('antigravity', 'local', sessionKey, {
      type: 'turn.started',
      turnId: 'turn-1',
      initialItems: [{ id: 'u1', type: 'user_message', text: 'run' }],
    })
    hub._handleProviderSessionEvent('antigravity', 'local', sessionKey, {
      type: 'item.upsert',
      turnId: 'turn-1',
      item: { id: 'e1', type: 'tool_call', name: 'edit_file', title: 'edit_file', status: 'running' },
    })
    hub._handleProviderSessionEvent('antigravity', 'local', sessionKey, {
      type: 'turn.completed',
      turnId: 'turn-1',
      status: 'completed',
    })

    const live = hub.liveSessions.get(sessionKey)
    assert.equal(live.status, 'idle')
    assert.equal(live.turns[0].status, 'completed')
    assert.equal(live.turns[0].items.find((i) => i.id === 'e1').status, 'completed')

    // Simulate a legacy disk cache entry containing a stale running tool inside a completed turn
    const legacyKey = 'antigravity:local:sess-legacy-cache'
    const staleDetail = {
      sessionKey: legacyKey,
      providerId: 'antigravity',
      targetId: 'local',
      status: 'idle',
      turns: [
        {
          id: 'legacy-turn',
          status: 'completed',
          items: [
            { id: 'legacy-edit', type: 'tool_call', name: 'edit_file', title: 'edit_file', status: 'running' },
          ],
        },
      ],
    }
    hub._writeSessionDiskCache(legacyKey, staleDetail, staleDetail)
    // Wait briefly for the fire-and-forget async write to flush
    await new Promise((r) => setTimeout(r, 80))
    const healed = await hub._readSessionDiskCache(legacyKey)
    assert.ok(healed)
    assert.equal(healed.detail.turns[0].items[0].status, 'completed')
    hub.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
