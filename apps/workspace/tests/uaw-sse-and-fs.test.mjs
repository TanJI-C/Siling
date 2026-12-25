import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  execWorkspaceCommand,
  getGitCommitDetail,
  getGitFileDiff,
  gitCheckoutBranch,
  gitCommitStaged,
  gitDiscardFiles,
  gitStageFiles,
  gitUnstageFiles,
  grepWorkspaceFiles,
  inspectGitWorkspace,
  listWorkspaceDirs,
  listWorkspaceEntries,
  parseSshConfigText,
  readFilePreview,
  readUploadedAsset,
  saveUploadedAttachment,
  searchWorkspaceFiles,
} from '../agent-hub/workspace-fs.mjs'
import {
  buildChangedFilesTree,
  buildSplitDiffRows,
  compileSearchMatcher,
  computeInspectorResizeOutcome,
  extractSessionArtifacts,
  extractSessionCommands,
  extractSessionPlan,
  findLineMatchRanges,
  formatReviewCommentPrompt,
  formatTerminalQuotePrompt,
  groupGrepMatchesByFile,
  matchesFileGlobFilter,
  parseQuickOpenQuery,
  renderHighlightedMatchLine,
} from '../workspace/agents/uaw-inspector-helpers.mjs'
import { shellQuote } from '../agent-hub/jsonrpc.mjs'
import { parseFileLocation } from '../workspace/agents/uaw-api.mjs'

const worktreeRoot = fileURLToPath(new URL('../../..', import.meta.url))

test('parseFileLocation recognizes absolute, relative, file:// URLs, and line ranges while ignoring domains/versions', () => {
  assert.deepEqual(parseFileLocation('code/dsh-workspace/agent-hub/hub.mjs:42'), {
    filePath: 'code/dsh-workspace/agent-hub/hub.mjs',
    line: 42,
    endLine: null,
  })
  assert.deepEqual(parseFileLocation('file:///Users/demo/a.py#L10-L24'), {
    filePath: '/Users/demo/a.py',
    line: 10,
    endLine: 24,
  })
  assert.equal(parseFileLocation('https://example.com/a.js'), null)
  assert.equal(parseFileLocation('1.5.25'), null)
  assert.equal(parseFileLocation('example.com'), null)
})

test('shellQuote safely escapes special characters for SSH transport', () => {
  assert.equal(shellQuote('codex'), 'codex')
  assert.equal(shellQuote("/tmp/it's a dir"), "'/tmp/it'\\''s a dir'")
})

test('inspectGitWorkspace discovers real branch and worktrees in current checkout', async () => {
  const info = await inspectGitWorkspace(worktreeRoot)
  assert.equal(info.isGitRepo, true)
  assert.ok(info.branch.length > 0)
  assert.ok(info.worktrees.length >= 1)
  assert.ok(Array.isArray(info.commits) && info.commits.length >= 1)
  assert.ok(Array.isArray(info.branches) && info.branches.length >= 1)
  assert.equal(typeof info.ahead, 'number')
  assert.equal(typeof info.behind, 'number')
})

