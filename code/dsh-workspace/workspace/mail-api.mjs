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

export function connectMailStream({ since = 0, onEvent, onOpen, onError }) {
  let closed = false
  let lastSeq = Number(since) || 0
  let es = null
  let reconnectTimer = null

  const open = () => {
    if (closed) return
    const url = `api/mail.events?since=${encodeURIComponent(lastSeq)}`
    es = new EventSource(url)
    es.onopen = () => {
      if (!closed) onOpen?.()
    }
    es.addEventListener('mail', (msg) => {
      if (closed) return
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
      es?.close()
      es = null
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          open()
        }, 2500)
      }
    }
  }

  open()

  return () => {
    closed = true
    if (reconnectTimer) clearTimeout(reconnectTimer)
    es?.close()
    es = null
  }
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
