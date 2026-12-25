/**
 * Persistent UAW Overlay Store.
 *
 * Stores ONLY cross-agent workspace metadata that native runtimes do not own:
 * - pinned / overlay-archived / custom alias / tags per sessionKey
 * - cross-agent handoff lineage (`handoffFrom` / `handoffTo`)
 * - remote server target profiles (SSH / Codex WS; never stores plaintext secrets)
 * - recent working directories & default workspace preferences
 */

import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const MAX_CONSULT_HISTORY = 50
const INHERITED_TURNS_CACHE_MAX = 4
const STALE_TMP_AGE_MS = 60 * 60 * 1000
const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES'])
const STORE_TMP_RE = /^store\.json\.(\d+)\.(\d+)(?:\.\d+)?\.tmp$/

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function atomicWriteFile(file, content, { mode = 0o600, seq = 0 } = {}) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${seq}.tmp`
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode })
    const backoffs = [25, 60, 120]
    let lastErr = null
    for (let attempt = 0; attempt <= backoffs.length; attempt++) {
      try {
        await rename(tmp, file)
        return
      } catch (err) {
        lastErr = err
        if (attempt < backoffs.length && TRANSIENT_RENAME_ERRORS.has(err?.code)) {
          await sleep(backoffs[attempt])
          continue
        }
        throw err
      }
    }
    throw lastErr
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

export function normalizeWorkspacePath(rawPath = '') {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  let expanded = s
  if (expanded === '~') expanded = homedir()
  else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = join(homedir(), expanded.slice(2))
  }
  const unified = expanded.replace(/\\/g, '/')
  const resolved = resolve(unified)
  if (resolved === '/') return '/'
  return resolved.replace(/\/+$/, '')
}

export function normalizeRemoteWorkspacePath(rawPath = '') {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  const unified = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (unified === '/') return '/'
  return unified.replace(/\/+$/, '')
}

function dedupeWorkspacePaths(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const norm = normalizeWorkspacePath(item)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
  }
  return out
}

function dedupeRemoteWorkspaces(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const targetId = String(item.targetId || '').trim()
    const path = normalizeRemoteWorkspacePath(item.path)
    if (!targetId || targetId === 'local' || !path) continue
    const key = `${targetId}:${path}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ targetId, path })
  }
  return out
}

export const BUILTIN_LOCAL_TARGET = Object.freeze({
  id: 'local',
  name: '本机 (Local)',
  kind: 'local',
  builtin: true,
})

function sanitizeModelEffortsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    const model = String(k || '').trim()
    const effort = String(v || '').trim()
    if (model && effort) out[model] = effort
  }
  return out
}

function sanitizeInitialModelConfigs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim()
    if (!key || !v || typeof v !== 'object' || Array.isArray(v)) continue
    const model = typeof v.model === 'string' ? v.model.trim() : ''
    const effort = typeof v.effort === 'string' ? v.effort.trim() : ''
    const modelEfforts = sanitizeModelEffortsMap(v.modelEfforts)
    if (!model && !effort && Object.keys(modelEfforts).length === 0) continue
    out[key] = {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(Object.keys(modelEfforts).length > 0 ? { modelEfforts } : {}),
      ...(typeof v.updatedAt === 'string' && v.updatedAt ? { updatedAt: v.updatedAt } : {}),
    }
  }
  return out
}

const DEFAULT_DATA = () => ({
  version: 2,
  sessions: {},
  targets: {},
  worktrees: {},
  bots: {},
  automations: {},
  items: {},
  nextItemNumber: 1,
  recentCwds: [],
  customWorkspaces: [],
  hiddenWorkspaces: [],
  customRemoteWorkspaces: [],
  hiddenRemoteWorkspaces: [],
  companionToken: '',
  consultHistory: [],
  preferences: {
    defaultProviderId: 'dsh',
    defaultTargetId: 'local',
    defaultCwd: '',
    detailMode: 'standard',
    defaultPermissionProfile: 'default',
    initialModelConfigs: {},
  },
})