test('listWorkspaceDirs lists sorted non-hidden subdirectories and detects git repos', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-list-dirs-'))
  try {
    await mkdir(join(temp, 'zeta-repo', '.git'), { recursive: true })
    await mkdir(join(temp, 'alpha-dir'), { recursive: true })
    await mkdir(join(temp, 'Beta-Dir'), { recursive: true })
    await mkdir(join(temp, '.hidden-dir'), { recursive: true })
    await mkdir(join(temp, 'node_modules'), { recursive: true })
    await writeFile(join(temp, 'plain.txt'), 'not a dir')

    const res = await listWorkspaceDirs(temp)
    assert.equal(res.currentPath, resolve(temp))
    assert.equal(res.parentPath, dirname(resolve(temp)))
    assert.deepEqual(
      res.dirs.map((d) => d.name),
      ['alpha-dir', 'Beta-Dir', 'zeta-repo'],
    )
    assert.equal(res.dirs.find((d) => d.name === 'zeta-repo')?.isGitRepo, true)
    assert.equal(res.dirs.find((d) => d.name === 'alpha-dir')?.isGitRepo, false)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('inspectGitWorkspace, getGitFileDiff, and getGitCommitDetail return rich graph, changes, and diffs', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'uaw-git-rich-'))
  const git = (args) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'UAW Tester',
        GIT_AUTHOR_EMAIL: 'tester@example.com',
        GIT_COMMITTER_NAME: 'UAW Tester',
        GIT_COMMITTER_EMAIL: 'tester@example.com',
      },
    }).trim()

  try {
    git(['init', '-b', 'main'])
    await writeFile(join(repo, 'a.txt'), 'line 1\nline 2\n')
    git(['add', 'a.txt'])
    git(['commit', '-m', 'feat: init | pipe safe', '-m', 'Detailed commit body line'])
    const firstHash = git(['rev-parse', 'HEAD'])

    // Branch + merge commit so commit graph has 2 parents and multiple branches
    git(['checkout', '-b', 'feature/graph'])
    await writeFile(join(repo, 'b.txt'), 'branch line\n')
    git(['add', 'b.txt'])
    git(['commit', '-m', 'feat: add b.txt on feature'])

    git(['checkout', 'main'])
    await writeFile(join(repo, 'c.txt'), 'main line\n')
    git(['add', 'c.txt'])
    git(['commit', '-m', 'chore: add c.txt on main'])
    git(['merge', '--no-ff', 'feature/graph', '-m', 'Merge feature | graph'])
    const mergeHash = git(['rev-parse', 'HEAD'])

    // Create staged change, unstaged change, and untracked file
    await writeFile(join(repo, 'a.txt'), 'line 1\nline 2\nstaged line 3\n')
    git(['add', 'a.txt'])
    await writeFile(join(repo, 'b.txt'), 'branch line\nunstaged edit\n')
    await writeFile(join(repo, 'untracked.txt'), 'brand new line 1\nbrand new line 2\n')

    const info = await inspectGitWorkspace(repo, null, { commitLimit: 20 })
    assert.equal(info.isGitRepo, true)
    assert.equal(info.branch, 'main')
    assert.equal(info.ahead, 0)
    assert.equal(info.behind, 0)

    const stagedA = info.stagedFiles.find((f) => f.path === 'a.txt')
    assert.ok(stagedA, 'Expected a.txt in stagedFiles')
    assert.equal(stagedA.additions, 1)
    assert.equal(stagedA.deletions, 0)

    const unstagedB = info.unstagedFiles.find((f) => f.path === 'b.txt')
    assert.ok(unstagedB, 'Expected b.txt in unstagedFiles')
    assert.equal(unstagedB.additions, 1)

    const untracked = info.untrackedFiles.find((f) => f.path === 'untracked.txt')
    assert.deepEqual(untracked, { path: 'untracked.txt', status: 'untracked' })

    assert.equal(info.commits.length, 4)
    const mergeCommit = info.commits.find((c) => c.hash === mergeHash)
    assert.ok(mergeCommit)
    assert.equal(mergeCommit.parents.length, 2)
    assert.equal(mergeCommit.subject, 'Merge feature | graph')
    assert.ok(mergeCommit.refs.some((r) => r.includes('main')))

    const initCommit = info.commits.find((c) => c.hash === firstHash)
    assert.equal(initCommit?.subject, 'feat: init | pipe safe')
    assert.equal(initCommit?.author, 'UAW Tester')

    assert.ok(info.branches.some((b) => b.name === 'main' && b.current === true))
    assert.ok(info.branches.some((b) => b.name === 'feature/graph' && b.current === false))
    assert.ok(info.worktrees.some((w) => w.isCurrent === true && w.head.length >= 7))

    // git.fileDiff: staged, unstaged, and untracked synthetic `+` diff
    const stagedDiff = await getGitFileDiff({ cwd: repo, filePath: 'a.txt', staged: true })
    assert.equal(stagedDiff.staged, true)
    assert.equal(stagedDiff.additions, 1)
    assert.match(stagedDiff.diff, /\+staged line 3/)

    const unstagedDiff = await getGitFileDiff({ cwd: repo, filePath: 'b.txt', staged: false })
    assert.equal(unstagedDiff.staged, false)
    assert.equal(unstagedDiff.additions, 1)
    assert.match(unstagedDiff.diff, /\+unstaged edit/)

    const untrackedDiff = await getGitFileDiff({ cwd: repo, filePath: 'untracked.txt', staged: false })
    assert.equal(untrackedDiff.staged, false)
    assert.equal(untrackedDiff.additions, 2)
    assert.equal(untrackedDiff.deletions, 0)
    assert.match(untrackedDiff.diff, /\+\+\+ b\/untracked\.txt/)
    assert.match(untrackedDiff.diff, /\+brand new line 1/)

    // git.commitDetail: valid hash and invalid hash validation
    const detail = await getGitCommitDetail({ cwd: repo, hash: firstHash })
    assert.equal(detail.hash, firstHash)
    assert.equal(detail.subject, 'feat: init | pipe safe')
    assert.equal(detail.body, 'Detailed commit body line')
    assert.equal(detail.truncated, false)
    assert.equal(detail.files.length, 1)
    assert.equal(detail.files[0].path, 'a.txt')
    assert.equal(detail.files[0].status, 'A')
    assert.equal(detail.files[0].additions, 2)
    assert.match(detail.diff, /\+line 1/)

    await assert.rejects(() => getGitCommitDetail({ cwd: repo, hash: 'invalid;hash' }))
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

import {
  AGENT_WORKSPACE_ID,
  buildSessionSubtopicForest,
  canonicalProjectPath,
  collectDiscoveredWorkspaces,
  deriveProjectGroups,
  featureGroupKey,
  hasActiveSubtopicDescendant,
  isSessionInExplicitWorkspaces,
  matchAllowedWorkspace,
  remoteWorkspaceKey,
  requiredWatermark,
  resolveAllowedWorkspacePaths,
  resolveSessionFeature,
  UNGROUPED_KEY,
  watermarkRows,
  workspaceSectionKey,
} from '../workspace/agents/uaw-project-tree.mjs'
import {
  findLastAssistantItemId,
  segmentTurnItems,
  shouldShowAssistantActions,
  summarizeProcessRun,
} from '../workspace/agents/uaw-timeline-groups.mjs'

test('uaw-timeline-groups folds consecutive tool calls per verbosity mode', () => {
  const items = [
    { id: 'u1', type: 'user_message', text: 'Run checks' },
    { id: 'r1', type: 'reasoning', text: 'Plan' },
    { id: 'c1', type: 'command_execution', command: 'npm test', status: 'completed' },
    { id: 't1', type: 'tool_call', name: 'read_file', status: 'completed' },
    { id: 'a1', type: 'assistant_message', text: 'All done.' },
  ]
  const std = segmentTurnItems(items, { detailMode: 'standard', isTurnRunning: false, isLatestTurn: true })
  assert.equal(std.length, 3)
  assert.equal(std[1].kind, 'process_group')
  assert.equal(std[1].items.length, 3)
  assert.equal(std[1].summary.title, '已执行 3 个步骤')
  assert.match(std[1].summary.detail, /1 次命令/)

  const verb = segmentTurnItems(items, { detailMode: 'verbose', isTurnRunning: false, isLatestTurn: true })
  assert.equal(verb.length, 5)
  assert.ok(verb.every((s) => s.kind === 'item'))

  const detLatest = segmentTurnItems(items, { detailMode: 'detailed', isTurnRunning: false, isLatestTurn: true })
  assert.equal(detLatest.length, 5)
  const detOld = segmentTurnItems(items, { detailMode: 'detailed', isTurnRunning: false, isLatestTurn: false })
  assert.equal(detOld.length, 3)
  assert.equal(detOld[1].kind, 'process_group')

  const singleTool = [
    { id: 'u1', type: 'user_message', text: 'Hi' },
    { id: 't1', type: 'tool_call', name: 'read', status: 'completed' },
    { id: 'a1', type: 'assistant_message', text: 'Done' },
  ]
  assert.equal(segmentTurnItems(singleTool, { detailMode: 'standard' }).length, 3)
  assert.equal(segmentTurnItems(singleTool, { detailMode: 'standard' })[1].kind, 'item')
  assert.equal(segmentTurnItems(singleTool, { detailMode: 'compact' })[1].kind, 'process_group')
  assert.equal(summarizeProcessRun(items.slice(1, 4)).total, 3)
})

test('uaw-timeline-groups shows assistant copy/actions only on final message after turn finishes', () => {
  const multiSegmentItems = [
    { id: 'u1', type: 'user_message', text: 'Create PR' },
    { id: 't1', type: 'tool_call', name: 'git_status', status: 'completed' },
    { id: 'a1', type: 'assistant_message', text: '已完成工作区核查，接下来创建新分支。', streaming: false },
    { id: 't2', type: 'tool_call', name: 'git_commit', status: 'completed' },
    { id: 'a2', type: 'assistant_message', text: '已完成提交，接下来推送并创建 PR。', streaming: false },
    { id: 't3', type: 'tool_call', name: 'gh_pr', status: 'completed' },
    { id: 'a3', type: 'assistant_message', text: 'PR 已创建并推送完成。', streaming: false },
  ]

  const lastId = findLastAssistantItemId(multiSegmentItems)
  assert.equal(lastId, 'a3')

  // Completed multi-segment turn: ONLY final assistant message gets actions
  const completedVisibility = multiSegmentItems
    .filter((it) => it.type === 'assistant_message')
    .map((it) => ({
      id: it.id,
      show: shouldShowAssistantActions({
        item: it,
        isLastAssistantInTurn: it.id === lastId,
        isTurnRunning: false,
        canBranch: it.id === lastId,
        hasFooterMeta: it.id === lastId,
      }),
    }))
  assert.deepEqual(completedVisibility, [
    { id: 'a1', show: false },
    { id: 'a2', show: false },
    { id: 'a3', show: true },
  ])

  // Running turn: even the currently-latest non-streaming assistant segment hides actions
  assert.equal(
    shouldShowAssistantActions({
      item: multiSegmentItems[2],
      isLastAssistantInTurn: true,
      isTurnRunning: true,
      canBranch: true,
      hasFooterMeta: false,
    }),
    false,
  )

  // Streaming final item also hides actions
  assert.equal(
    shouldShowAssistantActions({
      item: { id: 'a3', type: 'assistant_message', text: '部分内容', streaming: true },
      isLastAssistantInTurn: true,
      isTurnRunning: false,
    }),
    false,
  )

  // Trailing empty assistant_message falls back to the last non-empty assistant_message
  const withTrailingEmpty = [
    ...multiSegmentItems,
    { id: 'a4', type: 'assistant_message', text: '   ', streaming: false },
  ]
  assert.equal(findLastAssistantItemId(withTrailingEmpty), 'a3')

  // All-empty assistant_messages fall back to the last assistant_message id (for branch/footerMeta)
  const onlyEmpty = [
    { id: 'u1', type: 'user_message', text: 'Run' },
    { id: 'a1', type: 'assistant_message', text: '', streaming: false },
  ]
  assert.equal(findLastAssistantItemId(onlyEmpty), 'a1')
  assert.equal(
    shouldShowAssistantActions({
      item: onlyEmpty[1],
      isLastAssistantInTurn: true,
      isTurnRunning: false,
      canBranch: true,
    }),
    true,
  )
  assert.equal(
    shouldShowAssistantActions({
      item: onlyEmpty[1],
      isLastAssistantInTurn: true,
      isTurnRunning: false,
      canBranch: false,
      hasFooterMeta: false,
    }),
    false,
  )
})

test('uaw-project-tree folds git worktrees, nests subdirectories, ungroups homeDir, and computes DSH watermarks', () => {
  const home = '/Users/dev'
  assert.equal(canonicalProjectPath('/Users/dev/proj/Library/.worktrees/feat-x', home), '/Users/dev/proj/Library')
  assert.equal(canonicalProjectPath('/Users/dev', home), '')
  assert.equal(canonicalProjectPath('', home), '')

  const sessions = [
    { sessionKey: 'antigravity:local:a1', providerId: 'antigravity', targetId: 'local', cwd: '/Users/dev/proj/Library', title: 'AGY Library', updatedAt: '2026-12-06T12:00:00Z' },
    { sessionKey: 'codex:local:c1', providerId: 'codex', targetId: 'local', cwd: '/Users/dev/proj/Library/.worktrees/uaw', title: 'CDX Worktree', updatedAt: '2026-12-06T11:00:00Z' },
    { sessionKey: 'codex:local:c2', providerId: 'codex', targetId: 'local', cwd: '/Users/dev/proj/Library/notes', title: 'CDX Subdir', updatedAt: '2026-12-06T10:00:00Z' },
    { sessionKey: 'antigravity:local:a2', providerId: 'antigravity', targetId: 'local', cwd: '/Users/dev', title: 'General Home Chat', updatedAt: '2026-12-06T09:00:00Z' },
    { sessionKey: 'codex:local:d1', providerId: 'codex', targetId: 'local', cwd: '/Users/dev/Codex/2026-12-01/new-chat', title: 'Chat 1', updatedAt: '2026-12-06T08:00:00Z' },
    { sessionKey: 'codex:local:d2', providerId: 'codex', targetId: 'local', cwd: '/Users/dev/Codex/2026-12-02/new-chat', title: 'Chat 2', updatedAt: '2026-12-06T07:00:00Z' },
  ]

  const tree = deriveProjectGroups(sessions, { homeDir: home, groupBy: 'directory-tree', activeSessionKey: 'codex:local:c2' })
  // Library root contains both AGY Library + CDX Worktree (folded!) AND nests `notes` as a child!
  const lib = tree.roots.find((r) => r.label === 'Library')
  assert.ok(lib)
  assert.equal(lib.sessions.length, 2)
  assert.equal(lib.children.length, 1)
  assert.equal(lib.children[0].label, 'notes')
  assert.equal(lib.containsCurrentDescendant, true)

  // Ungrouped home-dir chat sits at the bottom
  assert.equal(tree.roots[tree.roots.length - 1].key, UNGROUPED_KEY)

  // Duplicate `new-chat` basenames receive disambiguators
  const newChats = tree.roots.filter((r) => r.label === 'new-chat')
  assert.equal(newChats.length, 2)
  assert.notEqual(newChats[0].disambiguator, newChats[1].disambiguator)

  // Two-tier workspace-tree groups sessions under Agent 工作台 -> directory children
  const twoTier = deriveProjectGroups(sessions, { homeDir: home, groupBy: 'workspace-tree', activeSessionKey: 'codex:local:c2' })
  assert.equal(twoTier.roots.length, 1)
  assert.equal(twoTier.roots[0].isWorkspaceGroup, true)
  const libUnderAgent = twoTier.roots[0].children.find((r) => r.label === 'Library')
  assert.ok(libUnderAgent)
  assert.equal(libUnderAgent.sessions.length, 2)
  assert.equal(libUnderAgent.children[0].label, 'notes')

  // Watermark slicing & auto-raise for active session at index 7
  const many = Array.from({ length: 12 }, (_, i) => ({ sessionKey: `s-${i}`, status: 'idle' }))
  assert.equal(watermarkRows(many, 5).rows.length, 5)
  assert.equal(watermarkRows(many, 5).hiddenCount, 7)
  assert.equal(requiredWatermark(many, 's-7'), 8)
})

for (const groupBy of ['workspace', 'workspace-tree']) {
  test(`uaw-project-tree ${groupBy} surfaces project pins under Agent 工作台 while retaining project/parent visibility`, () => {
    const repo = '/projects/Siling'
    const parent = { sessionKey: 'codex:local:parent', cwd: repo, updatedAt: '2026-12-13T09:00:00Z' }
    const local = {
      sessionKey: 'codex:local:branch', cwd: `${repo}/.worktrees/feature`,
      pinned: true, parentSessionKey: parent.sessionKey, topicKind: 'branch', updatedAt: '2026-12-13T17:30:00Z',
    }
    const remote = {
      sessionKey: 'codex:gpu:remote', cwd: '/srv/UniRUA', targetId: 'gpu', pinned: true, status: 'running',
    }
    const archived = { sessionKey: 'codex:local:archived', cwd: repo, archived: true, pinned: true }
    const hidden = { sessionKey: 'codex:local:hidden', cwd: '/hidden', pinned: true }
    const library = { sessionKey: 'dsh:local:paper', pinned: true, workspaceOrigin: { workspace: 'library', module: 'paper' } }
    const wsKey = workspaceSectionKey(AGENT_WORKSPACE_ID)
    const options = {
      groupBy, defaultCwd: repo, hiddenWorkspaces: [hidden.cwd], explicitWorkspacesOnly: true,
      activeSessionKey: local.sessionKey, sessionOrderMap: { [wsKey]: [local.sessionKey, remote.sessionKey] },
    }
    const tree = deriveProjectGroups([parent, remote, local, archived, hidden, library], options)
    const section = tree.byKey.get(wsKey)
    assert.deepEqual(section.sessions, [local, remote])
    assert.ok(section.containsCurrent && section.hasAttention)
    assert.equal(section.pinnedCount, 2, 'pinnedCount must not double-count sessions retained in projects')
    assert.deepEqual(tree.byKey.get(repo).sessions, [local, archived, parent])
    assert.equal(tree.byKey.get(repo).pinnedCount, 1)
    assert.equal(tree.byKey.get(repo).hasPinned, true)
    assert.deepEqual(tree.byKey.get('gpu:/srv/UniRUA').sessions, [remote])
    assert.deepEqual(tree.byKey.get(featureGroupKey('library', 'paper')).sessions, [library])
    assert.deepEqual(
      [...new Set([...tree.byKey.values()].flatMap((node) => node.sessions.map((s) => s.sessionKey)))].sort(),
      [parent, local, remote, archived, library].map((s) => s.sessionKey).sort(),
    )

    // Pinned forked branch remains nested under its parent in the project's subtopic forest
    const forest = buildSessionSubtopicForest(tree.byKey.get(repo).sessions)
    const parentNode = forest.find((n) => n.session.sessionKey === parent.sessionKey)
    assert.ok(parentNode)
    assert.equal(parentNode.pinnedChildren, 1)
    assert.deepEqual(parentNode.children.map((c) => c.session.sessionKey), [local.sessionKey])
    assert.equal(hasActiveSubtopicDescendant(parentNode, local.sessionKey), true)

    const unpinned = { ...local, pinned: false }
    const restored = deriveProjectGroups([parent, unpinned, remote], options)
    assert.deepEqual(restored.byKey.get(wsKey).sessions, [remote])
    assert.ok(restored.byKey.get(repo).sessions.includes(unpinned))

    const onlyPins = deriveProjectGroups([local, remote], { ...options, showEmptyWorkspaces: false })
    assert.deepEqual(onlyPins.byKey.get(wsKey).sessions, [local, remote])
    assert.equal(onlyPins.byKey.get(wsKey).children.length, 2)
  })
}

test('uaw-project-tree forest watermark keeps parent visible when forked sub-session is pinned or active', () => {
  const repo = '/projects/UniRUA'
  const newerRoots = Array.from({ length: 7 }, (_, i) => ({
    sessionKey: `ag:local:new-${i}`,
    cwd: repo,
    status: 'idle',
    updatedAt: `2026-12-13T16:0${7 - i}:00Z`,
  }))
  const parent = {
    sessionKey: 'ag:local:parent',
    cwd: repo,
    status: 'idle',
    updatedAt: '2026-12-13T09:05:51Z',
  }
  const pinnedFork = {
    sessionKey: 'ag:local:fork',
    cwd: repo,
    status: 'idle',
    pinned: true,
    parentSessionKey: parent.sessionKey,
    topicKind: 'branch',
    updatedAt: '2026-12-13T17:33:10Z',
  }
  const tree = deriveProjectGroups([...newerRoots, parent, pinnedFork], {
    groupBy: 'workspace',
    defaultCwd: repo,
    explicitWorkspacesOnly: true,
  })
  const projectNode = tree.byKey.get(repo)
  const forest = buildSessionSubtopicForest(projectNode.sessions)
  const parentIdx = forest.findIndex((n) => n.session.sessionKey === parent.sessionKey)
  assert.equal(parentIdx, 7)
  assert.equal(forest[parentIdx].pinnedChildren, 1)
  assert.equal(requiredWatermark(forest, ''), 8)

  // Also works when the forked child is unpinned but currently active
  const activeForest = buildSessionSubtopicForest([
    ...newerRoots,
    parent,
    { ...pinnedFork, pinned: false },
  ])
  assert.equal(requiredWatermark(activeForest, pinnedFork.sessionKey), 8)
})

test('uaw-project-tree explicitWorkspacesOnly hides auto-discovered dirs and keeps explicit/default/worktrees/subtrees', () => {
  const home = '/Users/dev'
  const library = '/Users/dev/proj/Library'
  const added = '/Users/dev/proj/SIGKDD'
  const sessions = [
    { sessionKey: 'codex:local:l1', providerId: 'codex', targetId: 'local', cwd: library, title: 'Library Chat', updatedAt: '2026-12-08T12:00:00Z' },
    { sessionKey: 'codex:local:l2', providerId: 'codex', targetId: 'local', cwd: `${library}/.worktrees/feat-a`, title: 'Library WT', updatedAt: '2026-12-08T11:30:00Z' },
    { sessionKey: 'codex:local:l3', providerId: 'codex', targetId: 'local', cwd: `${library}/notes`, title: 'Library Subdir', updatedAt: '2026-12-08T11:00:00Z' },
    { sessionKey: 'codex:local:junk1', providerId: 'codex', targetId: 'local', cwd: '/Users/dev/Documents/Codex/2026-12-08/bagn', title: 'Codex Scratch', updatedAt: '2026-12-08T10:30:00Z' },
    { sessionKey: 'codex:local:unadded', providerId: 'codex', targetId: 'local', cwd: '/Users/dev/proj/OtherRepo', title: 'Unadded Repo', updatedAt: '2026-12-08T10:00:00Z' },
    { sessionKey: 'codex:local:home', providerId: 'codex', targetId: 'local', cwd: home, title: 'Ungrouped Chat', updatedAt: '2026-12-08T09:00:00Z' },
    { sessionKey: 'codex:ssh-1:r1', providerId: 'codex', targetId: 'ssh-1', cwd: '/srv/remote-proj', title: 'Remote Chat', updatedAt: '2026-12-08T08:00:00Z' },
  ]

  // Only defaultCwd (Library) active; Codex scratch & OtherRepo must NOT appear in two-tier workspace-tree!
  const tree1 = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    customWorkspaces: [],
    hiddenWorkspaces: [],
    groupBy: 'workspace-tree',
    explicitWorkspacesOnly: true,
  })
  const agentWs = tree1.roots.find((r) => r.isWorkspaceGroup && r.workspaceId === 'agents')
  assert.ok(agentWs, 'Expected Agent 工作台 workspace group')
  const dirLabels1 = agentWs.children.map((r) => r.label)
  assert.ok(dirLabels1.includes('Library'))
  assert.ok(!dirLabels1.includes('bagn'), 'Codex scratch dir must not be auto-discovered')
  assert.ok(!dirLabels1.includes('OtherRepo'), 'Unadded local repo must not be auto-discovered')
  assert.ok(dirLabels1.some((l) => l.includes('remote-proj')), 'Remote target sessions remain visible')
  assert.equal(agentWs.children[agentWs.children.length - 1].key, UNGROUPED_KEY)

  const libNode = agentWs.children.find((r) => r.label === 'Library')
  assert.equal(libNode.sessions.length, 2, 'Library folds primary + .worktrees session')
  assert.equal(libNode.children.length, 1, 'Library nests subdirectory session')
  assert.equal(libNode.children[0].label, 'notes')

  // In single-tier `directory-tree` mode, the same explicit filter applies at root level
  const dirTree = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    customWorkspaces: [],
    groupBy: 'directory-tree',
    explicitWorkspacesOnly: true,
  })
  assert.ok(dirTree.roots.some((r) => r.label === 'Library'))
  assert.ok(!dirTree.roots.some((r) => r.label === 'bagn' || r.label === 'OtherRepo'))

  // In flat-directory `workspace` mode, subdirectory folds into allowed workspace root (no extra folder)
  const treeFlatWs = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    customWorkspaces: [added],
    groupBy: 'workspace',
    explicitWorkspacesOnly: true,
  })
  const agentFlatWs = treeFlatWs.roots.find((r) => r.isWorkspaceGroup && r.workspaceId === 'agents')
  assert.ok(agentFlatWs.children.some((r) => r.label === 'SIGKDD' && r.sessions.length === 0))
  const libFlat = agentFlatWs.children.find((r) => r.label === 'Library')
  assert.equal(libFlat.sessions.length, 3)

  // Flat session list also filters out unadded local dirs
  const flatRes = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    customWorkspaces: [],
    groupBy: 'flat',
    explicitWorkspacesOnly: true,
  })
  assert.ok(!flatRes.flat.some((s) => s.sessionKey === 'codex:local:junk1'))
  assert.ok(!flatRes.flat.some((s) => s.sessionKey === 'codex:local:unadded'))
  assert.ok(flatRes.flat.some((s) => s.sessionKey === 'codex:local:l1'))

  // Hiding defaultCwd removes it cleanly
  assert.deepEqual(
    resolveAllowedWorkspacePaths({ defaultCwd: library, hiddenWorkspaces: [library], homeDir: home }),
    [],
  )
  assert.equal(matchAllowedWorkspace(`${library}/sub`, [library], home).root, library)
  assert.equal(isSessionInExplicitWorkspaces(sessions[3], { homeDir: home, defaultCwd: library }), false)

  // collectDiscoveredWorkspaces reports explicitly added local workspaces + active remote workspaces
  const disc = collectDiscoveredWorkspaces(sessions, {
    homeDir: home,
    defaultCwd: library,
    customWorkspaces: [added],
    hiddenWorkspaces: [],
    explicitWorkspacesOnly: true,
  })
  assert.deepEqual(
    disc.active.filter((w) => !w.isRemote).map((w) => w.label).sort(),
    ['Library', 'SIGKDD'],
  )
  assert.deepEqual(
    disc.active.filter((w) => w.isRemote).map((w) => w.label),
    ['ssh-1 · remote-proj'],
  )
})

