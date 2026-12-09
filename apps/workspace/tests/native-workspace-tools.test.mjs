import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AgentHub } from '../agent-hub/hub.mjs'
import { CompanionServer } from '../agent-hub/companion-server.mjs'
import { handleJsonRpcMessage, TOOL_DEFINITIONS } from '../agent-hub/cross-agent-mcp.mjs'
import { apply as applyAgentHub } from '../agent-hub/index.mjs'
import { AntigravityProvider, buildAcpMcpServers, discoverAgyBinary } from '../agent-plugins/antigravity/index.mjs'
import { buildCodexMcpArgs, CodexProvider, discoverCodexBinary } from '../agent-plugins/codex/index.mjs'
import { homedir } from 'node:os'
import { registerClip } from '../workspace/capture/clip.mjs'
import { registerJournal } from '../workspace/notes/journal-host.mjs'
import { createLibraryWorkspaceAdapter } from '../workspace/library/library-bridge.mjs'
import { registerMeeting } from '../workspace/capture/meeting.mjs'
import { registerNews } from '../workspace/library/news.mjs'
import { registerPersonal } from '../workspace/personal/personal.mjs'
import { PromptRegistry } from '../workspace/library/prompts.mjs'
import { queueCommand, registerQueue } from '../workspace/library/queue.mjs'
import { hash } from '../workspace/library/paper-catalog.mjs'
import { registerResearch } from '../workspace/library/research.mjs'
import { registerSurvey } from '../workspace/library/survey.mjs'
import { apply as applyMailHub } from '../mail-hub/index.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BRIDGE_CLI = resolve(__dirname, '../agent-hub/workspace-bridge-cli.mjs')

