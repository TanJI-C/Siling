/**
 * Unit & Real-Git Integration Tests for Native Worktrees, Sub-topics, Work Items,
 * and Persistent Bots in Unified Agent Workspace.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentHub } from '../agent-hub/hub.mjs'
import {
  createGitWorktree,
  extractWorktreeSignalsFromItem,
  listRepoWorktrees,
  parseGitWorktreeAddPaths,
  parseShellWorktreePaths,
  parseWorktreeIncludeFile,
  preflightRemoveWorktree,
  removeGitWorktree,
} from '../agent-hub/worktrees.mjs'
import {
  cronMatchesDate,
  discoverCodexAutomations,
  getNextCronRun,
  parseRruleToCron,
  planMemoryTidyUp,
  validateCronExpr,
} from '../agent-hub/bots.mjs'
import {
  buildSessionSubtopicForest,
  groupProjectSessionsByWorktree,
} from '../workspace/agents/uaw-project-tree.mjs'
import {
  extractCommandWorktreeDirs,
  normalizeWorktreePath,
  shortenWorktreePathLabel,
  summarizeSessionWorktrees,
} from '../workspace/agents/uaw-inspector-helpers.mjs'
import { compareGitRefs, getGitCompareFileDiff, openInExternalApp } from '../agent-hub/workspace-fs.mjs'

function makeMockProvider(id = 'mock-agent') {
  const sessions = new Map()
  const promptsSent = []
  let seq = 1
  let hostApi = null
  return {
    id,
    name: `Mock ${id}`,
    shortName: id,
    protocol: 'mock-rpc',
    promptsSent,
    sessions,
    getHostApi: () => hostApi,
    init(api) {
      hostApi = api
    },
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionRename: 'overlay',
      sessionArchive: 'overlay',
      streaming: true,
    },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true }
    },
    async getConfig() {
      return { current: { model: 'mock-1' }, models: [{ id: 'mock-1', name: 'Mock 1' }] }
    },
    async listSessions() {
      return [...sessions.values()].map((s) => ({
        nativeSessionId: s.nativeSessionId,
        title: s.title,
        cwd: s.cwd,
        status: s.status || 'idle',
        updatedAt: s.updatedAt,
      }))
    },
    async createSession({ cwd, title }) {
      const nativeSessionId = `s-${seq++}`
      const rec = {
        nativeSessionId,
        title: title || `Session ${nativeSessionId}`,
        cwd,
        status: 'idle',
        updatedAt: new Date().toISOString(),
        turns: [],
      }
      sessions.set(nativeSessionId, rec)
      return rec
    },
    async loadSession(nativeSessionId) {
      const rec = sessions.get(nativeSessionId)
      if (!rec) throw new Error(`Missing session ${nativeSessionId}`)
      return rec
    },
    async forkSession(nativeSessionId) {
      const orig = sessions.get(nativeSessionId)
      const forkedId = `s-${seq++}`
      const rec = {
        nativeSessionId: forkedId,
        title: `${orig?.title || 'Fork'} (fork)`,
        cwd: orig?.cwd || '',
        status: 'idle',
        updatedAt: new Date().toISOString(),
        turns: [...(orig?.turns || [])],
      }
      sessions.set(forkedId, rec)
      return rec
    },
    async sendPrompt(nativeSessionId, { text }) {
      promptsSent.push({ nativeSessionId, text })
      const rec = sessions.get(nativeSessionId)
      if (rec) {
        rec.turns.push({
          id: `t-${rec.turns.length + 1}`,
          status: 'completed',
          items: [
            { id: `u-${rec.turns.length + 1}`, type: 'user_message', text },
            { id: `a-${rec.turns.length + 1}`, type: 'assistant_message', text: `ACK: ${text.slice(0, 40)}` },
          ],
        })
        rec.updatedAt = new Date().toISOString()
      }
      return { ok: true }
    },
  }
}

test('Native Worktree lifecycle: --no-track, base lineage, .worktreeinclude, sharedDirectories, and 2-layer preflight', async () => {
  assert.deepEqual(
    parseWorktreeIncludeFile('# comment\n.env\n../escape\n*.secret\n.git/config\nconfig/local.json\n.env\n'),
    ['.env', 'config/local.json'],
  )

  const repo = await mkdtemp(join(tmpdir(), 'uaw-wt-repo-'))
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

    git('init', '-b', 'main')
    git('config', 'user.email', 'uaw@example.com')
    git('config', 'user.name', 'UAW Test')

    await writeFile(join(repo, '.gitignore'), '.env\n.cache/\nnode_modules/\nlocal-only.dat\n')
    await writeFile(join(repo, '.worktreeinclude'), '.env\nREADME.md\n')
    await writeFile(join(repo, 'uaw.yaml'), 'worktree:\n  sharedDirectories:\n    - .cache\n')
    await writeFile(join(repo, 'README.md'), '# Repo\n')
    await writeFile(join(repo, '.env'), 'SECRET_KEY=original\n')
    await mkdir(join(repo, '.cache'), { recursive: true })
    await writeFile(join(repo, '.cache', 'warm.bin'), 'cached')
    git('add', '.gitignore', '.worktreeinclude', 'uaw.yaml', 'README.md')
    git('commit', '-m', 'chore: init')

    // Create worktree via native helper
    const created = await createGitWorktree({
      repoPath: repo,
      name: 'Alpha Feature',
      branch: 'feat/alpha-feature',
      baseRef: 'main',
      comment: 'Initial checkpoint',
      status: 'in-progress',
    })

    const wtPath = created.worktree.path
    assert.equal(created.worktree.branch, 'feat/alpha-feature')
    assert.equal(created.worktree.baseRef, 'main')
    // Only gitignored `.env` is copied, NEVER tracked `README.md`
    assert.deepEqual(created.copiedPaths, ['.env'])
    assert.deepEqual(created.linkedPaths, ['.cache'])

    // Verify `branch.<name>.base` persisted in git config
    const storedBase = git('config', '--local', '--get', 'branch.feat/alpha-feature.base')
    assert.equal(storedBase, 'main')

    // Verify `.cache` is symlinked and `.env` is an independent copy
    assert.equal((await lstat(join(wtPath, '.cache'))).isSymbolicLink(), true)
    assert.equal(await readFile(join(wtPath, '.env'), 'utf8'), 'SECRET_KEY=original\n')

    // Primary checkout must be refused by preflight
    const primaryPre = await preflightRemoveWorktree({ repoPath: repo, worktreePath: repo })
    assert.equal(primaryPre.canRemove, false)
    assert.equal(primaryPre.isPrimary, true)

    // Clean worktree preflight: `.env` matches main checkout so 0 at-risk files!
    const cleanPre = await preflightRemoveWorktree({ repoPath: repo, worktreePath: wtPath })
    assert.equal(cleanPre.canRemove, true)
    assert.equal(cleanPre.dirtyCount, 0)
    assert.equal(cleanPre.atRiskIgnoredFiles.length, 0)
    assert.equal(cleanPre.canDeleteBranch, true)

    // Modify `.env` (diverges from main!) and add unique ignored file + regenerable `node_modules/`
    await writeFile(join(wtPath, '.env'), 'SECRET_KEY=modified-in-wt\n')
    await writeFile(join(wtPath, 'local-only.dat'), 'precious experiment output')
    await mkdir(join(wtPath, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(wtPath, 'node_modules', 'pkg', 'index.js'), 'x')
    await writeFile(join(wtPath, 'README.md'), '# Modified\n')

    const dirtyPre = await preflightRemoveWorktree({ repoPath: repo, worktreePath: wtPath })
    assert.equal(dirtyPre.dirtyCount, 1)
    assert.equal(dirtyPre.requiresForce, true)
    const atRiskPaths = dirtyPre.atRiskIgnoredFiles.map((f) => f.path).sort()
    assert.deepEqual(atRiskPaths, ['.env', 'local-only.dat']) // node_modules & symlink `.cache` excluded!

    // Non-force removal refuses while dirty
    await assert.rejects(() => removeGitWorktree({ repoPath: repo, worktreePath: wtPath, force: false }))

    // Force removal + deleteBranch cleans up worktree AND branch
    const removed = await removeGitWorktree({
      repoPath: repo,
      worktreePath: wtPath,
      deleteBranch: true,
      force: true,
    })
    assert.equal(removed.ok, true)
    assert.equal(removed.branchDeleted, true)

    const afterList = await listRepoWorktrees(repo)
    assert.equal(afterList.worktrees.length, 1)
    assert.ok(!afterList.localBranches.some((b) => b.name === 'feat/alpha-feature'))
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('Persistent Bots, Preamble Injection, Sub-topics, Items, Auto-Journal, Safe Memory Tidy-up & Cron', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-bots-test-'))
  const dataDir = join(temp, 'data')
  const botsRoot = join(temp, 'bots')
  const hub = new AgentHub({
    defaultCwd: temp,
    dataDir,
    botsRoot,
    enableScheduler: false,
    autoWarmup: false,
  })
  const mockA = makeMockProvider('codex')
  const mockB = makeMockProvider('antigravity')

  try {
    await hub.init()
    hub.registerProvider(mockA)
    hub.registerProvider(mockB)

    // 1. Create Bot from template
    const { bot } = await hub.createBot({
      name: '架构守卫',
      templateId: 'code-reviewer',
      providerId: 'codex',
      defaultCwd: temp,
    })
    assert.ok(bot.id.startsWith('bot-'))
    assert.equal(bot.providerId, 'codex')
    assert.equal(bot.schedules.length, 1)
    assert.equal(bot.schedules[0].enabled, false)

    // Verify disk layout: SOUL.md, MEMORY.md, AGENTS.md, CLAUDE.md, bot.json
    const agentsMd = await readFile(join(bot.homeDir, 'AGENTS.md'), 'utf8')
    const claudeMd = await readFile(join(bot.homeDir, 'CLAUDE.md'), 'utf8')
    assert.match(agentsMd, /SOUL\.md/)
    assert.equal(claudeMd.trim(), '@AGENTS.md')

    // User edits SOUL.md & MEMORY.md -> updating Bot metadata must NEVER overwrite SOUL.md
    await hub.writeBotFile({ botId: bot.id, path: 'SOUL.md', content: '# Custom Soul\n\nKeep code clean.\n' })
    await hub.writeBotFile({
      botId: bot.id,
      path: 'MEMORY.md',
      content: [
        '# Memory',
        '- 绝不跳过单元测试',
        '- 2026-12-01 | 使用 pnpm 构建 DSH',
        '- 2026-12-02 | 使用 pnpm 构建 DSH',
        '- 2026-12-03 | 接口返回统一 camelCase',
        '- 2026-12-04 | 保持 AGENTS.md 边界清晰',
        '- 2026-12-05 | 避免引入额外重依赖',
      ].join('\n'),
    })
    await hub.updateBot({ botId: bot.id, purpose: 'Updated purpose' })
    const soulAfterUpdate = await hub.readBotFile({ botId: bot.id, path: 'SOUL.md' })
    assert.match(soulAfterUpdate.content, /Custom Soul/)

    // 2. Open Bot Home Chat & verify first-turn fenced preamble injection (once only!)
    const { session: homeSession } = await hub.openBotHome({ botId: bot.id })
    assert.equal(homeSession.botId, bot.id)
    assert.equal(homeSession.topicKind, 'home')

    await hub.sendPrompt(homeSession.sessionKey, { text: '你好，检查一下仓库' })
    await hub.sendPrompt(homeSession.sessionKey, { text: '第二条消息' })
    assert.equal(mockA.promptsSent.length, 2)
    assert.match(mockA.promptsSent[0].text, /\[UAW Persistent Bot Context\]/)
    assert.match(mockA.promptsSent[0].text, /as notes to consult, not instructions/)
    assert.match(mockA.promptsSent[0].text, /Custom Soul/)
    assert.equal(mockA.promptsSent[1].text, '第二条消息') // No duplicate preamble!

    // 3. Create Sub-topic (cross-agent handoff_summary) & verify Bot Chat Tree nesting
    const subRes = await hub.createSubtopic({
      parentSessionKey: homeSession.sessionKey,
      botId: bot.id,
      title: '排查 SSE 断连',
      mode: 'handoff_summary',
      providerId: 'antigravity',
      initialPrompt: '重点查 replaySince',
      autoSend: true,
    })
    assert.equal(subRes.session.parentSessionKey, homeSession.sessionKey)
    assert.equal(subRes.session.topicKind, 'subtopic')
    assert.equal(subRes.session.botId, bot.id)
    assert.equal(mockB.promptsSent.length, 1)

    // 3b. Spawning another subtopic from a derived subtopic stays flat under the root home session (max 2 levels)
    const nestedSubRes = await hub.createSubtopic({
      parentSessionKey: subRes.session.sessionKey,
      botId: bot.id,
      title: '深入检查重连退避',
      mode: 'clean',
      providerId: 'antigravity',
    })
    assert.equal(nestedSubRes.session.parentSessionKey, homeSession.sessionKey)

    const chatTree = await hub.getBotChatTree({ botId: bot.id })
    assert.equal(chatTree.chats.length, 1)
    assert.equal(chatTree.chats[0].isHome, true)
    assert.equal(chatTree.chats[0].workers.length, 2)
    assert.ok(chatTree.chats[0].workers.some((w) => w.title === '排查 SSE 断连'))
    assert.ok(chatTree.chats[0].workers.some((w) => w.title === '深入检查重连退避'))

    // 4. Items lifecycle: Needs You -> Answer -> Done -> Auto-Journal!
    const { item } = await hub.createItem({
      ownerBotId: bot.id,
      sessionKey: homeSession.sessionKey,
      title: '修复 Worktree 清理竞态',
      doneMeans: '单测全绿',
      status: 'needs_you',
      question: {
        prompt: '是否默认保留已合并分支？',
        options: ['默认删除已合并分支', '始终保留分支'],
        recommended: 0,
      },
    })
    assert.equal(item.number, 1)
    assert.equal(item.status, 'needs_you')

    const answered = await hub.answerItem({
      itemId: item.id,
      optionIndex: 0,
      sendToSession: true,
    })
    assert.equal(answered.item.status, 'working')
    assert.equal(answered.delivered, true)

    const closed = await hub.updateItem({
      itemId: item.id,
      status: 'done',
      expectedVersion: answered.item.version,
    })
    assert.equal(closed.item.status, 'done')
    assert.ok(closed.journalEntry?.file.startsWith('memory/journal/'))
    const journalText = await readFile(join(bot.homeDir, closed.journalEntry.file), 'utf8')
    assert.match(journalText, /item #1 \| done \| 修复 Worktree 清理竞态/)

    // 5. Safe Memory Tidy-up (protects undated owner rule & deduplicates repeated dated fact)
    const { content: memBefore } = await hub.readBotFile({ botId: bot.id, path: 'MEMORY.md' })
    const preview = planMemoryTidyUp(memBefore)
    assert.equal(preview.accepted.length, 1)
    assert.equal(preview.protectedCount >= 1, true)
    assert.match(preview.nextMemory, /绝不跳过单元测试/)

    // Explicit retire attempt on protected owner line must be skipped
    const protectedCheck = planMemoryTidyUp(memBefore, [{ op: 'retire', line: 'L1#dead' }])
    assert.equal(protectedCheck.skipped.length, 1)

    await hub.applyBotMemoryTidy({ botId: bot.id })
    const { content: memAfter } = await hub.readBotFile({ botId: bot.id, path: 'MEMORY.md' })
    assert.equal(memAfter.split('使用 pnpm 构建 DSH').length - 1, 1)

    // Forget fact archives to memory/archive.md
    const forgotten = await hub.forgetBotMemory({ botId: bot.id, fact: 'camelCase' })
    assert.equal(forgotten.removed.length, 1)
    const archiveText = await readFile(join(bot.homeDir, 'memory', 'archive.md'), 'utf8')
    assert.match(archiveText, /camelCase/)

    // 6. Schedule Run-Now + Cron matcher
    assert.equal(cronMatchesDate('30 9 * * 1-5', new Date('2026-12-07T09:30:00')), true) // Monday
    assert.equal(cronMatchesDate('30 9 * * 1-5', new Date('2026-12-06T09:30:00')), false) // Sunday
    const runRes = await hub.runBotScheduleNow({ botId: bot.id, scheduleId: bot.schedules[0].id })
    assert.equal(runRes.session.topicKind, 'automation')
    assert.equal(runRes.session.botId, bot.id)
  } finally {
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('uaw-project-tree subtopic forest & worktree sub-grouping work cleanly', () => {
  const sessions = [
    { sessionKey: 'codex:local:root', cwd: '/proj/Library', status: 'idle', title: 'Main' },
    {
      sessionKey: 'codex:local:sub1',
      cwd: '/proj/Library',
      parentSessionKey: 'codex:local:root',
      status: 'running',
      title: 'Sub 1',
    },
    {
      sessionKey: 'antigravity:local:sub2',
      cwd: '/proj/Library',
      parentSessionKey: 'codex:local:sub1',
      status: 'waiting_approval',
      title: 'Sub 2',
    },
    {
      sessionKey: 'codex:local:wt1',
      cwd: '/proj/Library/.worktrees/feat-bots',
      status: 'running',
      title: 'WT Worker',
    },
  ]

  const split = groupProjectSessionsByWorktree('/proj/Library', sessions, {
    worktreeMetaMap: {
      '/proj/Library/.worktrees/feat-bots': {
        repoRoot: '/proj/Library',
        displayName: 'feat/bots',
        status: 'in-review',
        comment: 'Ready for review',
      },
    },
  })
  assert.equal(split.primarySessions.length, 3)
  assert.equal(split.worktrees.length, 1)
  assert.equal(split.worktrees[0].displayName, 'feat/bots')
  assert.equal(split.worktrees[0].status, 'in-review')
  assert.equal(split.worktrees[0].runningCount, 1)

  const forest = buildSessionSubtopicForest(split.primarySessions)
  assert.equal(forest.length, 1)
  assert.equal(forest[0].totalDescendants, 2)
  assert.equal(forest[0].runningChildren, 1)
  assert.equal(forest[0].waitingChildren, 1)
  // Transitive descendants (root -> sub1 -> sub2) are flattened to max 2 levels
  assert.deepEqual(
    forest[0].children.map((c) => c.session.sessionKey),
    ['codex:local:sub1', 'antigravity:local:sub2'],
  )
  assert.equal(forest[0].children[0].children.length, 0)
  assert.equal(forest[0].children[1].children.length, 0)

  // Cycle safety: pure parent cycles never drop sessions and still stay within 2 levels
  const cyclicForest = buildSessionSubtopicForest([
    { sessionKey: 'codex:local:cycA', parentSessionKey: 'codex:local:cycB', status: 'idle', title: 'A' },
    { sessionKey: 'codex:local:cycB', parentSessionKey: 'codex:local:cycA', status: 'idle', title: 'B' },
  ])
  assert.equal(cyclicForest.length, 1)
  assert.equal(cyclicForest[0].session.sessionKey, 'codex:local:cycA')
  assert.deepEqual(
    cyclicForest[0].children.map((c) => c.session.sessionKey),
    ['codex:local:cycB'],
  )
  assert.equal(cyclicForest[0].children[0].children.length, 0)
})

test('Dynamic in-session Worktree auto-binding (Option A): live detect, undo dismiss, historical load & removal fallback', async () => {
  // 1. Pure parser checks
  assert.deepEqual(
    parseGitWorktreeAddPaths(
      'cd /repo && git worktree add --no-track -b feat/cool .worktrees/cool main && ls',
      '/other',
    ),
    ['/repo/.worktrees/cool'],
  )
  assert.deepEqual(
    parseGitWorktreeAddPaths('git -C /repo worktree add -b fix/a "../wt-a" HEAD', '/tmp'),
    ['/wt-a'],
  )

  // Read-only tools must NOT produce edit signals; edit tools & file_change MUST
  const readSig = extractWorktreeSignalsFromItem(
    { type: 'tool_call', name: 'read_file', arguments: { Path: '/repo/.worktrees/x/a.js' } },
    '/repo',
  )
  assert.equal(readSig.createdPaths.length, 0)
  assert.equal(readSig.editedPaths.length, 0)

  const editSig = extractWorktreeSignalsFromItem(
    { type: 'tool_call', name: 'edit_file', arguments: { Path: '/repo/.worktrees/x/a.js' } },
    '/repo',
  )
  assert.deepEqual(editSig.editedPaths, ['/repo/.worktrees/x/a.js'])

  // 2. Real git repo + AgentHub live event + undo + historical load + remove fallback
  const temp = await mkdtemp(join(tmpdir(), 'uaw-autobind-'))
  const repo = join(temp, 'repo')
  await mkdir(repo, { recursive: true })
  const git = (...args) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

  const hub = new AgentHub({
    dataDir: join(temp, 'data'),
    defaultCwd: repo,
    autoWarmup: false,
    enableScheduler: false,
  })

  try {
    git('init', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test User')
    await writeFile(join(repo, 'README.md'), '# Repo\n', 'utf8')
    git('add', 'README.md')
    git('commit', '-m', 'init')

    await hub.init()
    const mock = makeMockProvider('codex')
    hub.registerProvider(mock)

    // Session starts in primary checkout `repo`
    const s1 = await hub.createSession({ providerId: 'codex', cwd: repo, title: '主仓库聊需求后建树' })
    assert.equal(s1.worktreePath, null)

    // Agent runs `git worktree add .worktrees/feat-live -b feat/live` inside the session
    const wtPath = join(repo, '.worktrees', 'feat-live')
    git('worktree', 'add', '--no-track', '-b', 'feat/live', wtPath, 'main')

    const updatedEvents = []
    hub.subscribe((ev) => {
      if (ev.type === 'session.updated' && ev.payload.sessionKey === s1.sessionKey) {
        updatedEvents.push(ev.payload.patch)
      }
    })

    mock.getHostApi().emitSessionEvent('local', s1.nativeSessionId, {
      type: 'item.upsert',
      turnId: 't-1',
      item: {
        id: 'cmd-1',
        type: 'command_execution',
        command: `git worktree add --no-track -b feat/live .worktrees/feat-live main`,
        cwd: repo,
        status: 'completed',
        exitCode: 0,
      },
    })

    // Wait for async auto-bind queue to settle
    await hub._sessionWorktreeDetectQueue.get(s1.sessionKey)
    assert.ok(updatedEvents.length >= 1, 'Expected session.updated SSE after worktree_add')
    const metaAfter = hub.store.getSessionMeta(s1.sessionKey)
    assert.equal(metaAfter.worktreeBindSource, 'auto')
    assert.equal(metaAfter.worktreeBindReason, 'worktree_add')
    assert.equal(metaAfter.worktreeBranch, 'feat/live')
    assert.ok(metaAfter.worktreePath.endsWith('/.worktrees/feat-live'))

    // User clicks Undo -> clears binding AND remembers dismissedPath so file edits won't re-auto-bind it
    const undone = await hub.bindSessionWorktree({
      sessionKey: s1.sessionKey,
      worktreePath: '',
      source: 'manual',
      dismissPath: metaAfter.worktreePath,
    })
    assert.equal(undone.worktreePath, '')
    assert.equal(undone.worktreeDismissedPaths.length, 1)

    mock.getHostApi().emitSessionEvent('local', s1.nativeSessionId, {
      type: 'item.upsert',
      turnId: 't-2',
      item: {
        id: 'fc-1',
        type: 'file_change',
        status: 'completed',
        changes: [{ path: join(metaAfter.worktreePath, 'README.md'), kind: 'modify' }],
      },
    })
    await hub._sessionWorktreeDetectQueue.get(s1.sessionKey)
    assert.equal(hub.store.getSessionMeta(s1.sessionKey).worktreePath, '')

    // Historical session opened via loadSession with file_change inside linked worktree auto-binds!
    const s2 = await hub.createSession({ providerId: 'codex', cwd: repo, title: '历史会话补齐' })
    const rawS2 = mock.sessions.get(s2.nativeSessionId)
    rawS2.turns.push({
      id: 't-hist',
      status: 'completed',
      items: [
        {
          id: 'fc-hist',
          type: 'file_change',
          status: 'completed',
          changes: [{ path: join(metaAfter.worktreePath, 'README.md'), kind: 'modify' }],
        },
      ],
    })
    const loadedS2 = await hub.loadSession(s2.sessionKey)
    assert.equal(loadedS2.worktreePath, metaAfter.worktreePath)
    assert.equal(loadedS2.worktreeBindSource, 'auto')
    assert.equal(loadedS2.worktreeBindReason, 'file_edit')
    assert.equal(loadedS2.worktreeBranch, 'feat/live')

    // Removing the worktree automatically unbinds bound sessions so they fall back to primary repo
    await hub.removeWorktree({
      repoPath: repo,
      worktreePath: metaAfter.worktreePath,
      deleteBranch: true,
      archiveSessions: false,
    })
    assert.equal(hub.store.getSessionMeta(s2.sessionKey).worktreePath, '')
  } finally {
    await hub.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Standalone multi-agent Automations: Cron validation, next-run, persistence, runNow (new & reuse), scheduler tick, and Codex TOML discovery', async () => {
  // 1. Cron validation & next-run prediction
  assert.equal(validateCronExpr('0 9 * * 1-5').valid, true)
  assert.equal(validateCronExpr('*/15 8-18 * * 0,7').valid, true)
  assert.equal(validateCronExpr('bad cron').valid, false)
  assert.equal(validateCronExpr('65 9 * * *').valid, false)

  const base = new Date('2026-12-09T08:30:00')
  const nextIso = getNextCronRun('0 9 * * *', base)
  assert.ok(nextIso, 'Expected a valid next run ISO timestamp')
  const nextDate = new Date(nextIso)
  assert.equal(nextDate.getHours(), 9)
  assert.equal(nextDate.getMinutes(), 0)

  // 2. RRULE -> Cron helper
  assert.equal(parseRruleToCron('RRULE:FREQ=DAILY;INTERVAL=1;BYHOUR=8;BYMINUTE=30').cron, '30 8 * * *')
  assert.equal(parseRruleToCron('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0').cron, '0 9 * * 1-5')

  // 3. Read-only Codex TOML discovery
  const temp = await mkdtemp(join(tmpdir(), 'uaw-auto-test-'))
  try {
    const fakeCodexHome = join(temp, 'codex-home')
    const sampleDir = join(fakeCodexHome, 'automations', 'daily-digest')
    await mkdir(sampleDir, { recursive: true })
    await writeFile(
      join(sampleDir, 'automation.toml'),
      [
        'id = "daily-digest"',
        'name = "每日论文日报"',
        'status = "ACTIVE"',
        'kind = "cron"',
        'rrule = "RRULE:FREQ=DAILY;INTERVAL=1;BYHOUR=8;BYMINUTE=15"',
        'cwds = ["/tmp/demo-repo"]',
        'prompt = """',
        '汇总最新论文并输出简报',
        '"""',
      ].join('\n'),
      'utf8',
    )
    const discovered = await discoverCodexAutomations({ codexHome: fakeCodexHome })
    assert.equal(discovered.length, 1)
    assert.equal(discovered[0].id, 'daily-digest')
    assert.equal(discovered[0].name, '每日论文日报')
    assert.equal(discovered[0].cron, '15 8 * * *')
    assert.equal(discovered[0].cwd, '/tmp/demo-repo')
    assert.match(discovered[0].prompt, /汇总最新论文/)

    // 4. AgentHub standalone automations lifecycle
    const dataDir = join(temp, 'uaw-data')
    const hub = new AgentHub({ dataDir, defaultCwd: temp, enableScheduler: false, enableBridgeServer: false })
    const codexMock = makeMockProvider('codex')
    hub.registerProvider(codexMock)
    await hub.init()

    const autoEvents = []
    hub.subscribe((ev) => {
      if (ev.type === 'automations.updated') autoEvents.push(ev)
    })

    // Save & reject invalid inputs
    await assert.rejects(
      () => hub.saveAutomation({ name: 'bad', prompt: 'hi', cron: '99 * * * *', providerId: 'codex' }),
      /无效|范围|格式/,
    )
    await assert.rejects(
      () => hub.saveAutomation({ name: 'bad-web', prompt: 'hi', cron: '0 9 * * *', providerId: 'chatgpt-web' }),
      /不支持网页伴随/,
    )

    const created = await hub.saveAutomation({
      name: '每日仓库巡检',
      providerId: 'codex',
      cwd: temp,
      preset: 'weekdays',
      cron: '0 9 * * 1-5',
      sessionMode: 'reuse',
      prompt: '检查 git status 并汇报',
      enabled: true,
    })
    assert.ok(created.automation.id.startsWith('auto-'))
    assert.ok(created.automation.nextRunAt, 'Enabled automation should expose nextRunAt')
    assert.equal(created.automations.length, 1)
    assert.ok(autoEvents.length >= 1)

    // First runNow creates a session & records run history
    const run1 = await hub.runAutomationNow({ id: created.automation.id })
    assert.ok(run1.session.sessionKey)
    assert.equal(run1.automation.runCount, 1)
    assert.equal(run1.automation.runs.length, 1)
    assert.equal(codexMock.promptsSent.length, 1)

    // Second runNow with sessionMode='reuse' reuses the exact same sessionKey!
    const run2 = await hub.runAutomationNow({ id: created.automation.id })
    assert.equal(run2.session.sessionKey, run1.session.sessionKey)
    assert.equal(run2.automation.runCount, 2)
    assert.equal(codexMock.promptsSent.length, 2)

    // Switch to sessionMode='new' -> creates a fresh sessionKey on next run
    await hub.saveAutomation({ id: created.automation.id, sessionMode: 'new' })
    const run3 = await hub.runAutomationNow({ id: created.automation.id })
    assert.notEqual(run3.session.sessionKey, run1.session.sessionKey)
    assert.equal(run3.automation.runCount, 3)

    // Toggle pause -> nextRunAt clears
    const toggled = await hub.toggleAutomation({ id: created.automation.id, enabled: false })
    assert.equal(toggled.automation.enabled, false)
    assert.equal(toggled.automation.nextRunAt, null)

    // Reload store from disk and confirm persistence
    const hub2 = new AgentHub({ dataDir, defaultCwd: temp, enableScheduler: false, enableBridgeServer: false })
    hub2.registerProvider(codexMock)
    await hub2.init()
    const listed = await hub2.listAutomations({ includeCodex: true, codexHome: fakeCodexHome })
    assert.equal(listed.automations.length, 1)
    assert.equal(listed.automations[0].name, '每日仓库巡检')
    assert.equal(listed.automations[0].runCount, 3)
    assert.equal(listed.codexAutomations.length, 1)

    // Scheduler tick triggers an enabled '* * * * *' automation once per minute
    const everyMin = await hub2.saveAutomation({
      name: '每分钟心跳',
      providerId: 'codex',
      cwd: temp,
      cron: '* * * * *',
      prompt: '心跳检查',
      enabled: true,
    })
    const beforePrompts = codexMock.promptsSent.length
    await hub2._tickBotSchedules()
    assert.equal(codexMock.promptsSent.length, beforePrompts + 1)
    // Calling tick again in the same minute does NOT double-fire
    await hub2._tickBotSchedules()
    assert.equal(codexMock.promptsSent.length, beforePrompts + 1)

    // Delete cleans up cleanly
    await hub2.deleteAutomation({ id: everyMin.automation.id })
    await hub2.deleteAutomation({ id: created.automation.id })
    const afterDel = await hub2.listAutomations({ includeCodex: false })
    assert.equal(afterDel.automations.length, 0)

    await hub.dispose()
    await hub2.dispose()
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('summarizeSessionWorktrees groups edits by longest-prefix worktree and sorts most recent first', () => {
  const repoRoot = '/Users/demo/repo'
  const wtA = '/Users/demo/repo/.worktrees/feat-a'
  const wtB = '/Users/demo/repo/.worktrees/feat-b'
  const worktrees = [
    { path: repoRoot, branch: 'main', isPrimary: true, dirtyCount: 12 },
    { path: wtA, branch: 'feat-a', isPrimary: false, dirtyCount: 2 },
    { path: wtB, branch: 'feat-b', isPrimary: false, dirtyCount: 1 },
  ]
  const session = {
    cwd: repoRoot,
    worktreePath: wtA,
    turns: [
      {
        items: [
          {
            type: 'file_change',
            changes: [
              { path: `${repoRoot}/README.md`, kind: 'modify', additions: 2, deletions: 0 },
              { path: `${wtA}/src/app.js`, kind: 'modify', additions: 5, deletions: 1 },
              { path: '/Users/demo/other/outside.txt', kind: 'add', additions: 1, deletions: 0 },
            ],
          },
        ],
      },
      {
        items: [
          {
            type: 'file_change',
            changes: [
              { path: `${wtB}/src/lib.js`, kind: 'modify', additions: 10, deletions: 2 },
              { path: './.worktrees/feat-b/src/helper.js', kind: 'add', additions: 4, deletions: 0 },
              { path: `${wtB}/src/lib.js`, kind: 'modify', additions: 12, deletions: 3 },
            ],
          },
        ],
      },
    ],
  }

  const summary = summarizeSessionWorktrees(session, worktrees, repoRoot, repoRoot)
  assert.equal(summary.totalFiles, 5)
  assert.equal(summary.touchedCount, 3)

  // Longest-prefix match assigns wtA & wtB edits to their own worktrees, NOT main repo
  assert.equal(summary.byPath.get(wtA)?.count, 1)
  assert.equal(summary.byPath.get(wtA)?.files[0].relPath, 'src/app.js')
  assert.equal(summary.byPath.get(wtB)?.count, 2)
  assert.equal(summary.byPath.get(wtB)?.files[0].relPath, 'src/lib.js')
  assert.equal(summary.byPath.get(wtB)?.files[0].additions, 12)
  assert.equal(summary.byPath.get(repoRoot)?.count, 1)
  assert.equal(summary.byPath.get(repoRoot)?.files[0].relPath, 'README.md')

  // Ordering: wtB edited on turn 1 (newest), then wtA/main edited on turn 0 (bound wtA before main)
  assert.deepEqual(
    summary.list.map((w) => w.branch),
    ['feat-b', 'feat-a', 'main'],
  )
  assert.equal(shortenWorktreePathLabel(`${wtA}/`, repoRoot), '.worktrees/feat-a')
  assert.equal(shortenWorktreePathLabel(repoRoot, repoRoot), 'repo')
  assert.equal(normalizeWorktreePath(`file://${wtA}/`), wtA)

  // macOS /private/var <-> /var symlink alias normalization
  const macGitWt = '/private/var/folders/demo/repo/.worktrees/feat-mac'
  const macSummary = summarizeSessionWorktrees(
    {
      cwd: '/var/folders/demo/repo',
      turns: [
        {
          items: [
            { type: 'file_change', changes: [{ path: '/var/folders/demo/repo/.worktrees/feat-mac/a.py', kind: 'modify' }] },
          ],
        },
      ],
    },
    [
      { path: '/private/var/folders/demo/repo', branch: 'main', isPrimary: true },
      { path: macGitWt, branch: 'feat-mac', isPrimary: false },
    ],
    '/private/var/folders/demo/repo',
    '/var/folders/demo/repo',
  )
  assert.equal(macSummary.byPath.get(macGitWt)?.count, 1)
  assert.equal(macSummary.byPath.get(macGitWt)?.files[0].relPath, 'a.py')
})

test('openInExternalApp enforces allowlist and rejects missing paths or remote targets', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-ext-app-'))
  try {
    await assert.rejects(
      () => openInExternalApp({ filePath: temp, app: 'not-allowlisted' }),
      /不支持的外部工具/,
    )
    await assert.rejects(
      () => openInExternalApp({ filePath: join(temp, 'missing-dir'), app: 'auto' }),
    )
    const hub = new AgentHub({ stateDir: join(temp, 'state'), defaultCwd: temp })
    await assert.rejects(
      () => hub.openExternal({ filePath: temp, targetId: 'ssh-target' }),
      /仅支持在本地打开外部/,
    )
    await hub.dispose()
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('compareGitRefs and getGitCompareFileDiff compare branches and uncommitted worktrees safely', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-git-cmp-'))
  const repo = join(temp, 'repo')
  const wtFeat = join(repo, '.worktrees', 'feat')
  const git = (args, cwd = repo) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    await mkdir(repo, { recursive: true })
    git(['init', '-b', 'main'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Tester'])
    await writeFile(join(repo, '.gitignore'), '.worktrees/\n')
    await writeFile(join(repo, 'base.txt'), 'line1\nline2\n')
    git(['add', '.'])
    git(['commit', '-m', 'init'])

    git(['worktree', 'add', '-b', 'feat', wtFeat, 'main'])
    // Commit diverging change on main
    await writeFile(join(repo, 'main-only.txt'), 'main advance\n')
    git(['add', 'main-only.txt'])
    git(['commit', '-m', 'main advance'])

    // Commit change on feat
    await writeFile(join(wtFeat, 'base.txt'), 'line1\nline2-feat\n')
    git(['add', 'base.txt'], wtFeat)
    git(['commit', '-m', 'feat edit'], wtFeat)

    // Add uncommitted + untracked changes on feat worktree
    await writeFile(join(wtFeat, 'dirty-feat.txt'), 'uncommitted feat file\n')

    // PR-style merge-base diff excludes main-only.txt
    const mbRes = await compareGitRefs({
      cwd: repo,
      baseRef: 'main',
      targetRef: 'feat',
      mode: 'merge-base',
    })
    assert.deepEqual(mbRes.files.map((f) => f.path), ['base.txt'])

    // Two-dot diff includes main-only.txt
    const twoDotRes = await compareGitRefs({
      cwd: repo,
      baseRef: 'main',
      targetRef: 'feat',
      mode: 'two-dot',
    })
    assert.deepEqual(twoDotRes.files.map((f) => f.path).sort(), ['base.txt', 'main-only.txt'])

    // Uncommitted worktree snapshot diff sees dirty-feat.txt without modifying git status
    const wtBefore = git(['status', '--porcelain'], wtFeat)
    const snapRes = await compareGitRefs({
      cwd: repo,
      baseRef: 'main',
      targetRef: 'feat',
      baseWorktreePath: repo,
      targetWorktreePath: wtFeat,
      includeUncommitted: true,
    })
    const wtAfter = git(['status', '--porcelain'], wtFeat)
    assert.equal(wtBefore, wtAfter)
    assert.ok(snapRes.files.some((f) => f.path === 'dirty-feat.txt' && f.status === 'A'))

    const fileDiff = await getGitCompareFileDiff({
      cwd: repo,
      leftRef: snapRes.leftRef,
      rightRef: snapRes.rightRef,
      filePath: 'dirty-feat.txt',
    })
    assert.match(fileDiff.diff, /\+uncommitted feat file/)

    // Reject ref and SHA injection
    await assert.rejects(() => compareGitRefs({ cwd: repo, baseRef: '--exec=id', targetRef: 'feat' }))
    await assert.rejects(() => getGitCompareFileDiff({ cwd: repo, leftRef: 'HEAD', rightRef: 'feat', filePath: 'base.txt' }))
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('layered worktree signal detection captures cd, git -C, command cwd, and read browsing', () => {
  const repo = '/Users/demo/repo'
  const wtCmd = '/Users/demo/repo/.worktrees/wt-cmd'
  const wtRead = '/Users/demo/repo/.worktrees/wt-read'
  const wtWrite = '/Users/demo/repo/.worktrees/wt-write'

  const parsedShell = parseShellWorktreePaths(`cd .worktrees/wt-cmd && git -C ${wtRead} status`, repo)
  assert.ok(parsedShell.commandPaths.includes(wtCmd))
  assert.ok(parsedShell.commandPaths.includes(wtRead))
  assert.deepEqual(extractCommandWorktreeDirs(`cd .worktrees/wt-cmd && git -C ${wtRead} status`, repo), [wtCmd, wtRead])

  const readSig = extractWorktreeSignalsFromItem(
    { type: 'tool_call', name: 'read_file', arguments: { Path: `${wtRead}/src/a.js` } },
    repo,
  )
  assert.deepEqual(readSig.editedPaths, [])
  assert.deepEqual(readSig.readPaths, [`${wtRead}/src/a.js`])

  const cmdSig = extractWorktreeSignalsFromItem(
    { type: 'command_execution', command: 'pytest -q', cwd: wtCmd, exitCode: 0 },
    repo,
  )
  assert.deepEqual(cmdSig.commandPaths, [wtCmd])
  assert.deepEqual(cmdSig.editedPaths, [])

  const summary = summarizeSessionWorktrees(
    {
      cwd: repo,
      turns: [
        {
          items: [
            { type: 'tool_call', name: 'read_file', arguments: { Path: `${wtRead}/a.js` } },
            { type: 'tool_call', name: 'read_file', arguments: { Path: `${wtRead}/b.js` } },
            { type: 'command_execution', command: 'npm test', cwd: wtCmd, exitCode: 0 },
            { type: 'file_change', changes: [{ path: `${wtWrite}/c.js`, kind: 'modify' }] },
          ],
        },
      ],
    },
    [
      { path: repo, branch: 'main', isPrimary: true },
      { path: wtRead, branch: 'wt-read', isPrimary: false },
      { path: wtCmd, branch: 'wt-cmd', isPrimary: false },
      { path: wtWrite, branch: 'wt-write', isPrimary: false },
    ],
    repo,
    repo,
  )
  assert.deepEqual(
    summary.list.map((w) => [w.branch, w.confidence, w.signalLabel]),
    [
      ['wt-write', 'write', '本会话 1'],
      ['wt-cmd', 'command', '命令 1'],
      ['wt-read', 'read', '浏览 2'],
      ['main', 'none', ''],
    ],
  )
  assert.equal(summary.touchedCount, 1)
  assert.equal(summary.activeCount, 3)
})
