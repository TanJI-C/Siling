import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AGENT_WORKSPACE_STORAGE_KEYS,
  normalizePrimaryHistoryUpdate,
  readActiveByWorkspace,
  readPrimaryHistoryByWorkspace,
  readRuntimeScopeMap,
  readSessionString,
  readSharedSessions,
  shouldApplyHistoryChat,
  shouldRetainPrimaryHistory,
  writeActiveByWorkspace,
  writePrimaryHistoryByWorkspace,
  writeRuntimeScopeMap,
  writeSessionString,
  writeSharedSessions,
} from '../workspace/shell/agent-workspace-state.mjs'

function makeMemoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => {
      data.set(k, String(v))
    },
    removeItem: (k) => {
      data.delete(k)
    },
  }
}

test('active tab per workspace persists and falls back safely on bad JSON', () => {
  const storage = makeMemoryStorage()
  assert.deepEqual(readActiveByWorkspace(storage), { library: 'main', personal: 'main' })

  writeActiveByWorkspace({ library: 'history', personal: 'personal-general' }, storage)
  assert.deepEqual(readActiveByWorkspace(storage), {
    library: 'history',
    personal: 'personal-general',
  })

  storage.setItem(AGENT_WORKSPACE_STORAGE_KEYS.activeByWorkspace, '{broken')
  assert.deepEqual(readActiveByWorkspace(storage), { library: 'main', personal: 'main' })
})

test('primary history override persists per workspace and ignores invalid entries', () => {
  const storage = makeMemoryStorage()
  const clipSession = {
    id: 'agy-clip-1',
    sessionKey: 'antigravity:local:agy-clip-1',
    providerId: 'antigravity',
    existing: true,
    root: '/repo/Data',
    workspaceOrigin: {
      workspace: 'library',
      module: 'clip',
      label: 'Library · 剪藏',
      entityId: 'clip-basket-1',
      entityTitle: '飞书',
    },
    title: '小红书链接梳理',
    module: 'clip',
    entityId: 'clip-basket-1',
  }

  writePrimaryHistoryByWorkspace(
    {
      library: clipSession,
      personal: { id: 'missing-key' },
    },
    storage,
  )

  const loaded = readPrimaryHistoryByWorkspace(storage)
  assert.deepEqual(loaded.library, clipSession)
  assert.equal(loaded.personal, null)
})

test('shouldRetainPrimaryHistory keeps override across remount before desk registers', () => {
  const clipOverride = {
    sessionKey: 'antigravity:local:agy-clip-1',
    module: 'clip',
    entityId: 'clip-basket-1',
  }

  // Remount render 1: ResearchDesk has not yet called registerPrimary -> ownerWorkspace is ''
  assert.equal(
    shouldRetainPrimaryHistory(clipOverride, { ownerWorkspace: '', kind: 'catalog', paperId: '' }, 'library'),
    true,
  )

  // Library -> 个人管家 flip before PersonalDesk registers -> still retained for library
  assert.equal(
    shouldRetainPrimaryHistory(clipOverride, { ownerWorkspace: 'personal', kind: 'personal', paperId: '' }, 'library'),
    true,
  )

  // Same module registered -> retained
  assert.equal(
    shouldRetainPrimaryHistory(clipOverride, { ownerWorkspace: 'library', kind: 'clip', paperId: '' }, 'library'),
    true,
  )

  // User navigates inside Library from clip -> notes -> cleared cleanly
  assert.equal(
    shouldRetainPrimaryHistory(clipOverride, { ownerWorkspace: 'library', kind: 'notes', paperId: '' }, 'library'),
    false,
  )

  // Paper entity scoping: same paper retained, different paper cleared
  const paperOverride = {
    sessionKey: 'codex:local:paper-a',
    module: 'paper',
    entityId: 'paper-A',
  }
  assert.equal(
    shouldRetainPrimaryHistory(paperOverride, { ownerWorkspace: 'library', kind: 'paper', paperId: 'paper-A' }, 'library'),
    true,
  )
  assert.equal(
    shouldRetainPrimaryHistory(paperOverride, { ownerWorkspace: 'library', kind: 'paper', paperId: 'paper-B' }, 'library'),
    false,
  )
})

