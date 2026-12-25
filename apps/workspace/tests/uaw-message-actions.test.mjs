import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentHub,
  BRANCH_CONTEXT_END,
  BRANCH_CONTEXT_START,
  buildBranchContextPrompt,
  sanitizeTurnsForOverlay,
  stripBranchContextEnvelope,
} from '../agent-hub/hub.mjs'
import { CodexProvider, normalizeCodexItem } from '../agent-plugins/codex/index.mjs'

function createFeatureMockProvider(id, capabilities = {}, hooks = {}) {
  const sessions = new Map()
  const sentPrompts = []
  const forkCalls = []
  const revertCalls = []
  let seq = 1
  let turnSeq = 1
  let hostApi = null

  return {
    id,
    name: `Mock ${id}`,
    shortName: id,
    protocol: 'mock/2.0',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionForkAtTurn: false,
      turnRevert: false,
      sessionRename: 'native',
      sessionArchive: 'overlay',
      streaming: true,
      interrupt: true,
      ...capabilities,
    },
    _sessions: sessions,
    _sentPrompts: sentPrompts,
    _forkCalls: forkCalls,
    _revertCalls: revertCalls,
    init(api) {
      hostApi = api
    },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true, version: '2.0.0' }
    },
    async getConfig() {
      return {
        source: `mock:${id}`,
        current: { model: `${id}-m1`, effort: 'high', mode: 'default' },
        models: [{ id: `${id}-m1`, name: `${id} M1` }],
        efforts: [{ id: 'high', label: 'High' }],
        modes: [{ id: 'default', name: 'Default' }],
        sandboxes: [],
      }
    },
    async listSessions() {
      return [...sessions.values()]
    },
    async createSession({ cwd, title, model, effort, mode }) {
      const nativeSessionId = `${id}-s-${seq++}`
      const rec = {
        nativeSessionId,
        title: title || `Session ${nativeSessionId}`,
        cwd: cwd || '',
        model: model || `${id}-m1`,
        effort: effort || 'high',
        mode: mode || 'default',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: [],
      }
      sessions.set(nativeSessionId, rec)
      return rec
    },
    async loadSession(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error(`Missing session ${nativeSessionId}`)
      return {
        ...rec,
        turns: rec.turns.map((t) => ({
          ...t,
          items: t.items.map((it) => ({ ...it })),
        })),
      }
    },
    async renameSession(nativeSessionId, title) {
      const rec = sessions.get(nativeSessionId)
      if (rec) rec.title = title
    },
    async forkSession(nativeSessionId, opts = {}) {
      forkCalls.push({ nativeSessionId, opts })
      if (hooks.onFork) return hooks.onFork(nativeSessionId, opts, sessions)
      const orig = sessions.get(nativeSessionId)
      if (!orig) throw new Error(`Missing session ${nativeSessionId}`)
      let copiedTurns = orig.turns.map((t) => ({ ...t, items: t.items.map((it) => ({ ...it })) }))
      if (opts.lastTurnId) {
        const idx = copiedTurns.findIndex((t) => t.id === opts.lastTurnId)
        if (idx < 0) throw new Error(`Unknown lastTurnId: ${opts.lastTurnId}`)
        copiedTurns = copiedTurns.slice(0, idx + 1)
      }
      const forkedId = `${id}-s-${seq++}`
      const rec = {
        ...orig,
        nativeSessionId: forkedId,
        title: `${orig.title} (fork)`,
        turns: copiedTurns,
        updatedAt: new Date().toISOString(),
      }
      sessions.set(forkedId, rec)
      return rec
    },
    async revertTurn(nativeSessionId, beforeTurnId, opts = {}) {
      revertCalls.push({ nativeSessionId, beforeTurnId, opts })
      if (hooks.onRevert) return hooks.onRevert(nativeSessionId, beforeTurnId, sessions)
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error(`Missing session ${nativeSessionId}`)
      const idx = rec.turns.findIndex((t) => t.id === beforeTurnId)
      if (idx < 0) throw new Error(`Unknown beforeTurnId: ${beforeTurnId}`)
      rec.turns = rec.turns.slice(0, idx)
      rec.updatedAt = new Date().toISOString()
      return this.loadSession(nativeSessionId)
    },
    async sendPrompt(nativeSessionId, input) {
      sentPrompts.push({ nativeSessionId, input })
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error(`Missing session ${nativeSessionId}`)
      const turnId = `${id}-t-${turnSeq++}`
      const userItem = {
        id: `${turnId}-u`,
        type: 'user_message',
        // Simulate a runtime that stores the raw prompt text (including injected context envelope)
        text: input.text,
        attachments: input.attachments || [],
      }
      const assistantItem = {
        id: `${turnId}-a`,
        type: 'assistant_message',
        text: `Reply(${turnId}): ${input.displayText ?? input.text}`,
        streaming: false,
      }
      const turn = {
        id: turnId,
        status: 'completed',
        items: [userItem, assistantItem],
      }
      rec.turns.push(turn)
      rec.updatedAt = new Date().toISOString()

      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [{ ...userItem }],
      })
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'item.upsert',
        turnId,
        item: { ...assistantItem },
      })
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.completed',
        turnId,
        status: 'completed',
      })
      return { turnId }
    },
  }
}

