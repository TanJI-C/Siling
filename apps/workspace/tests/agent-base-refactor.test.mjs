import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ACW_PREFERRED_RUNTIME_KEY,
  ACW_RUNTIME_EVENT,
  formatWorkspaceOriginBadge,
  normalizeModeTab,
  normalizeQuickAction,
  normalizeWorkspaceChatConfig,
  readSharedRuntime,
  subscribeSharedRuntime,
  writeSharedRuntime,
} from '../agent-chat-window/contract.mjs'
import { inferWorkspaceOrigin, normalizeWorkspaceOrigin } from '../agent-hub/contract.mjs'
import { AgentHub } from '../agent-hub/hub.mjs'
import {
  applyUnifiedPermissionToConfig,
  resolveUnifiedPermissionPatch,
  toNativePermission,
  UNIFIED_PERMISSION_PROFILES,
} from '../agent-hub/permissions.mjs'
import {
  decodeDshModelId,
  DshProvider,
  encodeDshModelId,
  normalizeDshEventsToTurns,
} from '../agent-plugins/dsh/index.mjs'
import {
  AGENT_WORKSPACE_ID,
  buildProjectTree,
  QUICK_CHAT_KEY,
  workspaceSectionKey,
} from '../workspace/agents/uaw-project-tree.mjs'

