import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentHub } from '../agent-hub/hub.mjs'
import {
  formatPromptWithQuotes,
  hydrateAcpTurnsWithTranscriptQuotes,
  normalizeQuoteList,
  parseAntigravityUserInput,
  stripFormattedQuotesPrefix,
} from '../agent-hub/quotes.mjs'
import { AntigravityProvider, parseAntigravityTranscriptJsonl } from '../agent-plugins/antigravity/index.mjs'

function createMockRuntimeProvider(id = 'antigravity', { echoFormattedText = false, delayMs = 20 } = {}) {
  const sessions = new Map()
  const sentPrompts = []
  const archivedNativeIds = []
  const interruptedNativeIds = []
  let hostApi = null
  let seq = 1
  let turnSeq = 1

  return {
    id,
    name: `Mock ${id}`,
    shortName: id,
    protocol: 'mock/1.0',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionRename: 'native',
      sessionArchive: 'native',
      streaming: true,
      interrupt: true,
      steerWhileRunning: true,
      modelSelection: true,
      sandboxSelection: true,
    },
    _sentPrompts: sentPrompts,
    _archivedNativeIds: archivedNativeIds,
    _interruptedNativeIds: interruptedNativeIds,
    _sessions: sessions,
    init(api) {
      hostApi = api
    },
    async getRuntimeStatus() {
      return { state: 'ready', version: '1.0.0' }
    },
    async getConfig() {
      return {
        current: { model: 'gemini-pro', effort: 'high', mode: 'default', sandbox: 'workspace-write' },
        models: [{ id: 'gemini-pro', name: 'Gemini Pro' }],
        efforts: [{ id: 'high', label: 'High' }],
        modes: [{ id: 'default', name: 'Default' }],
        sandboxes: [{ id: 'read-only', name: 'Read Only' }, { id: 'workspace-write', name: 'Workspace Write' }],
      }
    },
    async updateConfig(patch) {
      return { current: { model: patch.model || 'gemini-pro', effort: patch.effort || 'high', mode: patch.mode || 'default' } }
    },
    async listSessions() {
      return [...sessions.values()].map((s) => ({
        nativeSessionId: s.nativeSessionId,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        status: s.status,
        archivedNative: Boolean(s.archivedNative),
      }))
    },
    async createSession({ cwd = '/tmp', title = '新会话', model = 'gemini-pro' } = {}) {
      const nativeSessionId = `${id}-sess-${seq++}`
      const rec = {
        nativeSessionId,
        title,
        cwd,
        model,
        status: 'idle',
        updatedAt: new Date().toISOString(),
        archivedNative: false,
        turns: [],
      }
      sessions.set(nativeSessionId, rec)
      return { ...rec }
    },
    async loadSession(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error(`Session not found: ${nativeSessionId}`)
      return {
        ...rec,
        turns: rec.turns.map((t) => ({
          ...t,
          items: t.items.map((it) => ({ ...it })),
        })),
      }
    },
    async archiveSession(nativeSessionId, archived = true) {
      archivedNativeIds.push({ nativeSessionId, archived })
      const rec = sessions.get(nativeSessionId)
      if (rec) rec.archivedNative = Boolean(archived)
    },
    async interrupt(nativeSessionId) {
      interruptedNativeIds.push(nativeSessionId)
      const rec = sessions.get(nativeSessionId)
      if (rec?._activeTimer) {
        clearTimeout(rec._activeTimer)
        rec._activeTimer = null
        rec.status = 'idle'
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'turn.completed',
          turnId: rec._activeTurnId,
          status: 'interrupted',
        })
      }
    },
    async sendPrompt(nativeSessionId, input = {}, opts = {}) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error(`Session not found: ${nativeSessionId}`)
      sentPrompts.push({ nativeSessionId, input, opts })
      const turnId = `turn-${turnSeq++}`
      const userItem = {
        id: `${turnId}-u`,
        type: 'user_message',
        text: echoFormattedText ? String(input.text || '') : String(input.displayText ?? input.text ?? ''),
        ...(Array.isArray(input.quotes) && input.quotes.length > 0 && !echoFormattedText
          ? { quotes: input.quotes }
          : {}),
        attachments: input.attachments || [],
        createdAt: new Date().toISOString(),
      }
      const turn = { id: turnId, status: 'running', startedAt: new Date().toISOString(), items: [userItem] }
      rec.turns.push(turn)
      rec.status = 'running'
      rec._activeTurnId = turnId

      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [userItem],
      })

      const replyItemId = `${turnId}-a`
      const chunk1 = '简而言之，'
      const chunk2 = `回答(${String(input.text || '').slice(-24)})`
      rec._activeTimer = setTimeout(() => {
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'item.delta',
          turnId,
          itemId: replyItemId,
          itemType: 'assistant_message',
          field: 'text',
          delta: chunk1,
        })
        rec._activeTimer = setTimeout(() => {
          rec._activeTimer = null
          const fullReply = {
            id: replyItemId,
            type: 'assistant_message',
            text: chunk1 + chunk2,
            streaming: false,
          }
          turn.items.push(fullReply)
          turn.status = 'completed'
          rec.status = 'idle'
          hostApi?.emitSessionEvent('local', nativeSessionId, {
            type: 'item.delta',
            turnId,
            itemId: replyItemId,
            itemType: 'assistant_message',
            field: 'text',
            delta: chunk2,
          })
          hostApi?.emitSessionEvent('local', nativeSessionId, {
            type: 'item.upsert',
            turnId,
            item: fullReply,
          })
          hostApi?.emitSessionEvent('local', nativeSessionId, {
            type: 'turn.completed',
            turnId,
            status: 'completed',
          })
        }, delayMs)
      }, delayMs)

      return { turnId }
    },
    async steer(nativeSessionId, input = {}, opts = {}) {
      sentPrompts.push({ nativeSessionId, input, opts, steered: true })
    },
  }
}

