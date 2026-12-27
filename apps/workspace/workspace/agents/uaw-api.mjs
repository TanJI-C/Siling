/**
 * Frontend API & SSE client + module-level bootstrap cache + shared formatting helpers
 * for Unified Agent Workspace.
 */

import { settleTurnItems } from '../../agent-hub/contract.mjs'
import { reportClientError } from '../shared/client-log.mjs'

let _bootstrapCache = null
let _bootstrapInFlight = null
const MAX_CACHED_SESSIONS = 5
const MAX_CACHED_SESSIONS_BYTES = 4 * 1024 * 1024
/** @type {Map<string, { data: object, cachedAt: number, approxBytes: number }>} */
const _sessionDetailCache = new Map()
let _sessionDetailCacheBytes = 0
/** @type {Map<string, Promise<object|null>>} */
const _sessionPrefetchInFlight = new Map()
const MAX_CACHED_GIT_INFO = 16
/** @type {Map<string, { data: object|null, cachedAt: number }>} */
const _gitInfoCache = new Map()

function estimateSessionBytes(detail) {
  let total = 2048
  const turns = Array.isArray(detail?.turns) ? detail.turns : []
  for (let i = 0; i < turns.length; i++) {
    const items = Array.isArray(turns[i]?.items) ? turns[i].items : []
    for (let j = 0; j < items.length; j++) {
      const it = items[j]
      if (!it) continue
      total += 256
      if (typeof it.text === 'string') total += it.text.length * 2
      if (typeof it.output === 'string') total += it.output.length * 2
      if (typeof it.command === 'string') total += it.command.length * 2
      if (Array.isArray(it.changes)) {
        for (let k = 0; k < it.changes.length; k++) {
          if (typeof it.changes[k]?.diff === 'string') total += it.changes[k].diff.length * 2
        }
      }
    }
  }
  return total
}

function _evictOldestSessionCacheEntry() {
  const oldestKey = _sessionDetailCache.keys().next().value
  if (oldestKey === undefined) return false
  const old = _sessionDetailCache.get(oldestKey)
  _sessionDetailCache.delete(oldestKey)
  _sessionDetailCacheBytes = Math.max(0, _sessionDetailCacheBytes - (old?.approxBytes || 0))
  return true
}

export function getInFlightSessionPrefetch(sessionKey) {
  return sessionKey ? _sessionPrefetchInFlight.get(sessionKey) || null : null
}

export function prefetchSessionDetail(sessionKey) {
  if (!sessionKey) return null
  if (_sessionDetailCache.has(sessionKey)) return null
  const existing = _sessionPrefetchInFlight.get(sessionKey)
  if (existing) return existing
  const req = uawRpc('sessions.load', { sessionKey, fast: true })
    .then((detail) => {
      if (detail?.sessionKey && Array.isArray(detail?.turns)) {
        setCachedSessionDetail(detail.sessionKey, detail)
      }
      return detail
    })
    .catch(() => null)
    .finally(() => {
      if (_sessionPrefetchInFlight.get(sessionKey) === req) {
        _sessionPrefetchInFlight.delete(sessionKey)
      }
    })
  _sessionPrefetchInFlight.set(sessionKey, req)
  return req
}

export function getCachedSessionDetail(sessionKey) {
  if (!sessionKey || !_sessionDetailCache.has(sessionKey)) return null
  const entry = _sessionDetailCache.get(sessionKey)
  // Refresh LRU order
  _sessionDetailCache.delete(sessionKey)
  _sessionDetailCache.set(sessionKey, entry)
  return entry
}

export function setCachedSessionDetail(sessionKey, detail) {
  if (
    !sessionKey ||
    !detail ||
    typeof detail !== 'object' ||
    detail.__optimistic ||
    detail.__optimisticCreate ||
    !Array.isArray(detail.turns)
  ) {
    return null
  }
  const cleanDetail = detail.turns.some((t) => t?.__optimistic)
    ? { ...detail, turns: detail.turns.filter((t) => !t?.__optimistic) }
    : detail
  const prev = _sessionDetailCache.get(sessionKey)
  if (prev) {
    _sessionDetailCache.delete(sessionKey)
    _sessionDetailCacheBytes = Math.max(0, _sessionDetailCacheBytes - (prev.approxBytes || 0))
  }
  const approxBytes = estimateSessionBytes(cleanDetail)
  const entry = { data: cleanDetail, cachedAt: Date.now(), approxBytes }
  _sessionDetailCache.set(sessionKey, entry)
  _sessionDetailCacheBytes += approxBytes
  while (
    _sessionDetailCache.size > MAX_CACHED_SESSIONS ||
    (_sessionDetailCache.size > 1 && _sessionDetailCacheBytes > MAX_CACHED_SESSIONS_BYTES)
  ) {
    if (!_evictOldestSessionCacheEntry()) break
  }
  return entry
}

export function patchCachedSessionDetail(sessionKey, updater) {
  if (!sessionKey || typeof updater !== 'function' || !_sessionDetailCache.has(sessionKey)) return null
  const entry = _sessionDetailCache.get(sessionKey)
  const next = updater(entry.data)
  if (next && typeof next === 'object') {
    const approxBytes = estimateSessionBytes(next)
    _sessionDetailCacheBytes = Math.max(0, _sessionDetailCacheBytes - (entry.approxBytes || 0)) + approxBytes
    const updated = { data: next, cachedAt: entry.cachedAt, approxBytes }
    _sessionDetailCache.set(sessionKey, updated)
    return updated
  }
  return entry
}

export function removeCachedSessionDetail(sessionKey) {
  if (!sessionKey) return
  const prev = _sessionDetailCache.get(sessionKey)
  if (prev) {
    _sessionDetailCache.delete(sessionKey)
    _sessionDetailCacheBytes = Math.max(0, _sessionDetailCacheBytes - (prev.approxBytes || 0))
  }
}

export function getCachedGitInfo(targetId = 'local', cwd = '', maxAgeMs = 20_000) {
  const key = `${targetId || 'local'}:${cwd || ''}`
  const entry = _gitInfoCache.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.cachedAt > maxAgeMs) return undefined
  return entry.data
}

export function setCachedGitInfo(targetId = 'local', cwd = '', data = null) {
  const key = `${targetId || 'local'}:${cwd || ''}`
  if (_gitInfoCache.has(key)) _gitInfoCache.delete(key)
  _gitInfoCache.set(key, { data, cachedAt: Date.now() })
  while (_gitInfoCache.size > MAX_CACHED_GIT_INFO) {
    const oldestKey = _gitInfoCache.keys().next().value
    if (oldestKey === undefined) break
    _gitInfoCache.delete(oldestKey)
  }
}