function makeMockDshCtx() {
  const listeners = new Map()
  const sessions = new Map()
  const agents = new Map()
  const archived = new Set()
  const persisted = new Map()
  let defaultSel = { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'medium' }
  const planState = new Map()
  const presetState = new Map()
  const executedCommands = []

  const emit = (name, ...args) => {
    for (const fn of listeners.get(name) || []) fn(...args)
  }

  const emitWaterfall = async (name, req) => {
    const list = [...(listeners.get(name) || [])]
    const run = (i) => {
      if (i >= list.length) return Promise.resolve('fallback')
      return list[i](req, () => run(i + 1))
    }
    return run(0)
  }

  const ensureSessionRecord = (sid, cwd = '/repo/Library') => {
    if (!persisted.has(sid)) {
      persisted.set(sid, {
        header: { id: sid, cwd, createdAt: Date.now() },
        events: [],
        title: '',
      })
    }
    const rec = persisted.get(sid)
    if (!sessions.has(sid)) {
      const sess = {
        id: sid,
        header: rec.header,
        append(type, data) {
          const ev = { type, seq: rec.events.length, time: Date.now(), data }
          rec.events.push(ev)
          emit('session/event', sess, ev)
        },
      }
      sessions.set(sid, sess)
    }
    if (!agents.has(sid)) {
      const agent = {
        id: sid,
        session: sessions.get(sid),
        status: 'idle',
        model: {
          current: () => defaultSel,
          select: (next) => {
            defaultSel = next
          },
        },
      }
      agents.set(sid, agent)
    }
    return { rec, session: sessions.get(sid), agent: agents.get(sid) }
  }

  const ctx = {
    agentHub: null,
    get(key) {
      if (key === 'agentHub') return ctx.agentHub
      return null
    },
    on(name, fn, opts = {}) {
      if (!listeners.has(name)) listeners.set(name, [])
      const arr = listeners.get(name)
      if (opts.prepend) arr.unshift(fn)
      else arr.push(fn)
      return () => {
        const idx = arr.indexOf(fn)
        if (idx >= 0) arr.splice(idx, 1)
      }
    },
    sessions: {
      get: (id) => sessions.get(id),
      list: () => [...sessions.values()],
    },
    agents: {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
    },
    workspaceRegistry: {
      get archivedSessionIds() {
        return [...archived]
      },
      async archiveSession(id) {
        archived.add(id)
      },
      async unarchiveSession(id) {
        archived.delete(id)
      },
    },
    agentDefaultModel: {
      currentSelection: () => defaultSel,
      async saveSelection(next) {
        defaultSel = next
      },
    },
    permissionPresets: {
      catalog: () => ({
        defaultPreset: 'workspace-write',
        options: [
          { name: 'read-only' },
          { name: 'workspace-write' },
          { name: 'danger-full-access' },
        ],
      }),
      current: (session) => presetState.get(session.id) || 'workspace-write',
      set: (session, preset) => {
        presetState.set(session.id, preset)
        session.append('permission/preset', { preset })
      },
    },
    sessionProjections: {
      snapshot: (session) => ({
        values: {
          title: persisted.get(session.id)?.title || null,
          modelSelection: { next: defaultSel, lastUsed: defaultSel },
          plan: { active: Boolean(planState.get(session.id)), pending: false },
          workingDirectory: session.header.cwd,
        },
      }),
    },
    commands: {
      list: () => [
        { name: 'plan', description: 'Toggle plan mode' },
        { name: 'compact', description: 'Compact session context' },
      ],
      async execute(agent, line) {
        executedCommands.push({ sid: agent.id, line })
        if (line.trim() === '/plan') {
          planState.set(agent.id, true)
          agent.session.append('plan/mode', { active: true })
          return { commandId: 'plan', result: { kind: 'success', text: 'Plan mode enabled' } }
        }
        if (line.trim() === '/plan off') {
          planState.set(agent.id, false)
          agent.session.append('plan/mode', { active: false })
          return { commandId: 'plan', result: { kind: 'success', text: 'Plan mode disabled' } }
        }
        return { commandId: 'cmd', result: { kind: 'success', text: `Executed ${line}` } }
      },
    },
    sessionQuery: {
      async observeSession(sid) {
        const rec = persisted.get(sid)
        if (!rec) throw new Error(`Session not found: ${sid}`)
        return {
          header: rec.header,
          events: rec.events,
          projections: {
            values: {
              title: rec.title || null,
              workingDirectory: rec.header.cwd,
              modelSelection: { next: defaultSel, lastUsed: defaultSel },
              sessionListMetadata: { blank: rec.events.length === 0, lastPromptAt: rec.header.createdAt },
            },
          },
          [Symbol.dispose]() {},
        }
      },
    },
    sessionController: {
      async modelCatalog() {
        return {
          default: defaultSel,
          routableProviders: ['deepseek-account'],
          groups: [
            {
              id: 'deepseek-account',
              name: 'DeepSeek Account',
              models: [
                {
                  id: 'deepseek-chat',
                  name: 'DeepSeek Chat',
                  reasoning: {
                    defaultEffort: 'medium',
                    efforts: [
                      { id: 'low', name: 'Low' },
                      { id: 'medium', name: 'Medium' },
                      { id: 'high', name: 'High' },
                    ],
                  },
                },
              ],
            },
          ],
          failures: [],
        }
      },
      async list() {
        return {
          items: [...persisted.values()].map((rec) => ({
            sessionId: rec.header.id,
            updatedAt: rec.header.createdAt,
            cwd: rec.header.cwd,
            blank: !rec.events.some((e) => e.type === 'user/message' || e.type === 'turn/start'),
            running: agents.get(rec.header.id)?.status === 'running',
            projections: {
              values: {
                title: rec.title || null,
                workingDirectory: rec.header.cwd,
                modelSelection: { next: defaultSel, lastUsed: defaultSel },
              },
            },
          })),
        }
      },
      async create({ sessionId, cwd }) {
        const sid = sessionId || `dsh-${Date.now()}`
        ensureSessionRecord(sid, cwd || '/repo/Library')
        return { sessionId: sid }
      },
      async resolveAgent(sid) {
        return { agent: ensureSessionRecord(sid).agent }
      },
      async selectModel({ provider, model, reasoningEffort }) {
        defaultSel = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
        return { selected: defaultSel }
      },
      async rename({ sessionId, title }) {
        const { rec, session } = ensureSessionRecord(sessionId)
        rec.title = title
        session.append('session/title', { title })
        return { title, seq: rec.events.length - 1 }
      },
      async fork({ sessionId }) {
        const src = persisted.get(sessionId)
        const nextId = `${sessionId}-fork`
        const { rec } = ensureSessionRecord(nextId, src?.header?.cwd || '/repo/Library')
        rec.events.push(...(src?.events || []))
        rec.title = `${src?.title || 'Fork'} (Fork)`
        return { sessionId: nextId }
      },
      async prompt({ sessionId, content }) {
        const { session, agent } = ensureSessionRecord(sessionId)
        const text = content.find((c) => c.type === 'text')?.text || ''
        agent.status = 'running'
        emit('agent/status', { agent, status: 'running' })
        session.append('turn/start', { turn: 1 })
        session.append('user/message', {
          id: `u-${Date.now()}`,
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        })
        // Simulate live streaming chunks followed by committed assistant/message (must NOT duplicate!)
        emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'att-1', turn: 1, step: 1 } })
        emit('agent/assistant-stream', {
          agent,
          frame: { type: 'chunk', attemptId: 'att-1', chunk: { type: 'text-delta', index: 0, text: 'Hello ' } },
        })
        emit('agent/assistant-stream', {
          agent,
          frame: { type: 'chunk', attemptId: 'att-1', chunk: { type: 'text-delta', index: 0, text: 'World' } },
        })
        session.append('assistant/message', {
          turn: 1,
          step: 1,
          message: { id: 'm-1', role: 'assistant', content: [{ type: 'text', text: 'Hello World' }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        })
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        agent.status = 'idle'
        emit('agent/status', { agent, status: 'idle' })
        return { accepted: true }
      },
      async cancel({ sessionId }) {
        const { agent } = ensureSessionRecord(sessionId)
        agent.status = 'idle'
        return { accepted: true }
      },
    },
    _emitWaterfall: emitWaterfall,
    _executedCommands: executedCommands,
  }
  return ctx
}

