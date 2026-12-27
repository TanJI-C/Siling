/**
 * Pure bounded persistence & retention helpers for `AgentWorkspace`
 * (Library & Personal Manager floating/docked chat session state).
 *
 * Keeps the user's last viewed session intact across `Agent 工作台` ↔ `Library`
 * panel unmounts/remounts, `Library` ↔ `个人管家` workspace switches, and page
 * reloads — without keeping heavy workspace DOM mounted in memory.
 */

export const MAX_SHARED_SCOPE_BINDINGS = 120

export const AGENT_WORKSPACE_STORAGE_KEYS = Object.freeze({
  activeByWorkspace: 'siling.agentWorkspace.active.v1',
  sessions: 'siling.agentWorkspace.sessions.v1',
  primaryHistory: 'siling.agentWorkspace.primaryHistory.v1',
  runtimeScopes: 'siling.agentWorkspace.runtimeScopes.v1',
})

const VALID_WORKSPACES = new Set(['library', 'personal'])
const VALID_SESSION_TABS = new Set([
  'catalog',
  'general',
  'personal-general',
  'search',
  'add',
  'organize',
  'history',
])

function resolveStorage(explicit) {
  if (explicit !== undefined) return explicit
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null
  } catch {
    return null
  }
}

function readJson(storage, key) {
  const s = resolveStorage(storage)
  if (!s) return null
  try {
    const raw = s.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeJson(storage, key, value) {
  const s = resolveStorage(storage)
  if (!s) return
  try {
    s.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore private-mode / quota errors; in-memory state stays authoritative.
  }
}

function sanitizeOrigin(raw) {
  if (!raw || typeof raw !== 'object') return null
  const workspace = typeof raw.workspace === 'string' ? raw.workspace.trim() : ''
  if (!workspace) return null
  const out = { workspace }
  if (typeof raw.module === 'string' && raw.module.trim()) out.module = raw.module.trim()
  if (typeof raw.label === 'string' && raw.label.trim()) out.label = raw.label.trim()
  if (typeof raw.entityId === 'string' && raw.entityId.trim()) out.entityId = raw.entityId.trim()
  if (typeof raw.entityTitle === 'string' && raw.entityTitle.trim()) out.entityTitle = raw.entityTitle.trim()
  return out
}

function sanitizeSessionPayload(raw, { requireSessionKey = false } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const sessionKey = typeof raw.sessionKey === 'string' ? raw.sessionKey.trim() : ''
  if (requireSessionKey ? !sessionKey : !id && !sessionKey) return null
  const out = {}
  if (id) out.id = id
  if (sessionKey) out.sessionKey = sessionKey
  if (typeof raw.providerId === 'string' && raw.providerId.trim()) {
    out.providerId = raw.providerId.trim()
  } else if (sessionKey.includes(':')) {
    out.providerId = sessionKey.split(':')[0]
  }
  if (raw.existing) out.existing = true
  if (raw.draft) out.draft = true
  if (typeof raw.root === 'string' && raw.root) out.root = raw.root
  const origin = sanitizeOrigin(raw.workspaceOrigin)
  if (origin) out.workspaceOrigin = origin
  if (typeof raw.title === 'string' && raw.title) out.title = raw.title
  if (typeof raw.module === 'string' && raw.module) out.module = raw.module
  if (typeof raw.entityId === 'string' && raw.entityId) out.entityId = raw.entityId
  return out
}

export function readActiveByWorkspace(storage) {
  const parsed = readJson(storage, AGENT_WORKSPACE_STORAGE_KEYS.activeByWorkspace)
  return {
    library: typeof parsed?.library === 'string' && parsed.library ? parsed.library : 'main',
    personal: typeof parsed?.personal === 'string' && parsed.personal ? parsed.personal : 'main',
  }
}

export function writeActiveByWorkspace(map, storage) {
  const safe = {
    library: typeof map?.library === 'string' && map.library ? map.library : 'main',
    personal: typeof map?.personal === 'string' && map.personal ? map.personal : 'main',
  }
  writeJson(storage, AGENT_WORKSPACE_STORAGE_KEYS.activeByWorkspace, safe)
  return safe
}

export function readSharedSessions(storage) {
  const parsed = readJson(storage, AGENT_WORKSPACE_STORAGE_KEYS.sessions)
  const out = {}
  if (!parsed || typeof parsed !== 'object') return out
  for (const [tab, value] of Object.entries(parsed)) {
    if (!VALID_SESSION_TABS.has(tab)) continue
    const clean = sanitizeSessionPayload(value)
    if (clean) out[tab] = clean
  }
  return out
}

export function writeSharedSessions(map, storage) {
  const safe = {}
  if (map && typeof map === 'object') {
    for (const [tab, value] of Object.entries(map)) {
      if (!VALID_SESSION_TABS.has(tab)) continue
      const clean = sanitizeSessionPayload(value)
      if (clean) safe[tab] = clean
    }
  }
  writeJson(storage, AGENT_WORKSPACE_STORAGE_KEYS.sessions, safe)
  return safe
}

export function readPrimaryHistoryByWorkspace(storage) {
  const parsed = readJson(storage, AGENT_WORKSPACE_STORAGE_KEYS.primaryHistory)
  const out = { library: null, personal: null }
  if (!parsed || typeof parsed !== 'object') return out
  for (const ws of VALID_WORKSPACES) {
    out[ws] = sanitizeSessionPayload(parsed[ws], { requireSessionKey: true })
  }
  return out
}

export function writePrimaryHistoryByWorkspace(map, storage) {
  const safe = {
    library: sanitizeSessionPayload(map?.library, { requireSessionKey: true }),
    personal: sanitizeSessionPayload(map?.personal, { requireSessionKey: true }),
  }
  writeJson(storage, AGENT_WORKSPACE_STORAGE_KEYS.primaryHistory, safe)
  return safe
}

export function readRuntimeScopeMap(storage, maxEntries = MAX_SHARED_SCOPE_BINDINGS) {
  const parsed = readJson(storage, AGENT_WORKSPACE_STORAGE_KEYS.runtimeScopes)
  const map = new Map()
  if (!Array.isArray(parsed)) return map
  for (const entry of parsed) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [key, sessionKey] = entry
    if (typeof key !== 'string' || !key || typeof sessionKey !== 'string' || !sessionKey) continue
    const sep = key.lastIndexOf('::')
    if (sep <= 0) continue
    const providerId = key.slice(sep + 2)
    if (!providerId || providerId === 'dsh' || !sessionKey.startsWith(`${providerId}:`)) continue
    if (map.has(key)) map.delete(key)
    map.set(key, sessionKey)
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  return map
}

export function writeRuntimeScopeMap(map, storage, maxEntries = MAX_SHARED_SCOPE_BINDINGS) {
  if (!(map instanceof Map)) return
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  writeJson(storage, AGENT_WORKSPACE_STORAGE_KEYS.runtimeScopes, Array.from(map.entries()))
}

/**
 * Decides whether a workspace's pinned primary history session should survive a
 * `primaryMeta` update. Returns `true` while the newly mounted desk has not yet
 * registered its primary metadata for `workspaceKind`, preventing remounts from
 * wiping a valid saved override with initial `'catalog'`/`'personal'` defaults.
 */
export function shouldRetainPrimaryHistory(override, primaryMeta, workspaceKind) {
  if (!override?.sessionKey) return false
  if (primaryMeta?.ownerWorkspace !== workspaceKind) return true
  const sameModule = Boolean(override.module && override.module === primaryMeta.kind)
  const sameEntity =
    !primaryMeta.paperId || !override.entityId || override.entityId === primaryMeta.paperId
  return sameModule && sameEntity
}

/**
 * Updates an active primary history override when the chat engine resolves a
 * successor session (e.g. branch/fork, edit-resend, or replacement) while
 * keeping its module/entity scoping aligned.
 */
export function normalizePrimaryHistoryUpdate(current, created, fallbackProviderId = 'dsh') {
  if (!current?.sessionKey || !created?.sessionKey) return current || null
  const providerId =
    created.providerId || created.sessionKey.split(':')[0] || current.providerId || fallbackProviderId
  const nativeId =
    created.nativeSessionId ||
    created.sessionKey.split(':').slice(2).join(':') ||
    current.id ||
    ''
  return {
    ...current,
    id: nativeId,
    sessionKey: created.sessionKey,
    providerId,
    existing: true,
    root: created.cwd || current.root || '',
    title: created.title || current.title || '',
    workspaceOrigin: created.workspaceOrigin || current.workspaceOrigin || null,
    module: current.module || created.workspaceOrigin?.module || '',
    entityId: current.entityId || created.workspaceOrigin?.entityId || '',
  }
}

export function shouldApplyHistoryChat(historyChat, lastAppliedByWorkspace, workspaceKind) {
  if (!historyChat || !workspaceKind) return false
  if (lastAppliedByWorkspace?.[workspaceKind] === historyChat) return false
  if (lastAppliedByWorkspace && typeof lastAppliedByWorkspace === 'object') {
    lastAppliedByWorkspace[workspaceKind] = historyChat
  }
  return true
}

export function readSessionString(key, storage) {
  if (!key) return ''
  const s = resolveStorage(storage)
  if (!s) return ''
  try {
    return s.getItem(key) || ''
  } catch {
    return ''
  }
}

export function writeSessionString(key, value, storage) {
  if (!key) return
  const s = resolveStorage(storage)
  if (!s) return
  try {
    if (value) s.setItem(key, value)
    else s.removeItem(key)
  } catch {
    // ignore storage errors
  }
}