export function clearCachedGitInfo(targetId = '', cwd = '') {
  if (!cwd) {
    _gitInfoCache.clear()
    return
  }
  _gitInfoCache.delete(`${targetId || 'local'}:${cwd}`)
}

export function getCachedBootstrap() {
  return _bootstrapCache
}

export function setCachedBootstrap(data) {
  if (data && typeof data === 'object') _bootstrapCache = data
  return _bootstrapCache
}

export function patchCachedBootstrap(updater) {
  if (!_bootstrapCache || typeof updater !== 'function') return _bootstrapCache
  const next = updater(_bootstrapCache)
  if (next && typeof next === 'object') _bootstrapCache = next
  return _bootstrapCache
}

export function prefetchUawBootstrap({ targetId = 'local', refresh = false } = {}) {
  if (!refresh && _bootstrapInFlight) return _bootstrapInFlight
  const req = uawRpc('bootstrap', { targetId, refresh })
    .then((data) => {
      setCachedBootstrap(data)
      return data
    })
    .finally(() => {
      if (_bootstrapInFlight === req) _bootstrapInFlight = null
    })
  _bootstrapInFlight = req
  return req
}

/**
 * Merge lightweight sidebar/drawer session summary fields into a cached session
 * detail without ever letting a stale non-running summary downgrade a live run.
 */
export function mergeSessionSummaryIntoDetail(detail, summary) {
  if (!detail || !summary || typeof detail !== 'object' || typeof summary !== 'object') return detail
  return {
    ...detail,
    ...(summary.title ? { title: summary.title } : {}),
    ...(typeof summary.pinned === 'boolean' ? { pinned: summary.pinned } : {}),
    ...(typeof summary.archived === 'boolean' ? { archived: summary.archived } : {}),
    ...(summary.worktreePath !== undefined ? { worktreePath: summary.worktreePath } : {}),
    ...(summary.worktreeBranch !== undefined ? { worktreeBranch: summary.worktreeBranch } : {}),
    ...(summary.status && detail.status !== 'running' ? { status: summary.status } : {}),
  }
}

/**
 * Decide whether a cached session detail entry is fresh enough to skip an
 * immediate `sessions.load` round-trip. Always revalidates when the sidebar
 * summary's `updatedAt` or `status` disagrees with the cached detail.
 */
export function shouldSkipFreshSessionLoad(cachedEntry, summary, maxAgeMs = 5_000) {
  if (!cachedEntry?.data || typeof cachedEntry.data !== 'object') return false
  if (summary?.updatedAt && cachedEntry.data.updatedAt && summary.updatedAt !== cachedEntry.data.updatedAt) {
    return false
  }
  if (summary?.status && cachedEntry.data.status && summary.status !== cachedEntry.data.status) {
    return false
  }
  return Date.now() - (cachedEntry.cachedAt || 0) < maxAgeMs
}

/**
 * Reconcile an incoming session detail snapshot into `_sessionDetailCache`
 * without letting stale non-running loads/reloads clobber live SSE state.
 */
export function reconcileCachedSessionDetail(sessionKey, detail, mergeOpts = {}) {
  if (!sessionKey || !detail || typeof detail !== 'object') return null
  const prevEntry = _sessionDetailCache.get(sessionKey)
  const merged = prevEntry?.data
    ? mergeSessionSnapshotSafely(prevEntry.data, detail, mergeOpts)
    : detail
  return setCachedSessionDetail(sessionKey, merged)
}

/**
 * Single pure reducer keeping session summary lists (`_bootstrapCache.sessions`
 * and `UnifiedAgentWorkspace` sidebar state) in lockstep on every SSE event.
 *
 * Returns the exact input array reference when nothing changed so high-frequency
 * token events (`item.delta` / `item.upsert`) trigger zero drawer/sidebar renders.
 */
export function applyStreamEventToSessions(sessions, ev) {
  const list = Array.isArray(sessions) ? sessions : null
  if (!list || !ev || typeof ev !== 'object') return sessions
  const { type, payload } = ev

  if (type === 'sessions.synced' && Array.isArray(payload?.sessions)) {
    return payload.sessions
  }

  if (type === 'session.created' && payload?.session?.sessionKey) {
    const nextRow = payload.session
    const idx = list.findIndex((s) => s.sessionKey === nextRow.sessionKey)
    if (idx < 0) return [nextRow, ...list]
    const updated = list.slice()
    updated[idx] = { ...updated[idx], ...nextRow }
    return updated
  }

  if (type === 'session.replaced' && payload?.session?.sessionKey) {
    const prevKey = payload.previousSessionKey
    const nextSession = payload.session
    const prevIdx = prevKey ? list.findIndex((s) => s.sessionKey === prevKey) : -1
    const filtered = list.filter((s) => s.sessionKey !== prevKey && s.sessionKey !== nextSession.sessionKey)
    if (prevIdx >= 0) {
      filtered.splice(Math.min(prevIdx, filtered.length), 0, nextSession)
      return filtered
    }
    return [nextSession, ...filtered]
  }

  const patchRow = (targetKey, buildPatch) => {
    if (!targetKey) return sessions
    const idx = list.findIndex((s) => s.sessionKey === targetKey)
    if (idx < 0) return sessions
    const prevRow = list[idx]
    const patch = buildPatch(prevRow)
    if (!patch) return sessions
    const keys = Object.keys(patch)
    if (keys.length === 0 || keys.every((k) => Object.is(prevRow[k], patch[k]))) return sessions
    const updated = list.slice()
    updated[idx] = { ...prevRow, ...patch }
    return updated
  }

  if (type === 'session.updated' && payload?.sessionKey && payload?.patch) {
    return patchRow(payload.sessionKey, () => payload.patch)
  }

  if (type === 'session.queue' && payload?.sessionKey && Array.isArray(payload?.queue)) {
    return patchRow(payload.sessionKey, () => ({ queuedCount: payload.queue.length }))
  }

  if (type === 'interaction.requested' && payload?.request?.sessionKey) {
    const nextStatus = payload.request.kind === 'user_input' ? 'waiting_input' : 'waiting_approval'
    return patchRow(payload.request.sessionKey, () => ({ status: nextStatus }))
  }

  if (type === 'interaction.resolved' && payload?.sessionKey && payload?.nextStatus) {
    return patchRow(payload.sessionKey, () => ({ status: payload.nextStatus }))
  }

  if (type === 'provider.config' && payload?.sessionKey && payload?.config) {
    const cur = payload.config.current || payload.config
    return patchRow(payload.sessionKey, (prev) => ({
      model: cur?.model ?? prev.model,
      effort: cur?.effort ?? prev.effort,
    }))
  }

  if (type === 'session.event' && payload?.sessionKey && payload?.event) {
    const event = payload.event
    if (event.type === 'turn.started') {
      return patchRow(payload.sessionKey, () => ({ status: 'running' }))
    }
    if (event.type === 'turn.completed') {
      return patchRow(payload.sessionKey, () => ({
        status: event.status === 'failed' ? 'error' : 'idle',
        updatedAt: new Date().toISOString(),
      }))
    }
    if (event.type === 'session.status' && event.status) {
      return patchRow(payload.sessionKey, () => ({ status: event.status }))
    }
    if (event.type === 'session.meta') {
      const patch = {}
      if (event.title) patch.title = event.title
      if (event.externalUrl) patch.externalUrl = event.externalUrl
      if (event.model) patch.model = event.model
      return Object.keys(patch).length > 0 ? patchRow(payload.sessionKey, () => patch) : sessions
    }
  }

  return sessions
}

