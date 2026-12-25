import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { AgentHub, sanitizeTurnsForOverlay } from '../agent-hub/hub.mjs'
import { makeSessionKey } from '../agent-hub/contract.mjs'
import {
  AntigravityProvider,
  buildRemoteAntigravityTranscriptScript,
  parseAntigravityTranscriptJsonl,
} from '../agent-plugins/antigravity/index.mjs'
import { normalizeCodexItem, parseCodexRolloutJsonl } from '../agent-plugins/codex/index.mjs'
import { applyLiveEventToSession } from '../workspace/agents/uaw-api.mjs'
import {
  computeNextMatchIndex,
  itemMatchesFindQuery,
  normalizeFindQuery,
  textContainsFindQuery,
  turnMatchesFindQuery,
} from '../workspace/agents/uaw-find.mjs'

const execFileAsync = promisify(execFile)

test('Antigravity local transcript hydrates full PLANNER_RESPONSE, thinking, tool_calls, GENERIC, and USER_INPUT from transcript_full.jsonl without truncation', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-agy-full-'))
  try {
    const convId = 'conv-long-1'
    const logsDir = join(temp, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs')
    await mkdir(logsDir, { recursive: true })

    const fullUser = `USER_START_${'U'.repeat(9000)}_USER_END`
    const fullThinking = `THINK_START_${'T'.repeat(11000)}_THINK_END`
    const fullReply = `REPLY_START_${'R'.repeat(22000)}_REPLY_END_999`
    const fullToolArgs = { path: '/repo/long.mjs', content: `ARG_${'A'.repeat(7000)}_ARG_END` }
    const fullToolOut = `TOOL_OUT_START_${'O'.repeat(15000)}_TOOL_OUT_END`

    const compactLines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: 'USER_START_\n<truncated 8900 bytes>\n',
        truncated_fields: ['content'],
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        thinking: 'THINK_START_\n<truncated 10900 bytes>\n',
        tool_calls: [{ id: 'tc-1', name: 'write_file', arguments: { truncated: true } }],
        truncated_fields: ['thinking', 'tool_calls'],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        content: 'TOOL_OUT_START_\n<truncated 14900 bytes>\n',
        truncated_fields: ['content'],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        content: 'REPLY_START_\n<truncated 21900 bytes>\n',
        truncated_fields: ['content'],
      }),
    ]

    const fullLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: fullUser }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        thinking: fullThinking,
        tool_calls: [{ id: 'tc-1', name: 'write_file', arguments: fullToolArgs }],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', content: fullToolOut }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: fullReply }),
    ]

    await writeFile(join(logsDir, 'transcript.jsonl'), compactLines.join('\n') + '\n', 'utf8')
    await writeFile(join(logsDir, 'transcript_full.jsonl'), fullLines.join('\n') + '\n', 'utf8')

    // 1. Direct parser with Map fullLines
    const parsedDirect = parseAntigravityTranscriptJsonl(compactLines.join('\n'), {
      fullLines: new Map(fullLines.map((l, idx) => [idx, l])),
    })
    assert.equal(parsedDirect.turns.length, 1)
    assert.deepEqual(parsedDirect.truncatedLineIndices, [0, 1, 2, 3])
    assert.deepEqual(parsedDirect.truncatedUserLineIndices, [0])

    const items = parsedDirect.turns[0].items
    assert.equal(items.find((i) => i.type === 'user_message')?.text, fullUser)
    assert.equal(items.find((i) => i.type === 'reasoning')?.text, fullThinking)
    const toolItem = items.find((i) => i.type === 'tool_call')
    assert.equal(toolItem?.arguments?.content, fullToolArgs.content)
    assert.equal(toolItem?.output, fullToolOut)
    assert.equal(items.find((i) => i.type === 'assistant_message')?.text, fullReply)

    // 2. Streaming _parseLocalTranscriptFile (reads only truncated lines from transcript_full.jsonl)
    const provider = new AntigravityProvider({
      appDataDir: 'antigravity',
      localBrainDir: join(temp, '.gemini', 'antigravity', 'brain'),
      idleTimeoutMs: 0,
    })
    const loaded = await provider._parseLocalTranscriptFile(convId)
    assert.ok(loaded?.parsed?.turns?.length === 1)
    const loadedItems = loaded.parsed.turns[0].items
    assert.equal(loadedItems.find((i) => i.type === 'assistant_message')?.text, fullReply)
    assert.equal(loadedItems.find((i) => i.type === 'reasoning')?.text, fullThinking)
    assert.equal(loadedItems.find((i) => i.type === 'tool_call')?.output, fullToolOut)
    assert.equal(loadedItems.find((i) => i.type === 'user_message')?.text, fullUser)
    assert.equal(JSON.stringify(loadedItems).includes('<truncated'), false)

    // 3. Fallback directly to transcript_full.jsonl when transcript.jsonl is missing
    await rm(join(logsDir, 'transcript.jsonl'))
    const loadedFallback = await provider._parseLocalTranscriptFile(convId)
    assert.equal(
      loadedFallback?.parsed?.turns?.[0]?.items?.find((i) => i.type === 'assistant_message')?.text,
      fullReply,
    )
    await provider.dispose()
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('Antigravity remote transcript script hydrates truncated assistant/tool entries while skipping bulky SYSTEM_MESSAGE', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-agy-remote-'))
  try {
    const convId = 'conv-remote-1'
    const logsDir = join(temp, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs')
    await mkdir(logsDir, { recursive: true })

    const fullReply = `REMOTE_BEGIN_${'Z'.repeat(16000)}_REMOTE_END`
    const hugeSystem = `HUGE_SYSTEM_PAYLOAD_${'S'.repeat(60000)}`

    const compact = [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: 'sys\n<truncated 60000 bytes>',
        truncated_fields: ['content'],
      }),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '远程长回复测试' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        content: 'REMOTE_BEGIN_\n<truncated 16000 bytes>',
        truncated_fields: ['content'],
      }),
    ].join('\n')

    const full = [
      JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: hugeSystem }),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '远程长回复测试' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: fullReply }),
    ].join('\n')

    await writeFile(join(logsDir, 'transcript.jsonl'), compact + '\n', 'utf8')
    await writeFile(join(logsDir, 'transcript_full.jsonl'), full + '\n', 'utf8')

    const script = buildRemoteAntigravityTranscriptScript(['antigravity'], convId)
    const { stdout } = await execFileAsync('/bin/sh', ['-c', script], {
      env: { ...process.env, HOME: temp },
      encoding: 'buffer',
      maxBuffer: 16 * 1024 * 1024,
    })
    const mergedText = gunzipSync(stdout).toString('utf8')
    assert.equal(mergedText.includes('HUGE_SYSTEM_PAYLOAD_'), false, 'SYSTEM_MESSAGE full body must be skipped')

    const parsed = parseAntigravityTranscriptJsonl(mergedText)
    assert.equal(parsed.turns.length, 1)
    assert.equal(parsed.turns[0].items.find((i) => i.type === 'assistant_message')?.text, fullReply)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('Codex rollout & item normalization preserve long replies, >400-line added files, legacy agent_message, and final_answer after commentary', () => {
  const longReply = `CODEX_HEAD_${'C'.repeat(42000)}_CODEX_TAIL`
  const longAddedFile = Array.from({ length: 550 }, (_, idx) => `const line_${idx + 1} = ${idx + 1};`).join('\n')

  const rollout = [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thr-long', cwd: '/tmp/proj' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: '生成一个 550 行的文件' }] },
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        item: {
          type: 'AgentMessage',
          id: 'c1',
          phase: 'commentary',
          content: [{ type: 'Text', text: '我先检查一下文件结构。' }],
        },
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        item: {
          type: 'FileChange',
          id: 'fc1',
          status: 'completed',
          changes: {
            '/tmp/proj/big.js': { type: 'add', content: longAddedFile },
          },
        },
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 't1',
        last_agent_message: longReply,
      },
    }),
    // Turn 2 with legacy event_msg agent_message
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', turn_id: 't2', message: '继续' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', turn_id: 't2', message: 'LEGACY_AGENT_MSG_FULL' } }),
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 't2', last_agent_message: 'LEGACY_AGENT_MSG_FULL' },
    }),
  ].join('\n')

  const parsed = parseCodexRolloutJsonl(rollout)
  assert.equal(parsed.turns.length, 2)

  const fc = parsed.turns[0].items.find((i) => i.type === 'file_change')
  assert.equal(fc.changes[0].additions, 550)
  assert.ok(fc.changes[0].diff.includes('+const line_550 = 550;'), 'Added file diff must not truncate at 400 lines')

  const t1Assistants = parsed.turns[0].items.filter((i) => i.type === 'assistant_message')
  assert.equal(t1Assistants.length, 2, 'task_complete.last_agent_message must be appended when only commentary existed')
  assert.equal(t1Assistants[1].text, longReply)

  const t2Assistants = parsed.turns[1].items.filter((i) => i.type === 'assistant_message')
  assert.equal(t2Assistants.length, 1, 'Matching task_complete.last_agent_message must not duplicate legacy agent_message')
  assert.equal(t2Assistants[0].text, 'LEGACY_AGENT_MSG_FULL')

  // Live normalizeCodexItem fallback when item.content is array and item.text is missing
  const normalized = normalizeCodexItem({
    id: 'a-arr',
    type: 'agentMessage',
    content: [{ type: 'text', text: 'Part 1' }, { type: 'output_text', text: 'Part 2' }],
  })
  assert.equal(normalized.type, 'assistant_message')
  assert.equal(normalized.text, 'Part 1\nPart 2')
})