export class UawStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'store.json')
    this.inheritedTurnsDir = join(dir, 'inherited-turns')
    this.data = DEFAULT_DATA()
    this.loaded = false
    this._loadPromise = null
    this._saveDirty = false
    this._saveLoop = null
    this._tmpSeq = 0
    /** @type {Map<string, object[]>} Bounded LRU cache of offloaded inheritedTurns */
    this._inheritedTurnsCache = new Map()
  }

  _inheritedTurnsFile(sessionKey) {
    const hash = createHash('sha1').update(String(sessionKey)).digest('hex')
    return join(this.inheritedTurnsDir, `${hash}.json`)
  }

  _cacheInheritedTurns(sessionKey, turns) {
    if (!sessionKey) return
    if (this._inheritedTurnsCache.has(sessionKey)) {
      this._inheritedTurnsCache.delete(sessionKey)
    }
    this._inheritedTurnsCache.set(sessionKey, turns)
    while (this._inheritedTurnsCache.size > INHERITED_TURNS_CACHE_MAX) {
      const oldest = this._inheritedTurnsCache.keys().next().value
      if (oldest === undefined) break
      this._inheritedTurnsCache.delete(oldest)
    }
  }

  async _writeInheritedTurnsFile(sessionKey, turns) {
    if (!sessionKey) return
    const fp = this._inheritedTurnsFile(sessionKey)
    if (!Array.isArray(turns) || turns.length === 0) {
      this._inheritedTurnsCache.delete(sessionKey)
      await unlink(fp).catch((err) => {
        if (err?.code !== 'ENOENT') {
          console.error(`[UawStore] Failed to remove inheritedTurns file ${fp}:`, err)
        }
      })
      return
    }
    await atomicWriteFile(fp, JSON.stringify(turns), { mode: 0o600, seq: ++this._tmpSeq })
    this._cacheInheritedTurns(sessionKey, turns)
  }

  async getInheritedTurns(sessionKey) {
    await this.load()
    if (!sessionKey) return []
    if (this._inheritedTurnsCache.has(sessionKey)) {
      const cached = this._inheritedTurnsCache.get(sessionKey)
      this._cacheInheritedTurns(sessionKey, cached)
      return cached
    }
    const meta = this.data.sessions[sessionKey]
    if (Array.isArray(meta?.inheritedTurns)) {
      this._cacheInheritedTurns(sessionKey, meta.inheritedTurns)
      return meta.inheritedTurns
    }
    if (!meta?.hasInheritedTurns) return []
    const fp = this._inheritedTurnsFile(sessionKey)
    try {
      const raw = await readFile(fp, 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        this._cacheInheritedTurns(sessionKey, parsed)
        return parsed
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error(`[UawStore] Failed to read inheritedTurns for ${sessionKey}:`, err)
      }
    }
    return []
  }

  getInheritedTurnsSync(sessionKey) {
    if (!sessionKey) return []
    if (this._inheritedTurnsCache.has(sessionKey)) {
      const cached = this._inheritedTurnsCache.get(sessionKey)
      this._cacheInheritedTurns(sessionKey, cached)
      return cached
    }
    const meta = this.data.sessions[sessionKey]
    if (Array.isArray(meta?.inheritedTurns)) {
      this._cacheInheritedTurns(sessionKey, meta.inheritedTurns)
      return meta.inheritedTurns
    }
    if (!meta?.hasInheritedTurns) return []
    const fp = this._inheritedTurnsFile(sessionKey)
    try {
      const raw = readFileSync(fp, 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        this._cacheInheritedTurns(sessionKey, parsed)
        return parsed
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error(`[UawStore] Failed to read inheritedTurns sync for ${sessionKey}:`, err)
      }
    }
    return []
  }

  async _cleanupStaleTempFiles() {
    let entries = []
    try {
      entries = await readdir(this.dir)
    } catch {
      return
    }
    const now = Date.now()
    for (const name of entries) {
      const match = STORE_TMP_RE.exec(name)
      if (!match) continue
      const pid = Number(match[1])
      if (pid === process.pid) continue
      const fp = join(this.dir, name)
      try {
        if (!isPidAlive(pid)) {
          await unlink(fp).catch(() => {})
          continue
        }
        const st = await stat(fp)
        if (now - st.mtimeMs > STALE_TMP_AGE_MS) {
          await unlink(fp).catch(() => {})
        }
      } catch {}
    }
  }

  async _migrateInlineInheritedTurns() {
    let dirty = false
    for (const [sessionKey, meta] of Object.entries(this.data.sessions || {})) {
      if (!meta || typeof meta !== 'object') continue
      const hasInlineProp = Object.prototype.hasOwnProperty.call(meta, 'inheritedTurns')
      if (meta.supersededBy && (hasInlineProp || meta.hasInheritedTurns)) {
        await this._writeInheritedTurnsFile(sessionKey, [])
        delete meta.inheritedTurns
        delete meta.hasInheritedTurns
        dirty = true
        continue
      }
      if (!hasInlineProp) continue
      if (!Array.isArray(meta.inheritedTurns) || meta.inheritedTurns.length === 0) {
        delete meta.inheritedTurns
        if (!Array.isArray(meta.inheritedTurns)) {
          delete meta.hasInheritedTurns
        }
        dirty = true
        continue
      }
      try {
        await this._writeInheritedTurnsFile(sessionKey, meta.inheritedTurns)
        delete meta.inheritedTurns
        meta.hasInheritedTurns = true
        dirty = true
      } catch (err) {
        // Keep inline inheritedTurns intact if offload fails so active history is never lost.
        console.error(`[UawStore] Failed to offload inheritedTurns for ${sessionKey}:`, err)
      }
    }
    return dirty
  }

  load() {
    if (this.loaded) return Promise.resolve(this.data)
    if (this._loadPromise) return this._loadPromise
    this._loadPromise = this._doLoad().finally(() => {
      this._loadPromise = null
    })
    return this._loadPromise
  }

  async _doLoad() {
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.data = {
          ...DEFAULT_DATA(),
          ...parsed,
          sessions: parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions) ? parsed.sessions : {},
          targets: parsed.targets && typeof parsed.targets === 'object' && !Array.isArray(parsed.targets) ? parsed.targets : {},
          worktrees: parsed.worktrees && typeof parsed.worktrees === 'object' && !Array.isArray(parsed.worktrees) ? parsed.worktrees : {},
          bots: parsed.bots && typeof parsed.bots === 'object' && !Array.isArray(parsed.bots) ? parsed.bots : {},
          automations: parsed.automations && typeof parsed.automations === 'object' && !Array.isArray(parsed.automations) ? parsed.automations : {},
          items: parsed.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items) ? parsed.items : {},
          nextItemNumber:
            typeof parsed.nextItemNumber === 'number' && parsed.nextItemNumber >= 1
              ? Math.floor(parsed.nextItemNumber)
              : 1,
          recentCwds: Array.isArray(parsed.recentCwds) ? parsed.recentCwds.filter((x) => typeof x === 'string') : [],
          customWorkspaces: dedupeWorkspacePaths(parsed.customWorkspaces),
          hiddenWorkspaces: dedupeWorkspacePaths(parsed.hiddenWorkspaces),
          customRemoteWorkspaces: dedupeRemoteWorkspaces(parsed.customRemoteWorkspaces),
          hiddenRemoteWorkspaces: dedupeRemoteWorkspaces(parsed.hiddenRemoteWorkspaces),
          companionToken: typeof parsed.companionToken === 'string' ? parsed.companionToken.trim() : '',
          consultHistory: Array.isArray(parsed.consultHistory)
            ? parsed.consultHistory.filter((x) => x && typeof x === 'object').slice(0, MAX_CONSULT_HISTORY)
            : [],
          preferences: {
            ...DEFAULT_DATA().preferences,
            ...(parsed.preferences && typeof parsed.preferences === 'object' && !Array.isArray(parsed.preferences)
              ? parsed.preferences
              : {}),
            initialModelConfigs: sanitizeInitialModelConfigs(parsed.preferences?.initialModelConfigs),
          },
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error(`[UawStore] Failed to load ${this.file}; backing up before falling back to defaults:`, err)
        const backup = `${this.file}.corrupt.${Date.now()}.${++this._tmpSeq}`
        await copyFile(this.file, backup).catch(() => {})
      }
    }
    this.loaded = true
    await this._cleanupStaleTempFiles()
    const migrated = await this._migrateInlineInheritedTurns()
    if (migrated) {
      await this.save().catch((err) => {
        console.error(`[UawStore] Failed to persist migrated ${this.file}:`, err)
      })
    }
    return this.data
  }

  save() {
    this._saveDirty = true
    if (this._saveLoop) {
      return this._saveLoop
    }
    // Single-flight coalescing flush: yield one microtask so `this._saveLoop` is assigned
    // before any synchronous throw (e.g. circular JSON) can trigger `finally`, and so
    // back-to-back calls in the same turn coalesce into one lazy serialization + write.
    const loop = (async () => {
      let lastError = null
      try {
        await Promise.resolve()
        while (this._saveDirty) {
          this._saveDirty = false
          try {
            const sessionCount = Object.keys(this.data.sessions || {}).length
            const snapshot = sessionCount > 10 ? JSON.stringify(this.data) : JSON.stringify(this.data, null, 2)
            await atomicWriteFile(this.file, snapshot, { mode: 0o600, seq: ++this._tmpSeq })
            lastError = null
          } catch (err) {
            lastError = err
            console.error(`[UawStore] Failed to save ${this.file}:`, err)
          }
        }
        if (lastError) throw lastError
      } finally {
        if (this._saveLoop === loop) this._saveLoop = null
      }
    })()
    this._saveLoop = loop
    return loop
  }

  getSessionMeta(sessionKey) {
    return this.data.sessions[sessionKey] || null
  }

  async patchSessionMeta(sessionKey, patch) {
    await this.load()
    const hasInheritedTurnsPatch =
      patch != null && Object.prototype.hasOwnProperty.call(patch, 'inheritedTurns')
    const cleanPatch = patch && typeof patch === 'object' ? { ...patch } : {}
    if (hasInheritedTurnsPatch) {
      delete cleanPatch.inheritedTurns
    }
    const prev = this.data.sessions[sessionKey] || {}
    const next = {
      ...prev,
      ...cleanPatch,
      updatedAt: new Date().toISOString(),
    }
    for (const [k, v] of Object.entries(cleanPatch)) {
      if (v === undefined) delete next[k]
    }
    delete next.inheritedTurns
    if (next.supersededBy) {
      if (hasInheritedTurnsPatch || prev.hasInheritedTurns || Object.prototype.hasOwnProperty.call(prev, 'inheritedTurns')) {
        await this._writeInheritedTurnsFile(sessionKey, [])
      }
      delete next.hasInheritedTurns
    } else if (hasInheritedTurnsPatch) {
      if (Array.isArray(patch.inheritedTurns) && patch.inheritedTurns.length > 0) {
        await this._writeInheritedTurnsFile(sessionKey, patch.inheritedTurns)
        next.hasInheritedTurns = true
      } else {
        await this._writeInheritedTurnsFile(sessionKey, [])
        delete next.hasInheritedTurns
      }
    }
    this.data.sessions[sessionKey] = next
    await this.save()
    return next
  }

  async recordHandoff({ fromSessionKey, fromProviderId, fromTitle, toSessionKey, toProviderId, toTitle, mode }) {
    await this.load()
    const createdAt = new Date().toISOString()
    const toMeta = this.data.sessions[toSessionKey] || {}
    this.data.sessions[toSessionKey] = {
      ...toMeta,
      handoffFrom: {
        sessionKey: fromSessionKey,
        providerId: fromProviderId,
        title: fromTitle || '',
        mode: mode || 'full_recent',
        createdAt,
      },
      updatedAt: createdAt,
    }
    const fromMeta = this.data.sessions[fromSessionKey] || {}
    const list = Array.isArray(fromMeta.handoffTo) ? fromMeta.handoffTo : []
    this.data.sessions[fromSessionKey] = {
      ...fromMeta,
      handoffTo: [
        ...list.filter((item) => item.sessionKey !== toSessionKey),
        {
          sessionKey: toSessionKey,
          providerId: toProviderId,
          title: toTitle || '',
          mode: mode || 'full_recent',
          createdAt,
        },
      ],
      updatedAt: createdAt,
    }
    await this.save()
  }

  listTargets() {
    const custom = Object.values(this.data.targets || {}).sort((a, b) =>
      String(a.name || a.id).localeCompare(String(b.name || b.id)),
    )
    return [BUILTIN_LOCAL_TARGET, ...custom]
  }

  getTarget(targetId = 'local') {
    if (!targetId || targetId === 'local') return BUILTIN_LOCAL_TARGET
    return this.data.targets[targetId] || null
  }

  async upsertTarget(target) {
    await this.load()
    const id = String(target.id || '').trim()
    if (!id || id === 'local' || !/^[a-z0-9][a-z0-9-_]{0,39}$/.test(id)) {
      throw new Error('目标 ID 仅支持小写字母、数字、短横线或下划线，且不能为 local')
    }
    if (!['ssh', 'ws'].includes(target.kind)) {
      throw new Error('目标类型仅支持 ssh 或 ws')
    }
    if (target.kind === 'ssh' && !String(target.host || '').trim()) {
      throw new Error('SSH 目标需要填写主机地址或 SSH config 别名')
    }
    if (target.kind === 'ws' && !/^wss?:\/\//i.test(String(target.wsUrl || '').trim())) {
      throw new Error('WebSocket 目标需要以 ws:// 或 wss:// 开头')
    }
    const rawAgyAppDataDir = String(target.agyAppDataDir || '').trim()
    const agyAppDataDir =
      !rawAgyAppDataDir || rawAgyAppDataDir.toLowerCase() === 'auto' ? '' : rawAgyAppDataDir
    if (agyAppDataDir && !/^[A-Za-z0-9._-]{1,64}$/.test(agyAppDataDir)) {
      throw new Error('Antigravity 数据目录仅支持字母、数字、点、短横线或下划线（如 antigravity 或 antigravity-cli）')
    }
    const clean = {
      id,
      name: String(target.name || id).trim().slice(0, 80),
      kind: target.kind,
      host: target.kind === 'ssh' ? String(target.host).trim() : '',
      user: target.kind === 'ssh' ? String(target.user || '').trim() : '',
      port: target.kind === 'ssh' && target.port ? Number(target.port) || 22 : null,
      identityFile: target.kind === 'ssh' ? String(target.identityFile || '').trim() : '',
      remoteCwd: String(target.remoteCwd || '').trim(),
      codexBin: String(target.codexBin || '').trim(),
      agyBin: String(target.agyBin || '').trim(),
      agyAppDataDir: target.kind === 'ssh' ? agyAppDataDir : '',
      wsUrl: target.kind === 'ws' ? String(target.wsUrl).trim() : '',
      wsTokenEnv: target.kind === 'ws' ? String(target.wsTokenEnv || '').trim() : '',
      updatedAt: new Date().toISOString(),
    }
    this.data.targets[id] = clean
    await this.save()
    return clean
  }

  async deleteTarget(targetId) {
    await this.load()
    if (!targetId || targetId === 'local') throw new Error('不能删除内置本机目标')
    delete this.data.targets[targetId]
    this.data.customRemoteWorkspaces = (this.data.customRemoteWorkspaces || []).filter((w) => w.targetId !== targetId)
    this.data.hiddenRemoteWorkspaces = (this.data.hiddenRemoteWorkspaces || []).filter((w) => w.targetId !== targetId)
    await this.save()
  }

  async addRecentCwd(cwd) {
    if (!cwd || typeof cwd !== 'string') return
    const trimmed = cwd.trim()
    if (!trimmed) return
    await this.load()
    this.data.recentCwds = [trimmed, ...this.data.recentCwds.filter((c) => c !== trimmed)].slice(0, 16)
    await this.save()
  }

  listCustomWorkspaces() {
    return [...(this.data.customWorkspaces || [])]
  }

  listHiddenWorkspaces() {
    return [...(this.data.hiddenWorkspaces || [])]
  }

  listCustomRemoteWorkspaces() {
    return (this.data.customRemoteWorkspaces || []).map((w) => ({ ...w }))
  }

  listHiddenRemoteWorkspaces() {
    return (this.data.hiddenRemoteWorkspaces || []).map((w) => ({ ...w }))
  }

  async addRemoteWorkspace(targetId, rawPath) {
    await this.load()
    const cleanTargetId = String(targetId || '').trim()
    if (!cleanTargetId || cleanTargetId === 'local') {
      throw new Error('远程工作区需要指定有效的远程目标 ID')
    }
    const norm = normalizeRemoteWorkspacePath(rawPath)
    if (!norm) throw new Error('远程工作区路径不能为空')
    const same = (w) => w.targetId === cleanTargetId && w.path === norm
    this.data.customRemoteWorkspaces = [
      { targetId: cleanTargetId, path: norm },
      ...(this.data.customRemoteWorkspaces || []).filter((w) => !same(w)),
    ]
    this.data.hiddenRemoteWorkspaces = (this.data.hiddenRemoteWorkspaces || []).filter((w) => !same(w))
    await this.save()
    return {
      targetId: cleanTargetId,
      path: norm,
      customRemoteWorkspaces: this.listCustomRemoteWorkspaces(),
      hiddenRemoteWorkspaces: this.listHiddenRemoteWorkspaces(),
    }
  }

  async removeRemoteWorkspace(targetId, rawPath) {
    await this.load()
    const cleanTargetId = String(targetId || '').trim()
    if (!cleanTargetId || cleanTargetId === 'local') {
      throw new Error('远程工作区需要指定有效的远程目标 ID')
    }
    const norm = normalizeRemoteWorkspacePath(rawPath)
    if (!norm) throw new Error('远程工作区路径不能为空')
    const same = (w) => w.targetId === cleanTargetId && w.path === norm
    this.data.customRemoteWorkspaces = (this.data.customRemoteWorkspaces || []).filter((w) => !same(w))
    this.data.hiddenRemoteWorkspaces = [
      { targetId: cleanTargetId, path: norm },
      ...(this.data.hiddenRemoteWorkspaces || []).filter((w) => !same(w)),
    ]
    await this.save()
    return {
      targetId: cleanTargetId,
      path: norm,
      customRemoteWorkspaces: this.listCustomRemoteWorkspaces(),
      hiddenRemoteWorkspaces: this.listHiddenRemoteWorkspaces(),
    }
  }

  async restoreRemoteWorkspace(targetId, rawPath) {
    await this.load()
    const cleanTargetId = String(targetId || '').trim()
    if (!cleanTargetId || cleanTargetId === 'local') {
      throw new Error('远程工作区需要指定有效的远程目标 ID')
    }
    const norm = normalizeRemoteWorkspacePath(rawPath)
    if (!norm) throw new Error('远程工作区路径不能为空')
    const same = (w) => w.targetId === cleanTargetId && w.path === norm
    this.data.hiddenRemoteWorkspaces = (this.data.hiddenRemoteWorkspaces || []).filter((w) => !same(w))
    if (!(this.data.customRemoteWorkspaces || []).some(same)) {
      this.data.customRemoteWorkspaces = [
        { targetId: cleanTargetId, path: norm },
        ...(this.data.customRemoteWorkspaces || []),
      ]
    }
    await this.save()
    return {
      targetId: cleanTargetId,
      path: norm,
      customRemoteWorkspaces: this.listCustomRemoteWorkspaces(),
      hiddenRemoteWorkspaces: this.listHiddenRemoteWorkspaces(),
    }
  }

  async addCustomWorkspace(rawPath) {
    await this.load()
    const norm = normalizeWorkspacePath(rawPath)
    if (!norm) throw new Error('工作区路径不能为空')
    this.data.customWorkspaces = [norm, ...(this.data.customWorkspaces || []).filter((p) => p !== norm)]
    this.data.hiddenWorkspaces = (this.data.hiddenWorkspaces || []).filter((p) => p !== norm)
    this.data.recentCwds = [norm, ...(this.data.recentCwds || []).filter((c) => normalizeWorkspacePath(c) !== norm)].slice(0, 16)
    await this.save()
    return {
      path: norm,
      customWorkspaces: this.listCustomWorkspaces(),
      hiddenWorkspaces: this.listHiddenWorkspaces(),
    }
  }

  async removeWorkspace(rawPath) {
    await this.load()
    const norm = normalizeWorkspacePath(rawPath)
    if (!norm) throw new Error('工作区路径不能为空')
    this.data.customWorkspaces = (this.data.customWorkspaces || []).filter((p) => p !== norm)
    this.data.hiddenWorkspaces = [norm, ...(this.data.hiddenWorkspaces || []).filter((p) => p !== norm)]
    this.data.recentCwds = (this.data.recentCwds || []).filter((c) => {
      const normC = normalizeWorkspacePath(c)
      return normC !== norm && !(norm !== '/' && normC.startsWith(`${norm}/`))
    })
    await this.save()
    return {
      path: norm,
      customWorkspaces: this.listCustomWorkspaces(),
      hiddenWorkspaces: this.listHiddenWorkspaces(),
    }
  }

  async restoreWorkspace(rawPath) {
    await this.load()
    const norm = normalizeWorkspacePath(rawPath)
    if (!norm) throw new Error('工作区路径不能为空')
    this.data.hiddenWorkspaces = (this.data.hiddenWorkspaces || []).filter((p) => p !== norm)
    if (!(this.data.customWorkspaces || []).includes(norm)) {
      this.data.customWorkspaces = [norm, ...(this.data.customWorkspaces || [])]
    }
    await this.save()
    return {
      path: norm,
      customWorkspaces: this.listCustomWorkspaces(),
      hiddenWorkspaces: this.listHiddenWorkspaces(),
    }
  }

  async updatePreferences(patch) {
    await this.load()
    const cleanPatch = patch && typeof patch === 'object' ? { ...patch } : {}
    if (cleanPatch.initialModelConfigs !== undefined) {
      cleanPatch.initialModelConfigs = sanitizeInitialModelConfigs(cleanPatch.initialModelConfigs)
    }
    this.data.preferences = {
      ...this.data.preferences,
      ...cleanPatch,
    }
    await this.save()
    return this.data.preferences
  }

  getInitialModelConfig(providerId, targetId = 'local') {
    const pid = String(providerId || '').trim()
    if (!pid) return null
    const tid = String(targetId || 'local').trim() || 'local'
    const map = this.data.preferences?.initialModelConfigs
    if (!map || typeof map !== 'object') return null
    const exact = map[`${pid}:${tid}`]
    return exact && typeof exact === 'object' ? { ...exact, modelEfforts: { ...(exact.modelEfforts || {}) } } : null
  }

  async setInitialModelConfig(providerId, targetId = 'local', patch = {}) {
    await this.load()
    const pid = String(providerId || '').trim()
    if (!pid) return null
    const tid = String(targetId || 'local').trim() || 'local'
    const key = `${pid}:${tid}`
    const map =
      this.data.preferences.initialModelConfigs && typeof this.data.preferences.initialModelConfigs === 'object'
        ? this.data.preferences.initialModelConfigs
        : {}
    const prev = map[key] && typeof map[key] === 'object' ? map[key] : {}
    const nextModel = typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : prev.model || ''
    const nextEffort = typeof patch.effort === 'string' && patch.effort.trim() ? patch.effort.trim() : prev.effort || ''
    const nextModelEfforts = {
      ...sanitizeModelEffortsMap(prev.modelEfforts),
      ...sanitizeModelEffortsMap(patch.modelEfforts),
    }
    if (nextModel && nextEffort) {
      nextModelEfforts[nextModel] = nextEffort
    }
    if (!nextModel && !nextEffort && Object.keys(nextModelEfforts).length === 0) {
      return null
    }
    const next = {
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextEffort ? { effort: nextEffort } : {}),
      ...(Object.keys(nextModelEfforts).length > 0 ? { modelEfforts: nextModelEfforts } : {}),
      updatedAt: new Date().toISOString(),
    }
    this.data.preferences.initialModelConfigs = {
      ...map,
      [key]: next,
    }
    await this.save()
    return { ...next, modelEfforts: { ...(next.modelEfforts || {}) } }
  }

  /* --------------------------------------------------------------------------
   * Worktree Metadata (status, checkpoint comment, baseRef, parentWorktreePath)
   * ------------------------------------------------------------------------ */

  getWorktreeMetaMap() {
    return { ...(this.data.worktrees || {}) }
  }

  getWorktreeMeta(worktreePath) {
    const norm = normalizeWorkspacePath(worktreePath)
    return norm ? this.data.worktrees[norm] || null : null
  }

  async upsertWorktreeMeta(worktreePath, patch = {}) {
    await this.load()
    const norm = normalizeWorkspacePath(worktreePath)
    if (!norm) throw new Error('工作树路径不能为空')
    const prev = this.data.worktrees[norm] || {}
    const next = {
      ...prev,
      ...patch,
      path: norm,
      updatedAt: new Date().toISOString(),
    }
    this.data.worktrees[norm] = next
    await this.save()
    return next
  }

  async deleteWorktreeMeta(worktreePath) {
    await this.load()
    const norm = normalizeWorkspacePath(worktreePath)
    if (!norm) return
    if (this.data.worktrees[norm]) {
      delete this.data.worktrees[norm]
      await this.save()
    }
  }

  /* --------------------------------------------------------------------------
   * Persistent Bots Registry
   * ------------------------------------------------------------------------ */

  listBots() {
    return Object.values(this.data.bots || {}).sort((a, b) =>
      String(a.createdAt || '').localeCompare(String(b.createdAt || '')),
    )
  }

  getBot(botId) {
    return botId ? this.data.bots[botId] || null : null
  }

  async upsertBot(bot) {
    await this.load()
    if (!bot?.id) throw new Error('Bot 缺少 ID')
    const now = new Date().toISOString()
    const prev = this.data.bots[bot.id] || {}
    const next = {
      ...prev,
      ...bot,
      createdAt: prev.createdAt || bot.createdAt || now,
      updatedAt: now,
    }
    this.data.bots[bot.id] = next
    await this.save()
    return next
  }

  async deleteBot(botId) {
    await this.load()
    if (!botId || !this.data.bots[botId]) return false
    delete this.data.bots[botId]
    await this.save()
    return true
  }

  /* --------------------------------------------------------------------------
   * Standalone Multi-Agent Automations
   * ------------------------------------------------------------------------ */

  listAutomations() {
    return Object.values(this.data.automations || {}).sort((a, b) =>
      String(a.createdAt || '').localeCompare(String(b.createdAt || '')),
    )
  }

  getAutomation(automationId) {
    return automationId ? this.data.automations[automationId] || null : null
  }

  async upsertAutomation(auto) {
    await this.load()
    if (!auto?.id) throw new Error('自动化任务缺少 ID')
    const now = new Date().toISOString()
    const prev = this.data.automations[auto.id] || {}
    const next = {
      ...prev,
      ...auto,
      createdAt: prev.createdAt || auto.createdAt || now,
      updatedAt: now,
    }
    this.data.automations[auto.id] = next
    await this.save()
    return next
  }

  async deleteAutomation(automationId) {
    await this.load()
    if (!automationId || !this.data.automations[automationId]) return false
    delete this.data.automations[automationId]
    await this.save()
    return true
  }

  /* --------------------------------------------------------------------------
   * Structured Work Items (tracked deliverables & Needs-You decision gates)
   * ------------------------------------------------------------------------ */

  listItems({ ownerBotId = null, sessionKey = null, includeClosed = true } = {}) {
    let rows = Object.values(this.data.items || {})
    if (ownerBotId) rows = rows.filter((it) => it.ownerBotId === ownerBotId)
    if (sessionKey) {
      rows = rows.filter(
        (it) =>
          it.sessionKey === sessionKey ||
          it.parentSessionKey === sessionKey ||
          (Array.isArray(it.links) && it.links.some((l) => l.kind === 'session' && l.ref === sessionKey)),
      )
    }
    if (!includeClosed) {
      rows = rows.filter((it) => it.status !== 'done' && it.status !== 'canceled')
    }
    const statusRank = { needs_you: 0, working: 1, waiting: 2, planned: 3, done: 4, canceled: 5 }
    return rows.sort((a, b) => {
      const ra = statusRank[a.status] ?? 9
      const rb = statusRank[b.status] ?? 9
      if (ra !== rb) return ra - rb
      return Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0)
    })
  }

  getItem(itemIdOrNumber) {
    if (!itemIdOrNumber && itemIdOrNumber !== 0) return null
    if (typeof itemIdOrNumber === 'string' && this.data.items[itemIdOrNumber]) {
      return this.data.items[itemIdOrNumber]
    }
    const num = Number(itemIdOrNumber)
    if (Number.isInteger(num) && num > 0) {
      return Object.values(this.data.items || {}).find((it) => it.number === num) || null
    }
    return null
  }

  async createItem({
    ownerBotId = null,
    sessionKey = null,
    parentSessionKey = null,
    title,
    description = '',
    doneMeans = '',
    status = 'working',
    question = null,
    links = [],
    actor = { kind: 'owner' },
  } = {}) {
    await this.load()
    const cleanTitle = String(title || '').trim().slice(0, 200)
    if (!cleanTitle) throw new Error('工作项标题不能为空')
    const validStatuses = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled']
    const safeStatus = validStatuses.includes(status) ? status : 'working'
    const now = new Date().toISOString()
    const number = this.data.nextItemNumber || 1
    this.data.nextItemNumber = number + 1
    const id = `item-${number}-${Math.random().toString(36).slice(2, 7)}`
    const item = {
      id,
      number,
      ownerBotId: ownerBotId || null,
      sessionKey: sessionKey || null,
      parentSessionKey: parentSessionKey || null,
      title: cleanTitle,
      description: String(description || '').slice(0, 12_000),
      doneMeans: String(doneMeans || '').slice(0, 1500),
      status: safeStatus,
      question: question || null,
      answer: null,
      links: Array.isArray(links) ? links.slice(0, 100) : [],
      events: [
        {
          id: `ev-${Date.now().toString(36)}`,
          kind: 'created',
          actor,
          text: cleanTitle,
          createdAt: now,
        },
      ],
      version: 1,
      createdAt: now,
      updatedAt: now,
      closedAt: safeStatus === 'done' || safeStatus === 'canceled' ? now : null,
    }
    this.data.items[id] = item
    await this.save()
    return item
  }

  async updateItem(itemIdOrNumber, patch = {}, { expectedVersion = null, actor = { kind: 'owner' }, comment = '' } = {}) {
    await this.load()
    const existing = this.getItem(itemIdOrNumber)
    if (!existing) throw new Error(`未找到工作项: ${itemIdOrNumber}`)
    if (expectedVersion != null && Number(expectedVersion) !== existing.version) {
      throw new Error(`工作项 #${existing.number} 已被更新（当前版本 v${existing.version}），请刷新后重试`)
    }
    const validStatuses = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled']
    const now = new Date().toISOString()
    const nextStatus = patch.status && validStatuses.includes(patch.status) ? patch.status : existing.status
    const wasClosed = existing.status === 'done' || existing.status === 'canceled'
    const isNowClosed = nextStatus === 'done' || nextStatus === 'canceled'

    const events = [...(existing.events || [])]
    if (nextStatus !== existing.status) {
      events.push({
        id: `ev-${Date.now().toString(36)}-s`,
        kind: 'status',
        actor,
        from: existing.status,
        to: nextStatus,
        text: comment ? String(comment).slice(0, 4000) : `状态变更为 ${nextStatus}`,
        createdAt: now,
      })
    } else if (comment) {
      events.push({
        id: `ev-${Date.now().toString(36)}-c`,
        kind: 'comment',
        actor,
        text: String(comment).slice(0, 4000),
        createdAt: now,
      })
    }

    const nextLinks = Array.isArray(patch.links) ? patch.links.slice(0, 100) : existing.links || []
    if (patch.addLink && patch.addLink.kind && patch.addLink.ref) {
      const existsLink = nextLinks.some((l) => l.kind === patch.addLink.kind && l.ref === patch.addLink.ref)
      if (!existsLink) nextLinks.push(patch.addLink)
    }

    const next = {
      ...existing,
      title: typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim().slice(0, 200) : existing.title,
      description:
        typeof patch.description === 'string' ? patch.description.slice(0, 12_000) : existing.description,
      doneMeans: typeof patch.doneMeans === 'string' ? patch.doneMeans.slice(0, 1500) : existing.doneMeans,
      status: nextStatus,
      question: patch.question !== undefined ? patch.question : existing.question,
      answer: patch.answer !== undefined ? patch.answer : existing.answer,
      links: nextLinks,
      events: events.slice(-80),
      version: (existing.version || 1) + 1,
      updatedAt: now,
      closedAt: isNowClosed ? existing.closedAt || now : null,
    }
    this.data.items[existing.id] = next
    await this.save()
    return { item: next, justClosed: !wasClosed && isNowClosed }
  }

  async deleteItem(itemIdOrNumber) {
    await this.load()
    const existing = this.getItem(itemIdOrNumber)
    if (!existing) return false
    delete this.data.items[existing.id]
    await this.save()
    return true
  }

  getCompanionToken() {
    return typeof this.data.companionToken === 'string' ? this.data.companionToken : ''
  }

  async ensureCompanionToken() {
    await this.load()
    if (typeof this.data.companionToken === 'string' && /^[a-f0-9]{64}$/i.test(this.data.companionToken)) {
      return this.data.companionToken
    }
    this.data.companionToken = randomBytes(32).toString('hex')
    await this.save()
    return this.data.companionToken
  }

  listConsultHistory(limit = MAX_CONSULT_HISTORY) {
    const cap = Math.max(1, Math.min(MAX_CONSULT_HISTORY, Number(limit) || MAX_CONSULT_HISTORY))
    return (this.data.consultHistory || []).slice(0, cap)
  }

  async appendConsultRecord(record) {
    await this.load()
    const clean = record && typeof record === 'object' ? record : null
    if (!clean) return null
    const rest = (this.data.consultHistory || []).filter((r) => r && r.id !== clean.id)
    this.data.consultHistory = [clean, ...rest].slice(0, MAX_CONSULT_HISTORY)
    await this.save()
    return clean
  }
}