test('workspaceOrigin normalization and deterministic legacy session ID inference', () => {
  assert.deepEqual(inferWorkspaceOrigin('siling-paper-67890abcdef1234567890abc'), {
    workspace: 'library',
    module: 'paper',
    label: 'Library · 论文',
    entityId: '67890abcdef1234567890abc',
  })
  assert.deepEqual(inferWorkspaceOrigin('siling-personal-12345678-1234-1234-1234-123456789abc'), {
    workspace: 'personal',
    module: 'personal',
    label: '个人管家',
  })
  assert.deepEqual(inferWorkspaceOrigin('siling-personal-general-12345678-1234-1234-1234-123456789abc'), {
    workspace: 'personal',
    module: 'personal-general',
    label: '个人管家 · 自由',
  })
  assert.deepEqual(inferWorkspaceOrigin('siling-mail-thread-abc123-12345678'), {
    workspace: 'mail',
    module: 'mail-thread',
    label: '邮件 · 线程',
    entityId: 'abc123-12345678',
  })
  assert.deepEqual(inferWorkspaceOrigin('siling-mail-global-12345678'), {
    workspace: 'mail',
    module: 'mail-global',
    label: '邮件',
  })
  assert.deepEqual(inferWorkspaceOrigin('siling-quick-chat-12345678-abcd'), {
    workspace: 'quick-chat',
    module: 'quick-chat',
    label: '随心聊',
  })
  assert.equal(inferWorkspaceOrigin('random-session-id'), null)

  const custom = normalizeWorkspaceOrigin({ workspace: 'Personal', module: 'personal', entityTitle: '今日日程' })
  assert.equal(custom.workspace, 'personal')
  assert.equal(custom.label, '个人管家')
  assert.equal(custom.entityTitle, '今日日程')

  const qcBadge = formatWorkspaceOriginBadge({ workspace: 'quick-chat', module: 'quick-chat' })
  assert.equal(qcBadge.label, '随心聊')
  assert.equal(qcBadge.tone, 'quick-chat')

  // Quick Chat sessions must group into their dedicated collapsible `随心聊` workspace section (and directory inside it)
  const tree = buildProjectTree(
    [
      {
        sessionKey: 'dsh:local:siling-quick-chat-1',
        providerId: 'dsh',
        targetId: 'local',
        cwd: '/repo/Library',
        title: '随口问一个公式',
        updatedAt: '2026-12-08T10:00:00.000Z',
        workspaceOrigin: { workspace: 'quick-chat', module: 'quick-chat', label: '随心聊' },
      },
      {
        sessionKey: 'dsh:local:proj-1',
        providerId: 'dsh',
        targetId: 'local',
        cwd: '/repo/Library',
        title: '主仓库开发',
        updatedAt: '2026-12-08T09:00:00.000Z',
      },
    ],
    { groupBy: 'workspace-tree' },
  )
  const agentsWs = tree.roots.find((g) => g.key === workspaceSectionKey(AGENT_WORKSPACE_ID))
  const qcWs = tree.roots.find((g) => g.key === workspaceSectionKey('quick-chat'))
  assert.ok(agentsWs, 'Agent 工作台 should be a top-level workspace section')
  assert.ok(qcWs, 'Quick Chat sessions should be placed in dedicated 随心聊 workspace section')
  assert.equal(qcWs.label, '随心聊')
  assert.equal(qcWs.isWorkspaceGroup, true)
  assert.equal(qcWs.isQuickChat, true)
  assert.equal(qcWs.children.length, 0)
  assert.equal(qcWs.sessions.length, 1)
  assert.equal(qcWs.sessions[0].sessionKey, 'dsh:local:siling-quick-chat-1')
  const libBucket = agentsWs.children.find((g) => g.key === '/repo/Library')
  assert.ok(libBucket)
  assert.equal(libBucket.sessions.length, 1, 'Quick Chat sessions must not clutter Agent 工作台 project directories')

  // In single-tier `directory-tree` mode, Quick Chat still uses QUICK_CHAT_KEY cleanly
  const dirOnly = buildProjectTree(
    [
      {
        sessionKey: 'dsh:local:siling-quick-chat-1',
        providerId: 'dsh',
        targetId: 'local',
        cwd: '/repo/Library',
        title: '随口问一个公式',
        updatedAt: '2026-12-08T10:00:00.000Z',
        workspaceOrigin: { workspace: 'quick-chat', module: 'quick-chat', label: '随心聊' },
      },
    ],
    { groupBy: 'directory-tree' },
  )
  assert.ok(dirOnly.roots.some((g) => g.key === QUICK_CHAT_KEY))
})