test('AgentHub preserves large outputs (>150KB), rejects stale version-2 disk cache, detects replay gap, and prevents empty item.upsert clobbering', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-hub-full-'))
  try {
    const dataDir = join(temp, 'uaw')
    const hugeCmdOut = `CMD_HEAD_${'X'.repeat(180_000)}_CMD_TAIL`
    const hugeToolOut = `TOOL_HEAD_${'Y'.repeat(180_000)}_TOOL_TAIL`
    const hugeReply = `ASST_HEAD_${'M'.repeat(40_000)}_ASST_TAIL`

    let loadCalls = 0
    const provider = {
      id: 'antigravity',
      name: 'Antigravity',
      protocol: 'mock',
      capabilities: { sessionList: true, sessionResume: true },
      async getRuntimeStatus() {
        return { state: 'ready', available: true, authenticated: true }
      },
      async getConfig() {
        return { current: { model: 'm1' }, models: [{ id: 'm1', name: 'M1' }] }
      },
      async listSessions() {
        return [{ nativeSessionId: 's-long', title: 'Long', cwd: temp, updatedAt: '2026-12-14T08:00:00Z' }]
      },
      async createSession() {
        return { nativeSessionId: 's-new', title: 'New', cwd: temp, turns: [] }
      },
      async loadSession(id) {
        loadCalls++
        return {
          nativeSessionId: id,
          title: 'Long',
          cwd: temp,
          updatedAt: '2026-12-14T08:00:00Z',
          turns: [
            {
              id: 't1',
              status: 'completed',
              items: [
                { id: 'u1', type: 'user_message', text: `U_${'Q'.repeat(16000)}_END` },
                { id: 'r1', type: 'reasoning', summary: `S_${'R'.repeat(4000)}`, text: `T_${'R'.repeat(6000)}_END` },
                { id: 'c1', type: 'command_execution', command: 'cat big.log', output: hugeCmdOut, status: 'completed', exitCode: 0 },
                { id: 'tc1', type: 'tool_call', name: 'read_file', arguments: { path: 'a.txt', note: 'N'.repeat(5000) }, output: hugeToolOut, status: 'completed' },
                { id: 'a1', type: 'assistant_message', text: hugeReply },
              ],
            },
          ],
        }
      },
      async sendPrompt() {
        return { turnId: 't2' }
      },
    }

    const hub = new AgentHub({ defaultCwd: temp, dataDir, autoWarmup: false })
    await hub.init()
    hub.registerProvider(provider)
    await hub.syncProviderSessions('antigravity', 'local', { force: true, emitSessionsSynced: false })

    const key = makeSessionKey('antigravity', 'local', 's-long')
    // Seed a stale v2 disk cache file containing truncated text
    const cachePath = hub._sessionDiskCachePath(key)
    await mkdir(join(dataDir, 'session-cache'), { recursive: true })
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 2,
        sessionKey: key,
        updatedAt: '2026-12-14T08:00:00Z',
        savedAt: '2026-12-14T08:00:01Z',
        detail: {
          sessionKey: key,
          turns: [{ id: 't1', items: [{ id: 'a1', type: 'assistant_message', text: 'stale <truncated 9999 bytes>' }] }],
        },
      }),
      'utf8',
    )

    // Fast load MUST reject version 2 cache and load full untruncated data from provider!
    const detail = await hub.loadSession(key, { fast: true })
    assert.equal(loadCalls, 1, 'Stale v2 cache must be rejected and reloaded from provider')
    assert.equal(detail.turns[0].items.find((i) => i.id === 'c1')?.output, hugeCmdOut)
    assert.equal(detail.turns[0].items.find((i) => i.id === 'tc1')?.output, hugeToolOut)
    assert.equal(detail.turns[0].items.find((i) => i.id === 'a1')?.text, hugeReply)
    assert.equal(detail.turns[0].items.find((i) => i.id === 'c1')?.output.includes('已折叠中间约'), false)

    // Wait for v3 disk cache write and confirm version === 3
    await new Promise((r) => setTimeout(r, 150))
    const savedV3 = JSON.parse(await readFile(cachePath, 'utf8'))
    assert.equal(savedV3.version, 3)

    // sanitizeTurnsForOverlay preserves full content without slicing
    const sanitized = sanitizeTurnsForOverlay([
      {
        id: 't1',
        status: 'completed',
        items: [
          ...detail.turns[0].items,
          {
            id: 'fc1',
            type: 'file_change',
            changes: Array.from({ length: 25 }, (_, i) => ({
              path: `src/file_${i}.js`,
              kind: 'modify',
              diff: `@@ -1 +1 @@\n+${'D'.repeat(4500)}_${i}`,
            })),
          },
        ],
      },
    ])
    assert.equal(sanitized[0].items.find((i) => i.id === 'a1')?.text, hugeReply)
    assert.equal(sanitized[0].items.find((i) => i.id === 'c1')?.output, hugeCmdOut)
    assert.equal(sanitized[0].items.find((i) => i.id === 'tc1')?.output, hugeToolOut)
    assert.equal(sanitized[0].items.find((i) => i.id === 'tc1')?.arguments?.note?.length, 5000)
    assert.equal(sanitized[0].items.find((i) => i.id === 'fc1')?.changes?.length, 25)
    assert.ok(sanitized[0].items.find((i) => i.id === 'fc1')?.changes?.[24]?.diff?.endsWith('_24'))

    // Live item.upsert empty-text / empty-output clobber protection (both hub & frontend uaw-api)
    let uiSession = {
      sessionKey: key,
      turns: [{ id: 't-live', status: 'running', items: [{ id: 'a-live', type: 'assistant_message', text: 'STREAMED_CONTENT', streaming: true }] }],
    }
    uiSession = applyLiveEventToSession(uiSession, {
      type: 'item.upsert',
      turnId: 't-live',
      item: { id: 'a-live', type: 'assistant_message', text: '', streaming: false },
    })
    assert.equal(uiSession.turns[0].items[0].text, 'STREAMED_CONTENT')
    assert.equal(uiSession.turns[0].items[0].streaming, false)

    // Replay gap detection (including server restart where client's sinceSeq > current hub.seq)
    assert.equal(hub.hasReplayGap(0), false)
    assert.equal(hub.hasReplayGap(hub.seq + 50), true, 'sinceSeq > hub.seq after server restart must report replay gap')
    const startSeq = hub.seq
    assert.ok(startSeq > 0)
    for (let i = 0; i < 600; i++) {
      hub.emitEvent('session.ping', { i })
    }
    assert.equal(hub.hasReplayGap(startSeq), true, 'sinceSeq older than ring buffer must report replay gap')
    assert.equal(hub.hasReplayGap(hub.seq - 10), false)

    // Snapshot event deduplication in eventHistory prevents multi-MB heap bloat
    for (let i = 0; i < 6; i++) {
      hub.emitEvent('sessions.synced', { sessions: [{ sessionKey: `s-${i}` }] })
      hub.emitEvent('session.reloaded', { sessionKey: `k-${i}`, session: { sessionKey: `k-${i}`, turns: [] } })
    }
    assert.equal(
      hub.eventHistory.filter((e) => e.type === 'sessions.synced').length,
      1,
      'eventHistory must retain only the latest sessions.synced snapshot',
    )
    assert.ok(
      hub.eventHistory.filter((e) => e.type === 'session.reloaded').length <= 2,
      'eventHistory must cap retained session.reloaded snapshots',
    )

    // _readFileHead reads only the leading slice without loading full files
    const bigCachePath = join(temp, 'cache-head-test.json')
    await writeFile(bigCachePath, `{"version":1,"projectKey":"local:/tmp/proj","pad":"${'x'.repeat(4096)}"}`, 'utf8')
    const head = await hub._readFileHead(bigCachePath, 128)
    assert.equal(head.length, 128)
    assert.match(head, /"projectKey":"local:\/tmp\/proj"/)

    await hub.dispose()
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('uaw-find pure helpers match all item types, handle case sensitivity, special chars, and wrap-around navigation', () => {
  assert.equal(normalizeFindQuery(''), '')
  assert.equal(normalizeFindQuery('   \t\n  '), '')
  assert.equal(normalizeFindQuery(' foo '), ' foo ')

  assert.equal(textContainsFindQuery('Hello World [0](a+b)', 'world [0](a+b)', false), true)
  assert.equal(textContainsFindQuery('Hello World', 'world', true), false)
  assert.equal(textContainsFindQuery('Hello World', 'World', true), true)

  assert.equal(itemMatchesFindQuery({ type: 'user_message', text: '检查配置', quotes: [{ label: '引用', text: 'AlphaQuote' }] }, 'alphaquote'), true)
  assert.equal(itemMatchesFindQuery({ type: 'user_message', text: '', attachments: [{ name: 'report_2026.pdf' }] }, 'report_2026'), true)
  assert.equal(itemMatchesFindQuery({ type: 'assistant_message', text: 'Complete Answer' }, 'answer'), true)
  assert.equal(itemMatchesFindQuery({ type: 'reasoning', summary: '计划步骤', text: 'Deep thought' }, 'deep thought'), true)
  assert.equal(itemMatchesFindQuery({ type: 'command_execution', command: 'npm test', output: '\x1b[32mPASS_OK\x1b[0m' }, 'PASS_OK'), true)
  assert.equal(itemMatchesFindQuery({ type: 'file_change', changes: [{ path: 'a/b.mjs', diff: '+const needle = 42;' }] }, 'needle = 42'), true)
  assert.equal(itemMatchesFindQuery({ type: 'tool_call', name: 'grep', arguments: { pattern: 'fooBar' }, output: 'found' }, 'foobar'), true)
  assert.equal(itemMatchesFindQuery({ type: 'tool_call', name: 'grep', arguments: { pattern: 'fooBar' } }, 'foobar', true), false)
  assert.equal(itemMatchesFindQuery({ type: 'tool_call', locations: [{ path: 'src/app.js', line: 88 }] }, 'app.js:88'), true)
  assert.equal(itemMatchesFindQuery({ type: 'plan', entries: [{ content: 'Deploy release', status: 'pending' }] }, 'deploy'), true)
  assert.equal(itemMatchesFindQuery({ type: 'web_search', query: 'CSS Highlight API' }, 'highlight'), true)
  assert.equal(itemMatchesFindQuery({ type: 'image_output', caption: '架构图', path: '/tmp/arch.png' }, 'arch.png'), true)
  assert.equal(itemMatchesFindQuery({ type: 'system_notice', title: '提示', text: '已重连' }, '已重连'), true)

  assert.equal(turnMatchesFindQuery({ id: 't1', error: 'RateLimitError', items: [] }, 'ratelimit'), true)
  assert.equal(turnMatchesFindQuery({ id: 't1', items: [{ type: 'assistant_message', text: 'ok' }] }, 'missing'), false)

  assert.equal(computeNextMatchIndex(-1, 0, 1), -1)
  assert.equal(computeNextMatchIndex(-1, 4, 1), 0)
  assert.equal(computeNextMatchIndex(-1, 4, -1), 3)
  assert.equal(computeNextMatchIndex(3, 4, 1), 0)
  assert.equal(computeNextMatchIndex(0, 4, -1), 3)
  assert.equal(computeNextMatchIndex(1, 4, 1), 2)
})
