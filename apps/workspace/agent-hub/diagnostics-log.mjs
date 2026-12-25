/**
 * Lightweight, zero-dependency, secret-redacting rotating JSONL diagnostics logger.
 *
 * Writes to `<dataDir>/logs/diagnostics.jsonl` (rotating to `.prev` at 2 MB) so
 * desktop, backend RPC, Mail, Agent plugins, GC telemetry, and frontend client
 * errors all land in one bounded, inspectable file without keeping extra state in RAM.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { inspect } from 'node:util'

export const MAX_DIAGNOSTICS_LOG_BYTES = 2 * 1024 * 1024
export const MAX_CRASH_LOG_BYTES = 1024 * 1024
const MAX_ERROR_CHARS = 16 * 1024
const MAX_STACK_CHARS = 8 * 1024
const MAX_MESSAGE_CHARS = 2 * 1024
const MAX_DETAIL_JSON_CHARS = 4 * 1024

const SECRET_PATTERNS = [
  /([?&](?:token|access_token|refresh_token|api_key|apikey|secret|password|passwd|auth)=)[^&\s"'<>]+/gi,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /((?:authorization|cookie|set-cookie|x-recorder-token)\s*[:=]\s*)[^\r\n,;]+/gi,
  /("(?:token|accessToken|refreshToken|apiKey|api_key|password|passwd|secret|clientSecret|authToken|companionToken|bridgeToken)"\s*:\s*")[^"]*(")/gi,
]

export function redactSecrets(input) {
  let text = typeof input === 'string' ? input : String(input ?? '')
  if (!text) return ''
  text = text.replace(SECRET_PATTERNS[0], '$1[REDACTED]')
  text = text.replace(SECRET_PATTERNS[1], '$1[REDACTED]')
  text = text.replace(SECRET_PATTERNS[2], '$1[REDACTED]')
  text = text.replace(SECRET_PATTERNS[3], '$1[REDACTED]$2')
  return text
}

export function safeFormatError(err, maxChars = MAX_ERROR_CHARS) {
  let text = ''
  try {
    if (err instanceof Error) {
      text = err.stack || err.message || err.name || 'Error'
    } else if (typeof err === 'string') {
      text = err
    } else {
      text = inspect(err, { depth: 3, breakLength: 120, maxStringLength: 4000 })
    }
  } catch {
    try {
      text = Object.prototype.toString.call(err)
    } catch {
      text = '[unformattable error]'
    }
  }
  const clean = redactSecrets(typeof text === 'string' ? text : '[unformattable error]')
  return clean.length > maxChars
    ? `${clean.slice(0, maxChars)} ... [truncated ${clean.length - maxChars} chars]`
    : clean
}

export function safeExtractStack(err) {
  try {
    if (err instanceof Error && typeof err.stack === 'string' && err.stack) {
      const clean = redactSecrets(err.stack)
      return clean.length > MAX_STACK_CHARS
        ? `${clean.slice(0, MAX_STACK_CHARS)} ... [truncated ${clean.length - MAX_STACK_CHARS} chars]`
        : clean
    }
  } catch {}
  return ''
}

function sanitizeDetails(details) {
  if (details === null || details === undefined) return undefined
  try {
    const raw = JSON.stringify(details)
    if (!raw) return undefined
    const redacted = redactSecrets(raw)
    if (redacted.length <= MAX_DETAIL_JSON_CHARS) {
      return JSON.parse(redacted)
    }
    return { truncated: true, preview: redacted.slice(0, MAX_DETAIL_JSON_CHARS) }
  } catch {
    return { preview: safeFormatError(details, MAX_DETAIL_JSON_CHARS) }
  }
}

function rotateIfNeeded(logPath, maxBytes) {
  try {
    if (statSync(logPath).size >= maxBytes) {
      renameSync(logPath, `${logPath}.prev`)
    }
  } catch {}
}

export function diagnosticsLogPath(dataDir) {
  return join(dataDir, 'logs', 'diagnostics.jsonl')
}

export function appendDiagnosticRecord(dataDir, record = {}) {
  if (!dataDir) return false
  try {
    const dir = join(dataDir, 'logs')
    mkdirSync(dir, { recursive: true })
    const logPath = join(dir, 'diagnostics.jsonl')
    rotateIfNeeded(logPath, MAX_DIAGNOSTICS_LOG_BYTES)
    const level =
      record.level === 'error' || record.level === 'warn' || record.level === 'info' || record.level === 'debug'
        ? record.level
        : 'info'
    const source = redactSecrets(String(record.source || 'app')).slice(0, 80)
    const rawMsg =
      typeof record.message === 'string'
        ? redactSecrets(record.message)
        : safeFormatError(record.message, MAX_MESSAGE_CHARS)
    const msg =
      rawMsg.length > MAX_MESSAGE_CHARS
        ? `${rawMsg.slice(0, MAX_MESSAGE_CHARS)} ... [truncated ${rawMsg.length - MAX_MESSAGE_CHARS} chars]`
        : rawMsg
    const stack =
      typeof record.stack === 'string' && record.stack
        ? redactSecrets(record.stack).slice(0, MAX_STACK_CHARS)
        : undefined
    const details = sanitizeDetails(record.details)
    const payload = {
      ts: record.ts || new Date().toISOString(),
      pid: process.pid,
      level,
      source,
      msg,
      ...(details !== undefined ? { details } : {}),
      ...(stack ? { stack } : {}),
    }
    appendFileSync(logPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
    return true
  } catch {
    return false
  }
}

export function appendCrashLog(dataDir, kind, err) {
  const detail = safeFormatError(err)
  const ts = new Date().toISOString()
  const entry = `[${ts}] pid=${process.pid} ${kind}: ${detail}\n`
  try {
    console.error(entry.trimEnd())
  } catch {}
  try {
    mkdirSync(dataDir, { recursive: true })
    const logPath = join(dataDir, 'crash.log')
    rotateIfNeeded(logPath, MAX_CRASH_LOG_BYTES)
    appendFileSync(logPath, entry, { encoding: 'utf8', mode: 0o600 })
  } catch {}
  appendDiagnosticRecord(dataDir, {
    ts,
    level: 'error',
    source: `process.${kind}`,
    message: detail.split('\n', 1)[0],
    stack: detail,
  })
}

export function createSlidingRateLimiter({ maxEvents = 30, windowMs = 60_000 } = {}) {
  const timestamps = []
  return function allow(now = Date.now()) {
    const cutoff = now - windowMs
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift()
    }
    if (timestamps.length >= maxEvents) return false
    timestamps.push(now)
    return true
  }
}