export async function uawRpc(op, payload = {}, signal = null, opts = null) {
  const res = await fetch('api/uaw.rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op, ...payload }),
    signal,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `请求失败 (HTTP ${res.status})`)

  if (op === 'bootstrap') {
    setCachedBootstrap(data)
  } else if (op === 'sessions.load' && data?.sessionKey && Array.isArray(data?.turns)) {
    reconcileCachedSessionDetail(data.sessionKey, data, opts?.cacheMerge || undefined)
  } else if (op === 'sessions.fork' && data?.sessionKey && Array.isArray(data?.turns)) {
    setCachedSessionDetail(data.sessionKey, data)
  } else if (op === 'turns.editResend' && data?.session?.sessionKey && Array.isArray(data.session.turns)) {
    if (data.previousSessionKey && data.previousSessionKey !== data.session.sessionKey) {
      removeCachedSessionDetail(data.previousSessionKey)
    }
    setCachedSessionDetail(data.session.sessionKey, data.session)
  } else if (op === 'chatgpt.delete' && payload?.sessionKey) {
    removeCachedSessionDetail(payload.sessionKey)
  } else if (
    (op === 'turns.enqueue' ||
      op === 'turns.preempt' ||
      op === 'turns.queue.list' ||
      op === 'turns.queue.remove' ||
      op === 'turns.queue.update' ||
      op === 'turns.queue.reorder' ||
      op === 'turns.queue.clear' ||
      op === 'turns.queue.sendNow') &&
    payload?.sessionKey &&
    Array.isArray(data?.queue)
  ) {
    patchCachedSessionDetail(payload.sessionKey, (prev) => ({
      ...prev,
      queuedMessages: data.queue,
      queuedCount: data.queue.length,
    }))
    if (_bootstrapCache?.sessions) {
      patchCachedBootstrap((prev) => ({
        ...prev,
        sessions: (prev.sessions || []).map((s) =>
          s.sessionKey === payload.sessionKey ? { ...s, queuedCount: data.queue.length } : s,
        ),
      }))
    }
  } else if (op === 'config.update' && payload?.sessionKey && data) {
    patchCachedSessionDetail(payload.sessionKey, (prev) => ({
      ...prev,
      config: data,
      model: data?.current?.model ?? prev.model,
      effort: data?.current?.effort ?? prev.effort,
      mode: data?.current?.mode ?? prev.mode,
      sandbox: data?.current?.sandbox ?? prev.sandbox,
    }))
  } else if (op === 'sessions.bindWorktree' && data?.sessionKey) {
    patchCachedSessionDetail(data.sessionKey, (prev) => ({
      ...prev,
      worktreePath: data.worktreePath || '',
      worktreeBindSource: data.worktreeBindSource || '',
      worktreeBindReason: data.worktreeBindReason || '',
      worktreeBranch: data.worktreeBranch || '',
      worktreeDismissedPaths: data.worktreeDismissedPaths || [],
    }))
  } else if (op === 'sessions.sync' && _bootstrapCache && Array.isArray(data?.sessions)) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      sessions: data.sessions,
    }))
  } else if (op === 'targets.sync' && _bootstrapCache) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      sessions: Array.isArray(data?.sessions) ? data.sessions : prev.sessions,
      targetRuntimes:
        data?.targetId && data?.runtimes
          ? { ...(prev.targetRuntimes || {}), [data.targetId]: data.runtimes }
          : prev.targetRuntimes,
    }))
  } else if (
    (op === 'workspaces.add' || op === 'workspaces.remove' || op === 'workspaces.restore') &&
    _bootstrapCache
  ) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      customWorkspaces: Array.isArray(data.customWorkspaces) ? data.customWorkspaces : prev.customWorkspaces,
      hiddenWorkspaces: Array.isArray(data.hiddenWorkspaces) ? data.hiddenWorkspaces : prev.hiddenWorkspaces,
      customRemoteWorkspaces: Array.isArray(data.customRemoteWorkspaces)
        ? data.customRemoteWorkspaces
        : prev.customRemoteWorkspaces,
      hiddenRemoteWorkspaces: Array.isArray(data.hiddenRemoteWorkspaces)
        ? data.hiddenRemoteWorkspaces
        : prev.hiddenRemoteWorkspaces,
      recentCwds: Array.isArray(data.recentCwds) ? data.recentCwds : prev.recentCwds,
    }))
  } else if ((op === 'sessions.pin' || op === 'sessions.updateMeta') && data?.sessionKey) {
    const metaPatch = {
      ...(typeof data.pinned === 'boolean' ? { pinned: data.pinned } : {}),
      ...(typeof data.title === 'string' && data.title ? { title: data.title } : {}),
      ...(typeof data.archived === 'boolean' ? { archived: data.archived } : {}),
      ...(data.workspaceOrigin !== undefined ? { workspaceOrigin: data.workspaceOrigin } : {}),
      ...(Array.isArray(data.tags) ? { tags: data.tags } : {}),
    }
    patchCachedSessionDetail(data.sessionKey, (prev) => ({ ...prev, ...metaPatch }))
    if (_bootstrapCache?.sessions) {
      patchCachedBootstrap((prev) => ({
        ...prev,
        sessions: (prev.sessions || []).map((s) =>
          s.sessionKey === data.sessionKey ? { ...s, ...metaPatch } : s,
        ),
      }))
    }
  } else if (op === 'agents.consult' && _bootstrapCache && data?.record) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      consultLog: [data.record, ...(prev.consultLog || []).filter((r) => r.id !== data.record.id)].slice(0, 20),
    }))
  } else if (op === 'sessions.create' && data?.sessionKey) {
    if (Array.isArray(data.turns)) {
      setCachedSessionDetail(data.sessionKey, data)
    }
    if (_bootstrapCache) {
      patchCachedBootstrap((prev) => {
        const list = prev.sessions || []
        const exists = list.some((s) => s.sessionKey === data.sessionKey)
        return {
          ...prev,
          sessions: exists
            ? list.map((s) => (s.sessionKey === data.sessionKey ? { ...s, ...data } : s))
            : [data, ...list],
        }
      })
    }
  } else if (op === 'preferences.update' && _bootstrapCache && data?.preferences) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      preferences: { ...(prev.preferences || {}), ...data.preferences },
    }))
  }

  return data
}

