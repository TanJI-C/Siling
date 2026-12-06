/**
 * Persistent UAW Overlay Store.
 *
 * Stores ONLY cross-agent workspace metadata that native runtimes do not own:
 * - pinned / overlay-archived / custom alias / tags per sessionKey
 * - cross-agent handoff lineage (`handoffFrom` / `handoffTo`)
 * - remote server target profiles (SSH / Codex WS; never stores plaintext secrets)
 * - recent working directories & default workspace preferences
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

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

export const BUILTIN_LOCAL_TARGET = Object.freeze({
  id: 'local',
  name: '本机 (Local)',
  kind: 'local',
  builtin: true,
})

const DEFAULT_DATA = () => ({
  version: 1,
  sessions: {},
  targets: {},
  recentCwds: [],
  customWorkspaces: [],
  hiddenWorkspaces: [],
  preferences: {
    defaultProviderId: 'codex',
    defaultTargetId: 'local',
    defaultCwd: '',
  },
})

export class UawStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'store.json')
    this.data = DEFAULT_DATA()
    this.loaded = false
    this.writeQueue = Promise.resolve()
  }

  async load() {
    if (this.loaded) return this.data
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        this.data = {
          ...DEFAULT_DATA(),
          ...parsed,
          sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
          targets: parsed.targets && typeof parsed.targets === 'object' ? parsed.targets : {},
          recentCwds: Array.isArray(parsed.recentCwds) ? parsed.recentCwds.filter((x) => typeof x === 'string') : [],
          customWorkspaces: dedupeWorkspacePaths(parsed.customWorkspaces),
          hiddenWorkspaces: dedupeWorkspacePaths(parsed.hiddenWorkspaces),
          preferences: {
            ...DEFAULT_DATA().preferences,
            ...(parsed.preferences && typeof parsed.preferences === 'object' ? parsed.preferences : {}),
          },
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Keep safe defaults on corrupt file without losing runtime operation
      }
    }
    this.loaded = true
    return this.data
  }

  save() {
    const snapshot = JSON.stringify(this.data, null, 2)
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true })
        const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
        await writeFile(tmp, snapshot, { encoding: 'utf8', mode: 0o600 })
        await rename(tmp, this.file)
      })
    return this.writeQueue
  }

  getSessionMeta(sessionKey) {
    return this.data.sessions[sessionKey] || null
  }

  async patchSessionMeta(sessionKey, patch) {
    await this.load()
    const prev = this.data.sessions[sessionKey] || {}
    const next = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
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
    await this.save()
    return {
      path: norm,
      customWorkspaces: this.listCustomWorkspaces(),
      hiddenWorkspaces: this.listHiddenWorkspaces(),
    }
  }

  async updatePreferences(patch) {
    await this.load()
    this.data.preferences = {
      ...this.data.preferences,
      ...(patch && typeof patch === 'object' ? patch : {}),
    }
    await this.save()
    return this.data.preferences
  }
}
