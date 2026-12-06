import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getGitCommitDetail,
  getGitFileDiff,
  inspectGitWorkspace,
  listWorkspaceDirs,
  readFilePreview,
  readUploadedAsset,
  saveUploadedAttachment,
  searchWorkspaceFiles,
} from '../agent-hub/workspace-fs.mjs'
import { shellQuote } from '../agent-hub/jsonrpc.mjs'
import { parseFileLocation } from '../workspace/uaw-api.mjs'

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
  canonicalProjectPath,
  deriveProjectGroups,
  requiredWatermark,
  UNGROUPED_KEY,
  watermarkRows,
} from '../workspace/uaw-project-tree.mjs'
import { segmentTurnItems, summarizeProcessRun } from '../workspace/uaw-timeline-groups.mjs'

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

  const tree = deriveProjectGroups(sessions, { homeDir: home, groupBy: 'workspace-tree', activeSessionKey: 'codex:local:c2' })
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

  // Watermark slicing & auto-raise for active session at index 7
  const many = Array.from({ length: 12 }, (_, i) => ({ sessionKey: `s-${i}`, status: 'idle' }))
  assert.equal(watermarkRows(many, 5).rows.length, 5)
  assert.equal(watermarkRows(many, 5).hiddenCount, 7)
  assert.equal(requiredWatermark(many, 's-7'), 8)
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