test('parseAntigravityUserInput extracts native @[Quote] blocks cleanly in all positions', () => {
  // 1. Standard leading @[Quote]
  const raw1 = [
    '<USER_REQUEST>',
    '@[Quote] 说人话',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-11T20:07:10+08:00.',
    '',
    'The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:',
    '',
    '@[Quote] is a [Text Block]:',
    '闭源沙箱缺陷（make_toast num_envs >= 2）',
    'Newton articulation batches require homogeneous topology.',
    '</ADDITIONAL_METADATA>',
  ].join('\n')

  const parsed1 = parseAntigravityUserInput(raw1)
  assert.equal(parsed1.text, '说人话')
  assert.equal(parsed1.quotes.length, 1)
  assert.equal(parsed1.quotes[0].label, 'Quote')
  assert.equal(
    parsed1.quotes[0].text,
    '闭源沙箱缺陷（make_toast num_envs >= 2）\nNewton articulation batches require homogeneous topology.',
  )

  // 2. Trailing @[Quote]
  const raw2 = [
    '<USER_REQUEST>',
    '当前有哪些快捷键@[Quote] ',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-09T23:44:26+08:00.',
    '',
    '@[Quote] is a [Text Block]:',
    'AppSettingsWindowController.swift：在 ⌘, 页新增快捷键。',
    '</ADDITIONAL_METADATA>',
  ].join('\n')
  const parsed2 = parseAntigravityUserInput(raw2)
  assert.equal(parsed2.text, '当前有哪些快捷键')
  assert.equal(parsed2.quotes.length, 1)
  assert.equal(parsed2.quotes[0].text, 'AppSettingsWindowController.swift：在 ⌘, 页新增快捷键。')

  // 3. Mixed File mention + multiple @[Quote] blocks + trailing uploaded image footer
  const raw3 = [
    '<USER_REQUEST>',
    '@[/tmp/spec.md] 对比 @[Quote] 和 @[Quote]',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-13T16:37:32+08:00.',
    '',
    '@[/tmp/spec.md] is a [File]:',
    '/tmp/spec.md',
    '',
    '@[Quote] is a [Text Block]:',
    '第一段引用',
    '第二行',
    '',
    '@[Quote] is a [Text Block]:',
    '第二段引用',
    '',
    'The user has uploaded 1 image(s):',
    '- /tmp/uploaded.png',
    'You can embed these images in an artifact if you need the USER to review them.',
    '</ADDITIONAL_METADATA>',
  ].join('\n')
  const parsed3 = parseAntigravityUserInput(raw3)
  assert.equal(parsed3.text, '@[/tmp/spec.md] 对比 和')
  assert.equal(parsed3.quotes.length, 2)
  assert.equal(parsed3.quotes[0].text, '第一段引用\n第二行')
  assert.equal(parsed3.quotes[1].text, '第二段引用')

  // 4. Quote-only user turn
  const raw4 = [
    '<USER_REQUEST>',
    '@[Quote]',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    '仅引用内容',
    '</ADDITIONAL_METADATA>',
  ].join('\n')
  const parsed4 = parseAntigravityUserInput(raw4)
  assert.equal(parsed4.text, '')
  assert.equal(parsed4.quotes.length, 1)
  assert.equal(parsed4.quotes[0].text, '仅引用内容')
})