test('branch context envelope builder, stripper, and overlay turn sanitizer work cleanly', () => {
  const prompt = buildBranchContextPrompt({
    source: {
      title: 'Fix Login',
      cwd: '/repo/demo',
      turns: [
        {
          id: 't1',
          status: 'completed',
          items: [
            { id: 'u1', type: 'user_message', text: 'First question' },
            { id: 'f1', type: 'file_change', changes: [{ path: 'src/auth.js', kind: 'modify', diff: '+ok' }] },
            { id: 'a1', type: 'assistant_message', text: 'First answer' },
          ],
        },
        {
          id: 't2',
          status: 'completed',
          items: [
            { id: 'u2', type: 'user_message', text: 'Second question' },
            { id: 'a2', type: 'assistant_message', text: 'Second answer' },
          ],
        },
      ],
    },
    sourceProviderName: 'Antigravity',
    upToTurnIndex: 0,
    reason: 'branch',
  })

  assert.ok(prompt.startsWith(BRANCH_CONTEXT_START))
  assert.ok(prompt.endsWith(BRANCH_CONTEXT_END))
  assert.match(prompt, /First question/)
  assert.match(prompt, /First answer/)
  assert.match(prompt, /src\/auth\.js/)
  assert.doesNotMatch(prompt, /Second question/)

  const combined = `${prompt}\n\nActual follow-up prompt`
  assert.equal(stripBranchContextEnvelope(combined), 'Actual follow-up prompt')
  assert.equal(stripBranchContextEnvelope('Plain message without envelope'), 'Plain message without envelope')

  const sanitized = sanitizeTurnsForOverlay([
    {
      id: 't1',
      status: 'completed',
      items: [
        { id: 'u1', type: 'user_message', text: combined },
        { id: 'a1', type: 'assistant_message', text: 'Hello' },
      ],
    },
  ])
  assert.equal(sanitized.length, 1)
  assert.equal(sanitized[0].items[0].text, 'Actual follow-up prompt')
})

