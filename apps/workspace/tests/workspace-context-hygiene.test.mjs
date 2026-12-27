import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BOT_CONTEXT_END,
  BOT_CONTEXT_START,
  BRANCH_CONTEXT_END,
  BRANCH_CONTEXT_START,
  cleanSessionSnippet,
  normalizeSessionSummary,
  stripInjectedPromptEnvelopes,
  stripWorkspaceContextEnvelope,
} from '../agent-hub/contract.mjs'
import {
  AgentHub,
  buildBranchContextPrompt,
  buildHandoffPrompt,
  buildSideQuestionPrompt,
  sanitizeTurnsForOverlay,
} from '../agent-hub/hub.mjs'
import { registerPersonal } from '../workspace/personal/personal.mjs'
import { registerClip } from '../workspace/capture/clip.mjs'
import { registerMeeting } from '../workspace/capture/meeting.mjs'
import { registerJournal } from '../workspace/notes/journal-host.mjs'
import { registerNews } from '../workspace/library/news.mjs'
import { registerSurvey } from '../workspace/library/survey.mjs'
import { createLibraryWorkspaceAdapter } from '../workspace/library/library-bridge.mjs'
import { PromptRegistry } from '../workspace/library/prompts.mjs'
import { MailHub } from '../mail-hub/hub.mjs'
import { apply as registerMailHub } from '../mail-hub/index.mjs'