test('parseAntigravityTranscriptJsonl + local fast loader recover truncated USER_INPUT quotes from transcript_full.jsonl', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-quote-transcript-'))
  try {
    const sid = 'sess-quote-full'
    const logsDir = join(dir, sid, '.system_generated', 'logs')
    await mkdir(logsDir, { recursive: true })

    const longQuote = 'A'.repeat(2500)
    const compactLine = JSON.stringify({
      step_index: 0,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-13T00:00:00Z',
      truncated_fields: ['content'],
      content: `<USER_REQUEST>\n@[Quote] 总结一下\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\n${longQuote.slice(0, 400)}\n<truncated 2100 bytes>\n</ADDITIONAL_METADATA>`,
    })
    const fullLine = JSON.stringify({
      step_index: 0,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-13T00:00:00Z',
      content: `<USER_REQUEST>\n@[Quote] 总结一下\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\n${longQuote}\n</ADDITIONAL_METADATA>`,
    })
    const replyLine = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      response: '好的，这是总结。',
    })
    const quoteOnlyLine = JSON.stringify({
      step_index: 2,
      source: 'USER',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n@[Quote]\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\n单独引用的文本\n</ADDITIONAL_METADATA>',
    })

    await writeFile(join(logsDir, 'transcript.jsonl'), [compactLine, replyLine, quoteOnlyLine].join('\n'), 'utf8')
    await writeFile(join(logsDir, 'transcript_full.jsonl'), [fullLine, replyLine, quoteOnlyLine].join('\n'), 'utf8')

    const provider = new AntigravityProvider({ localBrainDir: dir })
    const loaded = await provider._readLocalSessionFast(sid, { cwd: dir })
    assert.ok(loaded, 'fast local transcript load should succeed')
    assert.equal(loaded.turns.length, 2)
    const u1 = loaded.turns[0].items[0]
    assert.equal(u1.type, 'user_message')
    assert.equal(u1.text, '总结一下')
    assert.equal(u1.quotes.length, 1)
    assert.equal(u1.quotes[0].text.length, 2500)
    assert.ok(!u1.quotes[0].text.includes('<truncated'))

    const u2 = loaded.turns[1].items[0]
    assert.equal(u2.text, '')
    assert.equal(u2.quotes.length, 1)
    assert.equal(u2.quotes[0].text, '单独引用的文本')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hydrateAcpTurnsWithTranscriptQuotes restores @[Quote] blocks omitted by ACP session/load replay', () => {
  const transcriptRaw = [
    JSON.stringify({
      step_index: 0,
      source: 'USER',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n先看看配置\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      response: '看完了',
    }),
    JSON.stringify({
      step_index: 2,
      source: 'USER',
      type: 'USER_INPUT',
      content:
        '<USER_REQUEST>\n@[Quote] 说人话\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\nNewton articulation batches require homogeneous topology.\n</ADDITIONAL_METADATA>',
    }),
  ].join('\n')

  const parsedTranscript = parseAntigravityTranscriptJsonl(transcriptRaw)
  // Real `agy acp` drops @[Quote] and leaves a leading space (" 说人话")
  const acpTurns = [
    { id: 'r1', status: 'completed', items: [{ id: 'u1', type: 'user_message', text: '先看看配置' }] },
    { id: 'r2', status: 'completed', items: [{ id: 'u2', type: 'user_message', text: ' 说人话' }] },
  ]

  hydrateAcpTurnsWithTranscriptQuotes(acpTurns, parsedTranscript.turns)
  assert.equal(acpTurns[0].items[0].quotes, undefined)
  assert.equal(acpTurns[1].items[0].text, '说人话')
  assert.equal(acpTurns[1].items[0].quotes?.length, 1)
  assert.equal(
    acpTurns[1].items[0].quotes[0].text,
    'Newton articulation batches require homogeneous topology.',
  )
})