test('DshProvider normalizes DSH events to UAW turns without duplicating streamed assistant messages', async () => {
  assert.equal(encodeDshModelId('deepseek-account', 'deepseek-chat'), 'deepseek-account::deepseek-chat')
  assert.deepEqual(decodeDshModelId('deepseek-account::deepseek-chat'), {
    provider: 'deepseek-account',
    model: 'deepseek-chat',
  })

  const turns = normalizeDshEventsToTurns([
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      time: 1010,
      data: { id: 'u1', content: [{ type: 'text', text: '帮我整理今天待办' }], source: { kind: 'user' } },
    },
    {
      type: 'user/message',
      seq: 2,
      time: 1015,
      data: { id: 'sys1', content: [{ type: 'text', text: 'internal notice' }], source: { kind: 'runtime-context' } },
    },
    {
      type: 'tool/call',
      seq: 3,
      time: 1020,
      data: { callId: 'c1', name: 'personal_manager', arguments: '{"action":"snapshot"}' },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: 1030,
      data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"today":"2026-12-06"}' }] } },
    },
    {
      type: 'tool/call',
      seq: 5,
      time: 1040,
      data: { callId: 'c2', name: 'bash', arguments: '{"command":"ls -la"}' },
    },
    {
      type: 'tool/result',
      seq: 6,
      time: 1050,
      data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'ok\n[exit code: 0]' }] }, meta: { cwd: '/tmp' } },
    },
    {
      type: 'assistant/message',
      seq: 7,
      time: 1080,
      data: {
        turn: 1,
        message: {
          id: 'a1',
          content: [
            { type: 'reasoning', text: '分析今日日程' },
            { type: 'text', text: '已为你整理好今日 3 项聚焦任务。' },
          ],
        },
        usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      },
    },
    { type: 'turn/end', seq: 8, time: 1100, data: { turn: 1, reason: { kind: 'completed' } } },
  ])

  assert.equal(turns.length, 1)
  assert.equal(turns[0].status, 'completed')
  assert.equal(turns[0].durationMs, 100)
  // Internal runtime-context user message must be filtered out
  assert.equal(turns[0].items.filter((i) => i.type === 'user_message').length, 1)
  assert.equal(turns[0].items.find((i) => i.id === 'c1')?.type, 'tool_call')
  assert.equal(turns[0].items.find((i) => i.id === 'c1')?.status, 'completed')
  assert.equal(turns[0].items.find((i) => i.id === 'c2')?.type, 'command_execution')
  assert.equal(turns[0].items.find((i) => i.id === 'c2')?.exitCode, 0)
  assert.equal(turns[0].items.some((i) => i.type === 'reasoning'), true)
  assert.equal(turns[0].items.some((i) => i.type === 'assistant_message' && i.text.includes('3 项聚焦')), true)
})