test('uaw-project-tree separates app workspaces first, projects under Agent 工作台, features under domain workspaces, direct sessions under 随心聊', () => {
  const home = '/Users/dev'
  const library = '/Users/dev/proj/Library'
  const journalDir = `${library}/具身学习日志`
  const otherDir = '/Users/dev/proj/OtherRepo'

  const sessions = [
    {
      sessionKey: 'antigravity:local:a-lib',
      providerId: 'antigravity',
      targetId: 'local',
      cwd: library,
      title: '同步主仓库并重启前端',
      updatedAt: '2026-12-08T12:00:00Z',
    },
    {
      sessionKey: 'dsh:local:mail-1',
      providerId: 'dsh',
      targetId: 'local',
      cwd: library,
      title: '这封邮件的审稿意见',
      updatedAt: '2026-12-08T12:30:00Z',
      workspaceOrigin: { workspace: 'mail', module: 'mail-thread', label: '邮件 · 线程' },
    },
    {
      sessionKey: 'dsh:local:mail-global-1',
      providerId: 'dsh',
      targetId: 'local',
      cwd: library,
      title: '整理本周所有未回复邮件',
      updatedAt: '2026-12-08T12:10:00Z',
      workspaceOrigin: { workspace: 'mail', module: 'mail-global', label: '邮件' },
    },
    {
      sessionKey: 'antigravity:local:lib-clip',
      providerId: 'antigravity',
      targetId: 'local',
      cwd: library,
      title: '剪藏一篇 VLA 博客',
      updatedAt: '2026-12-08T11:55:00Z',
      workspaceOrigin: { workspace: 'library', module: 'clip', label: 'Library · 剪藏' },
    },
    {
      sessionKey: 'antigravity:local:lib-add',
      providerId: 'antigravity',
      targetId: 'local',
      cwd: library,
      title: 'Add Reading Paper',
      updatedAt: '2026-12-08T11:50:00Z',
      workspaceOrigin: { workspace: 'library', module: 'add', label: 'Library · 待读' },
    },
    {
      sessionKey: 'dsh:local:lib-journal',
      providerId: 'dsh',
      targetId: 'local',
      cwd: journalDir,
      title: '今日具身学习日志',
      updatedAt: '2026-12-08T11:40:00Z',
      workspaceOrigin: { workspace: 'library', module: 'journal', label: 'Library · 日志' },
    },
    {
      sessionKey: 'dsh:local:personal-1',
      providerId: 'dsh',
      targetId: 'local',
      cwd: library,
      title: '今日日程与承诺',
      updatedAt: '2026-12-08T11:20:00Z',
      workspaceOrigin: { workspace: 'personal', module: 'personal', label: '个人管家' },
    },
    {
      sessionKey: 'dsh:local:qc-1',
      providerId: 'dsh',
      targetId: 'local',
      cwd: library,
      title: '随手问个公式',
      updatedAt: '2026-12-08T11:10:00Z',
      workspaceOrigin: { workspace: 'quick-chat', module: 'quick-chat', label: '随心聊' },
    },
    {
      sessionKey: 'codex:local:other',
      providerId: 'codex',
      targetId: 'local',
      cwd: otherDir,
      title: 'Other Repo Task',
      updatedAt: '2026-12-08T10:00:00Z',
    },
  ]

  const tree = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    groupBy: 'workspace-tree',
    activeSessionKey: 'dsh:local:lib-journal',
    explicitWorkspacesOnly: true,
  })

  // Canonical workspace order at Level 1: Agent 工作台 -> Library -> 个人管家 -> 邮件 -> 随心聊
  assert.deepEqual(
    tree.roots.map((w) => w.workspaceId),
    [AGENT_WORKSPACE_ID, 'library', 'personal', 'mail', 'quick-chat'],
  )
  assert.equal(tree.roots[0].key, workspaceSectionKey(AGENT_WORKSPACE_ID))

  const [agentsWs, libraryWs, personalWs, mailWs, quickChatWs] = tree.roots

  // Agent 工作台 only contains Agent 工作台 project directories (explicitWorkspacesOnly filters out OtherRepo)
  assert.equal(agentsWs.children.length, 1)
  assert.equal(agentsWs.children[0].key, library)
  assert.deepEqual(
    agentsWs.children[0].sessions.map((s) => s.sessionKey),
    ['antigravity:local:a-lib'],
  )

  // Library workspace groups by feature/module instead of filesystem directories (sorted by recency)
  assert.equal(libraryWs.containsCurrentDescendant, true)
  assert.deepEqual(
    libraryWs.children.map((g) => g.label),
    ['随手剪藏', '新增待读', '具身日志'],
  )
  assert.ok(libraryWs.children.every((g) => g.isFeatureGroup === true && g.workspaceId === 'library'))
  const clipGroup = libraryWs.children.find((g) => g.featureModule === 'clip')
  const journalGroup = libraryWs.children.find((g) => g.featureModule === 'journal')
  assert.equal(clipGroup.key, featureGroupKey('library', 'clip'))
  assert.deepEqual(clipGroup.sessions.map((s) => s.sessionKey), ['antigravity:local:lib-clip'])
  assert.equal(journalGroup.containsCurrent, true)
  assert.equal(tree.parentOf.get(journalGroup.key), libraryWs.key)

  // Personal & Mail also group by feature/module
  assert.deepEqual(personalWs.children.map((g) => g.label), ['管家对话'])
  assert.equal(personalWs.children[0].isFeatureGroup, true)
  assert.deepEqual(personalWs.children[0].sessions.map((s) => s.sessionKey), ['dsh:local:personal-1'])

  assert.deepEqual(mailWs.children.map((g) => g.label), ['当前邮件', '全邮箱助手'])
  assert.ok(mailWs.children.every((g) => g.isFeatureGroup === true))
  assert.deepEqual(mailWs.children[0].sessions.map((s) => s.sessionKey), ['dsh:local:mail-1'])
  assert.deepEqual(mailWs.children[1].sessions.map((s) => s.sessionKey), ['dsh:local:mail-global-1'])

  // Quick Chat renders sessions directly under 随心聊 without a redundant child folder
  assert.equal(quickChatWs.children.length, 0)
  assert.deepEqual(quickChatWs.sessions.map((s) => s.sessionKey), ['dsh:local:qc-1'])

  // Flat `workspace` mode also preserves feature grouping for domain workspaces
  const flatTree = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    groupBy: 'workspace',
    explicitWorkspacesOnly: true,
  })
  const libWsFlat = flatTree.roots.find((w) => w.workspaceId === 'library')
  assert.deepEqual(
    libWsFlat.children.map((d) => d.label),
    ['随手剪藏', '新增待读', '具身日志'],
  )

  // Feature resolution helper defaults cleanly for missing modules
  assert.equal(resolveSessionFeature('library', { workspaceOrigin: { workspace: 'library', module: 'clip' } }).label, '随手剪藏')
  assert.equal(resolveSessionFeature('library', { workspaceOrigin: { workspace: 'library' } }).label, '自由对话')

  // Hiding Library from Agent 工作台 must NOT drop Library / Mail / Personal / Quick Chat domain workspace sessions
  const hiddenTree = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    hiddenWorkspaces: [library],
    groupBy: 'workspace-tree',
    explicitWorkspacesOnly: true,
  })
  assert.ok(!hiddenTree.roots.some((w) => w.workspaceId === AGENT_WORKSPACE_ID))
  assert.deepEqual(
    hiddenTree.roots.map((w) => w.workspaceId),
    ['library', 'personal', 'mail', 'quick-chat'],
  )
})

