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
  } else if (
    (op === 'workspaces.add' || op === 'workspaces.remove' || op === 'workspaces.restore') &&
    _bootstrapCache
  ) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      customWorkspaces: Array.isArray(data.customWorkspaces) ? data.customWorkspaces : prev.customWorkspaces,
      hiddenWorkspaces: Array.isArray(data.hiddenWorkspaces) ? data.hiddenWorkspaces : prev.hiddenWorkspaces,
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
            }
          : s,
      ),
    }))
  } else if (op === 'agents.consult' && _bootstrapCache && data?.record) {
    patchCachedBootstrap((prev) => ({
      ...prev,
      consultLog: [data.record, ...(prev.consultLog || []).filter((r) => r.id !== data.record.id)].slice(0, 20),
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
