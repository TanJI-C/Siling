/**
 * Mail Workspace Client API & SSE Transport.
 */

let bootstrapCache = null
let bootstrapInflight = null

export async function mailRpc(op, payload = {}, signal) {
  const res = await fetch('api/mail.rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op, ...payload }),
    signal,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error || `邮件服务请求失败 (${res.status})`)
  }
  return data
}

export function getCachedMailBootstrap() {
  return bootstrapCache
}

export function patchCachedMailBootstrap(updater) {
  if (!bootstrapCache) return null
  bootstrapCache = typeof updater === 'function' ? updater(bootstrapCache) : { ...bootstrapCache, ...updater }
  return bootstrapCache
}

export async function prefetchMailBootstrap({ force = false } = {}) {
  if (!force && bootstrapCache) return bootstrapCache
  if (!force && bootstrapInflight) return bootstrapInflight
  bootstrapInflight = mailRpc('bootstrap')
    .then((data) => {
      bootstrapCache = data
      return data
    })
    .finally(() => {
      bootstrapInflight = null
    })
  return bootstrapInflight
}

const SSE_STALE_MS = 45_000

export function connectMailStream({ since = 0, onEvent, onOpen, onError }) {
  let closed = false
  let lastSeq = Number(since) || 0
  let es = null
  let reconnectTimer = null
  let staleTimer = null
  let reconnectDelayMs = 1500

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (staleTimer) {
      clearTimeout(staleTimer)
      staleTimer = null
    }
  }

  const scheduleReconnect = (immediate = false) => {
    if (closed) return
    if (staleTimer) {
      clearTimeout(staleTimer)
      staleTimer = null
    }
    es?.close()
    es = null
    if (reconnectTimer) {
      if (!immediate) return
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    const delay = immediate ? 150 : reconnectDelayMs
    if (!immediate) {
      reconnectDelayMs = Math.min(15_000, Math.round(reconnectDelayMs * 1.8))
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      open()
    }, delay)
  }

  const armStaleWatchdog = () => {
    if (staleTimer) clearTimeout(staleTimer)
    staleTimer = setTimeout(() => {
      if (!closed) {
        onError?.(new Error('SSE stream heartbeat timeout'))
        scheduleReconnect(false)
      }
    }, SSE_STALE_MS)
  }

  const open = () => {
    if (closed) return
    clearTimers()
    const url = `api/mail.events?since=${encodeURIComponent(lastSeq)}`
    es = new EventSource(url)
    armStaleWatchdog()
    es.onopen = () => {
      if (closed) return
      reconnectDelayMs = 1500
      armStaleWatchdog()
      onOpen?.()
    }
    es.addEventListener('ping', () => {
      if (!closed) armStaleWatchdog()
    })
    es.addEventListener('mail', (msg) => {
      if (closed) return
      armStaleWatchdog()
      try {
        const ev = JSON.parse(msg.data)
        if (Number(ev.seq) > lastSeq) lastSeq = Number(ev.seq)
        onEvent?.(ev)
      } catch {
        // ignore malformed event
      }
    })
    es.onerror = (err) => {
      if (closed) return
      onError?.(err)
      scheduleReconnect(false)
    }
  }

  const onOnline = () => {
    if (!closed) {
      reconnectDelayMs = 1500
      scheduleReconnect(true)
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline)
  }

  open()

  return () => {
    closed = true
    clearTimers()
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline)
    }
    es?.close()
    es = null
  }
}

export function formatRelativeAgo(ts) {
  if (!ts || !Number.isFinite(ts)) return '尚未记录'
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (diffSec < 10) return '刚刚'
  if (diffSec < 60) return `${diffSec} 秒前`
  const diffMin = Math.round(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.round(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  return `${Math.round(diffHr / 24)} 天前`
}

export function formatKeepAliveMode(mode) {
  if (mode === 'imap-idle') return 'IMAP IDLE 实时保活'
  if (mode === 'noop-heartbeat') return 'NOOP 心跳保活'
  return '定时轮询'
}

export function formatAccountStatusTooltip(acc) {
  const ka = acc?.keepAlive || {}
  const parts = []
  const stateMap = {
    connected: '在线保活中',
    syncing: '正在同步',
    connecting: '正在建立连接',
    reconnecting: '连接波动 · 自动重连保活中',
    degraded: '连接中断 · 持续自动重试保活',
    auth_error: '认证失效 · 请检查授权码或重新授权',
    disabled: '已停用',
    idle: '待机',
  }
  const st = acc?.syncing ? 'syncing' : ka.state || acc?.lastSyncStatus || 'idle'
  parts.push(`状态：${stateMap[st] || st}`)
  if (ka.mode) parts.push(`保活模式：${formatKeepAliveMode(ka.mode)}`)
  if (ka.lastHeartbeatAt) {
    parts.push(`最近心跳：${formatRelativeAgo(ka.lastHeartbeatAt)}${ka.latencyMs != null ? ` (${ka.latencyMs}ms)` : ''}`)
  }
  if (acc?.lastSyncAt) parts.push(`上次同步：${formatRelativeAgo(acc.lastSyncAt)}`)
  if (ka.totalReconnects > 0) parts.push(`已自动恢复连接：${ka.totalReconnects} 次`)
  if (ka.nextRetryAt && ka.nextRetryAt > Date.now()) {
    const waitSec = Math.max(1, Math.ceil((ka.nextRetryAt - Date.now()) / 1000))
    parts.push(`下次自动重试：${waitSec} 秒后`)
  }
  if (ka.lastError || acc?.lastError) parts.push(`详情：${ka.lastError || acc.lastError}`)
  return parts.join('\n')
}

export async function uploadMailAttachment(file) {
  const form = new FormData()
  form.append('file', file)
  const res = await fetch('api/mail.upload', {
    method: 'POST',
    body: form,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '上传附件失败')
  return data.attachment
}

export function formatMailDate(ts) {
  if (!ts || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  const sameYear = d.getFullYear() === now.getFullYear()
  if (sameYear) {
    return `${d.getMonth() + 1}/${d.getDate()}`
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

export function formatFullMailDate(ts) {
  if (!ts || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function formatAddr(entry) {
  if (!entry) return ''
  if (entry.name && entry.address) return `${entry.name} <${entry.address}>`
  return entry.name || entry.address || ''
}

export function formatAddrShort(entry) {
  if (!entry) return '(未知发件人)'
  return entry.name || entry.address || '(未知发件人)'
}
