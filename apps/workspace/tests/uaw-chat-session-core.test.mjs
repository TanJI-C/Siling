/**
 * Unit tests for the unified chat session pure core (`uaw-chat-session-core.mjs`)
 * plus static architectural parity guards ensuring Main Window, Floating Chat,
 * and Quick Chat never silently drift back into forked implementations.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  appendUniqueQuote,
  applyChatSessionSseEvent,
  applyConfigPatchOptimistically,
  buildTurnRpcPayload,
  computeSessionRunningState,
  cycleDetailMode,
  getDetailModeMeta,
  normalizePendingRequestsForSession,
  removeQuoteByIdOrIndex,
} from '../workspace/agents/uaw-chat-session-core.mjs'

const rootDir = fileURLToPath(new URL('..', import.meta.url))

test('computeSessionRunningState distinguishes blocking waits from nextTurnReply', () => {
  assert.deepEqual(computeSessionRunningState({ status: 'idle' }, []), {
    hasOnlyNextTurnInput: false,
    isRunning: false,
  })
  assert.deepEqual(computeSessionRunningState({ status: 'running' }, []), {
    hasOnlyNextTurnInput: false,
    isRunning: true,
  })
  assert.deepEqual(
    computeSessionRunningState({ status: 'waiting_input' }, [
      { requestId: 'r1', kind: 'user_input', nextTurnReply: true },
    ]),
    { hasOnlyNextTurnInput: true, isRunning: false },
  )
  assert.deepEqual(
    computeSessionRunningState({ status: 'waiting_approval' }, [
      { requestId: 'r2', kind: 'approval', nextTurnReply: false },
    ]),
    { hasOnlyNextTurnInput: false, isRunning: true },
  )
})

test('normalizePendingRequestsForSession merges and deduplicates by requestId', () => {
  const merged = normalizePendingRequestsForSession(
    'codex:local:s1',
    [
      { requestId: 'a', sessionKey: 'codex:local:s1', title: 'ext-a' },
      { requestId: 'other', sessionKey: 'codex:local:s2', title: 'skip' },
    ],
    [
      { requestId: 'a', sessionKey: 'codex:local:s1', title: 'local-a' },
      { requestId: 'b', sessionKey: 'codex:local:s1', title: 'local-b' },
    ],
  )
  assert.equal(merged.length, 2)
  assert.equal(merged.find((r) => r.requestId === 'a')?.title, 'local-a')
  assert.equal(merged.find((r) => r.requestId === 'b')?.title, 'local-b')
})

test('appendUniqueQuote & removeQuoteByIdOrIndex enforce uniqueness and max cap', () => {
  let list = []
  list = appendUniqueQuote(list, { text: '  hello world  ', source: 'assistant', turnId: 't1' })
  assert.equal(list.length, 1)
  assert.equal(list[0].text, 'hello world')
  assert.equal(list[0].source, 'assistant')
  assert.equal(list[0].turnId, 't1')

  // Duplicate text is ignored
  const dup = appendUniqueQuote(list, { text: 'hello world' })
  assert.equal(dup, list)

  // Cap at maxCount
  for (let i = 0; i < 15; i++) {
    list = appendUniqueQuote(list, { text: `quote-${i}` }, 5)
  }
  assert.equal(list.length, 5)
  assert.equal(list[0].text, 'quote-10')
  assert.equal(list[4].text, 'quote-14')

  const removed = removeQuoteByIdOrIndex(list, list[2].id, 2)
  assert.equal(removed.length, 4)
  assert.equal(removed.some((q) => q.text === 'quote-12'), false)
})

test('buildTurnRpcPayload preserves quotes, attachments, references, and excerpts uniformly', () => {
  const payload = buildTurnRpcPayload({
    sessionKey: 'dsh:local:q1',
    text: '  解释这段  ',
    attachments: [{ id: 'att-1', name: 'shot.png' }],
    references: [{ path: 'README.md' }],
    quotes: [{ id: 'q1', text: 'quoted snippet' }],
    model: 'gpt-5',
    effort: 'high',
    mode: 'auto',
    workspaceOrigin: { workspace: 'quick-chat', label: '随心聊' },
    excerpts: [{ id: 'e1', text: 'paper excerpt' }],
  })
  assert.equal(payload.sessionKey, 'dsh:local:q1')
  assert.equal(payload.text, '解释这段')
  assert.equal(payload.attachments.length, 1)
  assert.equal(payload.references.length, 1)
  assert.equal(payload.quotes.length, 1)
  assert.equal(payload.model, 'gpt-5')
  assert.equal(payload.workspaceOrigin.workspace, 'quick-chat')
  assert.equal(payload.workspaceContext.excerpts.length, 1)

  const steerPayload = buildTurnRpcPayload({
    sessionKey: 'dsh:local:q1',
    text: '改个方向',
    quotes: [{ id: 'q2', text: 'selected' }],
    includeRuntimeConfig: false,
    includeWorkspaceMeta: false,
  })
  assert.equal(steerPayload.quotes.length, 1)
  assert.equal('model' in steerPayload, false)
  assert.equal('workspaceOrigin' in steerPayload, false)
})

test('applyConfigPatchOptimistically updates config snapshot synchronously without mutating input', () => {
  const prev = { current: { model: 'm1', effort: 'low', mode: 'default' }, models: [{ id: 'm1' }, { id: 'm2' }] }
  const next = applyConfigPatchOptimistically(prev, { model: 'm2', permissionProfile: 'auto' })
  assert.equal(prev.current.model, 'm1', 'must not mutate input')
  assert.equal(next.model, 'm2')
  assert.equal(next.mode, 'auto')
  assert.equal(next.config.current.model, 'm2')
  assert.equal(next.config.current.mode, 'auto')
})

test('applyChatSessionSseEvent guards stale provider.config during in-flight config patches', () => {
  const baseState = {
    session: { sessionKey: 'codex:local:s1', providerId: 'codex', status: 'idle', turns: [], model: 'new-model' },
    localPendingRequests: [],
    error: '',
  }
  const ev = {
    type: 'provider.config',
    payload: {
      providerId: 'codex',
      targetId: 'local',
      sessionKey: 'codex:local:s1',
      config: { current: { model: 'stale-model', effort: 'low' } },
    },
  }

  // While a user config patch is in-flight, stale SSE config must be ignored
  const guarded = applyChatSessionSseEvent(baseState, ev, {
    activeKey: 'codex:local:s1',
    providerId: 'codex',
    configPendingCount: 1,
  })
  assert.equal(guarded.configSnapshot, null)
  assert.equal(guarded.session.model, 'new-model')

  // Once settled (configPendingCount === 0), SSE config applies cleanly
  const applied = applyChatSessionSseEvent(baseState, ev, {
    activeKey: 'codex:local:s1',
    providerId: 'codex',
    configPendingCount: 0,
  })
  assert.equal(applied.configSnapshot.current.model, 'stale-model')
  assert.equal(applied.session.model, 'stale-model')
})

test('applyChatSessionSseEvent handles interactions, replacement, queue errors, stream.gap, and preferences', () => {
  const base = {
    session: { sessionKey: 'agy:local:s1', providerId: 'antigravity', status: 'running', turns: [] },
    localPendingRequests: [],
    error: '',
  }
  const ctx = { activeKey: 'agy:local:s1', providerId: 'antigravity', targetId: 'local' }

  const afterReq = applyChatSessionSseEvent(
    base,
    {
      type: 'interaction.requested',
      payload: { request: { requestId: 'req-1', sessionKey: 'agy:local:s1', kind: 'approval' } },
    },
    ctx,
  )
  assert.equal(afterReq.session.status, 'waiting_approval')
  assert.equal(afterReq.localPendingRequests.length, 1)

  const afterRes = applyChatSessionSseEvent(
    afterReq,
    {
      type: 'interaction.resolved',
      payload: { requestId: 'req-1', sessionKey: 'agy:local:s1', nextStatus: 'running' },
    },
    ctx,
  )
  assert.equal(afterRes.session.status, 'running')
  assert.equal(afterRes.localPendingRequests.length, 0)

  const afterQueueErr = applyChatSessionSseEvent(
    afterRes,
    {
      type: 'session.queue',
      payload: { sessionKey: 'agy:local:s1', queue: [{ id: 'q1', text: 'next' }], error: 'quota exceeded' },
    },
    ctx,
  )
  assert.equal(afterQueueErr.session.queuedCount, 1)
  assert.match(afterQueueErr.error, /quota exceeded/)

  const afterReplace = applyChatSessionSseEvent(
    afterQueueErr,
    {
      type: 'session.replaced',
      payload: {
        previousSessionKey: 'agy:local:s1',
        session: { sessionKey: 'agy:local:s2', providerId: 'antigravity', status: 'running', turns: [] },
      },
    },
    ctx,
  )
  assert.equal(afterReplace.replacedSession.sessionKey, 'agy:local:s2')
  assert.equal(afterReplace.session.sessionKey, 'agy:local:s2')

  const afterGap = applyChatSessionSseEvent(base, { type: 'stream.gap', payload: {} }, ctx)
  assert.equal(afterGap.needsReload, true)

  const afterPref = applyChatSessionSseEvent(
    { session: null, localPendingRequests: [], error: '' },
    { type: 'preferences.updated', payload: { preferences: { defaultPermissionProfile: 'auto' } } },
    { activeKey: '', providerId: 'codex' },
  )
  assert.equal(afterPref.needsConfigRefresh, true)
})

test('cycleDetailMode cycles cleanly through all DETAIL_MODES', () => {
  const seq = [
    cycleDetailMode('compact'),
    cycleDetailMode('standard'),
    cycleDetailMode('detailed'),
    cycleDetailMode('verbose'),
  ]
  assert.deepEqual(seq, ['standard', 'detailed', 'verbose', 'compact'])
  assert.equal(getDetailModeMeta('compact').id, 'compact')
})

test('Architectural parity guard: Main, Floating, and Quick Chat share the unified session & find engine', async () => {
  const [mainSrc, floatSrc, quickSrc] = await Promise.all([
    readFile(join(rootDir, 'workspace/agents/uaw-workspace.jsx'), 'utf8'),
    readFile(join(rootDir, 'agent-chat-window/chat-session-view.jsx'), 'utf8'),
    readFile(join(rootDir, 'workspace/shell/quick-chat-view.jsx'), 'utf8'),
  ])

  // Floating & Quick Chat MUST both use the unified session hook (never fork a 2nd/3rd copy)
  for (const [label, src] of [
    ['chat-session-view.jsx', floatSrc],
    ['quick-chat-view.jsx', quickSrc],
  ]) {
    assert.match(src, /useUawChatSession/, `${label} must use useUawChatSession`)
    assert.match(src, /useUawFind/, `${label} must use useUawFind`)
  }
  assert.match(mainSrc, /useUawFind/, 'uaw-workspace.jsx must use shared useUawFind')

  // All 3 chat surfaces must wire full UX parity features
  const requiredInAllThree = [
    'onEditResendTurn',
    'onBranchTurn',
    'onQuoteSelection',
    'onRespondApproval',
    'onRespondUserInput',
    'UawFindBar',
    'WorkspaceErrorBoundary',
    'onEnqueue',
    'onPreempt',
    'quotes=',
  ]
  for (const [label, src] of [
    ['uaw-workspace.jsx', mainSrc],
    ['chat-session-view.jsx', floatSrc],
    ['quick-chat-view.jsx', quickSrc],
  ]) {
    for (const token of requiredInAllThree) {
      assert.ok(src.includes(token), `${label} is missing required parity capability: ${token}`)
    }
  }
})