test('normalizePrimaryHistoryUpdate tracks branched/forked successor sessions', () => {
  const prev = {
    id: 'old-1',
    sessionKey: 'antigravity:local:old-1',
    providerId: 'antigravity',
    existing: true,
    root: '/repo/Data',
    title: '原始剪藏讨论',
    module: 'clip',
    entityId: 'clip-basket-1',
    workspaceOrigin: { workspace: 'library', module: 'clip', label: 'Library · 剪藏' },
  }
  const updated = normalizePrimaryHistoryUpdate(prev, {
    sessionKey: 'antigravity:local:fork-2',
    providerId: 'antigravity',
    title: '分支讨论',
    cwd: '/repo/Data',
  })
  assert.equal(updated.sessionKey, 'antigravity:local:fork-2')
  assert.equal(updated.id, 'fork-2')
  assert.equal(updated.module, 'clip')
  assert.equal(updated.entityId, 'clip-basket-1')
  assert.equal(updated.title, '分支讨论')
})

test('runtime scope map persists, rejects mismatched providers, and enforces LRU cap', () => {
  const storage = makeMemoryStorage()
  const map = new Map()
  for (let i = 0; i < 5; i++) {
    map.set(`id:siling-clip-${i}::antigravity`, `antigravity:local:s-${i}`)
  }
  writeRuntimeScopeMap(map, storage, 3)
  const loaded = readRuntimeScopeMap(storage, 3)
  assert.equal(loaded.size, 3)
  assert.equal(loaded.has('id:siling-clip-0::antigravity'), false)
  assert.equal(loaded.has('id:siling-clip-1::antigravity'), false)
  assert.equal(loaded.get('id:siling-clip-4::antigravity'), 'antigravity:local:s-4')

  storage.setItem(
    AGENT_WORKSPACE_STORAGE_KEYS.runtimeScopes,
    JSON.stringify([
      ['id:a::antigravity', 'codex:local:wrong-provider'],
      ['id:b::dsh', 'dsh:local:ignored'],
      ['id:c::codex', 'codex:local:ok'],
    ]),
  )
  const validated = readRuntimeScopeMap(storage)
  assert.equal(validated.size, 1)
  assert.equal(validated.get('id:c::codex'), 'codex:local:ok')
})

test('shared sessions map filters unknown tabs and preserves valid history/catalog rows', () => {
  const storage = makeMemoryStorage()
  writeSharedSessions(
    {
      history: {
        id: 'h1',
        sessionKey: 'codex:local:h1',
        existing: true,
        title: '跨模块历史',
        workspaceOrigin: { workspace: 'library', module: 'notes', label: 'Library · 笔记' },
      },
      catalog: { id: 'siling-catalog-1', root: '/repo/Data' },
      general: { id: 'library-general-draft', providerId: 'antigravity', draft: true, root: '/repo/Data' },
      bogusTab: { id: 'ignored' },
    },
    storage,
  )
  const loaded = readSharedSessions(storage)
  assert.equal(loaded.history.sessionKey, 'codex:local:h1')
  assert.equal(loaded.history.providerId, 'codex')
  assert.equal(loaded.catalog.id, 'siling-catalog-1')
  assert.equal(loaded.general.draft, true)
  assert.equal(loaded.general.sessionKey, undefined)
  assert.equal('bogusTab' in loaded, false)
})

test('shouldApplyHistoryChat skips re-applying identical historyChat on remount', () => {
  const tracker = { library: '', personal: '' }
  assert.equal(shouldApplyHistoryChat('siling-catalog-1', tracker, 'library'), true)
  assert.equal(shouldApplyHistoryChat('siling-catalog-1', tracker, 'library'), false)
  assert.equal(shouldApplyHistoryChat('siling-catalog-2', tracker, 'library'), true)
  assert.equal(shouldApplyHistoryChat('', tracker, 'library'), false)
})

test('session string helpers survive storage errors gracefully', () => {
  const storage = makeMemoryStorage()
  writeSessionString('siling.area.x.clipChat', 'siling-clip-123', storage)
  assert.equal(readSessionString('siling.area.x.clipChat', storage), 'siling-clip-123')
  writeSessionString('siling.area.x.clipChat', '', storage)
  assert.equal(readSessionString('siling.area.x.clipChat', storage), '')

  const broken = {
    getItem() {
      throw new Error('blocked')
    },
    setItem() {
      throw new Error('quota')
    },
    removeItem() {
      throw new Error('blocked')
    },
  }
  assert.equal(readSessionString('k', broken), '')
  assert.doesNotThrow(() => writeSessionString('k', 'v', broken))
})