export function uawGetConsultLog(limit = 50, signal = null) {
  return uawRpc('agents.consultLog', { limit }, signal)
}

export function uawGetCompanionInfo(signal = null) {
  return uawRpc('companion.info', {}, signal)
}

export function uawImportChatGpt(payload = {}, signal = null) {
  return uawRpc('chatgpt.import', payload, signal)
}

export async function uawUploadFile(file) {
  const dataBase64 = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('无法读取本地文件'))
    reader.readAsDataURL(file)
  })
  const res = await fetch('api/uaw.upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: file.name || 'attachment',
      mimeType: file.type || 'application/octet-stream',
      dataBase64,
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `上传失败 (HTTP ${res.status})`)
  return data
}

export function connectUawStream({ sinceSeq = 0, onEvent, onStatus }) {
  let closed = false
  let es = null
  let lastSeq = sinceSeq || 0
  let retryTimer = null
  let consecutiveErrors = 0

  function open() {
    if (closed) return
    onStatus?.('connecting')
    es = new EventSource(`api/uaw.events?since=${encodeURIComponent(String(lastSeq))}`)
    es.onopen = () => {
      if (closed) return
      const wasDisconnected = consecutiveErrors > 0
      if (consecutiveErrors >= 3) {
        reportClientError({
          level: 'info',
          source: 'uaw.sse',
          message: `SSE reconnected after ${consecutiveErrors} consecutive errors`,
          extra: { lastSeq },
        })
      }
      consecutiveErrors = 0
      onStatus?.('connected')
      if (wasDisconnected) {
        // Trigger authoritative resync across all surfaces even if a restarted hub's seq surpassed lastSeq.
        onEvent?.({
          type: 'stream.gap',
          timestamp: new Date().toISOString(),
          payload: { source: 'reconnect' },
        })
      }
    }
    es.addEventListener('uaw', (ev) => {
      if (closed) return
      try {
        const parsed = JSON.parse(ev.data)
        if (parsed.type === 'stream.gap' && typeof parsed.payload?.latestSeq === 'number') {
          lastSeq = parsed.payload.latestSeq
        } else if (typeof parsed.seq === 'number' && parsed.seq > lastSeq) {
          lastSeq = parsed.seq
        }
        onEvent?.(parsed)
      } catch {
        // Ignore malformed frame
      }
    })
    es.onerror = () => {
      if (closed) return
      consecutiveErrors += 1
      if (consecutiveErrors === 3 || consecutiveErrors === 10 || consecutiveErrors === 30) {
        reportClientError({
          level: 'warn',
          source: 'uaw.sse',
          message: `SSE disconnected (${consecutiveErrors} consecutive errors)`,
          extra: { lastSeq },
        })
      }
      onStatus?.('reconnecting')
      try { es.close() } catch {}
      es = null
      clearTimeout(retryTimer)
      retryTimer = setTimeout(open, 2200)
    }
  }

  open()
  return {
    getLastSeq: () => lastSeq,
    reconnect() {
      if (closed) return
      clearTimeout(retryTimer)
      try { es?.close() } catch {}
      es = null
      open()
    },
    close() {
      closed = true
      clearTimeout(retryTimer)
      try { es?.close() } catch {}
      es = null
    },
  }
}

// Shared single-connection SSE multiplexer so Agent Base + every mounted
// AgentChatWindowPlugin share one EventSource and keep `_bootstrapCache` in sync.
let _sharedStream = null
let _sharedStreamStatus = 'connecting'
const _sharedEventSubs = new Set()
const _sharedStatusSubs = new Set()

function _notifySharedEvent(ev) {
  for (const fn of _sharedEventSubs) {
    try { fn(ev) } catch {}
  }
}