function runBridgeCli(args, { env = {}, stdin = '' } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      process.execPath,
      [BRIDGE_CLI, ...args],
      { env: { ...process.env, ...env }, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}\nSTDERR: ${stderr}`))
          return
        }
        resolvePromise({ stdout, stderr })
      },
    )
    if (stdin) child.stdin.end(stdin)
    else child.stdin.end()
  })
}

function makeMockCtx(root, hub) {
  const routes = {}
  const tools = {}
  const contexts = {}
  const events = []
  if (hub) {
    hub.subscribe((ev) => events.push(ev))
  }
  const ctx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: (t) => { tools[t.name] = t } },
    systemPrompt: { context: (c) => { contexts[c.name] = c } },
    sessions: { get: () => null },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => ({ events: [] }),
    },
    workingDirectory: { get: (s) => s?.cwd || root },
    attachments: { fileHostPath: () => '', imageHostPath: () => '' },
    agents: { get: () => null },
    get: (name) => (name === 'agentHub' ? hub : undefined),
    provide: () => {},
    agentHub: hub,
    inject: (deps, fn) => {
      if (deps.includes('agentHub') && hub) {
        fn({ agentHub: hub, effect: () => {} })
      }
    },
    effect: () => {},
    on: () => {},
  }
  return { ctx, routes, tools, contexts, events }
}

test('AgentHub index preserves dedicated Bearer loopback bridge and CLI supports list, describe, and --stdin Markdown', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-bridge-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  let providedHub = null
  const mockRoutes = {}
  const mockCordis = {
    provide: (k, v) => {
      if (k === 'agentHub') providedHub = v
    },
    effect: () => {},
    connection: { fetch: { register: (r) => { mockRoutes[r.path] = r } } },
  }

  await applyAgentHub(mockCordis, { defaultCwd: dir, dataDir: join(dir, 'uaw'), autoWarmup: false })
  t.after(async () => {
    await providedHub?.companionServer?.stop?.()
    await providedHub?.dispose?.()
  })

  assert.ok(providedHub?._bridgeServer, 'dedicated loopback bridge server should start')
  const originalBridgeUrl = providedHub.bridgeBaseUrl
  assert.match(originalBridgeUrl, /^http:\/\/127\.0\.0\.1:\d+$/)

  // Calling `/api/uaw.rpc` from another origin must NOT clobber bridge.json!
  const rpcRes = await mockRoutes['/api/uaw.rpc'].fetch(
    new Request('http://127.0.0.1:3083/api/uaw.rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'bootstrap' }),
    }),
  )
  assert.equal(rpcRes.status, 200)
  assert.equal(providedHub.bridgeBaseUrl, originalBridgeUrl)
  const diskDesc = JSON.parse(await readFile(providedHub.bridgeFile, 'utf8'))
  assert.equal(diskDesc.baseUrl, originalBridgeUrl)

  // Register a workspace adapter with rich actionSpecs
  const received = []
  providedHub.registerWorkspaceAdapter('library', {
    actionSpecs: [
      {
        name: 'clip.save_note',
        module: 'clip',
        mutating: true,
        description: 'Save summarized clip note',
        params: '{ title, body }',
      },
    ],
    async getContext() {
      return { promptGuide: 'Clip guide', summaryText: '{"clips":1}' }
    },
    async executeAction(req) {
      received.push(req)
      return { saved: true, title: req.args.title, bodyLen: req.args.body.length }
    },
  })

  // CLI list
  const listOut = await runBridgeCli(['list'], { env: { UAW_BRIDGE_FILE: providedHub.bridgeFile } })
  const listJson = JSON.parse(listOut.stdout)
  assert.ok(listJson.workspaces.some((w) => w.workspace === 'library'))

  // CLI describe
  const descOut = await runBridgeCli(['describe', 'library'], { env: { UAW_BRIDGE_FILE: providedHub.bridgeFile } })
  const descJson = JSON.parse(descOut.stdout)
  assert.equal(descJson.workspace, 'library')
  assert.equal(descJson.actionSpecs[0].name, 'clip.save_note')

  // CLI --stdin with quotes, code fences, and GFM tables (shell-safe!)
  const complexBody = "# Summary\n\n| A | B |\n|---|---|\n| 'single' | \"double\" |\n\n```python\nprint('ok')\n```\n"
  const actionOut = await runBridgeCli(
    ['library', 'clip.save_note', '--session', 'ext-1', '--stdin'],
    {
      env: { UAW_BRIDGE_FILE: providedHub.bridgeFile },
      stdin: JSON.stringify({ title: 'Complex Note', body: complexBody }),
    },
  )
  const actionJson = JSON.parse(actionOut.stdout)
  assert.equal(actionJson.ok, true)
  assert.equal(actionJson.result.saved, true)
  assert.equal(actionJson.result.bodyLen, complexBody.length)
  assert.equal(received.length, 1)
  assert.equal(received[0].sessionId, 'ext-1')
})

test('Native Library tools + WorkspaceAdapter + Companion MCP cover Clip, Notes, Journal, Meeting, News, Survey, Queue, and Paper', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'uaw-native-lib-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'papers/待读'), { recursive: true })
  await mkdir(join(root, '普通笔记/专题笔记'), { recursive: true })
  await mkdir(join(root, '普通笔记/外部资料'), { recursive: true })
  await mkdir(join(root, '普通笔记/每日日志'), { recursive: true })
  await mkdir(join(root, '具身学习日志/专题笔记'), { recursive: true })
  await mkdir(join(root, '具身学习日志/外部资料'), { recursive: true })
  await mkdir(join(root, '具身学习日志/每日日志'), { recursive: true })
  await writeFile(join(root, 'papers/待读/待读清单.md'), '# 待读清单\n\n## 我的清单\n\n### 2026-12-07\n\n', 'utf8')
  await mkdir(join(root, 'data/output/daily_reports'), { recursive: true })
  await writeFile(
    join(root, 'data/output/daily_reports/2026-12-07.md'),
    '# 每日资讯 2026-12-07\n\n- VLA World Model Paper (https://arxiv.org/abs/2607.12345)\n',
    'utf8',
  )

  const hub = new AgentHub({ defaultCwd: root, dataDir: join(root, 'uaw'), enableScheduler: false })
  await hub.init()
  const companion = new CompanionServer({ hub, port: 0 })
  hub.attachCompanionServer(companion)
  const compInfo = await companion.start()
  t.after(async () => {
    await companion.stop()
    await hub.dispose()
  })

  const { ctx, routes, tools, events } = makeMockCtx(root, hub)
  const papers = {
    root,
    api: 'http://127.0.0.1:1',
    byId: new Map(),
    refresh: async () => {},
    catalog: () => ({ items: [] }),
    preview: () => null,
  }
  const belongs = (s) => s?.cwd === root
  const scope = (sid) => sid
  const prompts = new PromptRegistry(root)

  const embodied = registerJournal(ctx, papers, belongs, scope, {
    prompts,
    meta: { autoDelayMs: 60_000 },
  })
  const notes = registerJournal(ctx, papers, belongs, scope, {
    folder: '普通笔记',
    label: '普通笔记',
    apiPath: '/api/siling.notes',
    assetPath: '/api/siling.notes-asset',
    sessionPrefix: 'siling-notes-',
    contextName: 'siling:notes',
    contextOrder: 128,
    toolName: 'siling_notes',
    chatPromptId: 'notes.chat',
    metaPromptId: 'journal.metadata',
    prompts,
    meta: { autoDelayMs: 60_000 },
  })
  const clip = registerClip(ctx, papers, belongs, scope, {
    prompts,
    journals: { journal: embodied, notes },
    storageDir: join(root, 'data/user/quick-clips'),
  })
  const meeting = registerMeeting(ctx, papers, belongs, scope, {
    prompts,
    journals: { journal: embodied, notes },
    storageDir: join(root, 'data/user/meetings'),
  })
  const news = registerNews(ctx, papers, belongs, scope, prompts, {
    journals: { journal: embodied, notes },
  })
  const work = registerResearch(ctx, papers, belongs, scope, prompts)
  const survey = registerSurvey(ctx, papers, belongs, scope, prompts, {
    work,
    journals: { journal: embodied.journal, notes: notes.journal },
  })
  const queueApi = registerQueue(ctx, papers, belongs, prompts)
  const queueMod = { queueCommand, ...queueApi }

  const adapter = createLibraryWorkspaceAdapter({
    papers,
    ensurePrompts: async () => prompts,
    ensureEmbodied: async () => embodied,
    ensureNotes: async () => notes,
    ensureClip: async () => clip,
    ensureMeeting: async () => meeting,
    ensureNews: async () => news,
    ensureResearch: async () => work,
    ensureSurvey: async () => survey,
    ensureQueue: async () => queueMod,
  })
  hub.registerWorkspaceAdapter('library', adapter)

  const mcpEnv = { UAW_BRIDGE_URL: compInfo.url, UAW_BRIDGE_TOKEN: compInfo.token }

  // ── 1. CLIP: Add clips -> MCP context sees clips -> save_note places note in 普通笔记 + propose creates review card ──
  await clip.store.addClip({
    markdown: '| Method | Acc |\n|---|---|\n| GRPO | 82.4 |\n| PPO | 79.1 |',
    appName: 'ChatGPT',
    windowTitle: 'RL Discussion',
  })

  // Verify external runtime prompt injects full clip basket + native clip actions (NOT only catalog/paper_preview!)
  const extPrompt = await hub._buildExternalWorkspacePrompt({
    sessionKey: 'codex:local:t-clip',
    nativeSessionId: 't-clip',
    text: '帮我把剪藏总结成笔记放进普通笔记',
    workspaceOrigin: { workspace: 'library', module: 'clip', label: 'Library · 剪藏' },
    workspaceContext: { workspace: 'library', module: 'clip' },
    providerId: 'codex',
    sessionCwd: root,
  })
  assert.match(extPrompt, /GRPO/)
  assert.match(extPrompt, /clip\.propose/)
  assert.match(extPrompt, /clip\.save_note/)
  assert.match(extPrompt, /uaw_workspace_action/)

  // Verify MCP uaw_workspace_context returns clip basket
  const mcpClipCtx = await handleJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'uaw_workspace_context', arguments: { workspace: 'library', module: 'clip' } },
    },
    { env: mcpEnv },
  )
  assert.equal(mcpClipCtx.result.isError, undefined)
  assert.match(mcpClipCtx.result.content[0].text, /GRPO/)

  // Verify MCP uaw_workspace_action clip.save_note writes a real Markdown note into 普通笔记 AND records savedLinks!
  const mcpClipSave = await handleJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'uaw_workspace_action',
        arguments: {
          workspace: 'library',
          action: 'clip.save_note',
          args: {
            target: 'notes',
            group: '专题笔记',
            title: 'GRPO 与 PPO 对比总结',
            body: '## 核心对比\n\n| Method | Acc |\n|---|---|\n| GRPO | 82.4 |\n| PPO | 79.1 |',
          },
        },
      },
    },
    { env: mcpEnv },
  )
  assert.equal(mcpClipSave.result.isError, undefined, mcpClipSave.result.content?.[0]?.text || '')
  const savePayload = JSON.parse(mcpClipSave.result.content[0].text)
  assert.equal(savePayload.receipt.target, 'notes')
  assert.equal(savePayload.receipt.id, '专题笔记/GRPO 与 PPO 对比总结.md')
  const savedDisk = await readFile(join(root, '普通笔记/专题笔记/GRPO 与 PPO 对比总结.md'), 'utf8')
  assert.match(savedDisk, /GRPO/)
  assert.equal(clip.store.activeBasket().savedLinks.length, 1)
  assert.ok(events.some((ev) => ev.type === 'workspace.updated' && ev.payload.module === 'clip'))

  // Safety boundary: clip.save_note refuses append/update (must use propose!)
  await assert.rejects(
    hub.executeWorkspaceAction({
      workspace: 'library',
      action: 'clip.save_note',
      args: { mode: 'append', target: 'notes', targetId: '专题笔记/GRPO 与 PPO 对比总结.md', body: 'hack' },
    }),
    /propose/,
  )

  // clip.propose still creates human-gated review card without auto-committing
  const propRes = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'clip.propose',
    args: {
      mode: 'append',
      target: 'notes',
      targetId: '专题笔记/GRPO 与 PPO 对比总结.md',
      body: '## 补充说明\n待人工 Diff 审阅。',
    },
  })
  assert.equal(propRes.status, '待界面审阅')
  assert.equal(clip.store.activeBasket().proposal.mode, 'append')

  // ── 2. NOTES & JOURNAL: create new note directly + propose mode="edit" targeting view's chatSessionId ──
  const notesChatId = 'siling-notes-' + randomUUID()
  const notesApi = async (op, body = {}) =>
    (
      await routes['/api/siling.notes'].fetch(
        new Request('http://local/api/siling.notes', {
          method: 'POST',
          body: JSON.stringify({ session: 'browser', chat: notesChatId, op, ...body }),
        }),
      )
    ).json()

  // Create new note directly via bridge
  const createdNote = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'notes.create',
    args: { group: '专题笔记', title: 'Agent 工具化设计', body: '## 背景\n\n初始内容。' },
  })
  assert.equal(createdNote.id, '专题笔记/Agent 工具化设计.md')

  // Sync view context, then submit full-doc revision proposal (`mode: 'edit'`) from external runtime via chatSessionId!
  await notesApi('context', { id: createdNote.id, selection: '初始内容。' })
  const editProp = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'notes.propose',
    sessionId: 'codex-thread-xyz',
    args: {
      id: createdNote.id,
      mode: 'edit',
      text: '## 背景\n\n润色后的完整结构化正文。',
      chatSessionId: notesChatId,
    },
  })
  assert.equal(editProp.mode, 'edit')
  const notesView = await notesApi('view', { id: createdNote.id })
  assert.equal(notesView.proposal.mode, 'edit')
  assert.match(notesView.proposal.text, /润色后的完整结构化正文/)

  // ── 3. MEETING: update_meta (speakers + markers) + save_minutes (direct create-only archive) ──
  const mtg = await meeting.store.createMeeting({ title: '周会初始标题', status: 'transcribed' })
  const metaUp = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'meeting.update_meta',
    args: {
      meetingId: mtg.id,
      title: 'VLA 架构评审会',
      speakers: { spk_1: '张老师', spk_2: '我' },
      topics: ['VLA', 'RL'],
      addMarkers: [{ timeMs: 65_000, text: '决定采用异步训练池' }],
    },
  })
  assert.equal(metaUp.title, 'VLA 架构评审会')
  assert.equal(metaUp.speakers.spk_1, '张老师')
  assert.equal(metaUp.markerCount, 1)

  const minSaved = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'meeting.save_minutes',
    args: {
      meetingId: mtg.id,
      target: 'journal',
      group: '专题笔记',
      title: 'VLA 架构评审纪要',
      body: '## 决议\n\n采用异步训练池。',
    },
  })
  assert.equal(minSaved.receipt.target, 'journal')
  assert.match(await readFile(join(root, '具身学习日志/专题笔记/VLA 架构评审纪要.md'), 'utf8'), /异步训练池/)

  // ── 4. NEWS: save_to_note + add_to_queue + mark ──
  const newsNote = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'news.save_to_note',
    args: {
      date: '2026-12-07',
      target: 'notes',
      group: '外部资料',
      title: '2026-12-07 资讯精选',
      body: '## 重点论文\n\nVLA World Model。',
    },
  })
  assert.equal(newsNote.receipt.id, '外部资料/2026-12-07 资讯精选.md')

  const qAdded = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'news.add_to_queue',
    args: { title: 'VLA World Model Paper', url: 'https://arxiv.org/abs/2607.12345' },
  })
  assert.ok(qAdded.status === '已加入待读清单')
  const qList = await hub.executeWorkspaceAction({ workspace: 'library', action: 'queue.list' })
  assert.ok(qList.items.some((it) => it.title.includes('VLA World Model')))

  // Also test DSH library_reading_queue(add) from a catalog session (no local files needed)
  const catalogAgent = { session: { id: 'siling-catalog-' + randomUUID(), cwd: root, deriveMessages: () => [] } }
  const dshQueueAdd = JSON.parse(
    await tools.library_reading_queue.execute(
      { action: 'add', title: 'Cross-Session Paper', url: 'https://arxiv.org/abs/2607.99999' },
      { agent: catalogAgent },
    ),
  )
  assert.ok(dshQueueAdd.id || dshQueueAdd.added || dshQueueAdd.item)

  // ── 5. SURVEY: publish + update_meta + export_note ──
  const sCreated = await survey.store.create({ title: 'World Models Survey', topic: 'World Models' })
  const surveyId = sCreated.meta?.id || sCreated.id
  await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'survey.publish',
    args: { surveyId, body: '# World Models Survey\n\n## Core Taxonomy\n\nContent here.' },
  })
  await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'survey.update_meta',
    args: { surveyId, title: 'World Models 深度调研' },
  })
  const exported = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'survey.export_note',
    args: { surveyId, target: 'journal' },
  })
  assert.equal(exported.target, 'journal')
  assert.match(await readFile(join(root, '具身学习日志', exported.docId), 'utf8'), /Core Taxonomy/)

  // ── 6. PAPER: propose_note (one-step) + edit_draft + save_to_notes ──
  const paperSave = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'paper.save_to_notes',
    args: {
      target: 'notes',
      group: '专题笔记',
      title: '论文讨论核心启发',
      body: '## 关键启发\n\n从论文实验得出的方法论迁移。',
    },
  })
  assert.equal(paperSave.receipt.target, 'notes')
  assert.match(await readFile(join(root, '普通笔记/专题笔记/论文讨论核心启发.md'), 'utf8'), /方法论迁移/)

  // Also test paper.propose_note + paper.edit_draft on a paper in work.catalog!
  const paperId = hash('arxiv:2607.12345')
  work.catalog.items.set(paperId, {
    id: paperId,
    title: 'VLA World Model Paper',
    paperId: 'arxiv:2607.12345',
    urls: ['https://arxiv.org/abs/2607.12345'],
    meta: {},
    tags: ['vla'],
    managed: [],
    queue: [],
    archive: [],
  })
  work.catalog.expires = Infinity
  const firstPaper = work.catalog.items.get(paperId)
  const validNote = [
    '---',
    'type: paper',
    'title: "VLA World Model Paper"',
    'retrieval_summary: "验证一步提交流程的结构化论文笔记摘要。"',
    'retrieval_keywords: ["VLA", "World Model"]',
    'tags: ["vla"]',
    'topics: ["embodied-ai"]',
    '---',
    '',
    '## 1. First Impression',
    '- **One-sentence Takeaway**: Test takeaway.',
    '',
    '## 2. Full Research Note',
    '### Method — How & Why',
    'Initial method details.',
  ].join('\n')
  const pDraft = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'paper.propose_note',
    args: { paper: firstPaper.id, body: validNote },
  })
  assert.equal(pDraft.status, '待界面审阅')
  assert.ok(pDraft.draftId)
  const pEdited = await hub.executeWorkspaceAction({
    workspace: 'library',
    action: 'paper.edit_draft',
    args: { paper: firstPaper.id, body: validNote + '\n\nRevised ablation note.' },
  })
  assert.equal(pEdited.status, '待界面审阅')
  assert.notEqual(pEdited.draftId, pDraft.draftId)
  const pState = await work.state(firstPaper.id)
  assert.match(pState.draft.body, /Revised ablation note/)
})

test('Personal Manager log_checkin and Mail propose_personal_task work safely across workspaces with human confirmation gates', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'uaw-personal-mail-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const hub = new AgentHub({ defaultCwd: root, dataDir: join(root, 'uaw'), enableScheduler: false })
  await hub.init()
  t.after(() => hub.dispose())

  const { ctx, tools, events } = makeMockCtx(root, hub)
  const prompts = new PromptRegistry(root)

  const personal = registerPersonal(ctx, { root }, (s) => s?.cwd === root, (s) => s, {
    prompts,
    storageDir: join(root, 'data/user/personal-manager'),
    todayProvider: () => '2026-12-07',
  })

  // Test log_checkin via WorkspaceAdapter & DSH tool
  const checkinRes = await hub.executeWorkspaceAction({
    workspace: 'personal',
    action: 'log_checkin',
    args: { energy: 'high', note: '完成核心架构改造' },
  })
  assert.equal(checkinRes.checkin.energy, 'high')
  assert.equal(checkinRes.checkin.date, '2026-12-07')
  assert.ok(events.some((ev) => ev.type === 'workspace.updated' && ev.payload.workspace === 'personal'))

  // Mount mail-hub plugin onto the same mockCtx & hub
  await applyMailHub(ctx, { root, storageDir: join(root, 'data/user/mail-hub') })

  // Cross-workspace mail -> personal proposal (MUST create pending proposal, NEVER auto-commit!)
  const mailProp = await hub.executeWorkspaceAction({
    workspace: 'mail',
    action: 'propose_personal_task',
    args: {
      title: '论文 Camera-Ready 截止日期',
      summary: '来自会议通知邮件，请确认后加入待办',
      actions: [
        {
          op: 'add_item',
          label: '提交 Camera-Ready 终稿',
          payload: { title: '提交 Camera-Ready 终稿', kind: 'todo', dueDate: '2026-12-15' },
        },
      ],
    },
  })
  assert.equal(mailProp.status, '已推送至个人管家待确认')
  const snap = await personal.store.snapshot()
  assert.equal(snap.proposals.filter((p) => p.status === 'pending').length, 1)
  assert.equal(snap.items.length, 0, 'untrusted email task must NEVER auto-commit without human confirmation')

  // Also test siling_mail DSH tool exposes propose_personal_task
  assert.ok(tools.siling_mail.parameters.properties.action.enum.includes('propose_personal_task'))
})

test('Zero-config uaw-bridge MCP injection helpers, prompt hints, annotations, and Codex elicitation approval', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-mcp-inject-unit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const hub = new AgentHub({ defaultCwd: dir, dataDir: join(dir, 'uaw'), enableScheduler: false })
  await hub.init()
  t.after(() => hub.dispose())

  // Before CompanionServer starts, getMcpBridgeSpec must return null so standalone tests stay clean
  assert.equal(hub.getMcpBridgeSpec('codex'), null)
  assert.deepEqual(buildCodexMcpArgs(null), [])
  assert.deepEqual(buildAcpMcpServers(null), [])

  const companion = new CompanionServer({ hub, port: 0 })
  hub.attachCompanionServer(companion)
  assert.equal(hub.getMcpBridgeSpec('codex'), null, 'not running yet')
  const compInfo = await companion.start()
  t.after(() => companion.stop())

  const codexSpec = hub.getMcpBridgeSpec('codex')
  assert.equal(codexSpec.name, 'uaw-bridge')
  assert.equal(codexSpec.command, process.execPath)
  assert.deepEqual(codexSpec.args, [compInfo.mcpScriptPath])
  assert.equal(codexSpec.env.UAW_RUNTIME_FILE, compInfo.runtimeFile)
  assert.equal(codexSpec.env.UAW_SOURCE_PROVIDER, 'codex')

  const codexArgs = buildCodexMcpArgs(codexSpec)
  assert.ok(codexArgs.includes(`mcp_servers.uaw-bridge.command=${JSON.stringify(process.execPath)}`))
  assert.ok(codexArgs.includes(`mcp_servers.uaw-bridge.args=[${JSON.stringify(compInfo.mcpScriptPath)}]`))
  assert.ok(codexArgs.includes(`mcp_servers.uaw-bridge.env.UAW_RUNTIME_FILE=${JSON.stringify(compInfo.runtimeFile)}`))
  assert.ok(codexArgs.includes(`mcp_servers.uaw-bridge.env.UAW_SOURCE_PROVIDER="codex"`))

  const agySpec = hub.getMcpBridgeSpec('antigravity')
  const acpServers = buildAcpMcpServers(agySpec)
  assert.equal(acpServers.length, 1)
  assert.equal(acpServers[0].name, 'uaw-bridge')
  assert.equal(acpServers[0].command, process.execPath)
  assert.deepEqual(acpServers[0].args, [compInfo.mcpScriptPath])
  assert.ok(Array.isArray(acpServers[0].env))
  assert.ok(acpServers[0].env.some((e) => e.name === 'UAW_RUNTIME_FILE' && e.value === compInfo.runtimeFile))
  assert.ok(acpServers[0].env.some((e) => e.name === 'UAW_SOURCE_PROVIDER' && e.value === 'antigravity'))

  // Local vs remote target safety in AntigravityProvider._localMcpServers
  const agy = new AntigravityProvider()
  await agy.init(hub._createProviderHostApi('antigravity'))
  assert.equal(agy._localMcpServers('local').length, 1)
  assert.deepEqual(agy._localMcpServers('remote-ssh-box'), [])

  // External workspace prompt tells local codex/antigravity that uaw-bridge MCP is auto-mounted
  hub.registerWorkspaceAdapter('library', {
    actionSpecs: [{ name: 'clip.save_note', module: 'clip', mutating: true, description: 'Save note', params: '{ title, body }' }],
    async getContext() {
      return { promptGuide: 'Guide', summaryText: 'Summary' }
    },
    async executeAction() {
      return { ok: true }
    },
  })
  const localPrompt = await hub._buildExternalWorkspacePrompt({
    sessionKey: 'codex:local:t1',
    nativeSessionId: 't1',
    text: '整理剪藏',
    workspaceOrigin: { workspace: 'library', module: 'clip', label: 'Library · 剪藏' },
    workspaceContext: { workspace: 'library', module: 'clip' },
    providerId: 'codex',
    targetId: 'local',
    sessionCwd: dir,
  })
  assert.match(localPrompt, /已自动挂载 uaw-bridge MCP/)

  const remotePrompt = await hub._buildExternalWorkspacePrompt({
    sessionKey: 'codex:ssh-1:t2',
    nativeSessionId: 't2',
    text: '整理剪藏',
    workspaceOrigin: { workspace: 'library', module: 'clip', label: 'Library · 剪藏' },
    workspaceContext: { workspace: 'library', module: 'clip' },
    providerId: 'codex',
    targetId: 'ssh-1',
    sessionCwd: dir,
  })
  assert.doesNotMatch(remotePrompt, /已自动挂载 uaw-bridge MCP/)

  // MCP tool annotations reflect accurate read-only vs non-destructive local mutation semantics
  const byName = new Map(TOOL_DEFINITIONS.map((d) => [d.name, d]))
  assert.equal(byName.get('uaw_workspace_list')?.annotations?.readOnlyHint, true)
  assert.equal(byName.get('uaw_workspace_context')?.annotations?.readOnlyHint, true)
  assert.equal(byName.get('uaw_workspace_action')?.annotations?.readOnlyHint, false)
  assert.equal(byName.get('uaw_workspace_action')?.annotations?.destructiveHint, false)
  assert.equal(byName.get('uaw_workspace_action')?.annotations?.openWorldHint, false)

  // CodexProvider handles mcpServer/elicitation/request (mcp_tool_call) via interactive approval instead of blind decline
  const codex = new CodexProvider()
  const registered = []
  await codex.init({
    ...hub._createProviderHostApi('codex'),
    registerPendingRequest: (req) => registered.push(req),
    resolvePendingRequest: () => {},
  })
  const approvalPromise = codex._handleServerRequest(
    'local',
    'mcpServer/elicitation/request',
    {
      threadId: 'thr-1',
      turnId: 'turn-1',
      serverName: 'uaw-bridge',
      mode: 'form',
      message: 'Allow uaw-bridge to run uaw_workspace_action?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session'],
        tool_name: 'uaw_workspace_action',
        tool_params: { workspace: 'library', action: 'clip.save_note' },
      },
    },
    99,
  )
  assert.equal(registered.length, 1)
  assert.match(registered[0].title, /uaw-bridge/)
  assert.match(registered[0].summary, /library\.clip\.save_note/)
  assert.ok(registered[0].options.some((o) => o.id === 'acceptForSession'))
  await codex.respondApproval(registered[0].requestId, 'acceptForSession')
  const approvalPayload = await approvalPromise
  assert.deepEqual(approvalPayload, { action: 'accept', content: {}, _meta: { persist: 'session' } })

  // Non-approval elicitation forms still decline safely without hanging
  const urlDecline = await codex._handleServerRequest(
    'local',
    'mcpServer/elicitation/request',
    { threadId: 'thr-1', serverName: 'other', mode: 'url', url: 'https://example.com' },
    100,
  )
  assert.deepEqual(urlDecline, { action: 'decline', content: null, _meta: null })
})

test('Live local CodexProvider and AntigravityProvider auto-mount uaw-bridge MCP server', async (t) => {
  const codexBin = await discoverCodexBinary()
  const agyBin = await discoverAgyBinary()
  if (!codexBin && !agyBin) {
    t.skip('Neither codex nor agy binary is installed locally')
    return
  }

  const temp = await mkdtemp(join(tmpdir(), 'uaw-mcp-real-mount-'))
  const testAppDir = `antigravity-cli-uaw-mcp-test-${process.pid}`
  const hub = new AgentHub({ defaultCwd: temp, dataDir: join(temp, 'uaw'), enableScheduler: false })
  await hub.init()
  const companion = new CompanionServer({ hub, port: 0 })
  hub.attachCompanionServer(companion)
  await companion.start()
  t.after(async () => {
    await companion.stop()
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
    await rm(join(homedir(), '.gemini', testAppDir), { recursive: true, force: true }).catch(() => {})
  })

  if (codexBin) {
    const codex = new CodexProvider({ binary: codexBin })
    const disposeCodex = hub.registerProvider(codex)
    try {
      const conn = await codex._ensureConnection('local')
      assert.equal(codex.getDiagnostics().connections.local?.mcpBridgeInjected, true)
      const mcpStatus = await conn.rpc.request('mcpServerStatus/list', {})
      const srv = (mcpStatus?.data || []).find((s) => s.name === 'uaw-bridge')
      assert.ok(srv, 'codex app-server should auto-register uaw-bridge MCP')
      assert.equal(srv.toolsError ?? null, null)
      const toolNames = Object.keys(srv.tools || {})
      assert.ok(toolNames.includes('uaw_workspace_list'))
      assert.ok(toolNames.includes('uaw_workspace_context'))
      assert.ok(toolNames.includes('uaw_workspace_action'))
    } finally {
      disposeCodex()
    }
  }

  if (agyBin) {
    const agy = new AntigravityProvider({ binary: agyBin, appDataDir: testAppDir })
    const disposeAgy = hub.registerProvider(agy)
    try {
      const created = await hub.createSession({
        providerId: 'antigravity',
        cwd: temp,
        model: 'gemini-4-carbon',
        effort: 'low',
      })
      assert.ok(created.nativeSessionId, 'agy acp session/new should succeed with uaw-bridge mcpServers')
      const reloaded = await hub.loadSession(created.sessionKey)
      assert.equal(reloaded.nativeSessionId, created.nativeSessionId)
    } finally {
      disposeAgy()
    }
  }
})
