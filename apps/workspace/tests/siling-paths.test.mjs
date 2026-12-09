import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isLinkedGitWorktree,
  resolveBrowserExtDir,
  resolveCodeRoot,
  resolveDesktopDir,
  resolveDocsDir,
  resolvePythonPath,
  resolveSilingHome,
  resolveSkillsDir,
} from '../siling-paths.mjs'

test('siling-paths resolves both Plan B Monorepo and legacy layouts cleanly without APFS false positives', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'siling-paths-'))
  t.after(() => rm(base, { recursive: true, force: true }))

  // 1. Legacy layout with lowercase data/runtime/siling.db -> SILING_HOME is repo root
  const legacyRepo = join(base, 'LegacyRepo')
  await mkdir(join(legacyRepo, 'code/backend'), { recursive: true })
  await mkdir(join(legacyRepo, 'code/mac-clipper/Sources'), { recursive: true })
  await mkdir(join(legacyRepo, 'data/runtime'), { recursive: true })
  await writeFile(join(legacyRepo, 'data/runtime/siling.db'), '')

  const prevHome = process.env.SILING_HOME
  const prevLib = process.env.SILING_LIBRARY_ROOT
  const prevCode = process.env.SILING_CODE_ROOT
  t.after(() => {
    if (prevHome === undefined) delete process.env.SILING_HOME
    else process.env.SILING_HOME = prevHome
    if (prevLib === undefined) delete process.env.SILING_LIBRARY_ROOT
    else process.env.SILING_LIBRARY_ROOT = prevLib
    if (prevCode === undefined) delete process.env.SILING_CODE_ROOT
    else process.env.SILING_CODE_ROOT = prevCode
  })
  delete process.env.SILING_HOME
  delete process.env.SILING_LIBRARY_ROOT
  delete process.env.SILING_CODE_ROOT

  assert.equal(resolveCodeRoot(join(legacyRepo, 'code/backend')), legacyRepo)
  assert.equal(resolveSilingHome(legacyRepo), legacyRepo)
  assert.equal(resolvePythonPath(legacyRepo, legacyRepo), join(legacyRepo, 'code'))
  assert.equal(resolveDesktopDir(legacyRepo), join(legacyRepo, 'code/mac-clipper'))

  // 2. Plan B Monorepo with <repo>/Data/{data,papers}
  const monoRepo = join(base, 'SilingMono')
  await mkdir(join(monoRepo, 'services/library-api/backend'), { recursive: true })
  await mkdir(join(monoRepo, 'apps/desktop-macos/Sources'), { recursive: true })
  await mkdir(join(monoRepo, 'apps/browser-extension'), { recursive: true })
  await writeFile(join(monoRepo, 'apps/browser-extension/manifest.json'), '{}')
  await mkdir(join(monoRepo, 'docs'), { recursive: true })
  await mkdir(join(monoRepo, 'skills'), { recursive: true })
  await mkdir(join(monoRepo, '.git'), { recursive: true })
  await mkdir(join(monoRepo, 'Data/data/runtime'), { recursive: true })
  await mkdir(join(monoRepo, 'Data/papers'), { recursive: true })

  assert.equal(resolveCodeRoot(join(monoRepo, 'services/library-api')), monoRepo)
  assert.equal(resolveSilingHome(monoRepo), join(monoRepo, 'Data'))
  assert.equal(resolvePythonPath(join(monoRepo, 'Data'), monoRepo), join(monoRepo, 'services/library-api'))
  assert.equal(resolveDocsDir(join(monoRepo, 'Data'), monoRepo), join(monoRepo, 'docs'))
  assert.equal(resolveSkillsDir(join(monoRepo, 'Data'), monoRepo), join(monoRepo, 'skills'))
  assert.equal(resolveDesktopDir(monoRepo), join(monoRepo, 'apps/desktop-macos'))
  assert.equal(resolveBrowserExtDir(monoRepo), join(monoRepo, 'apps/browser-extension'))
  assert.equal(isLinkedGitWorktree(monoRepo, join(monoRepo, 'Data')), false)

  // 3. Linked git worktree (.git is a file with gitdir:)
  const wt = join(base, 'SilingWorktree')
  await mkdir(wt, { recursive: true })
  await writeFile(join(wt, '.git'), `gitdir: ${join(monoRepo, '.git/worktrees/wt')}\n`)
  assert.equal(isLinkedGitWorktree(wt, join(monoRepo, 'Data')), true)

  // 4. Explicit SILING_HOME overrides repo/Data
  const ext = join(base, 'ExternalData')
  await mkdir(ext, { recursive: true })
  process.env.SILING_HOME = ext
  assert.equal(resolveSilingHome(monoRepo), ext)
})