function _applyStreamEventToCache(ev) {
  if (!ev) return
  const { type, payload } = ev
  // Keep session detail LRU cache live even before/without bootstrap cache
  if (type === 'session.reloaded' && payload?.sessionKey && payload?.session) {
    reconcileCachedSessionDetail(payload.sessionKey, payload.session, { allowCompletion: true })
  } else if (type === 'session.replaced' && payload?.session?.sessionKey) {
    if (payload.previousSessionKey && payload.previousSessionKey !== payload.session.sessionKey) {
      removeCachedSessionDetail(payload.previousSessionKey)
    }
    if (Array.isArray(payload.session.turns)) {
      setCachedSessionDetail(payload.session.sessionKey, payload.session)
    }
  } else if (type === 'session.updated' && payload?.sessionKey && payload?.patch) {
    patchCachedSessionDetail(payload.sessionKey, (prev) => ({ ...prev, ...payload.patch }))
  } else if (type === 'session.queue' && payload?.sessionKey && Array.isArray(payload?.queue)) {
    patchCachedSessionDetail(payload.sessionKey, (prev) => ({
      ...prev,
      queuedMessages: payload.queue,
      queuedCount: payload.queue.length,
    }))
  } else if (type === 'session.event' && payload?.sessionKey && payload?.event) {
    patchCachedSessionDetail(payload.sessionKey, (prev) => applyLiveEventToSession(prev, payload.event))
  } else if (type === 'interaction.requested' && payload?.request?.sessionKey) {
    const nextStatus = payload.request.kind === 'user_input' ? 'waiting_input' : 'waiting_approval'
    patchCachedSessionDetail(payload.request.sessionKey, (prev) => ({ ...prev, status: nextStatus }))
  } else if (type === 'interaction.resolved' && payload?.sessionKey && payload?.nextStatus) {
    patchCachedSessionDetail(payload.sessionKey, (prev) => ({ ...prev, status: payload.nextStatus }))
  }
  if (!_bootstrapCache) return
  if (type === 'stream.gap') {
    void prefetchUawBootstrap()
      .then((fresh) => {
        if (fresh && Array.isArray(fresh.sessions)) {
          _notifySharedEvent({
            type: 'sessions.synced',
            timestamp: new Date().toISOString(),
            payload: { sessions: fresh.sessions, source: 'gap_resync' },
          })
        }
      })
      .catch(() => {})
    return
  }
  const nextSessions = applyStreamEventToSessions(_bootstrapCache.sessions, ev)
  if (nextSessions !== _bootstrapCache.sessions) {
    patchCachedBootstrap((prev) => ({ ...prev, sessions: nextSessions }))
  }
  if (type === 'provider.status' && payload?.providerId) {
    const tid = payload.targetId || 'local'
    if (tid === 'local') {
      patchCachedBootstrap((prev) => ({
        ...prev,
        providers: (prev.providers || []).map((p) =>
          p.id === payload.providerId ? { ...p, status: payload.status } : p,
        ),
      }))
    } else {
      patchCachedBootstrap((prev) => {
        const curMap = prev.targetRuntimes || {}
        const curTarget = curMap[tid] || {}
        return {
          ...prev,
          targetRuntimes: {
            ...curMap,
            [tid]: {
              ...curTarget,
              [payload.providerId]: {
                ...(curTarget[payload.providerId] || {}),
                status: payload.status,
              },
            },
          },
        }
      })
    }
  } else if (type === 'provider.quota' && payload?.providerId) {
    const tid = payload.targetId || 'local'
    if (tid === 'local') {
      patchCachedBootstrap((prev) => ({
        ...prev,
        providers: (prev.providers || []).map((p) =>
          p.id === payload.providerId ? { ...p, quota: payload.quota } : p,
        ),
      }))
    } else {
      patchCachedBootstrap((prev) => {
        const curMap = prev.targetRuntimes || {}
        const curTarget = curMap[tid] || {}
        return {
          ...prev,
          targetRuntimes: {
            ...curMap,
            [tid]: {
              ...curTarget,
              [payload.providerId]: {
                ...(curTarget[payload.providerId] || {}),
                quota: payload.quota,
              },
            },
          },
        }
      })
    }
  } else if (type === 'workspaces.updated' && payload) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      customWorkspaces: Array.isArray(payload.customWorkspaces) ? payload.customWorkspaces : prev.customWorkspaces,
      hiddenWorkspaces: Array.isArray(payload.hiddenWorkspaces) ? payload.hiddenWorkspaces : prev.hiddenWorkspaces,
      customRemoteWorkspaces: Array.isArray(payload.customRemoteWorkspaces)
        ? payload.customRemoteWorkspaces
        : prev.customRemoteWorkspaces,
      hiddenRemoteWorkspaces: Array.isArray(payload.hiddenRemoteWorkspaces)
        ? payload.hiddenRemoteWorkspaces
        : prev.hiddenRemoteWorkspaces,
      recentCwds: Array.isArray(payload.recentCwds) ? payload.recentCwds : prev.recentCwds,
    }))
  } else if (type === 'targets.updated' && Array.isArray(payload?.targets)) {
    patchCachedBootstrap((prev) => ({ ...prev, targets: payload.targets }))
  } else if (type === 'interaction.requested' && payload?.request?.requestId) {
    const req = payload.request
    patchCachedBootstrap((prev) => ({
      ...prev,
      pendingRequests: [...(prev.pendingRequests || []).filter((r) => r.requestId !== req.requestId), req],
    }))
  } else if (type === 'interaction.resolved' && payload?.requestId) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      pendingRequests: (prev.pendingRequests || []).filter((r) => r.requestId !== payload.requestId),
    }))
  } else if (type === 'preferences.updated' && payload?.preferences) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      preferences: { ...(prev.preferences || {}), ...payload.preferences },
    }))
  }
}

export function subscribeUawStream({ onEvent, onStatus } = {}) {
  if (onEvent) _sharedEventSubs.add(onEvent)
  if (onStatus) {
    _sharedStatusSubs.add(onStatus)
    onStatus(_sharedStreamStatus)
  }
  if (!_sharedStream) {
    _sharedStream = connectUawStream({
      sinceSeq: _bootstrapCache?.seq || 0,
      onStatus(st) {
        _sharedStreamStatus = st
        for (const fn of _sharedStatusSubs) {
          try { fn(st) } catch {}
        }
      },
      onEvent(ev) {
        _applyStreamEventToCache(ev)
        _notifySharedEvent(ev)
      },
    })
  }
  return () => {
    if (onEvent) _sharedEventSubs.delete(onEvent)
    if (onStatus) _sharedStatusSubs.delete(onStatus)
    if (_sharedEventSubs.size === 0 && _sharedStatusSubs.size === 0 && _sharedStream) {
      _sharedStream.close()
      _sharedStream = null
      _sharedStreamStatus = 'connecting'
    }
  }
}

/**
 * Subscribe to real-time `workspace.updated` SSE notifications emitted whenever
 * a native DSH tool or external runtime bridge action mutates workspace state.
 */
export function subscribeWorkspaceUpdates({ workspace = '', module = '' } = {}, handler) {
  if (typeof handler !== 'function') return () => {}
  const targetWs = String(workspace || '').trim().toLowerCase()
  const modules = Array.isArray(module)
    ? new Set(module.map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))
    : module
      ? new Set([String(module).trim().toLowerCase()])
      : null
  return subscribeUawStream({
    onEvent(ev) {
      if (!ev || ev.type !== 'workspace.updated' || !ev.payload) return
      const p = ev.payload
      if (targetWs && String(p.workspace || '').toLowerCase() !== targetWs) return
      if (modules && modules.size > 0) {
        const mod = String(p.module || '').toLowerCase()
        if (mod && !modules.has(mod)) return
      }
      handler(p)
    },
  })
}

const _prewarmLastAt = new Map()
const PREWARM_THROTTLE_MS = 30_000

/**
 * Best-effort, throttled runtime pre-warm triggered on composer typing intent.
 * Returns immediately while the host warms the runtime connection/session in background.
 */