test('AgentHub + DshProvider + External WorkspaceAdapter bridge end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-agent-base-test-'))
  try {
    const hub = new AgentHub({ defaultCwd: '/repo/Library', dataDir: dir, autoWarmup: false })
    await hub.init()

    const mockCtx = makeMockDshCtx()
    mockCtx.agentHub = hub
    const dshProvider = new DshProvider(mockCtx)
    hub.registerProvider(dshProvider)

    // Register a mock external provider (simulating Codex) to verify cross-runtime context injection
    const externalPrompts = []
    hub.registerProvider({
      id: 'codex',
      name: 'Codex CLI',
      protocol: 'mock-codex',
      capabilities: { sessionList: true, sessionResume: true, modelSelection: true },
      async getRuntimeStatus() {
        return { state: 'ready', connected: true }
      },
      async getConfig() {
        return { current: { model: 'gpt-5', effort: 'high', mode: 'on-request', sandbox: 'workspace-write' }, models: [] }
      },
      async listSessions() {
        return []
      },
      async createSession({ cwd }) {
        return { nativeSessionId: 'cdx-1', title: 'Codex Mail Chat', cwd, turns: [] }
      },
      async loadSession(id) {
        return { nativeSessionId: id, title: 'Codex Mail Chat', cwd: '/repo/Library', turns: [] }
      },
      async sendPrompt(_id, input) {
        externalPrompts.push(input.text)
        return { accepted: true }
      },
    })

    // Register a WorkspaceAdapter for Personal Manager
    const receivedActions = []
    hub.registerWorkspaceAdapter('personal', {
      actions: ['snapshot', 'propose'],
      async getContext() {
        return { promptGuide: '遵守个人管家规范', summaryText: '{"today":"2026-12-06","focusCount":2}' }
      },
      async executeAction({ action, args }) {
        receivedActions.push({ action, args })
        return { status: 'queued', action }
      },
    })

    // 1. DSH session preserves exact domain sessionId, streams with zero duplicate assistant items, and updates plan mode
    const created = await hub.createSession({
      providerId: 'dsh',
      sessionId: 'siling-personal-11111111-2222-3333-4444-555555555555',
      cwd: '/repo/Library',
      workspaceOrigin: { workspace: 'personal', module: 'personal', label: '个人管家' },
    })
    assert.equal(created.sessionKey, 'dsh:local:siling-personal-11111111-2222-3333-4444-555555555555')
    assert.equal(created.workspaceOrigin.label, '个人管家')

    // Subscribe to hub SSE so DSH interactive approval waterfall activates
    const receivedEvents = []
    const unsub = hub.subscribe((ev) => receivedEvents.push(ev))

    await hub.sendPrompt(created.sessionKey, { text: '今天要做什么？' })
    const loaded = await hub.loadSession(created.sessionKey)
    const asstItems = loaded.turns[0].items.filter((i) => i.type === 'assistant_message')
    assert.equal(asstItems.length, 1, 'streamed + committed assistant message must not duplicate')
    assert.equal(asstItems[0].text, 'Hello World')

    // Test config update toggling /plan mode via unified PermissionPicker contract
    const cfgAfterPlan = await hub.updateConfig('dsh', { mode: 'plan' }, 'local', created.sessionKey)
    assert.equal(cfgAfterPlan.current.mode, 'plan')
    assert.equal(mockCtx._executedCommands.some((c) => c.line === '/plan'), true)

    // Test interactive approval waterfall round-trip
    const apprPromise = mockCtx._emitWaterfall('approval/request', {
      agent: mockCtx.agents.get(created.nativeSessionId),
      toolName: 'bash',
      reason: 'Run test command',
    })
    const reqEvent = receivedEvents.find((e) => e.type === 'interaction.requested')
    assert.ok(reqEvent?.payload?.request?.requestId)
    await hub.respondApproval(reqEvent.payload.request.requestId, 'allow')
    assert.equal(await apprPromise, 'allowed-once')
    unsub()

    // 2. External Codex session created from Personal Manager receives <workspace_context> + bridge CLI hint
    const extSess = await hub.createSession({
      providerId: 'codex',
      cwd: '/repo/Library',
      workspaceOrigin: { workspace: 'personal', module: 'personal', label: '个人管家' },
    })
    await hub.sendPrompt(extSess.sessionKey, {
      text: '帮我做一次防偏航体检',
      workspaceOrigin: { workspace: 'personal', module: 'personal', label: '个人管家' },
      workspaceContext: { workspace: 'personal', module: 'personal' },
    })
    assert.equal(externalPrompts.length, 1)
    assert.match(externalPrompts[0], /<workspace_context workspace="personal"/)
    assert.match(externalPrompts[0], /遵守个人管家规范/)
    assert.match(externalPrompts[0], /workspace-bridge-cli\.mjs personal/)

    // 3. Both DSH and Codex workspace sessions appear under /repo/Library in Agent Base and filter cleanly
    const allPersonal = await hub.listAllSessions({ workspace: 'personal' })
    assert.equal(allPersonal.sessions.length, 2)
    assert.equal(allPersonal.sessions.every((s) => s.cwd === '/repo/Library'), true)
    assert.equal(allPersonal.sessions.every((s) => s.workspaceOrigin?.workspace === 'personal'), true)

    // 4. Loopback workspace bridge enforces bearer auth and executes adapter action
    const bridgeDesc = JSON.parse(await readFile(hub.bridgeFile, 'utf8'))
    const badRes = await fetch(`${bridgeDesc.baseUrl}/api/uaw.workspace-bridge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ workspace: 'personal', action: 'propose', args: { title: 'x' } }),
    })
    assert.equal(badRes.status, 403)

    const goodRes = await fetch(`${bridgeDesc.baseUrl}/api/uaw.workspace-bridge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeDesc.token}` },
      body: JSON.stringify({ workspace: 'personal', action: 'propose', args: { title: '早间计划' } }),
    })
    assert.equal(goodRes.status, 200)
    const goodBody = await goodRes.json()
    assert.equal(goodBody.ok, true)
    assert.equal(receivedActions[0].action, 'propose')

    await hub.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AgentChatWindowPlugin declarative contract normalizes tabs, quick actions, and origin badges', () => {
  const cfg = normalizeWorkspaceChatConfig({
    workspaceId: 'Mail',
    titleLabel: '邮件助手',
    cwd: '/repo/Library',
    tabs: [
      { id: 'thread', label: '当前邮件', nativeSessionId: 'siling-mail-thread-1' },
      { id: 'global', label: '全邮箱助手', nativeSessionId: 'siling-mail-global-1' },
    ],
    quickActions: [
      { id: 'sum', label: '总结要点', mode: 'send', prompt: '请总结' },
      { id: 'pre', label: '草稿模板', mode: 'prefill', prompt: '请帮我写' },
      { id: 'cb', label: '自定义', onTrigger: () => {} },
    ],
  })
  assert.equal(cfg.workspaceId, 'mail')
  assert.equal(cfg.tabs.length, 2)
  assert.equal(cfg.quickActions.length, 3)
  assert.equal(cfg.quickActions[2].mode, 'callback')
  assert.equal(normalizeQuickAction({ label: '' }), null)
  assert.equal(normalizeModeTab({ id: 't1', label: 'Tab 1' })?.allowRuntimeSwitch, true)
  assert.deepEqual(formatWorkspaceOriginBadge({ workspace: 'mail', label: '邮件 · 线程' }), {
    workspace: 'mail',
    module: '',
    label: '邮件 · 线程',
    tone: 'mail',
    entityId: '',
    entityTitle: '',
  })
})

test('AgentChatWindow shared runtime state persists and broadcasts across workspaces', () => {
  const store = new Map()
  const listeners = new Map()
  const prevStorage = globalThis.localStorage
  const prevWindow = globalThis.window
  const prevCustomEvent = globalThis.CustomEvent

  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  globalThis.CustomEvent = class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
    }
  }
  globalThis.window = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(ev) {
      for (const fn of listeners.get(ev.type) || []) fn(ev)
    },
  }

  try {
    const received = []
    const unsub = subscribeSharedRuntime((next) => received.push(next))
    assert.equal(writeSharedRuntime('codex'), 'codex')
    assert.equal(readSharedRuntime('dsh'), 'codex')
    assert.equal(store.get(ACW_PREFERRED_RUNTIME_KEY), 'codex')
    assert.deepEqual(received, ['codex'])

    assert.equal(writeSharedRuntime('antigravity'), 'antigravity')
    assert.equal(readSharedRuntime('dsh'), 'antigravity')
    assert.deepEqual(received, ['codex', 'antigravity'])

    // Invalid runtime IDs must be ignored without overwriting valid shared state
    assert.equal(writeSharedRuntime('INVALID SPACE!!'), 'antigravity')
    assert.equal(readSharedRuntime('dsh'), 'antigravity')

    // Reset back to dsh cleanly
    assert.equal(writeSharedRuntime('dsh'), 'dsh')
    assert.equal(ACW_RUNTIME_EVENT, 'acw:runtime-changed')
    unsub()
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevCustomEvent === undefined) delete globalThis.CustomEvent
    else globalThis.CustomEvent = prevCustomEvent
  }
})

test('Unified permissions expose identical 5-mode catalog across DSH, Codex, and Antigravity and sync globally', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-unified-perm-test-'))
  try {
    const hub = new AgentHub({ defaultCwd: '/repo/Library', dataDir: dir, autoWarmup: false })
    await hub.init()

    const mockCtx = makeMockDshCtx()
    mockCtx.agentHub = hub
    const dshProvider = new DshProvider(mockCtx)
    hub.registerProvider(dshProvider)

    const recordedCodexPatches = []
    hub.registerProvider({
      id: 'codex',
      name: 'Codex CLI',
      protocol: 'mock-codex',
      capabilities: { sessionList: true, sessionResume: true, executionModeSelection: true, sandboxSelection: true },
      async getRuntimeStatus() {
        return { state: 'ready', connected: true }
      },
      async getConfig() {
        return { current: { model: 'gpt-5', effort: 'high', mode: 'on-request', sandbox: 'workspace-write' }, models: [] }
      },
      async updateConfig(patch) {
        recordedCodexPatches.push(patch)
        return { current: { model: 'gpt-5', effort: 'high', mode: patch.mode || 'on-request', sandbox: patch.sandbox || 'workspace-write' }, models: [] }
      },
      async listSessions() {
        return []
      },
      async createSession({ cwd }) {
        return { nativeSessionId: 'cdx-perm-1', title: 'Codex', cwd, turns: [] }
      },
      async loadSession(id) {
        return { nativeSessionId: id, title: 'Codex', cwd: '/repo/Library', turns: [] }
      },
      async sendPrompt() {
        return { accepted: true }
      },
    })

    const recordedAgyPatches = []
    hub.registerProvider({
      id: 'antigravity',
      name: 'Antigravity',
      protocol: 'mock-acp',
      capabilities: { sessionList: true, sessionResume: true, executionModeSelection: true, sandboxSelection: false },
      async getRuntimeStatus() {
        return { state: 'ready', connected: true }
      },
      async getConfig() {
        return { current: { model: 'gemini-4', effort: 'high', mode: 'default', sandbox: null }, models: [] }
      },
      async updateConfig(patch) {
        recordedAgyPatches.push(patch)
        return { current: { model: 'gemini-4', effort: 'high', mode: patch.mode || 'default', sandbox: null }, models: [] }
      },
      async listSessions() {
        return []
      },
      async createSession({ cwd }) {
        return { nativeSessionId: 'agy-perm-1', title: 'Antigravity', cwd, turns: [] }
      },
      async loadSession(id) {
        return { nativeSessionId: id, title: 'Antigravity', cwd: '/repo/Library', turns: [] }
      },
      async sendPrompt() {
        return { accepted: true }
      },
    })

    const expectedIds = UNIFIED_PERMISSION_PROFILES.map((p) => p.id)
    assert.deepEqual(expectedIds, ['default', 'accept-edits', 'auto', 'plan', 'full-access'])

    // All three providers expose identical unified modes and empty legacy sandboxes
    for (const pid of ['dsh', 'codex', 'antigravity']) {
      const cfg = await hub.getConfig(pid, 'local', null)
      assert.equal(cfg.permissionUnified, true)
      assert.deepEqual(cfg.modes.map((m) => m.id), expectedIds)
      assert.deepEqual(cfg.sandboxes, [])
      assert.equal(cfg.current.mode, 'default')
    }

    // Switching global permission on Antigravity to `auto` syncs across Codex & DSH immediately
    const agyUpdated = await hub.updateConfig('antigravity', { mode: 'auto' }, 'local', null)
    assert.equal(agyUpdated.current.mode, 'auto')
    assert.equal(recordedAgyPatches.at(-1).mode, 'auto')

    const codexAfterSync = await hub.getConfig('codex', 'local', null)
    assert.equal(codexAfterSync.current.mode, 'auto')
    assert.equal(codexAfterSync.current.sandbox, 'workspace-write')

    const dshAfterSync = await hub.getConfig('dsh', 'local', null)
    assert.equal(dshAfterSync.current.mode, 'auto')
    assert.equal(dshAfterSync.current.sandbox, 'workspace-write')

    // Native translation on Codex for `plan` and `full-access`
    await hub.updateConfig('codex', { mode: 'plan' }, 'local', null)
    assert.equal(recordedCodexPatches.at(-1).sandbox, 'read-only')
    assert.equal(recordedCodexPatches.at(-1).mode, 'on-request')

    await hub.updateConfig('codex', { mode: 'full-access' }, 'local', null)
    assert.equal(recordedCodexPatches.at(-1).sandbox, 'danger-full-access')
    assert.equal(recordedCodexPatches.at(-1).mode, 'never')

    // DSH `accept-edits` auto-approves workspace file edit tools while still asking for bash
    const dshSess = await hub.createSession({
      providerId: 'dsh',
      sessionId: 'siling-clip-11111111-2222-3333-4444-555555555555',
      cwd: '/repo/Library',
    })
    await hub.updateConfig('dsh', { mode: 'accept-edits' }, 'local', dshSess.sessionKey)

    const events = []
    const unsub = hub.subscribe((ev) => events.push(ev))
    const editResult = await mockCtx._emitWaterfall('approval/request', {
      agent: mockCtx.agents.get(dshSess.nativeSessionId),
      toolName: 'edit',
      reason: 'Update note',
    })
    assert.equal(editResult, 'allowed-once')
    assert.equal(events.some((e) => e.type === 'interaction.requested'), false)

    const bashPromise = mockCtx._emitWaterfall('approval/request', {
      agent: mockCtx.agents.get(dshSess.nativeSessionId),
      toolName: 'bash',
      reason: 'Run shell command',
    })
    const bashReq = events.find((e) => e.type === 'interaction.requested')
    assert.ok(bashReq?.payload?.request?.requestId)
    await hub.respondApproval(bashReq.payload.request.requestId, 'allow')
    assert.equal(await bashPromise, 'allowed-once')
    unsub()

    // Legacy patch compatibility
    assert.deepEqual(resolveUnifiedPermissionPatch({ sandbox: 'read-only', mode: 'on-request' }), {
      changed: true,
      profile: 'plan',
    })
    assert.equal(toNativePermission('antigravity', 'full-access').autoApproveAll, true)
    assert.equal(applyUnifiedPermissionToConfig('dsh', { current: { mode: 'on-request', sandbox: 'workspace-write' } }).current.mode, 'default')

    await hub.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DshProvider.listSessions skips unused blank library placeholder sessions while keeping active/titled/non-blank sessions', async () => {
  const mockCtx = makeMockDshCtx()
  const dshProvider = new DshProvider(mockCtx)
  // Seed an unused blank workspace placeholder directly in persisted store (not in _createdIds)
  await mockCtx.sessionController.create({ sessionId: 'siling-clip-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', cwd: '/repo/Library' })
  // Seed a titled blank session (should be kept)
  await mockCtx.sessionController.create({ sessionId: 'siling-journal-11111111-2222-3333-4444-555555555555', cwd: '/repo/Library' })
  await mockCtx.sessionController.rename({ sessionId: 'siling-journal-11111111-2222-3333-4444-555555555555', title: '重要日志讨论' })
  // Seed a newly created session via DshProvider.createSession (in _createdIds -> kept with blank: true)
  const fresh = await dshProvider.createSession({ sessionId: 'siling-clip-22222222-3333-4444-5555-666666666666', cwd: '/repo/Library' })

  const rows = await dshProvider.listSessions()
  const ids = rows.map((r) => r.nativeSessionId)
  assert.equal(ids.includes('siling-clip-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'), false)
  assert.equal(ids.includes('siling-journal-11111111-2222-3333-4444-555555555555'), true)
  assert.equal(ids.includes(fresh.nativeSessionId), true)
  assert.equal(rows.find((r) => r.nativeSessionId === fresh.nativeSessionId)?.blank, true)
})

test('AgentHub injects core AGENTS.md rules once for non-file external hosts without duplicating for in-repo native runtimes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-agents-rules-test-'))
  try {
    const repoDir = join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    await writeFile(
      join(repoDir, 'AGENTS.md'),
      '# AGENTS.md\n\n## Evidence and trust\n- Cite verified sources.\n\n## Actions and verification\n- Respect approval boundaries.\n\n## Task routing\n- Routed skills.\n',
    )
    const hub = new AgentHub({ defaultCwd: repoDir, dataDir: join(dir, 'uaw'), autoWarmup: false })
    await hub.init()

    const webSent = []
    const codexSent = []
    hub.registerProvider({
      id: 'chatgpt-web',
      name: 'ChatGPT Web',
      protocol: 'mock-web',
      capabilities: { webCompanion: true, bidirectionalWebBridge: true },
      async getRuntimeStatus() {
        return { state: 'ready', connected: true, bridgeConnected: true }
      },
      async getConfig() {
        return { models: [] }
      },
      async listSessions() {
        return []
      },
      async createSession() {
        return { nativeSessionId: 'web-1', title: 'Web Chat', cwd: '', turns: [] }
      },
      async loadSession(id) {
        return { nativeSessionId: id, title: 'Web Chat', cwd: '', turns: [] }
      },
      async sendPrompt(_id, input) {
        webSent.push(input.text)
        return { accepted: true }
      },
    })
    hub.registerProvider({
      id: 'codex',
      name: 'Codex CLI',
      protocol: 'mock-codex',
      capabilities: { sessionList: true, sessionResume: true },
      async getRuntimeStatus() {
        return { state: 'ready', connected: true }
      },
      async getConfig() {
        return { models: [] }
      },
      async listSessions() {
        return []
      },
      async createSession({ cwd }) {
        return { nativeSessionId: 'cdx-repo-1', title: 'Codex Chat', cwd, turns: [] }
      },
      async loadSession(id) {
        return { nativeSessionId: id, title: 'Codex Chat', cwd: repoDir, turns: [] }
      },
      async sendPrompt(_id, input) {
        codexSent.push(input.text)
        return { accepted: true }
      },
    })
    hub.registerWorkspaceAdapter('personal', {
      actions: ['snapshot'],
      async getContext({ extra }) {
        return {
          promptGuide: extra?.noLocalFiles ? 'PERSONAL_WITH_INLINE_SKILL' : 'PERSONAL_SHORT_GUIDE',
          summaryText: '{"today":"2026-12-07"}',
        }
      },
    })

    const webSess = await hub.createSession({
      providerId: 'chatgpt-web',
      workspaceOrigin: { workspace: 'personal', module: 'personal', label: '个人管家' },
    })
    await hub.sendPrompt(webSess.sessionKey, {
      text: '晨间规划',
      workspaceContext: { workspace: 'personal', module: 'personal', label: '个人管家' },
    })
    await hub.sendPrompt(webSess.sessionKey, {
      text: '第二轮追问',
      workspaceContext: { workspace: 'personal', module: 'personal', label: '个人管家' },
    })
    assert.match(webSent[0], /## Evidence and trust/)
    assert.match(webSent[0], /## Actions and verification/)
    assert.ok(!webSent[0].includes('## Task routing'))
    assert.match(webSent[0], /PERSONAL_WITH_INLINE_SKILL/)
    assert.ok(!webSent[1].includes('## Evidence and trust'), 'must not duplicate AGENTS rules on turn 2')

    const codexSess = await hub.createSession({
      providerId: 'codex',
      cwd: repoDir,
      workspaceOrigin: { workspace: 'personal', module: 'personal', label: '个人管家' },
    })
    await hub.sendPrompt(codexSess.sessionKey, {
      text: '晨间规划',
      workspaceContext: { workspace: 'personal', module: 'personal', label: '个人管家' },
    })
    assert.ok(!codexSent[0].includes('## Evidence and trust'), 'in-repo native runtime already loads AGENTS.md')
    assert.match(codexSent[0], /PERSONAL_SHORT_GUIDE/)

    await hub.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
