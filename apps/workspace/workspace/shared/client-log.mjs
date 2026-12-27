const MAX_EVENTS_PER_MIN = 10
const DEDUPE_WINDOW_MS = 10_000

let _installed = false
const _timestamps = []
const _recentKeys = new Map()

function sanitizeUrl(raw) {
  try {
    const s = String(raw || '')
    return s.replace(/([?&](?:token|access_token|refresh_token|api_key|apikey|secret|password|auth)=)[^&#\s]+/gi, '$1[REDACTED]').slice(0, 300)
  } catch {
    return ''
  }
}

function safeText(val, maxLen = 1500) {
  try {
    if (val instanceof Error) return String(val.message || val.name || 'Error').slice(0, maxLen)
    if (typeof val === 'string') return val.slice(0, maxLen)
    if (val === null || val === undefined) return ''
    return String(val).slice(0, maxLen)
  } catch {
    return '[unformattable]'
  }
}

function allowSend(dedupeKey) {
  const now = Date.now()
  while (_timestamps.length > 0 && _timestamps[0] <= now - 60_000) {
    _timestamps.shift()
  }
  if (_timestamps.length >= MAX_EVENTS_PER_MIN) return false
  for (const [k, ts] of _recentKeys.entries()) {
    if (now - ts > DEDUPE_WINDOW_MS) _recentKeys.delete(k)
  }
  const prev = _recentKeys.get(dedupeKey)
  if (prev !== undefined && now - prev <= DEDUPE_WINDOW_MS) return false
  _recentKeys.set(dedupeKey, now)
  if (_recentKeys.size > 32) {
    const oldest = _recentKeys.keys().next().value
    if (oldest !== undefined) _recentKeys.delete(oldest)
  }
  _timestamps.push(now)
  return true
}

export function reportClientError({ source = 'ui', level = 'error', message = '', stack = '', componentStack = '', extra = null } = {}) {
  try {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return
    if (window.location?.protocol === 'file:') return
    const cleanSource = safeText(source || 'ui', 60)
    const cleanMessage = safeText(message, 1500) || 'Unknown client error'
    if (!allowSend(`${cleanSource}:${cleanMessage}`)) return
    const body = JSON.stringify({
      level: level === 'warn' || level === 'info' ? level : 'error',
      source: cleanSource,
      message: cleanMessage,
      stack: safeText(stack, 8000),
      componentStack: safeText(componentStack, 4000),
      url: sanitizeUrl(window.location?.href || ''),
      ...(extra && typeof extra === 'object' ? { extra } : {}),
    })
    void fetch('api/siling.client-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {})
  } catch {}
}

export function installGlobalClientErrorLogging() {
  if (_installed || typeof window === 'undefined') return
  _installed = true
  window.addEventListener('error', (event) => {
    try {
      const err = event?.error
      const message =
        safeText(err?.message || event?.message || '') ||
        (event?.target?.tagName ? `resource load error: <${String(event.target.tagName).toLowerCase()}>` : 'window error')
      const stack = err instanceof Error && typeof err.stack === 'string' ? err.stack : ''
      const loc = event?.filename ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}` : ''
      reportClientError({
        source: 'window.error',
        level: 'error',
        message,
        stack,
        extra: loc ? { location: sanitizeUrl(loc) } : null,
      })
    } catch {}
  })
  window.addEventListener('unhandledrejection', (event) => {
    try {
      const reason = event?.reason
      const message = safeText(reason, 1500) || 'Unhandled promise rejection'
      const stack = reason instanceof Error && typeof reason.stack === 'string' ? reason.stack : ''
      reportClientError({
        source: 'window.unhandledrejection',
        level: 'error',
        message,
        stack,
      })
    } catch {}
  })
}