export function prewarmUawSession({ providerId = '', targetId = 'local', sessionKey = '', cwd = '' } = {}) {
  const pid = String(providerId || '').trim()
  const key = String(sessionKey || '').trim()
  if (!pid && !key) return
  if (pid === 'chatgpt-web' || key.startsWith('chatgpt-web:')) return
  const tid = String(targetId || 'local').trim() || 'local'
  const throttleKey = `${pid}:${tid}:${key}`
  const now = Date.now()
  const prev = _prewarmLastAt.get(throttleKey) || 0
  if (now - prev < PREWARM_THROTTLE_MS) return
  _prewarmLastAt.set(throttleKey, now)
  if (_prewarmLastAt.size > 64) {
    const oldest = _prewarmLastAt.keys().next().value
    if (oldest !== undefined) _prewarmLastAt.delete(oldest)
  }
  void uawRpc('sessions.prewarm', {
    ...(pid ? { providerId: pid } : {}),
    targetId: tid,
    ...(key ? { sessionKey: key } : {}),
    ...(cwd ? { cwd } : {}),
  }).catch(() => {
    if (_prewarmLastAt.get(throttleKey) === now) _prewarmLastAt.delete(throttleKey)
  })
}

export function createOptimisticTurn({
  text = '',
  attachments = [],
  references = [],
  quotes = [],
  stage = 'sending',
} = {}) {
  const now = new Date().toISOString()
  const id = `opt-turn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const cleanRefs = Array.isArray(references) ? references : []
  const refPrefix = cleanRefs
    .map((r) => `@${typeof r === 'string' ? r : r?.path || r?.name || ''}`)
    .filter((s) => s.length > 1)
    .join(' ')
  const cleanText = String(text || '').trim()
  const displayText = refPrefix ? (cleanText ? `${refPrefix}\n\n${cleanText}` : refPrefix) : cleanText
  const cleanAtts = Array.isArray(attachments) ? attachments : []
  const cleanQuotes = Array.isArray(quotes) ? quotes : []
  return {
    id,
    status: 'running',
    startedAt: now,
    __optimistic: true,
    __optimisticStage: stage || 'sending',
    items: [
      {
        id: `${id}-user`,
        type: 'user_message',
        text: displayText,
        attachments: cleanAtts,
        ...(cleanQuotes.length > 0 ? { quotes: cleanQuotes } : {}),
        createdAt: now,
        __optimisticItem: true,
      },
    ],
  }
}

export function appendOptimisticTurn(session, optTurn) {
  if (!session || !optTurn) return session
  const turns = Array.isArray(session.turns) ? session.turns : []
  if (turns.some((t) => t?.id === optTurn.id)) return session
  return {
    ...session,
    status: 'running',
    turns: [...turns, optTurn],
  }
}

export function removeOptimisticTurn(session, optTurnId) {
  if (!session || !optTurnId) return session
  const turns = Array.isArray(session.turns) ? session.turns : []
  if (!turns.some((t) => t?.id === optTurnId)) return session
  const nextTurns = turns.filter((t) => t?.id !== optTurnId)
  const stillRunning = nextTurns.some((t) => t?.status === 'running')
  return {
    ...session,
    status: stillRunning ? session.status : session.status === 'running' ? 'idle' : session.status,
    turns: nextTurns,
  }
}

export function mergeOptimisticTurnsIntoSession(nextSession, prevSession) {
  if (!nextSession || !prevSession) return nextSession
  const prevOptimistic = Array.isArray(prevSession.turns)
    ? prevSession.turns.filter((t) => t?.__optimistic)
    : []
  if (prevOptimistic.length === 0) return nextSession
  const baseTurns = Array.isArray(nextSession.turns) ? nextSession.turns : []
  const missing = prevOptimistic.filter((opt) => !baseTurns.some((t) => t?.id === opt.id))
  if (missing.length === 0) return nextSession
  return {
    ...nextSession,
    status: 'running',
    turns: [...baseTurns, ...missing],
  }
}

function hasRenderableUserMessage(turn) {
  if (!turn || !Array.isArray(turn.items)) return false
  return turn.items.some(
    (it) =>
      it?.type === 'user_message' &&
      (Boolean(String(it.text || '').trim()) ||
        (Array.isArray(it.attachments) && it.attachments.length > 0) ||
        (Array.isArray(it.quotes) && it.quotes.length > 0)),
  )
}

function extractUserMessages(turn) {
  if (!turn || !Array.isArray(turn.items)) return []
  return turn.items.filter((it) => it?.type === 'user_message')
}

/**
 * Safely reconcile a freshly loaded or reloaded session snapshot (`incoming`) against
 * current live client state (`prev`) without ever clobbering optimistic turns, active
 * live runs (after `turn.started` strips `__optimistic`), or visible user messages.
 */
export function mergeSessionSnapshotSafely(prev, incoming, { allowCompletion = false, authoritative = false } = {}) {
  if (!incoming) return incoming
  if (!prev) return incoming
  if (
    prev.sessionKey &&
    incoming.sessionKey &&
    prev.sessionKey !== incoming.sessionKey &&
    !prev.__optimisticCreate
  ) {
    return incoming
  }

  let merged = mergeOptimisticTurnsIntoSession(incoming, prev)
  const prevTurns = Array.isArray(prev.turns) ? prev.turns : []
  const mergedTurns = Array.isArray(merged.turns) ? merged.turns : []
  if (prevTurns.length === 0) return merged

  const prevHasLiveRun = prev.status === 'running' || prevTurns.some((t) => t?.status === 'running')
  const mergedHasLiveRun = merged.status === 'running' || mergedTurns.some((t) => t?.status === 'running')
  const prevLast = prevTurns[prevTurns.length - 1] || null
  const mergedLast = mergedTurns[mergedTurns.length - 1] || null

  const keepPrevLiveProjection = () => {
    const { __optimisticCreate: _dropOpt, ...restPrev } = prev
    return {
      ...restPrev,
      ...(incoming.sessionKey ? { sessionKey: incoming.sessionKey } : {}),
      ...(incoming.title && incoming.title !== '新会话' ? { title: incoming.title } : {}),
      ...(incoming.config ? { config: incoming.config } : {}),
      ...(Array.isArray(incoming.commands) && incoming.commands.length > 0 ? { commands: incoming.commands } : {}),
      ...(Array.isArray(incoming.queuedMessages) ? { queuedMessages: incoming.queuedMessages, queuedCount: incoming.queuedMessages.length } : {}),
      ...(Array.isArray(incoming.pendingRequests) && incoming.pendingRequests.length > 0
        ? { pendingRequests: incoming.pendingRequests }
        : {}),
      ...(incoming.workspaceOrigin ? { workspaceOrigin: incoming.workspaceOrigin } : {}),
      ...(incoming.model ? { model: incoming.model } : {}),
      ...(incoming.effort ? { effort: incoming.effort } : {}),
      ...(incoming.mode !== undefined && incoming.mode !== null ? { mode: incoming.mode } : {}),
      ...(incoming.sandbox !== undefined && incoming.sandbox !== null ? { sandbox: incoming.sandbox } : {}),
      turns: prevTurns,
      status: prev.status,
    }
  }

  // On authoritative resync (e.g. `stream.gap` / reconnect after hub restart),
  // trust a non-running server snapshot (still preserving any `__optimistic` turn
  // via `mergeOptimisticTurnsIntoSession` above) so a frozen client run clears cleanly.
  if (!authoritative) {
    // 1. Incoming snapshot was taken BEFORE the current live turn started (strictly fewer turns).
    if (prevHasLiveRun && mergedTurns.length < prevTurns.length) {
      return keepPrevLiveProjection()
    }

    // 2. Incoming snapshot is non-running for the same turn count while client has an active live run.
    if (prevHasLiveRun && !mergedHasLiveRun && mergedTurns.length === prevTurns.length) {
      const incomingCompletedLast = Boolean(
        mergedLast &&
          mergedLast.status &&
          mergedLast.status !== 'running' &&
          (allowCompletion ||
            mergedLast.id === prevLast?.id ||
            (Array.isArray(mergedLast.items) &&
              mergedLast.items.some((it) => it?.type === 'assistant_message' && String(it.text || '').trim()))),
      )
      if (!incomingCompletedLast) {
        return keepPrevLiveProjection()
      }
    }
  }

  // 3. Same live turn running on both sides, but incoming snapshot has fewer streamed items than live SSE state.
  if (
    prevHasLiveRun &&
    mergedHasLiveRun &&
    mergedTurns.length === prevTurns.length &&
    prevLast &&
    mergedLast &&
    prevLast.id === mergedLast.id &&
    (prevLast.items?.length || 0) > (mergedLast.items?.length || 0)
  ) {
    return keepPrevLiveProjection()
  }

  // 4. Never drop a visible user_message from the latest turn if a partial replay/reload omitted it.
  if (
    mergedTurns.length === prevTurns.length &&
    prevLast &&
    mergedLast &&
    hasRenderableUserMessage(prevLast) &&
    !hasRenderableUserMessage(mergedLast)
  ) {
    const preservedUsers = extractUserMessages(prevLast).map((u) => {
      if (!u?.__optimisticItem) return u
      const { __optimisticItem: _drop, ...clean } = u
      return clean
    })
    const patchedLast = {
      ...mergedLast,
      items: [...preservedUsers, ...(Array.isArray(mergedLast.items) ? mergedLast.items : [])],
    }
    merged = {
      ...merged,
      turns: [...mergedTurns.slice(0, -1), patchedLast],
    }
  }

  return merged
}

function mergeReconciledUserItem(nextItem, prevOptItem) {
  const { __optimisticItem: _drop, ...cleanNext } = nextItem || {}
  const merged = { ...cleanNext }
  if (
    (!Array.isArray(merged.attachments) || merged.attachments.length === 0) &&
    Array.isArray(prevOptItem?.attachments) &&
    prevOptItem.attachments.length > 0
  ) {
    merged.attachments = prevOptItem.attachments
  }
  if (
    (!Array.isArray(merged.quotes) || merged.quotes.length === 0) &&
    Array.isArray(prevOptItem?.quotes) &&
    prevOptItem.quotes.length > 0
  ) {
    merged.quotes = prevOptItem.quotes
  }
  if (typeof prevOptItem?.text === 'string' && prevOptItem.text && !merged.text) {
    merged.text = prevOptItem.text
  }
  return merged
}

/**
 * Shared live session event reducer used identically by both `UnifiedAgentWorkspace`
 * and `AgentChatWindowPlugin`.
 */
export function applyLiveEventToSession(session, event) {
  if (!session || !event) return session
  const turns = Array.isArray(session.turns) ? [...session.turns] : []
  const now = new Date().toISOString()

  const ensureTurn = (turnId, { adoptOptimistic = true } = {}) => {
    const id = turnId || `turn-${turns.length + 1}`
    let idx = turns.findIndex((t) => t.id === id)
    if (idx < 0 && adoptOptimistic) {
      const optIdx = turns.findIndex((t) => t?.__optimistic)
      if (optIdx >= 0) {
        const { __optimistic: _o, __optimisticStage: _s, ...rest } = turns[optIdx]
        turns[optIdx] = {
          ...rest,
          id,
          status: 'running',
          items: [...(rest.items || [])],
        }
        return optIdx
      }
    }
    if (idx < 0) {
      turns.push({ id, status: 'running', startedAt: now, items: [] })
      idx = turns.length - 1
    } else {
      turns[idx] = { ...turns[idx], items: [...(turns[idx].items || [])] }
    }
    return idx
  }

  const settleStreamingTextItems = (items, keepId = '') => {
    for (let i = 0; i < items.length; i++) {
      const prev = items[i]
      if (
        prev &&
        prev.id !== keepId &&
        prev.streaming &&
        (prev.type === 'reasoning' || prev.type === 'assistant_message')
      ) {
        items[i] = { ...prev, streaming: false }
      }
    }
  }

  const settleOtherRunningTurns = (keepIdx = -1) => {
    for (let i = 0; i < turns.length; i++) {
      if (i === keepIdx || turns[i]?.status !== 'running') continue
      const { __optimistic: _o, __optimisticStage: _s, ...rest } = turns[i]
      turns[i] = {
        ...rest,
        status: 'completed',
        completedAt: rest.completedAt || now,
        items: settleTurnItems(rest.items, 'completed'),
      }
    }
  }

  if (event.type === 'turn.started') {
    const idx = ensureTurn(event.turnId, { adoptOptimistic: true })
    settleOtherRunningTurns(idx)
    if (Array.isArray(event.initialItems) && event.initialItems.length) {
      const items = turns[idx].items
      for (const it of event.initialItems) {
        if (!it) continue
        if (items.some((x) => x.id === it.id)) continue
        if (it.type === 'user_message') {
          const optItemIdx = items.findIndex((x) => x?.__optimisticItem && x.type === 'user_message')
          if (optItemIdx >= 0) {
            items[optItemIdx] = mergeReconciledUserItem(it, items[optItemIdx])
            continue
          }
        }
        items.push(it)
      }
    }
    return { ...session, status: 'running', turns }
  }

  if (event.type === 'item.upsert' || event.type === 'item.started' || event.type === 'item.completed') {
    if (!event.item) return session
    const idx = ensureTurn(event.turnId, { adoptOptimistic: true })
    const items = turns[idx].items
    const streamingOverride =
      event.type === 'item.started'
        ? { streaming: true }
        : event.type === 'item.completed'
          ? { streaming: false }
          : {}
    const nextItem = { ...event.item, ...streamingOverride }
    if (nextItem.type !== 'plan' && nextItem.type !== 'system_notice') {
      settleStreamingTextItems(items, nextItem.id)
    }
    const pos = items.findIndex((x) => x.id === nextItem.id)
    if (pos >= 0) {
      const prevItem = items[pos]
      const merged = { ...prevItem, ...nextItem }
      delete merged.__optimisticItem
      if (typeof prevItem?.text === 'string' && prevItem.text && !nextItem.text) merged.text = prevItem.text
      if (typeof prevItem?.output === 'string' && prevItem.output && !nextItem.output) merged.output = prevItem.output
      if (typeof prevItem?.summary === 'string' && prevItem.summary && !nextItem.summary) {
        merged.summary = prevItem.summary
      }
      items[pos] = merged
    } else if (nextItem.type === 'user_message') {
      const optItemIdx = items.findIndex((x) => x?.__optimisticItem && x.type === 'user_message')
      if (optItemIdx >= 0) {
        items[optItemIdx] = mergeReconciledUserItem(nextItem, items[optItemIdx])
      } else {
        items.push(nextItem)
      }
    } else {
      items.push(nextItem)
    }
    return { ...session, turns }
  }

  if (event.type === 'item.delta') {
    const idx = ensureTurn(event.turnId, { adoptOptimistic: true })
    const items = turns[idx].items
    settleStreamingTextItems(items, event.itemId)
    const pos = items.findIndex((x) => x.id === event.itemId)
    const field = event.field || 'text'
    if (pos >= 0) {
      items[pos] = {
        ...items[pos],
        [field]: (items[pos][field] || '') + String(event.delta || ''),
        streaming: true,
      }
    } else {
      items.push({
        id: event.itemId,
        type: event.itemType || 'assistant_message',
        text: '',
        output: '',
        summary: '',
        [field]: String(event.delta || ''),
        streaming: true,
        createdAt: now,
      })
    }
    return { ...session, turns }
  }

  if (event.type === 'turn.completed') {
    const idx = ensureTurn(event.turnId, { adoptOptimistic: true })
    const { __optimistic: _o, __optimisticStage: _s, ...turnRest } = turns[idx]
    const completedStatus = event.status || 'completed'
    turns[idx] = {
      ...turnRest,
      status: completedStatus,
      completedAt: now,
      durationMs: typeof event.durationMs === 'number' ? event.durationMs : turns[idx].durationMs,
      usage: event.usage || turns[idx].usage,
      error: event.error || null,
      items: settleTurnItems(turns[idx].items, completedStatus),
    }
    settleOtherRunningTurns(idx)
    return {
      ...session,
      status: event.status === 'failed' ? 'error' : 'idle',
      updatedAt: now,
      turns,
    }
  }

  if (event.type === 'session.usage') {
    return { ...session, usage: { ...(session.usage || {}), ...(event.usage || {}) } }
  }
  if (event.type === 'session.config') {
    return { ...session, config: event.config }
  }
  if (event.type === 'session.commands') {
    return { ...session, commands: event.commands }
  }
  if (event.type === 'session.meta') {
    return {
      ...session,
      ...(event.title ? { title: event.title } : {}),
      ...(event.externalUrl ? { externalUrl: event.externalUrl } : {}),
      ...(event.model ? { model: event.model } : {}),
      ...(event.syncedAt ? { syncedAt: event.syncedAt } : {}),
      ...(event.diff !== undefined ? { turnDiff: event.diff } : {}),
      ...(event.plan !== undefined ? { plan: event.plan } : {}),
    }
  }
  if (event.type === 'session.status') {
    return { ...session, status: event.status }
  }
  return session
}

export function stripAnsi(text = '') {
  return String(text || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

export function formatRelativeTime(iso) {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return new Date(ts).toISOString().slice(0, 10)
}

export function formatResetCountdown(iso) {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diff = ts - Date.now()
  if (diff <= 0) return '即将重置'
  const mins = Math.floor(diff / 60_000)
  const hours = Math.floor(mins / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days}天${hours % 24}小时后重置`
  if (hours > 0) return `${hours}小时${mins % 60}分钟后重置`
  return `${Math.max(1, mins)}分钟后重置`
}