test('uaw-project-tree supports remote SSH projects, explicit remote filtering, empty seeds, and cleanup discovery', () => {
  const home = '/Users/dev'
  const library = '/Users/dev/proj/Library'
  const targets = [
    { id: 'local', name: '本机', kind: 'local' },
    { id: 'gpu-1', name: 'GPU 4090', kind: 'ssh', host: 'gpu-1' },
    { id: 'gpu-2', name: 'Cluster A100', kind: 'ssh', host: 'gpu-2' },
  ]
  const sessions = [
    {
      sessionKey: 'codex:local:l1',
      providerId: 'codex',
      targetId: 'local',
      cwd: library,
      title: 'Local work',
      updatedAt: '2026-12-08T12:00:00Z',
    },
    {
      sessionKey: 'codex:gpu-1:r1',
      providerId: 'codex',
      targetId: 'gpu-1',
      cwd: '/srv/vla/train',
      title: 'Train VLA',
      updatedAt: '2026-12-08T11:50:00Z',
    },
    {
      sessionKey: 'antigravity:gpu-1:r2',
      providerId: 'antigravity',
      targetId: 'gpu-1',
      cwd: '/srv/other-unpinned',
      title: 'Other Remote',
      updatedAt: '2026-12-08T11:40:00Z',
    },
    {
      sessionKey: 'codex:gpu-2:r3',
      providerId: 'codex',
      targetId: 'gpu-2',
      cwd: '/data/eval',
      title: 'Auto Discovered Remote',
      updatedAt: '2026-12-08T11:30:00Z',
    },
  ]

  const tree = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    targets,
    customRemoteWorkspaces: [
      { targetId: 'gpu-1', path: '/srv/vla' },
      { targetId: 'gpu-1', path: '/srv/empty-proj' },
    ],
    hiddenRemoteWorkspaces: [],
    groupBy: 'workspace-tree',
    explicitWorkspacesOnly: true,
  })

  const agentsWs = tree.roots.find((r) => r.workspaceId === AGENT_WORKSPACE_ID)
  assert.ok(agentsWs)

  // gpu-1 has explicit roots (/srv/vla and /srv/empty-proj), so /srv/vla/train matches /srv/vla,
  // /srv/empty-proj is seeded even with 0 sessions, and /srv/other-unpinned is filtered out.
  const remoteNodes = agentsWs.children.filter((n) => n.isRemote)
  const vlaNode = remoteNodes.find((n) => n.targetId === 'gpu-1' && n.cwd === '/srv/vla')
  const emptyNode = remoteNodes.find((n) => n.targetId === 'gpu-1' && n.cwd === '/srv/empty-proj')
  const otherNode = remoteNodes.find((n) => n.targetId === 'gpu-1' && n.cwd === '/srv/other-unpinned')
  const evalNode = remoteNodes.find((n) => n.targetId === 'gpu-2' && n.cwd === '/data/eval')

  assert.ok(vlaNode, 'Expected explicit remote project /srv/vla')
  assert.equal(vlaNode.targetName, 'GPU 4090')
  assert.equal(vlaNode.projectName, 'vla')
  assert.equal(vlaNode.children.length, 1)
  assert.equal(vlaNode.children[0].cwd, '/srv/vla/train')
  assert.ok(emptyNode, 'Expected empty remote project to be seeded in Agent 工作台')
  assert.equal(emptyNode.sessions.length, 0)
  assert.equal(otherNode, undefined, 'Unpinned directory on target with explicit roots should be filtered')
  // gpu-2 has NO explicit remote roots configured, so synced remote sessions remain visible
  assert.ok(evalNode, 'Synced remote sessions on a server with no explicit roots should stay visible')
  assert.equal(evalNode.targetName, 'Cluster A100')

  // Hidden remote workspace excludes /data/eval
  const hiddenTree = deriveProjectGroups(sessions, {
    homeDir: home,
    defaultCwd: library,
    targets,
    customRemoteWorkspaces: [{ targetId: 'gpu-1', path: '/srv/vla' }],
    hiddenRemoteWorkspaces: [{ targetId: 'gpu-2', path: '/data/eval' }],
    groupBy: 'workspace-tree',
    explicitWorkspacesOnly: true,
  })
  const agentsHidden = hiddenTree.roots.find((r) => r.workspaceId === AGENT_WORKSPACE_ID)
  assert.ok(!agentsHidden.children.some((n) => n.targetId === 'gpu-2' && n.cwd === '/data/eval'))

  // collectDiscoveredWorkspaces includes both local and remote active/hidden entries
  const disc = collectDiscoveredWorkspaces(sessions, {
    homeDir: home,
    defaultCwd: library,
    targets,
    customRemoteWorkspaces: [{ targetId: 'gpu-1', path: '/srv/vla' }],
    hiddenRemoteWorkspaces: [{ targetId: 'gpu-2', path: '/data/eval' }],
    explicitWorkspacesOnly: true,
  })
  assert.ok(disc.active.some((w) => !w.isRemote && w.path === library))
  assert.ok(disc.active.some((w) => w.isRemote && w.workspaceKey === remoteWorkspaceKey('gpu-1', '/srv/vla')))
  assert.ok(disc.hidden.some((w) => w.isRemote && w.workspaceKey === remoteWorkspaceKey('gpu-2', '/data/eval')))
})

