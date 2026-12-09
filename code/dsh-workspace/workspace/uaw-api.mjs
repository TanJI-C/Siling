/**
 * Frontend API & SSE client + module-level bootstrap cache + shared formatting helpers
 * for Unified Agent Workspace.
 */

let _bootstrapCache = null
let _bootstrapCachedAt = 0
let _bootstrapInFlight = null

export function getCachedBootstrap() {
  return _bootstrapCache
}

export function getCachedBootstrapAge() {
  return _bootstrapCachedAt ? Date.now() - _bootstrapCachedAt : Infinity
}

export function setCachedBootstrap(data) {
  if (data && typeof data === 'object') {
    _bootstrapCache = data
    _bootstrapCachedAt = Date.now()
  }
  return _bootstrapCache
}

export function patchCachedBootstrap(updater) {
  if (!_bootstrapCache || typeof updater !== 'function') return _bootstrapCache
  const next = updater(_bootstrapCache)
  if (next && typeof next === 'object') {
    _bootstrapCache = next
    _bootstrapCachedAt = Date.now()
  }
  return _bootstrapCache
}

export function invalidateBootstrapCache() {
  _bootstrapCache = null
  _bootstrapCachedAt = 0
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

export async function uawRpc(op, payload = {}, signal = null) {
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
  } else if ((op === 'sessions.pin' || op === 'sessions.updateMeta') && _bootstrapCache?.sessions && data?.sessionKey) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      sessions: (prev.sessions || []).map((s) =>
        s.sessionKey === data.sessionKey
          ? {
              ...s,
              ...(typeof data.pinned === 'boolean' ? { pinned: data.pinned } : {}),
              ...(typeof data.title === 'string' && data.title ? { title: data.title } : {}),
              ...(typeof data.archived === 'boolean' ? { archived: data.archived } : {}),
              ...(data.workspaceOrigin !== undefined ? { workspaceOrigin: data.workspaceOrigin } : {}),
              ...(Array.isArray(data.tags) ? { tags: data.tags } : {}),
            }
          : s,
      ),
    }))
  } else if (op === 'agents.consult' && _bootstrapCache && data?.record) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      consultLog: [data.record, ...(prev.consultLog || []).filter((r) => r.id !== data.record.id)].slice(0, 20),
    }))
  } else if (op === 'sessions.create' && _bootstrapCache && data?.sessionKey) {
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
  } else if (op === 'preferences.update' && _bootstrapCache && data?.preferences) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      preferences: { ...(prev.preferences || {}), ...data.preferences },
    }))
  }

  return data
}

export function uawConsultAgent(payload = {}, signal = null) {
  return uawRpc('agents.consult', payload, signal)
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

export function uawDeleteChatGpt(id, signal = null) {
  return uawRpc('chatgpt.delete', { id }, signal)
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

  function open() {
    if (closed) return
    onStatus?.('connecting')
    es = new EventSource(`api/uaw.events?since=${encodeURIComponent(String(lastSeq))}`)
    es.onopen = () => {
      if (!closed) onStatus?.('connected')
    }
    es.addEventListener('uaw', (ev) => {
      if (closed) return
      try {
        const parsed = JSON.parse(ev.data)
        if (typeof parsed.seq === 'number' && parsed.seq > lastSeq) {
          lastSeq = parsed.seq
        }
        onEvent?.(parsed)
      } catch {
        // Ignore malformed frame
      }
    })
    es.onerror = () => {
      if (closed) return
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

function _applyStreamEventToCache(ev) {
  if (!_bootstrapCache || !ev) return
  const { type, payload } = ev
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
  } else if (type === 'sessions.synced' && Array.isArray(payload?.sessions)) {
    patchCachedBootstrap((prev) => ({ ...prev, sessions: payload.sessions }))
  } else if (type === 'session.created' && payload?.session?.sessionKey) {
    patchCachedBootstrap((prev) => {
      const list = prev.sessions || []
      const exists = list.some((s) => s.sessionKey === payload.session.sessionKey)
      return {
        ...prev,
        sessions: exists
          ? list.map((s) => (s.sessionKey === payload.session.sessionKey ? { ...s, ...payload.session } : s))
          : [payload.session, ...list],
      }
    })
  } else if (type === 'session.updated' && payload?.sessionKey && payload?.patch) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      sessions: (prev.sessions || []).map((s) =>
        s.sessionKey === payload.sessionKey ? { ...s, ...payload.patch } : s,
      ),
    }))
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
        for (const fn of _sharedEventSubs) {
          try { fn(ev) } catch {}
        }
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

/**
 * Shared live session event reducer used identically by both `UnifiedAgentWorkspace`
 * and `AgentChatWindowPlugin`.
 */
export function applyLiveEventToSession(session, event) {
  if (!session || !event) return session
  const turns = Array.isArray(session.turns) ? [...session.turns] : []
  const now = new Date().toISOString()

  const ensureTurn = (turnId) => {
    const id = turnId || `turn-${turns.length + 1}`
    let idx = turns.findIndex((t) => t.id === id)
    if (idx < 0) {
      turns.push({ id, status: 'running', startedAt: now, items: [] })
      idx = turns.length - 1
    } else {
      turns[idx] = { ...turns[idx], items: [...(turns[idx].items || [])] }
    }
    return idx
  }

  if (event.type === 'turn.started') {
    const idx = ensureTurn(event.turnId)
    if (Array.isArray(event.initialItems) && event.initialItems.length) {
      for (const it of event.initialItems) {
        if (!turns[idx].items.some((x) => x.id === it.id)) turns[idx].items.push(it)
      }
    }
    return { ...session, status: 'running', turns }
  }

  if (event.type === 'item.upsert' || event.type === 'item.started' || event.type === 'item.completed') {
    if (!event.item) return session
    const idx = ensureTurn(event.turnId)
    const items = turns[idx].items
    const streamingOverride =
      event.type === 'item.started'
        ? { streaming: true }
        : event.type === 'item.completed'
          ? { streaming: false }
          : {}
    const nextItem = { ...event.item, ...streamingOverride }
    const pos = items.findIndex((x) => x.id === nextItem.id)
    if (pos >= 0) items[pos] = { ...items[pos], ...nextItem }
    else items.push(nextItem)
    return { ...session, turns }
  }

  if (event.type === 'item.delta') {
    const idx = ensureTurn(event.turnId)
    const items = turns[idx].items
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
    const idx = ensureTurn(event.turnId)
    turns[idx] = {
      ...turns[idx],
      status: event.status || 'completed',
      completedAt: now,
      durationMs: typeof event.durationMs === 'number' ? event.durationMs : turns[idx].durationMs,
      usage: event.usage || turns[idx].usage,
      error: event.error || null,
      items: turns[idx].items.map((it) => (it.streaming ? { ...it, streaming: false } : it)),
    }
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

  const fileUrl = /^file:\/\/([^#\s]+)(?:#L?(\d+)(?:-L?(\d+))?)?$/i.exec(s)
  if (fileUrl) {
    return {
      filePath: decodeURIComponent(fileUrl[1]),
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