export function formatTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const m = Math.floor(ms / 60_000)
  const s = Math.round((ms % 60_000) / 1000)
  return `${m}m ${s}s`
}

export function shortCwd(cwd = '') {
  if (!cwd) return '未设置目录'
  const parts = String(cwd).replace(/\/+$/, '').split('/').filter(Boolean)
  if (parts.length <= 2) return cwd
  return `…/${parts.slice(-2).join('/')}`
}

/**
 * Parse a local file path reference like:
 * - `file:///Users/a/b.ts#L10-L20`
 * - `/Users/a/b.ts:42`
 * - `code/dsh-workspace/agent-hub/hub.mjs:12-25`
 */
export function parseFileLocation(raw = '') {
  const s = String(raw || '').trim()
  if (!s || /^https?:\/\//i.test(s)) return null

  const fileUrl = /^file:\/\/(?:localhost)?(\/[^#\s]+)(?:#L?(\d+)(?:-L?(\d+))?)?$/i.exec(s)
  if (fileUrl) {
    let decoded = fileUrl[1]
    try {
      decoded = decodeURIComponent(fileUrl[1])
    } catch {
      decoded = fileUrl[1]
    }
    return {
      filePath: decoded,
      line: fileUrl[2] ? Number(fileUrl[2]) : null,
      endLine: fileUrl[3] ? Number(fileUrl[3]) : null,
    }
  }

  // Absolute or relative file path with extension and optional :line or :line-endLine
  const m = /^((?:\/|\.\.?\/)?(?:[A-Za-z0-9._\u4e00-\u9fa5-]+\/)*[A-Za-z0-9._\u4e00-\u9fa5-]+\.[A-Za-z0-9]{1,10})(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)?$/.exec(
    s,
  )
  if (!m) return null
  // Avoid false positives on domain names like example.com or version numbers like 1.5.25
  const fp = m[1]
  if (/^\d+(?:\.\d+)+$/.test(fp)) return null
  if (!fp.includes('/') && /\.(com|org|net|io|dev|ai|cn|google|app)$/i.test(fp)) return null
  return {
    filePath: fp,
    line: m[2] ? Number(m[2]) : m[4] ? Number(m[4]) : null,
    endLine: m[3] ? Number(m[3]) : m[5] ? Number(m[5]) : null,
  }
}