test('parseSshConfigText extracts concrete Host aliases and ignores wildcards and comments', () => {
  const sample = `
# Lab servers
Host *
  ServerAliveInterval 60

Host gpu-4090 !gpu-old
  HostName 10.0.0.42
  User researcher
  Port 2222
  IdentityFile ~/.ssh/id_lab

Host a100-cluster prod-*
  HostName 192.168.1.90
  User mlops
`
  const hosts = parseSshConfigText(sample)
  assert.deepEqual(hosts, [
    {
      alias: 'gpu-4090',
      hostName: '10.0.0.42',
      user: 'researcher',
      port: '2222',
      identityFile: '~/.ssh/id_lab',
    },
    {
      alias: 'a100-cluster',
      hostName: '192.168.1.90',
      user: 'mlops',
      port: '',
      identityFile: '',
    },
  ])
})

test('searchWorkspaceFiles, readFilePreview, and attachment upload/read round-trip safely', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-fs-test-'))
  try {
    const sampleFile = join(temp, 'hello.js')
    await writeFile(sampleFile, 'const a = 1\nconst b = 2\nconsole.log(a + b)\n')

    const hits = await searchWorkspaceFiles(temp, 'hel')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].path, 'hello.js')

    const preview = await readFilePreview({ filePath: 'hello.js', cwd: temp, line: 2 })
    assert.equal(preview.language, 'javascript')
    assert.equal(preview.highlightLine, 2)
    assert.equal(preview.lineCount, 4)

    const up = await saveUploadedAttachment(join(temp, 'uploads'), {
      name: 'note.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('hello uaw').toString('base64'),
    })
    const asset = await readUploadedAsset(join(temp, 'uploads'), up.id, up.name)
    assert.equal(asset.buffer.toString('utf8'), 'hello uaw')
    await assert.rejects(() => readUploadedAsset(join(temp, 'uploads'), 'bad-id', 'note.txt'))
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('git lifecycle mutations (stage, unstage, discard, commit, checkout) operate safely within repo root', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'uaw-git-mut-'))
  const git = (args) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'UAW Tester',
        GIT_AUTHOR_EMAIL: 'tester@example.com',
        GIT_COMMITTER_NAME: 'UAW Tester',
        GIT_COMMITTER_EMAIL: 'tester@example.com',
      },
    }).trim()

  try {
    git(['init', '-b', 'main'])
    await writeFile(join(repo, 'app.js'), 'const v = 1\n')
    git(['add', 'app.js'])
    git(['commit', '-m', 'chore: init'])

    git(['checkout', '-b', 'feat/review'])
    await writeFile(join(repo, 'app.js'), 'const v = 2\n')
    await writeFile(join(repo, 'scratch.txt'), 'temp\n')

    // Stage single file -> verify -> unstage -> re-stage -> commit
    await gitStageFiles({ cwd: repo, paths: ['app.js'] })
    let info = await inspectGitWorkspace(repo)
    assert.ok(info.stagedFiles.some((f) => f.path === 'app.js'))

    await gitUnstageFiles({ cwd: repo, paths: ['app.js'] })
    info = await inspectGitWorkspace(repo)
    assert.ok(!info.stagedFiles.some((f) => f.path === 'app.js'))
    assert.ok(info.unstagedFiles.some((f) => f.path === 'app.js'))

    // Discard tracked modification
    await gitDiscardFiles({ cwd: repo, paths: ['app.js'], untracked: false })
    info = await inspectGitWorkspace(repo)
    assert.equal(info.unstagedFiles.length, 0)

    // Safety: refuse to delete a tracked file when untracked:true is passed, and refuse path traversal
    await assert.rejects(() => gitDiscardFiles({ cwd: repo, paths: ['app.js'], untracked: true }))
    await assert.rejects(() => gitDiscardFiles({ cwd: repo, paths: ['../outside.txt'], untracked: true }))

    // Delete verified untracked file safely
    await gitDiscardFiles({ cwd: repo, paths: ['scratch.txt'], untracked: true })
    info = await inspectGitWorkspace(repo)
    assert.equal(info.untrackedFiles.length, 0)

    // Stage + Commit
    await writeFile(join(repo, 'app.js'), 'const v = 3\n')
    await gitStageFiles({ cwd: repo, all: true })
    const committed = await gitCommitStaged({ cwd: repo, message: 'feat: bump v to 3' })
    assert.equal(committed.ok, true)
    assert.equal(committed.subject, 'feat: bump v to 3')
    assert.ok(committed.hash.length >= 7)

    // Safe branch checkout + invalid ref rejection
    const switched = await gitCheckoutBranch({ cwd: repo, branch: 'main' })
    assert.equal(switched.branch, 'main')
    info = await inspectGitWorkspace(repo)
    assert.equal(info.branch, 'main')
    await assert.rejects(() => gitCheckoutBranch({ cwd: repo, branch: '--force' }))
    await assert.rejects(() => gitCheckoutBranch({ cwd: repo, branch: 'main;rm -rf /' }))
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('listWorkspaceEntries, grepWorkspaceFiles, and execWorkspaceCommand support tree, grep, and terminal', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uaw-insp-v3-'))
  try {
    await mkdir(join(temp, 'src'), { recursive: true })
    await mkdir(join(temp, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(temp, 'README.md'), '# Siling Inspector\nHello World\n')
    await writeFile(join(temp, 'src', 'index.js'), 'export const MAGIC_TOKEN = "siling-v3"\n')
    await writeFile(join(temp, 'node_modules', 'pkg', 'ignored.js'), 'MAGIC_TOKEN\n')

    const entries = await listWorkspaceEntries(temp)
    assert.deepEqual(
      entries.dirs.map((d) => d.name),
      ['src'],
    )
    assert.deepEqual(
      entries.files.map((f) => f.name),
      ['README.md'],
    )
    assert.equal(entries.files[0].language, 'markdown')

    const grepRes = await grepWorkspaceFiles({ cwd: temp, query: 'MAGIC_TOKEN', caseSensitive: true })
    assert.equal(grepRes.matches.length, 1)
    assert.equal(grepRes.matches[0].path, 'src/index.js')
    assert.equal(grepRes.matches[0].line, 1)

    const cdRes = await execWorkspaceCommand({ command: 'cd src', cwd: temp })
    assert.equal(cdRes.exitCode, 0)
    assert.equal(cdRes.nextCwd, resolve(join(temp, 'src')))

    const echoRes = await execWorkspaceCommand({ command: 'echo hello-terminal', cwd: cdRes.nextCwd })
    assert.equal(echoRes.exitCode, 0)
    assert.match(echoRes.stdout, /hello-terminal/)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('uaw-inspector-helpers extract commands, plans, artifacts, and format review/terminal prompts', () => {
  const session = {
    turns: [
      {
        items: [
          {
            id: 'p1',
            type: 'plan',
            title: 'Inspector Upgrade',
            steps: [
              { title: 'Add RPCs', status: 'completed' },
              { title: 'Build UI', status: 'in_progress' },
              { title: 'Run tests', status: 'pending' },
            ],
          },
          {
            id: 'c1',
            type: 'command_execution',
            command: 'npm test',
            cwd: '/repo',
            status: 'failed',
            exitCode: 1,
            output: 'Error: boom',
            durationMs: 420,
          },
          {
            id: 'f1',
            type: 'file_change',
            changes: [
              { path: '/repo/docs/SPEC.md', kind: 'add', additions: 40, deletions: 0 },
              { path: '/repo/src/app.js', kind: 'modify', additions: 5, deletions: 2 },
            ],
          },
          {
            id: 'i1',
            type: 'image_output',
            path: '/repo/out/chart.png',
            caption: 'Result chart',
          },
        ],
      },
    ],
  }

  const cmds = extractSessionCommands(session)
  assert.equal(cmds.length, 1)
  assert.equal(cmds[0].failed, true)
  assert.equal(cmds[0].exitCode, 1)

  const plan = extractSessionPlan(session)
  assert.equal(plan.completed, 1)
  assert.equal(plan.inProgress, 1)
  assert.equal(plan.total, 3)

  const arts = extractSessionArtifacts(session, '/repo', '/repo')
  assert.equal(arts.length, 3)
  assert.equal(arts[0].category, 'image')
  assert.equal(arts[1].category, 'doc')
  assert.equal(arts[1].isMarkdown, true)
  assert.equal(arts[2].category, 'code')

  const reviewText = formatReviewCommentPrompt({
    filePath: 'src/app.js',
    line: 12,
    comment: '请补充边界检查',
  })
  assert.match(reviewText, /src\/app\.js:12/)
  assert.match(reviewText, /请补充边界检查/)

  const termText = formatTerminalQuotePrompt({
    command: 'npm test',
    cwd: '/repo',
    exitCode: 1,
    output: 'AssertionError',
  })
  assert.match(termText, /\$ npm test/)
  assert.match(termText, /exit 1/)
  assert.match(termText, /AssertionError/)
})

test('remote server source badge is rendered after the project name in sidebar, cleanup modal, and hero picker', async () => {
  const agentsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../workspace/agents')
  const [sidebarSrc, cleanupSrc, heroSrc, sidebarCss] = await Promise.all([
    readFile(join(agentsDir, 'uaw-sidebar.jsx'), 'utf8'),
    readFile(join(agentsDir, 'uaw-workspace-cleanup-modal.jsx'), 'utf8'),
    readFile(join(agentsDir, 'uaw-hero.jsx'), 'utf8'),
    readFile(join(agentsDir, 'uaw-sidebar-v2.css'), 'utf8'),
  ])

  const projectLabelMatch = sidebarSrc.match(
    /<span className="uaw-project-label">[\s\S]*?<\/span>\s*\n\s*<span className="uaw-project-resting">/,
  )
  assert.ok(projectLabelMatch, 'expected .uaw-project-label block in uaw-sidebar.jsx')
  const labelBlock = projectLabelMatch[0]
  const nameIdx = labelBlock.indexOf('className="uaw-project-name"')
  const pillIdx = labelBlock.indexOf('className="uaw-project-host-pill"')
  assert.ok(nameIdx >= 0 && pillIdx >= 0, 'expected both .uaw-project-name and .uaw-project-host-pill')
  assert.ok(nameIdx < pillIdx, 'remote server host pill must appear after project name in sidebar')

  const cleanupMatches = [...cleanupSrc.matchAll(/<div className="uaw-cleanup-row-head">[\s\S]*?<\/div>/g)]
  assert.equal(cleanupMatches.length, 2, 'expected active and hidden cleanup row headers')
  for (const m of cleanupMatches) {
    assert.match(m[0], /w\.isRemote && w\.projectName \? w\.projectName : w\.label/)
    assert.match(m[0], /className="uaw-ws-badge is-info">\{w\.targetName \|\| '远程'\}/)
    assert.ok(
      m[0].indexOf('uaw-cleanup-row-name') < m[0].indexOf('uaw-ws-badge is-info'),
      'cleanup row should place server badge after project name',
    )
  }

  const heroTriggerMatch = heroSrc.match(
    /data-uaw-picker="workspace"[\s\S]*?<ChevronDownIcon/,
  )
  assert.ok(heroTriggerMatch, 'expected hero workspace trigger in uaw-hero.jsx')
  assert.ok(
    heroTriggerMatch[0].indexOf('className="uaw-trigger-trunc"') <
      heroTriggerMatch[0].indexOf('className="uaw-project-host-pill"'),
    'hero workspace trigger should place server pill after workspace name',
  )

  const pillCssMatch = sidebarCss.match(/\.uaw-project-host-pill\s*\{[\s\S]*?\}/)
  assert.ok(pillCssMatch, 'expected .uaw-project-host-pill CSS rule')
  assert.doesNotMatch(pillCssMatch[0], /margin-right:/, 'trailing host pill should rely on flex gap without extra margin-right')
  assert.match(pillCssMatch[0], /display:\s*inline-block;/, 'host pill should use inline-block so text-overflow ellipsis applies')
})

test('sidebar workspace sections use thin bordered fieldset-legend layout with leftmost title', async () => {
  const agentsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../workspace/agents')
  const [sidebarSrc, sidebarCss] = await Promise.all([
    readFile(join(agentsDir, 'uaw-sidebar.jsx'), 'utf8'),
    readFile(join(agentsDir, 'uaw-sidebar-v2.css'), 'utf8'),
  ])

  const legendMatch = sidebarSrc.match(
    /<span className="uaw-ws-section-legend">[\s\S]*?<\/span>\s*\n\s*<span className="uaw-ws-section-trail">/,
  )
  assert.ok(legendMatch, 'expected .uaw-ws-section-legend followed by .uaw-ws-section-trail in uaw-sidebar.jsx')
  const legendBlock = legendMatch[0]
  const nameIdx = legendBlock.indexOf('className="uaw-ws-section-name"')
  const chevIdx = legendBlock.indexOf('className="uaw-ws-section-chev"')
  assert.ok(nameIdx >= 0 && chevIdx >= 0, 'expected both .uaw-ws-section-name and .uaw-ws-section-chev in legend')
  assert.ok(nameIdx < chevIdx, 'workspace label should appear first so its indentation stays leftmost')
  assert.doesNotMatch(legendBlock, /uaw-ws-section-icon/, 'workspace legend should not render a heavy leading icon box')

  const sectionCssMatch = sidebarCss.match(/\.uaw-ws-section\s*\{[\s\S]*?\}/)
  assert.ok(sectionCssMatch, 'expected .uaw-ws-section CSS rule')
  assert.match(sectionCssMatch[0], /border:\s*1px solid/, 'workspace section should render a thin 1px outline border')
  assert.match(sectionCssMatch[0], /border-radius:/, 'workspace section outline should be rounded')

  const expandedHeadMatch = sidebarCss.match(/\.uaw-ws-section-head\.is-expanded\s*\{[\s\S]*?\}/)
  assert.ok(expandedHeadMatch, 'expected .uaw-ws-section-head.is-expanded CSS rule')
  assert.match(expandedHeadMatch[0], /margin:\s*-[0-9.]+px/, 'expanded workspace header should straddle the top border')

  const expandedLegendMatch = sidebarCss.match(/\.uaw-ws-section-head\.is-expanded\s+\.uaw-ws-section-legend\s*\{[\s\S]*?\}/)
  assert.ok(expandedLegendMatch, 'expected expanded legend border-mask rule')
  assert.match(expandedLegendMatch[0], /background:\s*var\(--dsw-specific-sidebar-fill/, 'expanded legend should mask the top border with sidebar fill')

  const bodyCssMatch = sidebarCss.match(/\.uaw-ws-section-body\s*\{[\s\S]*?\}/)
  assert.ok(bodyCssMatch, 'expected .uaw-ws-section-body CSS rule')
  assert.match(bodyCssMatch[0], /padding-left:\s*0;/, 'workspace section body should not add extra left padding inside the bordered frame')
})

test('buildChangedFilesTree builds compact VS Code folder hierarchy for modified files only', () => {
  const tree = buildChangedFilesTree([
    { key: '1', path: 'adapters/robodojo/env.py', relPath: 'adapters/robodojo/env.py' },
    { key: '2', path: 'adapters/robotwin/env.py', relPath: 'adapters/robotwin/env.py' },
    { key: '3', path: 'adapters/__init__.py', relPath: 'adapters/__init__.py' },
    { key: '4', path: 'demos/common/robot_harness/actions.py', relPath: 'demos/common/robot_harness/actions.py' },
    { key: '5', path: 'demos/common/robot_harness/adapter.py', relPath: 'demos/common/robot_harness/adapter.py' },
    { key: '6', path: 'demos/consumer/expert_replay/assets/trace.json', relPath: 'demos/consumer/expert_replay/assets/trace.json' },
    { key: '7', path: 'README.md', relPath: 'README.md' },
  ])

  assert.deepEqual(
    tree.map((n) => `${n.kind}:${n.name}`),
    ['dir:adapters', 'dir:demos', 'file:README.md'],
  )
  assert.equal(tree[0].fileCount, 3)
  assert.deepEqual(
    tree[0].children.map((n) => `${n.kind}:${n.name}`),
    ['dir:robodojo', 'dir:robotwin', 'file:__init__.py'],
  )
  // Single-child chains collapse into VS Code compact folders
  assert.deepEqual(
    tree[1].children.map((n) => `${n.kind}:${n.name}`),
    ['dir:common/robot_harness', 'dir:consumer/expert_replay/assets'],
  )
  assert.deepEqual(tree[1].children[0].segments, ['common', 'robot_harness'])
  assert.equal(tree[1].children[0].fileCount, 2)
  assert.deepEqual(tree[1].children[0].filePaths, [
    'demos/common/robot_harness/actions.py',
    'demos/common/robot_harness/adapter.py',
  ])
})

test('buildSplitDiffRows aligns deletions and additions side by side', () => {
  const rows = buildSplitDiffRows([
    { kind: 'hunk', text: '@@ -1,3 +1,4 @@' },
    { kind: 'ctx', oldNo: '1', newNo: '1', text: 'const a = 1' },
    { kind: 'del', oldNo: '2', newNo: '', text: 'const b = 2' },
    { kind: 'add', oldNo: '', newNo: '2', text: 'const b = 20' },
    { kind: 'add', oldNo: '', newNo: '3', text: 'const c = 30' },
  ])

  assert.equal(rows.length, 4)
  assert.equal(rows[0].kind, 'hunk')
  assert.equal(rows[1].left.text, 'const a = 1')
  assert.equal(rows[1].right.text, 'const a = 1')
  assert.equal(rows[2].left.kind, 'del')
  assert.equal(rows[2].right.kind, 'add')
  assert.equal(rows[3].left.kind, 'empty')
  assert.equal(rows[3].right.text, 'const c = 30')
})

test('computeInspectorResizeOutcome allows expanding beyond 720px and snaps to focusMode when hiding chat', () => {
  const narrow = computeInspectorResizeOutcome({ desiredWidth: 400, availableBodyWidth: 1400 })
  assert.equal(narrow.focusMode, false)
  assert.equal(narrow.isWide, false)
  assert.equal(narrow.width, 400)

  const wide = computeInspectorResizeOutcome({ desiredWidth: 960, availableBodyWidth: 1400 })
  assert.equal(wide.focusMode, false)
  assert.equal(wide.isWide, true)
  assert.equal(wide.width, 960)

  const focus = computeInspectorResizeOutcome({ desiredWidth: 1220, availableBodyWidth: 1400 })
  assert.equal(focus.focusMode, true)
  assert.equal(focus.isWide, true)
})

test('inspectGitWorkspace enriches linked worktrees with live dirty/staged/unstaged counts', async () => {
  const base = await mkdtemp(join(tmpdir(), 'uaw-git-wt-summary-'))
  const repo = join(base, 'main-repo')
  const wtDir = join(base, 'wt-feature')
  try {
    await mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    await writeFile(join(repo, 'app.py'), 'print(1)\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })

    execFileSync('git', ['worktree', 'add', '-b', 'feat/wt-test', wtDir], { cwd: repo })
    await writeFile(join(wtDir, 'staged.py'), 'x = 1\n', 'utf8')
    execFileSync('git', ['add', 'staged.py'], { cwd: wtDir })
    await writeFile(join(wtDir, 'app.py'), 'print(2)\n', 'utf8')
    await writeFile(join(wtDir, 'notes.md'), '# todo\n', 'utf8')

    const info = await inspectGitWorkspace(repo)
    assert.equal(info.isGitRepo, true)
    assert.equal(info.worktrees.length, 2)
    const primary = info.worktrees.find((w) => w.isPrimary)
    const linked = info.worktrees.find((w) => w.branch === 'feat/wt-test')
    assert.ok(primary, 'expected primary worktree entry')
    assert.equal(primary.dirtyCount, 0)
    assert.ok(linked, 'expected linked worktree entry')
    assert.equal(linked.dirtyCount, 3)
    assert.equal(linked.stagedCount, 1)
    assert.equal(linked.unstagedCount, 1)
    assert.equal(linked.untrackedCount, 1)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('search matcher, glob filters, grouped results, and Quick Open query parser work accurately', () => {
  const mWord = compileSearchMatcher('foo', { caseSensitive: true, wholeWord: true, regex: false })
  assert.equal(mWord.ok, true)
  const ranges = findLineMatchRanges('foo foobar Foo foo', mWord.regex)
  assert.deepEqual(ranges, [
    { start: 0, end: 3 },
    { start: 15, end: 18 },
  ])
  const html = renderHighlightedMatchLine('foo <bar> foo', [
    { start: 0, end: 3 },
    { start: 10, end: 13 },
  ], 1)
  assert.match(html, /<mark class="uaw-code-find-hl">foo<\/mark> &lt;bar&gt; <mark class="uaw-code-find-hl is-current">foo<\/mark>/)

  const bad = compileSearchMatcher('[unclosed', { regex: true })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /正则/)

  assert.equal(matchesFileGlobFilter('src/core/env.py', '*.py, docs/**', '*.test.*'), true)
  assert.equal(matchesFileGlobFilter('src/core/env.js', '*.py, docs/**', ''), false)
  assert.equal(matchesFileGlobFilter('src/core/env.test.py', '*.py', '*.test.*'), false)
  assert.equal(matchesFileGlobFilter('dist/bundle.py', '*.py', 'dist/**'), false)

  const grouped = groupGrepMatchesByFile(
    [
      { path: 'src/b.py', line: 10, text: 'hello' },
      { path: 'src/a.py', line: 2, text: 'hello 1' },
      { path: 'src/a.py', line: 8, text: 'hello 2' },
    ],
    '/repo',
    '/repo',
  )
  assert.deepEqual(
    grouped.map((g) => `${g.relPath}:${g.matches.length}`),
    ['src/a.py:2', 'src/b.py:1'],
  )

  assert.deepEqual(parseQuickOpenQuery(':128'), { fileQuery: '', line: 128, isLineOnly: true })
  assert.deepEqual(parseQuickOpenQuery('src/app.js:42'), { fileQuery: 'src/app.js', line: 42, isLineOnly: false })
  assert.deepEqual(parseQuickOpenQuery('README.md'), { fileQuery: 'README.md', line: null, isLineOnly: false })
})

test('grepWorkspaceFiles supports regex, wholeWord, include/exclude globs, untracked files, and match ranges', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'uaw-grep-rich-'))
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    await mkdir(join(repo, 'src'), { recursive: true })
    await mkdir(join(repo, 'tests'), { recursive: true })
    await writeFile(join(repo, 'src', 'engine.py'), 'def step_token():\n    token = 42\n    tokenize = 99\n', 'utf8')
    await writeFile(join(repo, 'tests', 'engine.test.py'), 'assert token == 42\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })
    // Untracked file should also be found by global search
    await writeFile(join(repo, 'src', 'draft.md'), 'Draft token note\n', 'utf8')

    // Whole word + exclude tests/**
    const wordRes = await grepWorkspaceFiles({
      cwd: repo,
      query: 'token',
      wholeWord: true,
      exclude: 'tests/**',
    })
    assert.equal(wordRes.fileCount, 2)
    assert.equal(wordRes.matches.length, 2)
    assert.ok(wordRes.matches.some((m) => m.path === 'src/engine.py' && m.line === 2))
    assert.ok(wordRes.matches.some((m) => m.path === 'src/draft.md' && m.line === 1))
    assert.ok(wordRes.matches.every((m) => Array.isArray(m.ranges) && m.ranges.length > 0))

    // Regex + include *.py
    const regexRes = await grepWorkspaceFiles({
      cwd: repo,
      query: 'token[a-z]*\\s*=\\s*[0-9]+',
      regex: true,
      include: '*.py',
    })
    assert.equal(regexRes.fileCount, 1)
    assert.equal(regexRes.matches.length, 2)

    // Invalid regex returns clear error
    await assert.rejects(
      () => grepWorkspaceFiles({ cwd: repo, query: '(broken', regex: true }),
      /正则表达式无效/,
    )
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})