function makeFakeProvider(id, sentPrompts) {
  const turnsBySession = new Map()
  return {
    id,
    name: id.toUpperCase(),
    protocol: 'mock',
    capabilities: {
      sessionList: true,
      sessionResume: true,
      turnRevert: true,
      streaming: true,
    },
    async init(hostApi) {
      this.hostApi = hostApi
    },
    async getRuntimeStatus() {
      return { installed: true, authenticated: true }
    },
    async getConfig() {
      return { current: {}, models: [], efforts: [], modes: [], sandboxes: [] }
    },
    async listSessions() {
      return []
    },
    async createSession({ cwd = '' } = {}) {
      const nativeSessionId = `${id}-sess-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      turnsBySession.set(nativeSessionId, [])
      return { nativeSessionId, title: '新会话', cwd, status: 'idle', turns: [] }
    },
    async loadSession(nativeSessionId) {
      return {
        nativeSessionId,
        title: '新会话',
        cwd: '',
        status: 'idle',
        turns: turnsBySession.get(nativeSessionId) || [],
      }
    },
    async sendPrompt(nativeSessionId, input) {
      sentPrompts.push({ nativeSessionId, text: input.text, displayText: input.displayText })
      const turns = turnsBySession.get(nativeSessionId) || []
      const turnId = `turn-${turns.length + 1}`
      const turn = {
        id: turnId,
        status: 'completed',
        items: [
          { id: `${turnId}-u`, type: 'user_message', text: input.text },
          { id: `${turnId}-a`, type: 'assistant_message', text: '收到。' },
        ],
      }
      turns.push(turn)
      turnsBySession.set(nativeSessionId, turns)
      this.hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [turn.items[0]],
      })
      this.hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'item.completed',
        turnId,
        item: turn.items[1],
      })
      this.hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.completed',
        turnId,
        status: 'completed',
      })
      return { turnId }
    },
    async revertTurn(nativeSessionId, turnId) {
      const turns = turnsBySession.get(nativeSessionId) || []
      const idx = turns.findIndex((t) => t.id === turnId)
      const kept = idx >= 0 ? turns.slice(0, idx) : turns
      turnsBySession.set(nativeSessionId, kept)
      return { nativeSessionId, title: '新会话', cwd: '', status: 'idle', turns: kept }
    },
  }
}

test('contract envelope helpers strip nested workspace, bot, and branch envelopes and clean truncated titles/previews', () => {
  const nested =
    `<workspace_context workspace="personal" module="personal" label="个人管家">\n{"today":"2026-12-13"}\n</workspace_context>\n\n` +
    `${BOT_CONTEXT_START}\n[UAW Persistent Bot Context]\nSOUL\n${BOT_CONTEXT_END}\n\n` +
    `${BRANCH_CONTEXT_START}\n# Branched\n${BRANCH_CONTEXT_END}\n\n` +
    `今天继续写 DBABench rebuttal`

  assert.equal(stripInjectedPromptEnvelopes(nested), '今天继续写 DBABench rebuttal')

  // Repeated workspace envelopes
  const doubled =
    `<workspace_context workspace="personal">a</workspace_context>\n` +
    `<workspace_context workspace="personal" delta="true">b</workspace_context>\n\n实际需求`
  assert.equal(stripWorkspaceContextEnvelope(doubled), '实际需求')

  // Legacy bot preamble (pre-HTML-comment marker)
  const legacyBot = `[UAW Persistent Bot Context]\nYou are Bot.\n\n---\n\n检查一下进度`
  assert.equal(stripInjectedPromptEnvelopes(legacyBot), '检查一下进度')

  // User prose discussing <workspace_context> in the middle must stay intact
  const userDiscussing = `你看这个提示词合理吗：\n<workspace_context workspace="personal">foo</workspace_context>`
  assert.equal(stripInjectedPromptEnvelopes(userDiscussing), userDiscussing)

  // Truncated SQLite/RPC preview cut mid-envelope must not pollute titles/previews
  const truncated = `<workspace_context workspace="personal" module="personal" label="个人管家">\n协助用户减少录入与维护负担...`
  assert.equal(cleanSessionSnippet(truncated), '')

  const norm = normalizeSessionSummary('codex', 'local', {
    nativeSessionId: 'thr-1',
    title: truncated,
    preview: `<workspace_context workspace="personal">ctx</workspace_context>\n\n今天写完两个 reviewer 的草稿`,
  })
  assert.equal(norm.title, '今天写完两个 reviewer 的草稿')
  assert.equal(norm.preview, '今天写完两个 reviewer 的草稿')
})

test('AgentHub skips wrappers for quick-chat/free-chat, deduplicates across turns, adapts DSH tool names, and cleans UI/branch/handoff/side-question', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-ctx-hygiene-'))
  try {
    const hub = new AgentHub({ defaultCwd: dir, dataDir: join(dir, 'uaw'), autoWarmup: false })
    await hub.init()
    // Simulate auto-mounted MCP companion server for local codex
    hub.getMcpBridgeSpec = () => ({ command: 'node', args: ['cross-agent-mcp.mjs'], env: {} })
    const sent = []
    const provider = makeFakeProvider('codex', sent)
    hub.registerProvider(provider)

    const fakeCtx = {
      connection: { fetch: { register() {} } },
      systemPrompt: { context() {} },
      tools: { register() {} },
      get: (k) => (k === 'agentHub' ? hub : null),
      inject: (_deps, fn) => fn({ agentHub: hub, effect() {} }),
    }
    const prompts = new PromptRegistry(dir, { codexSkillsDir: join(dir, 'no-skills') })
    const personal = registerPersonal(fakeCtx, { root: dir }, () => true, (s) => s, {
      prompts,
      storageDir: join(dir, 'personal'),
      todayProvider: () => '2026-12-13',
    })
    await personal.store.scheduleEvent({
      title: '华为向量合作项目月会',
      dueDate: '2026-12-18',
      dueTime: '09:30',
      durationMin: 60,
    })

    // 1. quick-chat (no adapter) -> ZERO <workspace_context> wrapper!
    const qc = await hub.createSession({
      providerId: 'codex',
      cwd: dir,
      workspaceOrigin: { workspace: 'quick-chat', module: 'quick-chat', label: '随心聊' },
    })
    await hub.sendPrompt(qc.sessionKey, {
      text: '随便问个问题',
      workspaceOrigin: { workspace: 'quick-chat', module: 'quick-chat', label: '随心聊' },
    })
    assert.equal(sent.at(-1).text, '随便问个问题')

    // 2. personal-general (free chat opt-out) -> ZERO <workspace_context> wrapper and ZERO tool manual!
    const pg = await hub.createSession({
      providerId: 'codex',
      cwd: dir,
      workspaceOrigin: { workspace: 'personal', module: 'personal-general', label: '个人管家 · 自由' },
    })
    await hub.sendPrompt(pg.sessionKey, {
      text: '自由聊一下论文思路',
      workspaceOrigin: { workspace: 'personal', module: 'personal-general', label: '个人管家 · 自由' },
      workspaceContext: { workspace: 'personal', module: 'personal-general' },
    })
    assert.equal(sent.at(-1).text, '自由聊一下论文思路')

    // 3. personal main chat: Turn 1 compact + Turn 2 unchanged (no injection) + Turn 3 mutated (delta only!)
    const ps = await hub.createSession({
      providerId: 'codex',
      cwd: dir,
      workspaceOrigin: { workspace: 'personal', module: 'personal', label: '个人管家' },
    })
    const personalOrigin = { workspace: 'personal', module: 'personal', label: '个人管家' }
    await hub.sendPrompt(ps.sessionKey, {
      text: '今天继续写 DBABench rebuttal',
      workspaceOrigin: personalOrigin,
      workspaceContext: { workspace: 'personal', module: 'personal' },
    })
    const turn1Prompt = sent.at(-1).text
    assert.match(turn1Prompt, /^<workspace_context workspace="personal" module="personal" label="个人管家">/)
    assert.match(turn1Prompt, /华为向量合作项目月会/)
    assert.match(turn1Prompt, /已自动挂载 uaw-bridge MCP/)
    // No DSH tool name conflict, no irrelevant mail rules, no bash heredoc when MCP is auto-mounted
    assert.doesNotMatch(turn1Prompt, /personal_manager\(/)
    assert.doesNotMatch(turn1Prompt, /永久删除邮件/)
    assert.doesNotMatch(turn1Prompt, /UAW_BRIDGE_FILE=/)
    // Compact JSON omits empty arrays/strings & background telemetry (`energy7d`, `recentNotes`, `inboxPreview:[]`)
    assert.doesNotMatch(turn1Prompt, /"energy7d"/)
    assert.doesNotMatch(turn1Prompt, /"recentNotes"/)
    assert.doesNotMatch(turn1Prompt, /"inboxPreview":\[\]/)
    assert.doesNotMatch(turn1Prompt, /"activeGoals":\[\]/)
    assert.doesNotMatch(turn1Prompt, /"recurrence":"none"/)
    assert.ok(turn1Prompt.length < 2200, `Expected compact Turn 1 personal prompt < 2200 chars, got ${turn1Prompt.length}`)

    // Explicit `snapshot` action still returns full telemetry on demand
    const fullSnap = await hub.executeWorkspaceAction({ workspace: 'personal', action: 'snapshot' })
    assert.ok(Array.isArray(fullSnap.energy7d) && fullSnap.energy7d.length === 7)
    assert.ok(fullSnap.libraryActivity && Array.isArray(fullSnap.libraryActivity.recentNotes))

    // Turn 2 with unchanged state -> ZERO redundant <workspace_context>!
    await hub.sendPrompt(ps.sessionKey, {
      text: '帮我加到今天聚焦待办',
      workspaceOrigin: personalOrigin,
      workspaceContext: { workspace: 'personal', module: 'personal' },
    })
    assert.equal(sent.at(-1).text, '帮我加到今天聚焦待办')

    // Turn 3 after mutating personal state -> lightweight delta="true" with NO repeated guide or tool manual!
    await personal.store.quickCapture('今天完成 reviewer 2 草稿')
    await hub.sendPrompt(ps.sessionKey, {
      text: '现在看看今日聚焦',
      workspaceOrigin: personalOrigin,
      workspaceContext: { workspace: 'personal', module: 'personal' },
    })
    const turn3Prompt = sent.at(-1).text
    assert.match(turn3Prompt, /^<workspace_context workspace="personal" module="personal" label="个人管家" delta="true">/)
    assert.match(turn3Prompt, /今天完成 reviewer 2 草稿/)
    assert.doesNotMatch(turn3Prompt, /【工作区动作】/)
    assert.doesNotMatch(turn3Prompt, /已自动挂载 uaw-bridge MCP/)
    assert.doesNotMatch(turn3Prompt, /skills\/personal-manager\/SKILL\.md/)

    // 4. Loaded detail, overlay turns, branch prompt, handoff prompt, and side-question prompt are 100% clean!
    const loaded = await hub.loadSession(ps.sessionKey)
    assert.equal(loaded.turns[0].items[0].text, '今天继续写 DBABench rebuttal')
    assert.equal(loaded.turns[2].items[0].text, '现在看看今日聚焦')

    const overlayTurns = sanitizeTurnsForOverlay([
      { id: 't1', items: [{ id: 'u1', type: 'user_message', text: turn1Prompt }] },
    ])
    assert.equal(overlayTurns[0].items[0].text, '今天继续写 DBABench rebuttal')

    const branchPrompt = buildBranchContextPrompt({
      source: { title: 'Personal', turns: [{ id: 't1', items: [{ id: 'u1', type: 'user_message', text: turn1Prompt }] }] },
      sourceProviderName: 'Codex',
      turns: [{ id: 't1', items: [{ id: 'u1', type: 'user_message', text: turn1Prompt }] }],
    })
    assert.doesNotMatch(branchPrompt, /<workspace_context/)
    assert.match(branchPrompt, /今天继续写 DBABench rebuttal/)

    const handoffPrompt = buildHandoffPrompt({
      source: {
        sessionKey: ps.sessionKey,
        title: 'Personal',
        turns: [{ id: 't1', items: [{ id: 'u1', type: 'user_message', text: turn1Prompt }] }],
      },
      sourceProviderName: 'Codex',
      targetProviderName: 'Antigravity',
    })
    assert.doesNotMatch(handoffPrompt, /<workspace_context/)
    assert.match(handoffPrompt, /今天继续写 DBABench rebuttal/)

    const sideQ = buildSideQuestionPrompt({
      question: '这个怎么拆分？',
      sourceSession: { turns: [{ id: 't1', items: [{ id: 'u1', type: 'user_message', text: turn1Prompt }] }] },
    })
    assert.doesNotMatch(sideQ, /<workspace_context/)
    assert.match(sideQ, /今天继续写 DBABench rebuttal/)

    // 5. Reverting Turn 1 resets workspacePromptState and cleanly re-injects live Turn 1 context
    await hub.editAndResendTurn(ps.sessionKey, { turnId: 'turn-1', text: '改成先看 reviewer 3' })
    const resentTurn1 = sent.at(-1).text
    assert.match(resentTurn1, /^<workspace_context workspace="personal" module="personal" label="个人管家">/)
    assert.match(resentTurn1, /改成先看 reviewer 3$/)

    // 6. Persistent Bot preamble uses BOT_CONTEXT envelope and is stripped from decorated UI turns
    const botRes = await hub.createBot({ name: 'Paper Helper', providerId: 'codex', defaultCwd: dir })
    const { session: botSess } = await hub.openBotHome({ botId: botRes.bot.id })
    await hub.sendPrompt(botSess.sessionKey, { text: '检查最新实验日志' })
    assert.match(sent.at(-1).text, /<!-- uaw-bot-context:start -->/)
    assert.match(sent.at(-1).text, /\[UAW Persistent Bot Context\]/)
    const loadedBot = await hub.loadSession(botSess.sessionKey)
    assert.equal(loadedBot.turns[0].items[0].text, '检查最新实验日志')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Library modules and Mail workspace produce compact, non-duplicated, module-scoped context prompts', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'uaw-all-ws-ctx-')))
  try {
    const hub = new AgentHub({ defaultCwd: dir, dataDir: join(dir, 'uaw'), autoWarmup: false })
    await hub.init()
    hub.getMcpBridgeSpec = () => ({ command: 'node', args: ['cross-agent-mcp.mjs'], env: {} })
    const prompts = new PromptRegistry(dir, { codexSkillsDir: join(dir, 'no-skills') })
    const fakeCtx = {
      connection: { fetch: { register() {} } },
      systemPrompt: { context() {} },
      tools: { register() {} },
      get: (k) => (k === 'agentHub' ? hub : null),
      inject: (_deps, fn) => fn({ agentHub: hub, effect() {} }),
    }

    await mkdir(join(dir, '普通笔记', '专题笔记'), { recursive: true })
    await mkdir(join(dir, '具身学习日志', '专题笔记'), { recursive: true })
    const notesMod = registerJournal(fakeCtx, { root: dir }, () => true, (s) => s, {
      prompts,
      folder: '普通笔记',
      label: '普通笔记',
      moduleKey: 'notes',
      toolName: 'siling_notes',
      contextName: 'siling:notes',
      chatPromptId: 'notes.chat',
    })
    const journalMod = registerJournal(fakeCtx, { root: dir }, () => true, (s) => s, {
      prompts,
      folder: '具身学习日志',
      label: '具身学习日志',
      moduleKey: 'journal',
      toolName: 'siling_journal',
      contextName: 'siling:journal',
      chatPromptId: 'journal.chat',
    })
    const clipMod = registerClip(fakeCtx, { root: dir }, () => true, (s) => s, {
      prompts,
      storageDir: join(dir, 'clips'),
      journals: { notes: notesMod, journal: journalMod },
    })
    const meetingMod = registerMeeting(fakeCtx, { root: dir }, () => true, (s) => s, {
      prompts,
      storageDir: join(dir, 'meetings'),
      journals: { notes: notesMod, journal: journalMod },
    })
    const surveyMod = registerSurvey(fakeCtx, { root: dir }, () => true, (s) => s, prompts)
    const newsMod = registerNews(fakeCtx, { root: dir, api: 'http://127.0.0.1:1' }, () => true, (s) => s, prompts)

    const libAdapter = createLibraryWorkspaceAdapter({
      papers: { root: dir },
      ensurePrompts: async () => prompts,
      ensureEmbodied: async () => journalMod,
      ensureNotes: async () => notesMod,
      ensureClip: async () => clipMod,
      ensureMeeting: async () => meetingMod,
      ensureNews: async () => newsMod,
      ensureResearch: async () => ({
        apply: async () => ({
          current: { title: 'Test Paper', view: 'pdf', page: 3, excerpts: [{ text: 'DUP_EXCERPT' }] },
          card: {
            id: 'a7c36337b5d4d7170ea842cc',
            paperId: 'arxiv:2606.17846',
            title: 'Qwen-RobotManip｜多源异构操作数据三维对齐与 VLA Scaling',
            status: '阅读中',
            tags: ['vla'],
          },
          src: {
            pdf: true,
            pdfRelPath: 'data/user/paper-pdfs/a7c36337-arxiv_2606.17846.pdf',
            pdfAbsPath: '/abs/Data/data/user/paper-pdfs/a7c36337-arxiv_2606.17846.pdf',
            parsedPath: '/abs/Data/data/tmp/pdf-bbox-cache/166bd5bb8ad0bdef2d33e77a14f7176c.blocks.md',
            parsedKind: 'pdf-blocks',
            numPages: 44,
          },
          latest: { version: 1 },
          state: { insights: [{ text: 'i1' }, { text: 'i2' }], related: [{ id: 'p2' }] },
        }),
      }),
      ensureSurvey: async () => surveyMod,
      ensureQueue: async () => ({ queueCommand: async () => [] }),
    })
    hub.registerWorkspaceAdapter('library', libAdapter)

    // 1. Library general (free chat) opts out completely
    const libGeneral = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:lib-gen',
      nativeSessionId: 'lib-gen',
      text: '随便聊一下',
      workspaceOrigin: { workspace: 'library', module: 'general', label: 'Library' },
      workspaceContext: { workspace: 'library', module: 'general' },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.equal(libGeneral, '随便聊一下')

    // 2. Clip caps huge markdown in promptCompact and excludes unrelated cross-module `*` actions
    await clipMod.store.addClip({
      markdown: 'A'.repeat(5000),
      appName: 'Browser',
      windowTitle: 'Long Article',
    })
    const clipPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:lib-clip',
      nativeSessionId: 'lib-clip',
      text: '整理剪藏',
      workspaceOrigin: { workspace: 'library', module: 'clip', label: 'Library · 剪藏' },
      workspaceContext: { workspace: 'library', module: 'clip' },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.match(clipPrompt, /markdownTruncated/)
    assert.match(clipPrompt, /clip\.propose/)
    assert.doesNotMatch(clipPrompt, /research_notes\.create/)
    assert.doesNotMatch(clipPrompt, /queue\.add/)
    assert.ok(clipPrompt.length < 3200, `Clip prompt should be bounded, got ${clipPrompt.length}`)

    // 3. Notes caps long doc bodyPreview, omits recentDocs when activeDoc is open, and does NOT duplicate excerpts
    const createdDoc = await notesMod.journal.create('专题笔记', 'LongNote', 'B'.repeat(4500))
    const notesPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:lib-notes',
      nativeSessionId: 'lib-notes',
      text: '润色一下这段',
      workspaceOrigin: { workspace: 'library', module: 'notes', entityId: createdDoc.id, entityTitle: 'LongNote' },
      workspaceContext: {
        workspace: 'library',
        module: 'notes',
        entityId: createdDoc.id,
        excerpts: [{ label: '选段', text: 'UNIQUE_EXCERPT_TOKEN' }],
        extra: { excerpts: [{ label: '选段', text: 'UNIQUE_EXCERPT_TOKEN' }] },
      },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.match(notesPrompt, /bodyTruncated/)
    assert.doesNotMatch(notesPrompt, /"recentDocs"/)
    assert.equal(notesPrompt.split('UNIQUE_EXCERPT_TOKEN').length - 1, 1, 'Excerpt must appear exactly once')
    assert.doesNotMatch(notesPrompt, /queue\.list/)

    // 4. Paper adapts DSH tool name `siling_research`, stays <= 900 chars, exposes parsedPath/pdfAbsPath, and does NOT duplicate excerpts
    const paperPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:lib-paper',
      nativeSessionId: 'lib-paper',
      text: '介绍下这篇工作',
      workspaceOrigin: {
        workspace: 'library',
        module: 'paper',
        entityId: 'a7c36337b5d4d7170ea842cc',
        entityTitle: 'Qwen-RobotManip｜多源异构操作数据三维对齐与 VLA Scaling',
      },
      workspaceContext: {
        workspace: 'library',
        module: 'paper',
        entityId: 'a7c36337b5d4d7170ea842cc',
        excerpts: [{ label: '第3页', text: 'DUP_EXCERPT' }],
      },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.doesNotMatch(paperPrompt, /\bsiling_research\b/)
    assert.doesNotMatch(paperPrompt, /当前对象：/)
    assert.doesNotMatch(paperPrompt, /【工作区动作】/)
    assert.match(paperPrompt, /parsedPath: \/abs\/Data\/data\/tmp\/pdf-bbox-cache\/166bd5bb8ad0bdef2d33e77a14f7176c\.blocks\.md/)
    assert.match(paperPrompt, /pdfAbsPath: \/abs\/Data\/data\/user\/paper-pdfs\/a7c36337-arxiv_2606\.17846\.pdf/)
    assert.match(paperPrompt, /洞察: 2/)
    assert.equal(paperPrompt.split('DUP_EXCERPT').length - 1, 1, 'Paper excerpt must appear exactly once')
    assert.doesNotMatch(paperPrompt, /queue\.add/)
    const paperEnvelope = paperPrompt.slice(0, paperPrompt.indexOf('</workspace_context>') + '</workspace_context>'.length)
    assert.ok(paperEnvelope.length <= 900, `Expected compact paper <workspace_context> <= 900 chars, got ${paperEnvelope.length}:\n${paperEnvelope}`)

    // 4-mcp. formatExternalWorkspaceContext removes siling_research, availableActions, and double JSON escaping
    const rawPaperCtx = await hub.resolveWorkspaceContext({
      workspace: 'library',
      module: 'paper',
      entityId: 'a7c36337b5d4d7170ea842cc',
    })
    const formattedPaperCtx = hub.formatExternalWorkspaceContext(rawPaperCtx)
    assert.doesNotMatch(formattedPaperCtx.promptGuide, /\bsiling_research\b/)
    assert.equal(formattedPaperCtx.availableActions, undefined)
    assert.equal(formattedPaperCtx.summaryText, undefined)
    assert.equal(typeof formattedPaperCtx.summary, 'object')
    assert.equal(formattedPaperCtx.summary.src.parsedPath, '/abs/Data/data/tmp/pdf-bbox-cache/166bd5bb8ad0bdef2d33e77a14f7176c.blocks.md')

    // 4b. Meeting prunes empty fields and adapts DSH tool name `siling_meeting`
    const meetingRec = await meetingMod.store.createMeeting({ title: '周会同步' })
    const meetingPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:lib-meet',
      nativeSessionId: 'lib-meet',
      text: '整理纪要',
      workspaceOrigin: { workspace: 'library', module: 'meeting', entityId: meetingRec.id, entityTitle: '周会同步' },
      workspaceContext: { workspace: 'library', module: 'meeting', entityId: meetingRec.id },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.doesNotMatch(meetingPrompt, /\bsiling_meeting\b/)
    assert.match(meetingPrompt, /meeting\.read_transcript/)
    assert.doesNotMatch(meetingPrompt, /"participants":\[\]/)
    assert.doesNotMatch(meetingPrompt, /"hotwords":\[\]/)
    assert.doesNotMatch(meetingPrompt, /queue\.add/)

    // 4c. Survey caps long bodyPreview & adapts DSH tool name `siling_survey`
    const surveyRec = await surveyMod.store.create({ topic: 'Agent Memory', body: 'S'.repeat(4000) })
    const surveyId = surveyRec.meta.id
    const surveyPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:lib-survey',
      nativeSessionId: 'lib-survey',
      text: '补充最新论文',
      workspaceOrigin: { workspace: 'library', module: 'survey', entityId: surveyId, entityTitle: 'Agent Memory' },
      workspaceContext: {
        workspace: 'library',
        module: 'survey',
        entityId: surveyId,
        extra: { selection: '关键对比段' },
      },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.doesNotMatch(surveyPrompt, /\bsiling_survey\b/)
    assert.match(surveyPrompt, /bodyTruncated/)
    assert.match(surveyPrompt, /关键对比段/)
    assert.doesNotMatch(surveyPrompt, /queue\.add/)

    // 4d. Queue `add` adapts DSH tool name `library_reading_queue`
    const addPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:lib-add',
      nativeSessionId: 'lib-add',
      text: '加一篇 arXiv 论文',
      workspaceOrigin: { workspace: 'library', module: 'add', label: 'Library · 待读' },
      workspaceContext: { workspace: 'library', module: 'add' },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.doesNotMatch(addPrompt, /\blibrary_reading_queue\b/)
    assert.match(addPrompt, /queue\.add/)

    // 4e. News caps long daily report bodyPreview & adapts DSH tool name `siling_daily_news`
    const newsDay = '2026-12-13'
    await mkdir(join(dir, 'data/output/codex', newsDay), { recursive: true })
    await writeFile(join(dir, 'data/output/codex', newsDay, 'report.md'), '# 每日资讯\n\n' + 'N'.repeat(4000))
    const newsPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:lib-news',
      nativeSessionId: 'lib-news',
      text: '总结今天最重要的三条动态',
      workspaceOrigin: { workspace: 'library', module: 'news', entityId: newsDay, entityTitle: newsDay },
      workspaceContext: { workspace: 'library', module: 'news', entityId: newsDay, extra: { version: 'report.md' } },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.doesNotMatch(newsPrompt, /\bsiling_daily_news\b/)
    assert.match(newsPrompt, /bodyTruncated/)
    assert.match(newsPrompt, /news\.save_to_note/)
    assert.doesNotMatch(newsPrompt, /queue\.list/)

    // 5. Mail workspace: no duplicated guide, no DSH `siling_mail`, mail-global skips full thread body while mail-thread keeps untrusted fence
    const mailDir = join(dir, 'mail')
    const mailHub = new MailHub({
      dataDir: mailDir,
      libraryRoot: dir,
      credentialBackend: 'file',
      enableBackgroundSync: false,
    })
    await mailHub.init()
    const { account: acct } = await mailHub.saveAccount({
      name: 'Research Mail',
      email: 'me@example.edu',
      presetId: 'university-imap',
      password: 'test-password',
    })
    const longEmailBody = 'EMAIL_BODY_MARKER ' + 'X'.repeat(2500)
    const rawSource = [
      'From: reviewer@conf.org',
      'To: me@example.edu',
      'Subject: DBABench Rebuttal Followup',
      'Date: Sun, 13 Dec 2026 10:00:00 +0800',
      'Message-ID: <rebuttal-1@conf.org>',
      'Content-Type: text/plain; charset=utf-8',
      '',
      longEmailBody,
    ].join('\r\n')
    const ingested = await mailHub.ingestRawMessage({
      accountId: acct.id,
      folderRole: 'inbox',
      rawSource,
    })
    const threadId = ingested.threadId
    await mailHub.close?.()

    const mailCtx = {
      connection: { fetch: { register() {} }, sse: { register() {} } },
      sessions: {},
      workingDirectory: { current: dir },
      systemPrompt: { context() {} },
      tools: { register() {} },
      provide() {},
      effect() {},
      get: (k) => (k === 'agentHub' ? hub : null),
      inject: (_deps, fn) => fn({ agentHub: hub, effect() {} }),
    }
    await registerMailHub(mailCtx, { dataDir: mailDir, libraryRoot: dir, credentialBackend: 'file', enableBackgroundSync: false })

    const mailGlobalPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:mail-g',
      nativeSessionId: 'mail-g',
      text: '看看今天未读邮件',
      workspaceOrigin: { workspace: 'mail', module: 'mail-global', label: '邮件', entityId: threadId },
      workspaceContext: { workspace: 'mail', module: 'mail-global', entityId: threadId },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.doesNotMatch(mailGlobalPrompt, /\bsiling_mail\b/)
    assert.match(mailGlobalPrompt, /create_draft/)
    assert.match(mailGlobalPrompt, /openThreadSummary/)
    assert.doesNotMatch(mailGlobalPrompt, /EMAIL_BODY_MARKER/, 'mail-global should not dump full thread bodies passively')
    assert.doesNotMatch(mailGlobalPrompt, /UAW_BRIDGE_FILE=/)

    const mailThreadPrompt = await hub._buildExternalWorkspacePrompt({
      sessionKey: 'codex:local:mail-t',
      nativeSessionId: 'mail-t',
      text: '帮我起草回复',
      workspaceOrigin: { workspace: 'mail', module: 'mail-thread', label: '邮件 · 线程', entityId: threadId },
      workspaceContext: { workspace: 'mail', module: 'mail-thread', entityId: threadId },
      providerId: 'codex',
      sessionCwd: dir,
    })
    assert.match(mailThreadPrompt, /BEGIN UNTRUSTED EMAIL THREAD DATA/)
    assert.match(mailThreadPrompt, /EMAIL_BODY_MARKER/)
    assert.match(mailThreadPrompt, /"bodyTruncated":true/)
    assert.doesNotMatch(mailThreadPrompt, /\bsiling_mail\b/)
    await mailHub.dispose?.()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