test('Native mid-turn fork & in-place edit-resend (Codex-class capabilities)', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-msg-codex-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), enableScheduler: false })
  await hub.init()

  const events = []
  const unsub = hub.subscribe((ev) => events.push(ev))
  const codexLike = createFeatureMockProvider('cdx', {
    sessionFork: true,
    sessionForkAtTurn: true,
    turnRevert: true,
  })
  const dispose = hub.registerProvider(codexLike)

  try {
    const s = await hub.createSession({ providerId: 'cdx', cwd: temp, title: 'Main Feature' })
    await hub.sendPrompt(s.sessionKey, { text: 'Turn 1 prompt' })
    await hub.sendPrompt(s.sessionKey, { text: 'Turn 2 prompt', attachments: [{ kind: 'image', isImage: true, path: '/tmp/a.png', name: 'a.png' }] })
    await hub.sendPrompt(s.sessionKey, { text: 'Turn 3 prompt' })

    const loaded = await hub.loadSession(s.sessionKey)
    assert.equal(loaded.turns.length, 3)

    // 1. Mid-turn branch at Turn 0 -> calls native forkSession with lastTurnId = turn0.id
    const midBranch = await hub.forkSession(s.sessionKey, { turnId: loaded.turns[0].id })
    assert.equal(midBranch.branchMode, 'native_turn')
    assert.equal(midBranch.turns.length, 1)
    assert.equal(midBranch.parentSessionKey, s.sessionKey)
    assert.equal(midBranch.topicKind, 'branch')
    assert.equal(midBranch.branchedFrom.turnIndex, 0)
    assert.equal(midBranch.branchedFrom.inheritedTurnCount, 1)
    assert.equal(codexLike._forkCalls.at(-1).opts.lastTurnId, loaded.turns[0].id)

    // Original session remains untouched with 3 turns
    assert.equal((await hub.loadSession(s.sessionKey)).turns.length, 3)

    // 2. Tail branch at Turn 2 -> calls native full fork
    const tailBranch = await hub.forkSession(s.sessionKey, { turnId: loaded.turns[2].id })
    assert.equal(tailBranch.branchMode, 'native_full')
    assert.equal(tailBranch.turns.length, 3)
    assert.equal(codexLike._forkCalls.at(-1).opts.lastTurnId, undefined)

    // 2b. Branching again from a derived branch flattens parentSessionKey to root while preserving branchedFrom
    const nestedBranch = await hub.forkSession(tailBranch.sessionKey)
    assert.equal(nestedBranch.parentSessionKey, s.sessionKey)
    assert.equal(nestedBranch.branchedFrom.sessionKey, tailBranch.sessionKey)
    assert.equal(nestedBranch.topicKind, 'branch')

    // 3. In-place Edit & Resend at Turn 1 -> calls native revertTurn(beforeTurnId=turn1.id), emits session.reloaded, resends edited prompt
    const editRes = await hub.editAndResendTurn(s.sessionKey, {
      turnId: loaded.turns[1].id,
      text: 'Edited Turn 2 prompt',
      attachments: [{ kind: 'image', isImage: true, path: '/tmp/a.png', name: 'a.png' }],
    })
    assert.equal(editRes.mode, 'revert_in_place')
    assert.equal(editRes.sessionKey, s.sessionKey)
    assert.equal(codexLike._revertCalls.length, 1)
    assert.equal(codexLike._revertCalls[0].beforeTurnId, loaded.turns[1].id)
    assert.ok(events.some((e) => e.type === 'session.reloaded' && e.payload.sessionKey === s.sessionKey))

    const afterEdit = await hub.loadSession(s.sessionKey)
    assert.equal(afterEdit.turns.length, 2)
    assert.equal(afterEdit.turns[0].items[0].text, 'Turn 1 prompt')
    assert.equal(afterEdit.turns[1].items[0].text, 'Edited Turn 2 prompt')
    assert.equal(afterEdit.turns[1].items[0].attachments.length, 1)
    assert.equal(afterEdit.turns[1].items[0].attachments[0].path, '/tmp/a.png')

    // 4. Editing Turn 0 also reverts cleanly in place
    const edit0 = await hub.editAndResendTurn(s.sessionKey, {
      turnIndex: 0,
      text: 'Brand new Turn 1',
    })
    assert.equal(edit0.mode, 'revert_in_place')
    const afterEdit0 = await hub.loadSession(s.sessionKey)
    assert.equal(afterEdit0.turns.length, 1)
    assert.equal(afterEdit0.turns[0].items[0].text, 'Brand new Turn 1')
  } finally {
    unsub()
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Context-prefix mid-turn branch and in-session edit-resend (Antigravity-class capabilities)', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-msg-agy-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), enableScheduler: false })
  await hub.init()

  const events = []
  const unsub = hub.subscribe((ev) => events.push(ev))
  const agyLike = createFeatureMockProvider('agy', {
    sessionFork: true,
    sessionForkAtTurn: false,
    turnRevert: false,
  })
  const dispose = hub.registerProvider(agyLike)

  try {
    const s = await hub.createSession({ providerId: 'agy', cwd: temp, title: 'Research Thread' })
    await hub.sendPrompt(s.sessionKey, { text: 'Alpha prompt' })
    await hub.sendPrompt(s.sessionKey, { text: 'Beta prompt' })
    await hub.sendPrompt(s.sessionKey, { text: 'Gamma prompt' })

    const loaded = await hub.loadSession(s.sessionKey)
    assert.equal(loaded.turns.length, 3)

    // 1. Tail branch uses native session/fork
    const tailBranch = await hub.forkSession(s.sessionKey, { turnIndex: 2 })
    assert.equal(tailBranch.branchMode, 'native_full')
    assert.equal(tailBranch.turns.length, 3)
    assert.equal(agyLike._forkCalls.length, 1)

    // 2. Mid-turn branch at Turn 0 creates context-prefix branch with inheritedTurns + transparent first-turn injection
    const midBranch = await hub.forkSession(s.sessionKey, { turnId: loaded.turns[0].id })
    assert.equal(midBranch.branchMode, 'context_prefix')
    assert.equal(midBranch.parentSessionKey, s.sessionKey)
    assert.equal(midBranch.topicKind, 'branch')
    assert.equal(midBranch.turns.length, 0)
    assert.equal(midBranch.inheritedTurns.length, 1)
    assert.equal(midBranch.inheritedTurns[0].items[0].text, 'Alpha prompt')
    assert.equal(midBranch.pendingBranchContext, true)

    // First follow-up transparently injects Turn 0 context for the model, while keeping UI bubble clean!
    await hub.sendPrompt(midBranch.sessionKey, { text: 'Explore branch B' })
    const firstSent = agyLike._sentPrompts.at(-1).input
    assert.ok(firstSent.text.includes(BRANCH_CONTEXT_START))
    assert.ok(firstSent.text.includes('Alpha prompt'))
    assert.ok(!firstSent.text.includes('Beta prompt'))
    assert.ok(firstSent.text.endsWith('Explore branch B'))
    assert.equal(firstSent.displayText, 'Explore branch B')

    // Live SSE event and reloaded session must strip the context envelope from user_message
    const sseUserEvent = events.find(
      (e) =>
        e.type === 'session.event' &&
        e.payload.sessionKey === midBranch.sessionKey &&
        e.payload.event.type === 'turn.started',
    )
    assert.equal(sseUserEvent.payload.event.initialItems[0].text, 'Explore branch B')

    const reloadedBranch = await hub.loadSession(midBranch.sessionKey)
    assert.equal(reloadedBranch.pendingBranchContext, false)
    assert.equal(reloadedBranch.inheritedTurns.length, 1)
    assert.equal(reloadedBranch.turns.length, 1)
    assert.equal(reloadedBranch.turns[0].items[0].text, 'Explore branch B')

    // Second follow-up must NOT re-inject the branch context prefix
    await hub.sendPrompt(midBranch.sessionKey, { text: 'Second branch follow-up' })
    assert.equal(agyLike._sentPrompts.at(-1).input.text, 'Second branch follow-up')

    // 3. Edit & Resend at Turn 1 -> seamlessly overwrites Turn 1 & Turn 2 in place (no duplicate session or branch)
    await hub.pinSession(s.sessionKey, true)
    const eventsBeforeEdit = events.length
    const editMid = await hub.editAndResendTurn(s.sessionKey, {
      turnId: loaded.turns[1].id,
      text: 'Beta revised',
    })
    assert.equal(editMid.mode, 'replace_in_place')
    assert.equal(editMid.previousSessionKey, s.sessionKey)
    assert.notEqual(editMid.sessionKey, s.sessionKey)
    assert.equal(editMid.session.parentSessionKey || null, null)
    assert.equal(editMid.session.branchedFrom || null, null)
    assert.equal(editMid.session.pinned, true)
    assert.equal(editMid.session.inheritedTurnsKind, 'rewound')
    assert.equal(editMid.session.inheritedTurns.length, 1)
    assert.equal(editMid.session.inheritedTurns[0].items[0].text, 'Alpha prompt')
    assert.equal(editMid.session.turns.length, 1)
    assert.equal(editMid.session.turns[0].items[0].text, 'Beta revised')
    const editEvents = events.slice(eventsBeforeEdit)
    const replacedIdx = editEvents.findIndex(
      (e) =>
        e.type === 'session.replaced' &&
        e.payload.previousSessionKey === s.sessionKey &&
        e.payload.sessionKey === editMid.sessionKey,
    )
    const startedIdx = editEvents.findIndex(
      (e) =>
        e.type === 'session.event' &&
        e.payload.sessionKey === editMid.sessionKey &&
        e.payload.event.type === 'turn.started',
    )
    assert.ok(replacedIdx >= 0, 'Must emit session.replaced event')
    assert.ok(startedIdx > replacedIdx, 'session.replaced must fire before turn.started so streaming is not dropped')
    assert.ok(!editEvents.some((e) => e.type === 'session.created'), 'Must not emit a separate visible session.created')
    const midPrompt = agyLike._sentPrompts.at(-1).input
    assert.ok(midPrompt.text.includes(BRANCH_CONTEXT_START))
    assert.ok(midPrompt.text.includes('Alpha prompt'))
    assert.ok(!midPrompt.text.includes('Beta prompt'))
    assert.ok(!midPrompt.text.includes('Gamma prompt'))
    assert.ok(midPrompt.text.endsWith('Beta revised'))
    assert.equal(midPrompt.displayText, 'Beta revised')

    // Superseded snapshot must be hidden even when includeArchived=true (no extra session in sidebar)
    const listedAfterMid = await hub.listAllSessions({ providerId: 'agy', includeArchived: true })
    assert.ok(!listedAfterMid.sessions.some((row) => row.sessionKey === s.sessionKey))
    assert.ok(listedAfterMid.sessions.some((row) => row.sessionKey === editMid.sessionKey))

    // 4. Edit & Resend at Turn 0 (inside rewound inheritedTurns) -> clean fresh overwrite with zero leftover context
    const editFirst = await hub.editAndResendTurn(editMid.sessionKey, {
      turnIndex: 0,
      turnSource: 'inherited',
      text: 'Alpha revised from scratch',
    })
    assert.equal(editFirst.mode, 'replace_in_place')
    assert.equal(editFirst.previousSessionKey, editMid.sessionKey)
    assert.notEqual(editFirst.sessionKey, editMid.sessionKey)
    assert.equal(editFirst.session.pinned, true)
    assert.equal(editFirst.session.inheritedTurns.length, 0)
    assert.equal(editFirst.session.turns.length, 1)
    assert.equal(editFirst.session.turns[0].items[0].text, 'Alpha revised from scratch')
    assert.equal(agyLike._sentPrompts.at(-1).input.text, 'Alpha revised from scratch')
    assert.ok(!agyLike._sentPrompts.at(-1).input.text.includes(BRANCH_CONTEXT_START))

    // Reloaded replacement session stays clean and only the latest replacement appears in listSessions
    const reloadedFinal = await hub.loadSession(editFirst.sessionKey)
    assert.equal(reloadedFinal.inheritedTurns.length, 0)
    assert.equal(reloadedFinal.turns.length, 1)
    assert.equal(reloadedFinal.turns[0].items[0].text, 'Alpha revised from scratch')
    const listedAfterFirst = await hub.listAllSessions({ providerId: 'agy', includeArchived: true })
    assert.ok(!listedAfterFirst.sessions.some((row) => row.sessionKey === s.sessionKey))
    assert.ok(!listedAfterFirst.sessions.some((row) => row.sessionKey === editMid.sessionKey))
    assert.ok(listedAfterFirst.sessions.some((row) => row.sessionKey === editFirst.sessionKey))
  } finally {
    unsub()
    dispose()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Revert failure degrades cleanly to replace_in_place and guards reject running/readOnly/empty actions', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-msg-guard-'))
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), enableScheduler: false })
  await hub.init()

  const fallbackCodex = createFeatureMockProvider(
    'cdx-old',
    { sessionFork: true, sessionForkAtTurn: true, turnRevert: true },
    {
      onRevert() {
        throw new Error('Method not found: thread/revert')
      },
    },
  )
  const readOnlyProvider = createFeatureMockProvider('ro', { readOnly: true, sessionFork: false })
  const d1 = hub.registerProvider(fallbackCodex)
  const d2 = hub.registerProvider(readOnlyProvider)

  try {
    const s = await hub.createSession({ providerId: 'cdx-old', cwd: temp, title: 'Older Server' })
    await hub.sendPrompt(s.sessionKey, { text: 'One' })
    await hub.sendPrompt(s.sessionKey, { text: 'Two' })

    // Revert fails -> cleanly falls back to native mid-turn fork + in-place replacement (old Turn 1 overwritten)
    const res = await hub.editAndResendTurn(s.sessionKey, { turnIndex: 1, text: 'Two revised' })
    assert.equal(res.mode, 'replace_in_place')
    assert.equal(res.previousSessionKey, s.sessionKey)
    assert.notEqual(res.sessionKey, s.sessionKey)
    assert.equal(res.session.inheritedTurns.length, 0)
    assert.equal(res.session.turns.length, 2)
    assert.equal(res.session.turns[0].items[0].text, 'One')
    assert.equal(res.session.turns[1].items[0].text, 'Two revised')
    const listed = await hub.listAllSessions({ providerId: 'cdx-old', includeArchived: true })
    assert.ok(!listed.sessions.some((row) => row.sessionKey === s.sessionKey))
    assert.ok(listed.sessions.some((row) => row.sessionKey === res.sessionKey))

    // Empty message rejected
    await assert.rejects(() => hub.editAndResendTurn(res.sessionKey, { turnIndex: 0, text: '   ' }), /不能为空/)

    // Read-only session rejects direct branch & edit-resend
    const roS = await hub.createSession({ providerId: 'ro', cwd: temp, title: 'ReadOnly' })
    await assert.rejects(() => hub.forkSession(roS.sessionKey), /只读会话/)
    await assert.rejects(() => hub.editAndResendTurn(roS.sessionKey, { turnIndex: 0, text: 'Hi' }), /只读会话/)
  } finally {
    d1()
    d2()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Codex userMessage image attachments preserve isImage and round-trip through _buildUserInput', () => {
  const normalized = normalizeCodexItem({
    id: 'u-img-1',
    type: 'userMessage',
    content: [
      { type: 'text', text: 'Check this screenshot' },
      { type: 'localImage', path: '/tmp/shot.png' },
      { type: 'image', url: 'https://example.com/a.png' },
    ],
  })
  assert.equal(normalized.attachments.length, 2)
  assert.equal(normalized.attachments[0].isImage, true)
  assert.equal(normalized.attachments[1].isImage, true)

  const codex = new CodexProvider()
  const built = codex._buildUserInput({
    text: normalized.text,
    attachments: normalized.attachments,
  })
  assert.deepEqual(built, [
    { type: 'text', text: 'Check this screenshot' },
    { type: 'localImage', path: '/tmp/shot.png' },
    { type: 'image', url: 'https://example.com/a.png' },
  ])
})