test('formatPromptWithQuotes & stripFormattedQuotesPrefix round-trip multi-line and multiple quotes', () => {
  const quotes = normalizeQuoteList([
    { text: '第一行\n\n第三行' },
    { text: '第二段引用' },
  ])
  const formatted = formatPromptWithQuotes('解释区别', quotes)
  assert.equal(formatted, '> 第一行\n>\n> 第三行\n\n> 第二段引用\n\n解释区别')
  assert.equal(stripFormattedQuotesPrefix(formatted, quotes), '解释区别')
})

test('AgentHub persists, hydrates, queues, and resends quotes across providers echoing formatted prompts', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'uaw-quote-hub-'))
  const hub = new AgentHub({ dataDir, defaultCwd: dataDir, enableSessionWatchers: false })
  try {
    const provider = createMockRuntimeProvider('codex', { echoFormattedText: true, delayMs: 15 })
    hub.registerProvider(provider)

    const session = await hub.createSession({ providerId: 'codex', cwd: dataDir })
    const quotes = [{ id: 'q1', text: '第一行内容\n第二行内容', source: 'assistant' }]

    // 1. Send with quotes: provider receives blockquote-formatted prompt, live & reloaded turns preserve structured quotes + clean text
    await hub.sendPrompt(session.sessionKey, { text: '用通俗的话解释', quotes })
    assert.equal(provider._sentPrompts.length, 1)
    assert.equal(
      provider._sentPrompts[0].input.text,
      '> 第一行内容\n> 第二行内容\n\n用通俗的话解释',
    )

    // Wait for turn completion
    await new Promise((r) => setTimeout(r, 80))

    // Reload from provider (which echoed formatted text) — hub should hydrate `quotes` & strip prefix
    hub.liveSessions.delete(session.sessionKey)
    const reloaded = await hub.loadSession(session.sessionKey)
    const uItem = reloaded.turns[0].items.find((it) => it.type === 'user_message')
    assert.equal(uItem.text, '用通俗的话解释')
    assert.equal(uItem.quotes?.length, 1)
    assert.equal(uItem.quotes[0].text, '第一行内容\n第二行内容')

    // 2. Enqueue a quote-only message while forced into queue
    const enq = await hub.enqueuePrompt(session.sessionKey, {
      text: '',
      quotes: [{ text: '排队中的引用片段' }],
      forceQueue: true,
    })
    assert.equal(enq.queued, true)
    assert.equal(enq.queue.length, 1)
    assert.equal(enq.queue[0].quotes.length, 1)
    assert.equal(enq.queue[0].quotes[0].text, '排队中的引用片段')

    // Update queued text while keeping quotes intact
    const upd = hub.updateQueuedPrompt(session.sessionKey, enq.item.id, { text: '补充问题' })
    assert.equal(upd.item.text, '补充问题')
    assert.equal(upd.item.quotes.length, 1)
  } finally {
    await hub.dispose()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('AgentHub askSideQuestion streams SSE deltas, preserves multi-turn history, supports cancel, and never pollutes main session or sidebar', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'uaw-sq-hub-'))
  const hub = new AgentHub({ dataDir, defaultCwd: dataDir, enableSessionWatchers: false })
  try {
    const provider = createMockRuntimeProvider('antigravity', { delayMs: 25 })
    hub.registerProvider(provider)

    const mainSession = await hub.createSession({ providerId: 'antigravity', cwd: dataDir })
    await hub.sendPrompt(mainSession.sessionKey, { text: '主对话问题' })
    await new Promise((r) => setTimeout(r, 90))

    const mainTurnsBefore = (hub.liveSessions.get(mainSession.sessionKey)?.turns || []).length
    assert.equal(mainTurnsBefore, 1)

    // Subscribe to SSE events to verify real-time sideQuestion streaming
    const events = []
    const unsub = hub.subscribe((ev) => events.push(ev))

    const res = await hub.askSideQuestion({
      requestId: 'sq-test-1',
      sessionKey: mainSession.sessionKey,
      quote: 'Newton articulation batches require homogeneous topology.',
      question: '说人话',
      history: [{ role: 'user', text: '这是什么引擎？' }, { role: 'assistant', text: '物理仿真引擎。' }],
    })
    unsub()

    assert.equal(res.ok, true)
    assert.equal(res.requestId, 'sq-test-1')
    assert.equal(res.cancelled, false)
    assert.ok(res.answer.includes('简而言之，'))

    // Verify SSE streaming lifecycle events
    const sqTypes = events.filter((e) => e.type.startsWith('sideQuestion.')).map((e) => e.type)
    assert.ok(sqTypes.includes('sideQuestion.started'))
    assert.ok(sqTypes.includes('sideQuestion.delta'))
    assert.ok(sqTypes.includes('sideQuestion.completed'))

    // Verify prompt sent to ephemeral session contained quote, conversation context, and prior history
    const lastSent = provider._sentPrompts[provider._sentPrompts.length - 1]
    assert.ok(lastSent.input.text.includes('<quoted_selection>'))
    assert.ok(lastSent.input.text.includes('Newton articulation batches'))
    assert.ok(lastSent.input.text.includes('<conversation_context>'))
    assert.ok(lastSent.input.text.includes('<side_question_history>'))
    assert.ok(lastSent.input.text.includes('说人话'))

    // Verify main session turns were NOT modified at all
    const mainTurnsAfter = (hub.liveSessions.get(mainSession.sessionKey)?.turns || []).length
    assert.equal(mainTurnsAfter, mainTurnsBefore)

    // Verify ephemeral side-question session was natively archived & does NOT appear in active sidebar sessions
    assert.equal(provider._archivedNativeIds.length, 1)
    const listed = await hub.listAllSessions({ includeArchived: false })
    assert.equal(listed.sessions.length, 1)
    assert.equal(listed.sessions[0].sessionKey, mainSession.sessionKey)

    // Test cancellation of an in-flight side question
    const slowProvider = createMockRuntimeProvider('codex', { delayMs: 250 })
    hub.registerProvider(slowProvider)
    const pendingAsk = hub.askSideQuestion({
      requestId: 'sq-cancel-1',
      sessionKey: mainSession.sessionKey,
      providerId: 'codex',
      quote: 'slow excerpt',
      question: '慢问题',
    })
    await new Promise((r) => setTimeout(r, 35))
    const cancelRes = hub.cancelSideQuestion('sq-cancel-1')
    assert.equal(cancelRes.cancelled, true)
    const askResult = await pendingAsk
    assert.equal(askResult.cancelled, true)
    assert.equal(slowProvider._interruptedNativeIds.length, 1)

    // Test includeMainContext=false omits <conversation_context> and allowReadTools=true enables read-only tools + passes references
    const isolatedRes = await hub.askSideQuestion({
      requestId: 'sq-isolated-1',
      sessionKey: mainSession.sessionKey,
      providerId: 'antigravity',
      question: '独立追问测试',
      includeMainContext: false,
      allowReadTools: true,
      references: [{ path: 'src/app.mjs' }],
    })
    assert.equal(isolatedRes.ok, true)
    assert.equal(isolatedRes.includeMainContext, false)
    assert.equal(isolatedRes.allowReadTools, true)
    const isolatedSent = provider._sentPrompts[provider._sentPrompts.length - 1]
    assert.equal(isolatedSent.input.text.includes('<conversation_context>'), false)
    assert.match(isolatedSent.input.text, /只读工具/)
    assert.deepEqual(isolatedSent.input.references, [{ path: 'src/app.mjs' }])
  } finally {
    await hub.dispose()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
