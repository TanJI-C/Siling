/**
 * Cordis Plugin: `unified-agent-hub`
 *
 * Provides `ctx.agentHub` for all Agent Runtime plugins (`codex`, `antigravity`,
 * and any future plugins) and mounts owner-authenticated HTTP + SSE endpoints
 * on DeepSeek Harness's native connection layer.
 */

import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { mkdir, open, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { CompanionServer } from './companion-server.mjs'
import { AgentDesktopNotifier } from './desktop-bridge.mjs'
import {
  appendCrashLog,
  appendDiagnosticRecord,
  createSlidingRateLimiter,
  redactSecrets,
  safeExtractStack,
  safeFormatError,
} from './diagnostics-log.mjs'
import { AgentHub } from './hub.mjs'
import { RemoteRelayManager } from './remote-relay.mjs'

const _require = createRequire(import.meta.url)
let _wfsMod = null
const _wfs = () => (_wfsMod ??= _require('./workspace-fs.mjs'))
const readUploadedAsset = (...args) => _wfs().readUploadedAsset(...args)
const parseByteRange = (...args) => _wfs().parseByteRange(...args)
const readRemoteFileBuffer = (...args) => _wfs().readRemoteFileBuffer(...args)

export const name = 'unified-agent-hub'
export const inject = ['connection']

function detectInitialOriginFromArgv() {
  const idx = process.argv.indexOf('--port')
  if (idx >= 0 && process.argv[idx + 1] && /^\d+$/.test(process.argv[idx + 1])) {
    const hostIdx = process.argv.indexOf('--host')
    const host = hostIdx >= 0 && process.argv[hostIdx + 1] ? process.argv[hostIdx + 1] : '127.0.0.1'
    return `http://${host}:${process.argv[idx + 1]}`
  }
  return ''
}

async function writeBridgeDescriptor(hub, origin) {
  if (!origin || !hub?.bridgeFile) return
  if (hub.bridgeBaseUrl === origin) return
  hub.bridgeBaseUrl = origin
  try {
    await mkdir(dirname(hub.bridgeFile), { recursive: true })
    await writeFile(
      hub.bridgeFile,
      JSON.stringify({ baseUrl: origin, token: hub.bridgeToken, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    )
  } catch {}
}

const LONG_RUNNING_RPC_OPS = new Set([
  'turns.send',
  'turns.editResend',
  'turns.queue.sendNow',
  'agents.consult',
  'sideQuestion.ask',
  'sessions.sync',
  'targets.sync',
  'providers.quota',
  'terminal.exec',
  'handoff.create',
  'bots.schedules.runNow',
  'automations.runNow',
])
const SLOW_RPC_WARN_MS = 3000
const MAX_CLIENT_LOG_BODY_BYTES = 32 * 1024
const MAX_CLIENT_LOG_BATCH = 10

export async function apply(ctx, config = {}) {
  const defaultCwd = config.defaultCwd || config.root || process.cwd()
  const dataDir =
    config.dataDir ||
    join(process.env.DSH_HOME || join(defaultCwd, 'data/runtime/uaw'), 'uaw')

  const autoWarmup = Boolean(config.autoWarmup || process.env.UAW_AUTO_WARMUP === '1')
  const hub = new AgentHub({ defaultCwd, dataDir, autoWarmup })
  const onUncaughtExceptionMonitor = (err, origin) => {
    appendCrashLog(dataDir, `uncaughtException (${origin || 'unknown'})`, err)
  }
  const onUnhandledRejection = (reason) => {
    appendCrashLog(dataDir, 'unhandledRejection', reason)
    try {
      const summary = safeFormatError(reason).split('\n', 1)[0].slice(0, 500)
      hub.recordDiagnostic('process', 'error', `unhandledRejection: ${summary}`)
    } catch {}
  }
  process.on('uncaughtExceptionMonitor', onUncaughtExceptionMonitor)
  process.on('unhandledRejection', onUnhandledRejection)
  await hub.init()
  const desktopNotifier = new AgentDesktopNotifier({
    libraryRoot: defaultCwd,
    bridgeFile: config.desktopBridgeFile || '',
    platform: config.enableDesktopBridge === false ? 'disabled' : process.platform,
  })
  desktopNotifier.attach(hub)
  hub._desktopNotifier = desktopNotifier
  const companion = new CompanionServer({ hub })
  hub.attachCompanionServer(companion)
  await companion.start().catch((err) => {
    hub.recordDiagnostic('companion', 'warn', `CompanionServer failed to start: ${err?.message || err}`)
  })

  const remoteRelay = new RemoteRelayManager({
    dshHome: process.env.DSH_HOME || '',
    defaultCwd,
    onStateChange: (status) => {
      hub.emitEvent?.('remoteRelay.status', { status })
    },
  })
  hub._remoteRelay = remoteRelay
  if (config.enableRemoteRelay !== false) {
    void remoteRelay.init().catch((err) => {
      hub.recordDiagnostic('remote-relay', 'warn', `RemoteRelay failed to init: ${err?.message || err}`)
    })
  }

  // Keep the dedicated loopback bridge server (`hub._bridgeServer`) authoritative
  // because DSH's main webserver protects `/api/*` with cookie/session auth while
  // the dedicated bridge listener validates the per-process Bearer token directly.
  if (!hub._bridgeServer) {
    const initialOrigin = detectInitialOriginFromArgv()
    if (initialOrigin) void writeBridgeDescriptor(hub, initialOrigin)
  }
  ctx.provide('agentHub', hub)

  // Only warm heavy agent runtimes eagerly on boot when explicitly requested;
  // default mode hydrates cached status/sessions from disk instantly (<5ms)
  // and connects local runtimes on demand so idle DSH instances keep 0 child processes.
  let warmupTimer = null
  if (autoWarmup) {
    warmupTimer = setTimeout(() => {
      if (!hub.disposed) void hub.warmup('local')
    }, 60)
    warmupTimer.unref?.()
  }

  ctx.effect(() => () => {
    process.off('uncaughtExceptionMonitor', onUncaughtExceptionMonitor)
    process.off('unhandledRejection', onUnhandledRejection)
    if (warmupTimer) clearTimeout(warmupTimer)
    desktopNotifier.dispose()
    void remoteRelay.dispose()
    void companion.stop()
    void hub.dispose()
  })

  // 1. Real-time Server-Sent Events stream (`/api/uaw.events`)
  ctx.connection.fetch.register({
    path: '/api/uaw.events',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const url = new URL(request.url)
      const sinceParam = url.searchParams.get('since') || request.headers.get('last-event-id') || '0'
      const sinceSeq = Number(sinceParam) || 0
      const encoder = new TextEncoder()
      let unsubscribe = null
      let heartbeat = null

      const stream = new ReadableStream({
        start(controller) {
          const write = (chunk) => {
            try {
              controller.enqueue(encoder.encode(chunk))
            } catch {
              // Stream already closed
            }
          }
          const sendEvent = (ev) => {
            write(`id: ${ev.seq}\nevent: uaw\ndata: ${JSON.stringify(ev)}\n\n`)
          }

          write(`retry: 2000\n: connected seq=${hub.seq}\n\n`)
          if (sinceSeq > 0) {
            if (typeof hub.hasReplayGap === 'function' && hub.hasReplayGap(sinceSeq)) {
              sendEvent({
                seq: hub.seq,
                type: 'stream.gap',
                timestamp: new Date().toISOString(),
                payload: { sinceSeq, latestSeq: hub.seq },
              })
            }
            for (const ev of hub.replaySince(sinceSeq)) sendEvent(ev)
          }

          unsubscribe = hub.subscribe(sendEvent)
          heartbeat = setInterval(() => {
            write(`: ping ${Date.now()}\n\n`)
          }, 15_000)
          heartbeat.unref?.()

          request.signal?.addEventListener(
            'abort',
            () => {
              if (heartbeat) clearInterval(heartbeat)
              unsubscribe?.()
              try { controller.close() } catch {}
            },
            { once: true },
          )
        },
        cancel() {
          if (heartbeat) clearInterval(heartbeat)
          unsubscribe?.()
        },
      })

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      })
    },
  })

  // 2. Unified JSON RPC endpoint (`/api/uaw.rpc`)
  ctx.connection.fetch.register({
    path: '/api/uaw.rpc',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const startedAt = Date.now()
      let op = ''
      try {
        if (!hub._bridgeServer) {
          const origin = new URL(request.url).origin
          if (origin && origin !== hub.bridgeBaseUrl) void writeBridgeDescriptor(hub, origin)
        }
        const body = await request.json()
        op = typeof body?.op === 'string' ? body.op : ''
        const result = await dispatchRpc(hub, op, body)
        const durationMs = Date.now() - startedAt
        if (durationMs >= SLOW_RPC_WARN_MS && !LONG_RUNNING_RPC_OPS.has(op)) {
          appendDiagnosticRecord(dataDir, {
            level: 'warn',
            source: 'uaw.rpc.slow',
            message: `slow rpc op=${op || 'unknown'} durationMs=${durationMs}`,
            details: { op, durationMs },
          })
        }
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        const durationMs = Date.now() - startedAt
        appendDiagnosticRecord(dataDir, {
          level: 'error',
          source: 'uaw.rpc',
          message: `op=${op || 'unknown'} failed (${durationMs}ms): ${safeFormatError(err, 1024).split('\n', 1)[0]}`,
          details: { op, durationMs },
          stack: safeExtractStack(err),
        })
        return Response.json(
          { error: err?.message || String(err) },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    },
  })

  // 2b. Loopback Workspace Bridge endpoint (`/api/uaw.workspace-bridge`)
  // Allows external runtimes (Codex / Antigravity) to invoke registered workspace
  // adapters via `workspace-bridge-cli.mjs` using the ephemeral per-process bearer token.
  ctx.connection.fetch.register({
    path: '/api/uaw.workspace-bridge',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const startedAt = Date.now()
      let actionLabel = ''
      try {
        const auth = request.headers.get('authorization') || ''
        if (auth && auth !== `Bearer ${hub.bridgeToken}`) {
          return Response.json({ error: 'Invalid bridge token' }, { status: 403 })
        }
        const body = await request.json()
        actionLabel = body?.op || `${body?.workspace || ''}:${body?.action || ''}`
        if (body?.op === 'list') {
          return Response.json({ workspaces: hub.listWorkspaceAdapters() }, { headers: { 'Cache-Control': 'no-store' } })
        }
        if (body?.op === 'context') {
          const context = await hub.resolveWorkspaceContext(body)
          return Response.json({ context }, { headers: { 'Cache-Control': 'no-store' } })
        }
        const result = await hub.executeWorkspaceAction({
          workspace: body?.workspace,
          action: body?.action,
          args: body?.args || {},
          sessionId: body?.sessionId || '',
        })
        return Response.json({ ok: true, result }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        const durationMs = Date.now() - startedAt
        appendDiagnosticRecord(dataDir, {
          level: 'error',
          source: 'uaw.workspace-bridge',
          message: `${actionLabel || 'bridge'} failed (${durationMs}ms): ${safeFormatError(err, 1024).split('\n', 1)[0]}`,
          details: { action: actionLabel, durationMs },
          stack: safeExtractStack(err),
        })
        return Response.json(
          { error: err?.message || String(err) },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    },
  })

  // 3. Attachment Upload endpoint (`/api/uaw.upload`)
  ctx.connection.fetch.register({
    path: '/api/uaw.upload',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const startedAt = Date.now()
      try {
        const body = await request.json()
        const uploaded = await hub.saveUpload(body || {})
        return Response.json(uploaded, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        const durationMs = Date.now() - startedAt
        appendDiagnosticRecord(dataDir, {
          level: 'error',
          source: 'uaw.upload',
          message: `upload failed (${durationMs}ms): ${safeFormatError(err, 1024).split('\n', 1)[0]}`,
          details: { durationMs },
          stack: safeExtractStack(err),
        })
        return Response.json(
          { error: err?.message || String(err) },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    },
  })

  // 3b. Owner-authenticated Client Error Reporter (`/api/siling.client-log`)
  const allowClientLog = createSlidingRateLimiter({ maxEvents: 30, windowMs: 60_000 })
  ctx.connection.fetch.register({
    path: '/api/siling.client-log',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const raw = await request.text()
        if (Buffer.byteLength(raw, 'utf8') > MAX_CLIENT_LOG_BODY_BYTES) {
          return Response.json({ error: 'Payload too large' }, { status: 413, headers: { 'Cache-Control': 'no-store' } })
        }
        const parsed = JSON.parse(raw || '{}')
        const rawEntries = Array.isArray(parsed?.entries) ? parsed.entries.slice(0, MAX_CLIENT_LOG_BATCH) : [parsed]
        let accepted = 0
        for (const item of rawEntries) {
          if (!item || typeof item !== 'object') continue
          if (!allowClientLog()) {
            return Response.json(
              { error: 'Rate limit exceeded', accepted },
              { status: 429, headers: { 'Cache-Control': 'no-store' } },
            )
          }
          const src = redactSecrets(String(item.source || 'ui')).slice(0, 60)
          const level = item.level === 'warn' || item.level === 'info' ? item.level : 'error'
          const stackParts = [
            typeof item.stack === 'string' ? item.stack : '',
            typeof item.componentStack === 'string' ? `ComponentStack:\n${item.componentStack}` : '',
          ].filter(Boolean)
          appendDiagnosticRecord(dataDir, {
            level,
            source: `client:${src}`,
            message: typeof item.message === 'string' ? item.message : safeFormatError(item.message, 1500),
            stack: stackParts.join('\n\n'),
            details: {
              ...(typeof item.url === 'string' && item.url ? { url: redactSecrets(item.url).slice(0, 300) } : {}),
              ...(item.extra && typeof item.extra === 'object' ? { extra: item.extra } : {}),
            },
          })
          accepted += 1
        }
        return Response.json({ ok: true, accepted }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        return Response.json(
          { error: safeFormatError(err, 256) },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    },
  })

  // 4. Scoped Asset Reader (`/api/uaw.asset`)
  const SANDBOXED_INLINE_MIMES = new Set([
    'image/svg+xml',
    'text/html',
    'application/xhtml+xml',
    'application/xml',
    'text/xml',
  ])
  ctx.connection.fetch.register({
    path: '/api/uaw.asset',
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const url = new URL(request.url)
        const fileToken = url.searchParams.get('file') || ''
        if (fileToken) {
          const entry = hub.resolveWorkspaceFileAsset(fileToken)
          const isDownload = url.searchParams.get('download') === '1'
          const baseMime = String(entry.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase()
          const disposition = `${isDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(entry.name || 'file')}`
          const rangeHeader = request.headers.get('range')

          if (entry.target && entry.target.kind === 'ssh') {
            const baseHeaders = {
              'Content-Type': baseMime,
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'private, no-cache',
              'Accept-Ranges': 'bytes',
              'Content-Disposition': disposition,
              ...(SANDBOXED_INLINE_MIMES.has(baseMime)
                ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" }
                : {}),
            }
            const buffer = await readRemoteFileBuffer(entry.target, entry.path)
            const total = buffer.length
            const parsedRange = parseByteRange(rangeHeader, total)
            if (parsedRange === 'invalid') {
              return new Response(null, {
                status: 416,
                headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
              })
            }
            const sliceStart = parsedRange ? parsedRange.start : 0
            const sliceEnd = parsedRange ? parsedRange.end : Math.max(0, total - 1)
            const length = parsedRange ? sliceEnd - sliceStart + 1 : total
            const headers = parsedRange
              ? { ...baseHeaders, 'Content-Range': `bytes ${sliceStart}-${sliceEnd}/${total}`, 'Content-Length': String(length) }
              : { ...baseHeaders, 'Content-Length': String(total) }
            if (request.method === 'HEAD') {
              return new Response(null, { status: parsedRange ? 206 : 200, headers })
            }
            const body = parsedRange ? buffer.subarray(sliceStart, sliceEnd + 1) : buffer
            return new Response(body, { status: parsedRange ? 206 : 200, headers })
          }

          const info = await stat(entry.path)
          if (!info.isFile()) {
            return Response.json({ error: '目标不是普通文件' }, { status: 404 })
          }
          const total = info.size
          const etag = `W/"${total.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`
          const baseHeaders = {
            'Content-Type': baseMime,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, no-cache',
            'Accept-Ranges': 'bytes',
            ETag: etag,
            'Last-Modified': info.mtime.toUTCString(),
            'Content-Disposition': disposition,
            ...(SANDBOXED_INLINE_MIMES.has(baseMime)
              ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" }
              : {}),
          }
          if (!rangeHeader) {
            const inm = request.headers.get('if-none-match')
            if (!isDownload && inm && inm.split(',').some((tag) => tag.trim() === etag)) {
              return new Response(null, { status: 304, headers: baseHeaders })
            }
            if (request.method === 'HEAD') {
              return new Response(null, {
                status: 200,
                headers: { ...baseHeaders, 'Content-Length': String(total) },
              })
            }
          }
          const parsedRange = parseByteRange(rangeHeader, total)
          if (parsedRange === 'invalid') {
            return new Response(null, {
              status: 416,
              headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
            })
          }
          if (parsedRange && request.method === 'HEAD') {
            return new Response(null, {
              status: 206,
              headers: {
                ...baseHeaders,
                'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
                'Content-Length': String(parsedRange.end - parsedRange.start + 1),
              },
            })
          }
          const fileHandle = await open(entry.path, 'r')
          const stream = parsedRange
            ? fileHandle.createReadStream({ start: parsedRange.start, end: parsedRange.end })
            : fileHandle.createReadStream()
          request.signal?.addEventListener('abort', () => stream.destroy(), { once: true })
          const headers = parsedRange
            ? {
                ...baseHeaders,
                'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
                'Content-Length': String(parsedRange.end - parsedRange.start + 1),
              }
            : { ...baseHeaders, 'Content-Length': String(total) }
          return new Response(Readable.toWeb(stream), {
            status: parsedRange ? 206 : 200,
            headers,
          })
        }

        const source = url.searchParams.get('source') || ''
        if (source === 'dsh') {
          const attachmentsSvc = ctx.get?.('attachments') || ctx.attachments
          if (!attachmentsSvc || typeof attachmentsSvc.readImage !== 'function') {
            return Response.json({ error: 'DSH 附件服务不可用' }, { status: 404 })
          }
          const attachmentId = String(url.searchParams.get('attachmentId') || '').trim()
          const mediaType = String(url.searchParams.get('mediaType') || '').trim()
          const bytes = Number(url.searchParams.get('bytes'))
          const width = Number(url.searchParams.get('width'))
          const height = Number(url.searchParams.get('height'))
          const name = url.searchParams.get('name') || undefined
          if (
            !/^sha256:[a-f0-9]{64}$/.test(attachmentId) ||
            !/^image\/(png|jpeg|webp|gif)$/.test(mediaType) ||
            !Number.isInteger(bytes) ||
            bytes <= 0 ||
            !Number.isInteger(width) ||
            width <= 0 ||
            !Number.isInteger(height) ||
            height <= 0
          ) {
            return Response.json({ error: '无效的 DSH 附件引用' }, { status: 400 })
          }
          const stored = await attachmentsSvc.readImage({
            attachmentId,
            mediaType,
            bytes,
            width,
            height,
            ...(name ? { name } : {}),
          })
          return new Response(Buffer.from(stored.data), {
            status: 200,
            headers: {
              'Content-Type': stored.ref?.mediaType || mediaType,
              'Cache-Control': 'private, max-age=86400, immutable',
            },
          })
        }

        const inlineAsset = url.searchParams.get('inline') || ''
        if (inlineAsset) {
          const { buffer, mimeType } = await hub.readInlineImageAsset(inlineAsset)
          return new Response(buffer, {
            status: 200,
            headers: {
              'Content-Type': mimeType,
              'Cache-Control': 'private, max-age=31536000, immutable',
            },
          })
        }

        const localToken = url.searchParams.get('local') || ''
        if (localToken) {
          const { buffer, mimeType } = await hub.readLocalImageAsset(localToken)
          return new Response(buffer, {
            status: 200,
            headers: {
              'Content-Type': mimeType,
              'Cache-Control': 'private, max-age=3600',
            },
          })
        }

        const id = url.searchParams.get('id') || ''
        const fileName = url.searchParams.get('name') || ''
        const { buffer, mimeType } = await readUploadedAsset(hub.uploadDir, id, fileName)
        return new Response(buffer, {
          status: 200,
          headers: {
            'Content-Type': mimeType,
            'Cache-Control': 'private, max-age=3600',
          },
        })
      } catch (err) {
        return Response.json({ error: err?.message || 'Not found' }, { status: 404 })
      }
    },
  })

  // 5. Real-time Interactive PTY Terminal SSE Stream (`/api/uaw.terminal.stream`)
  ctx.connection.fetch.register({
    path: '/api/uaw.terminal.stream',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const url = new URL(request.url)
      const ptyId = url.searchParams.get('ptyId') || ''
      const afterSeq = Number(url.searchParams.get('afterSeq') || '0') || 0
      const info = hub.getTerminalPty(ptyId)
      if (!info) {
        return Response.json({ error: `终端会话不存在: ${ptyId}` }, { status: 404 })
      }

      const encoder = new TextEncoder()
      let unsubscribe = null
      let heartbeat = null

      const stream = new ReadableStream({
        start(controller) {
          const write = (chunk) => {
            try {
              controller.enqueue(encoder.encode(chunk))
            } catch {
              // Stream already closed
            }
          }
          const sendEvent = (ev) => {
            write(`event: term\ndata: ${JSON.stringify(ev)}\n\n`)
          }

          write(`retry: 1500\n: connected pty=${ptyId}\n\n`)
          sendEvent({ type: 'ready', session: info })
          try {
            unsubscribe = hub.subscribeTerminalPty(ptyId, sendEvent, { afterSeq })
          } catch (err) {
            sendEvent({ type: 'error', error: err?.message || String(err) })
          }

          heartbeat = setInterval(() => {
            write(`: ping ${Date.now()}\n\n`)
          }, 15_000)
          heartbeat.unref?.()

          request.signal?.addEventListener(
            'abort',
            () => {
              if (heartbeat) clearInterval(heartbeat)
              unsubscribe?.()
              try { controller.close() } catch {}
            },
            { once: true },
          )
        },
        cancel() {
          if (heartbeat) clearInterval(heartbeat)
          unsubscribe?.()
        },
      })

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      })
    },
  })

  // 6. Authenticated Local CA Certificate / iOS Profile Download (`/api/uaw.remote-relay.ca`)
  ctx.connection.fetch.register({
    path: '/api/uaw.remote-relay.ca',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const url = new URL(request.url)
        const format = (url.searchParams.get('format') || 'mobileconfig').toLowerCase()
        const artifacts = await remoteRelay.getCaArtifacts()
        if (artifacts.custom || !artifacts.caPem) {
          return Response.json({ error: '当前使用自定义 TLS 证书，无需下载本地 CA 描述文件' }, { status: 404 })
        }
        if (format === 'crt' || format === 'pem') {
          return new Response(artifacts.caPem, {
            status: 200,
            headers: {
              'Content-Type': 'application/x-x509-ca-cert',
              'Content-Disposition': 'attachment; filename="siling-local-ca.crt"',
              'Cache-Control': 'no-store',
            },
          })
        }
        return new Response(artifacts.mobileConfigXml, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-apple-aspen-config; charset=utf-8',
            'Content-Disposition': 'attachment; filename="siling-local-ca.mobileconfig"',
            'Cache-Control': 'no-store',
          },
        })
      } catch (err) {
        return Response.json({ error: err?.message || '生成本地 CA 描述文件失败' }, { status: 500 })
      }
    },
  })
}

const uiFocusState = { seq: 0, sessionKey: '', at: 0 }

async function dispatchRpc(hub, op, body = {}) {
  switch (op) {
    case 'ui.focus': {
      uiFocusState.seq += 1
      uiFocusState.sessionKey = String(body.sessionKey || '').trim()
      uiFocusState.at = Date.now()
      hub.emitEvent?.('ui.focus', {
        focusSeq: uiFocusState.seq,
        sessionKey: uiFocusState.sessionKey,
        focusAt: uiFocusState.at,
      })
      return {
        ok: true,
        focusSeq: uiFocusState.seq,
        sessionKey: uiFocusState.sessionKey,
        focusAt: uiFocusState.at,
      }
    }
    case 'ui.focusStatus':
      return {
        focusSeq: uiFocusState.seq,
        sessionKey: uiFocusState.sessionKey,
        focusAt: uiFocusState.at,
      }
    case 'pet.status':
      return hub._desktopNotifier
        ? hub._desktopNotifier.getSnapshot()
        : {
            state: 'idle',
            runningCount: 0,
            waitingCount: 0,
            sessionKey: '',
            providerId: '',
            label: '',
            detail: '',
            updatedAtMs: Date.now(),
          }
    case 'bootstrap':
      return hub.getBootstrap({ targetId: body.targetId || 'local', refresh: Boolean(body.refresh) })
    case 'providers.status':
      return hub.getProviderStatus(body.providerId, body.targetId || 'local')
    case 'providers.quota':
      return hub.refreshQuota(body.providerId, body.targetId || 'local')
    case 'chatgpt.config':
      return hub.readChatGptConfig(body.sessionKey || '')
    case 'config.get':
      return hub.getConfig(body.providerId, body.targetId || 'local', body.sessionKey || null)
    case 'config.update':
      return hub.updateConfig(body.providerId, body.patch || {}, body.targetId || 'local', body.sessionKey || null)
    case 'sessions.list':
      return hub.listAllSessions({
        providerId: body.providerId || null,
        targetId: body.targetId || 'local',
        workspace: body.workspace || '',
        query: body.query || '',
        includeArchived: Boolean(body.includeArchived),
      })
    case 'sessions.sync':
      return hub.syncSessions({
        providerId: body.providerId || null,
        targetId: body.targetId || 'local',
        force: body.force !== false,
        onlyIfChanged: Boolean(body.onlyIfChanged),
        includeRemoteTargets: Boolean(body.includeRemoteTargets),
      })
    case 'sessions.create':
      return hub.createSession(body)
    case 'sessions.prewarm':
      return hub.prewarmSession(body)
    case 'sessions.load':
      return hub.loadSession(body.sessionKey, {
        cwd: body.cwd || '',
        optional: Boolean(body.optional),
        fast: Boolean(body.fast),
      })
    case 'sessions.fork':
      return hub.forkSession(body.sessionKey, {
        turnId: body.turnId || null,
        turnIndex: typeof body.turnIndex === 'number' ? body.turnIndex : null,
        title: body.title || '',
      })
    case 'sessions.rename':
      return hub.renameSession(body.sessionKey, body.title)
    case 'sessions.archive':
      return hub.archiveSession(body.sessionKey, body.archived !== false)
    case 'sessions.pin':
      return hub.pinSession(body.sessionKey, body.pinned !== false)
    case 'sessions.updateMeta':
      return hub.updateSessionMeta({
        sessionKey: body.sessionKey,
        pinned: body.pinned,
        title: body.title,
        archived: body.archived,
        workspaceOrigin: body.workspaceOrigin,
        tags: body.tags,
      })
    case 'sessions.bindWorktree':
      return hub.bindSessionWorktree({
        sessionKey: body.sessionKey,
        worktreePath: body.worktreePath || '',
        source: body.source || 'manual',
        dismissPath: body.dismissPath || '',
      })
    case 'workspace.context':
      return { context: await hub.resolveWorkspaceContext(body) }
    case 'workspace.action':
      return {
        ok: true,
        result: await hub.executeWorkspaceAction({
          workspace: body.workspace,
          action: body.action,
          args: body.args || {},
          sessionId: body.sessionId || '',
        }),
      }
    case 'workspaces.add':
      return hub.addWorkspace({ path: body.path, targetId: body.targetId || 'local' })
    case 'workspaces.remove':
      return hub.removeWorkspace({
        path: body.path,
        targetId: body.targetId || 'local',
        archiveSessions: Boolean(body.archiveSessions),
      })
    case 'workspaces.restore':
      return hub.restoreWorkspace({
        path: body.path,
        targetId: body.targetId || 'local',
        unarchiveSessions: Boolean(body.unarchiveSessions),
      })
    case 'turns.send':
      return hub.sendPrompt(body.sessionKey, body)
    case 'turns.enqueue':
      return hub.enqueuePrompt(body.sessionKey, body)
    case 'turns.preempt':
      return hub.preemptPrompt(body.sessionKey, body)
    case 'turns.queue.list':
      return { sessionKey: body.sessionKey, queue: hub.getQueuedMessages(body.sessionKey) }
    case 'turns.queue.remove':
      return hub.removeQueuedPrompt(body.sessionKey, body.itemId)
    case 'turns.queue.update':
      return hub.updateQueuedPrompt(body.sessionKey, body.itemId, {
        text: body.text,
        attachments: body.attachments,
        references: body.references,
        quotes: body.quotes,
      })
    case 'turns.queue.reorder':
      return hub.reorderQueuedPrompt(body.sessionKey, body.itemId, body.toIndex)
    case 'turns.queue.clear':
      return hub.clearQueuedPrompts(body.sessionKey)
    case 'turns.queue.sendNow':
      return hub.sendQueuedPromptNow(body.sessionKey, body.itemId || '', {
        mode: body.mode || 'auto',
      })
    case 'turns.editResend':
      return hub.editAndResendTurn(body.sessionKey, {
        turnId: body.turnId || null,
        turnIndex: typeof body.turnIndex === 'number' ? body.turnIndex : null,
        turnSource: body.turnSource === 'inherited' ? 'inherited' : null,
        text: body.text || '',
        attachments: Array.isArray(body.attachments) ? body.attachments : [],
        references: Array.isArray(body.references) ? body.references : [],
        quotes: Array.isArray(body.quotes) ? body.quotes : [],
        model: body.model,
        effort: body.effort,
        mode: body.mode,
        sandbox: body.sandbox,
      })
    case 'turns.interrupt':
      return hub.interruptSession(body.sessionKey)
    case 'turns.steer':
      return hub.steerSession(body.sessionKey, body)
    case 'approvals.respond':
      return hub.respondApproval(body.requestId, body.decision)
    case 'userInput.respond':
      return hub.respondUserInput(body.requestId, body.answers || {})
    case 'handoff.create':
      return hub.migrateSession(body)
    case 'git.inspect':
      return hub.inspectGit(body.cwd, body.targetId || 'local', { commitLimit: body.commitLimit })
    case 'git.fileDiff':
      return hub.getGitFileDiff({
        cwd: body.cwd,
        filePath: body.filePath,
        staged: Boolean(body.staged),
        targetId: body.targetId || 'local',
      })
    case 'git.commitDetail':
      return hub.getGitCommitDetail({
        cwd: body.cwd,
        hash: body.hash,
        targetId: body.targetId || 'local',
      })
    case 'git.stage':
      return hub.stageGitFiles({
        cwd: body.cwd,
        paths: body.paths,
        all: Boolean(body.all),
        targetId: body.targetId || 'local',
      })
    case 'git.unstage':
      return hub.unstageGitFiles({
        cwd: body.cwd,
        paths: body.paths,
        all: Boolean(body.all),
        targetId: body.targetId || 'local',
      })
    case 'git.discard':
      return hub.discardGitFiles({
        cwd: body.cwd,
        paths: body.paths,
        untracked: Boolean(body.untracked),
        targetId: body.targetId || 'local',
      })
    case 'git.commit':
      return hub.commitGitStaged({
        cwd: body.cwd,
        message: body.message,
        targetId: body.targetId || 'local',
      })
    case 'git.checkout':
      return hub.checkoutGitBranch({
        cwd: body.cwd,
        branch: body.branch,
        targetId: body.targetId || 'local',
      })
    case 'git.compare':
      return hub.compareGit({
        cwd: body.cwd,
        baseRef: body.baseRef || '',
        targetRef: body.targetRef || '',
        baseWorktreePath: body.baseWorktreePath || '',
        targetWorktreePath: body.targetWorktreePath || '',
        mode: body.mode || 'merge-base',
        includeUncommitted: Boolean(body.includeUncommitted),
        targetId: body.targetId || 'local',
      })
    case 'git.compareDiff':
      return hub.getCompareFileDiff({
        cwd: body.cwd,
        leftRef: body.leftRef || '',
        rightRef: body.rightRef || '',
        filePath: body.filePath || '',
        oldPath: body.oldPath || '',
        targetId: body.targetId || 'local',
      })
    case 'git.worktrees.list':
      return hub.listWorktrees({ cwd: body.cwd || '', targetId: body.targetId || 'local' })
    case 'git.worktrees.create':
      return hub.createWorktree(body)
    case 'git.worktrees.preflight':
      return hub.preflightRemoveWorktree({
        repoPath: body.repoPath || '',
        worktreePath: body.worktreePath || '',
      })
    case 'git.worktrees.remove':
      return hub.removeWorktree({
        repoPath: body.repoPath || '',
        worktreePath: body.worktreePath || '',
        deleteBranch: Boolean(body.deleteBranch),
        force: Boolean(body.force),
        archiveSessions: body.archiveSessions !== false,
      })
    case 'git.worktrees.updateMeta':
      return hub.updateWorktreeMeta(body)
    case 'sessions.createSubtopic':
      return hub.createSubtopic(body)
    case 'items.list':
      return { items: await hub.listItems(body) }
    case 'items.create':
      return hub.createItem(body)
    case 'items.update':
      return hub.updateItem(body)
    case 'items.answer':
      return hub.answerItem(body)
    case 'items.delete':
      return hub.deleteItem(body)
    case 'bots.list':
      return { bots: await hub.listBots() }
    case 'bots.create':
      return hub.createBot(body)
    case 'bots.update':
      return hub.updateBot(body)
    case 'bots.delete':
      return hub.deleteBot(body)
    case 'bots.openHome':
      return hub.openBotHome(body)
    case 'bots.chatTree':
      return hub.getBotChatTree(body)
    case 'bots.files.list':
      return hub.readBotFiles(body)
    case 'bots.files.read':
      return hub.readBotFile(body)
    case 'bots.files.write':
      return hub.writeBotFile(body)
    case 'bots.memory.forget':
      return hub.forgetBotMemory(body)
    case 'bots.memory.tidyPreview':
      return hub.previewBotMemoryTidy(body)
    case 'bots.memory.tidyApply':
      return hub.applyBotMemoryTidy(body)
    case 'bots.schedules.save':
      return hub.saveBotSchedule(body)
    case 'bots.schedules.delete':
      return hub.deleteBotSchedule(body)
    case 'bots.schedules.runNow':
      return hub.runBotScheduleNow(body)
    case 'automations.list':
      return hub.listAutomations(body)
    case 'automations.save':
      return hub.saveAutomation(body.automation || body)
    case 'automations.toggle':
      return hub.toggleAutomation(body)
    case 'automations.delete':
      return hub.deleteAutomation(body)
    case 'automations.runNow':
      return hub.runAutomationNow(body)
    case 'files.search':
      return { items: await hub.searchFiles(body.cwd, body.query || '', body.targetId || 'local') }
    case 'files.listDirs':
      return hub.listDirs({ path: body.path || '', targetId: body.targetId || 'local' })
    case 'files.listEntries':
      return hub.listEntries({
        path: body.path || '',
        showHidden: Boolean(body.showHidden),
        targetId: body.targetId || 'local',
      })
    case 'files.grep':
      return hub.grepFiles({
        cwd: body.cwd || '',
        query: body.query || '',
        caseSensitive: Boolean(body.caseSensitive),
        wholeWord: Boolean(body.wholeWord),
        regex: Boolean(body.regex),
        include: body.include || '',
        exclude: body.exclude || '',
        limit: body.limit,
        targetId: body.targetId || 'local',
      })
    case 'files.preview':
      return hub.previewFile(body)
    case 'files.reveal':
      return hub.revealFile({
        filePath: body.filePath || '',
        cwd: body.cwd || '',
        targetId: body.targetId || 'local',
      })
    case 'files.openExternal':
      return hub.openExternal({
        filePath: body.filePath || '',
        cwd: body.cwd || '',
        app: body.app || 'auto',
        targetId: body.targetId || 'local',
      })
    case 'terminal.exec':
      return hub.execTerminalCommand({
        command: body.command || '',
        cwd: body.cwd || '',
        timeoutMs: body.timeoutMs,
        targetId: body.targetId || 'local',
      })
    case 'terminal.pty.open':
      return hub.openTerminalPty({
        targetId: body.targetId || 'local',
        cwd: body.cwd || '',
        cols: body.cols,
        rows: body.rows,
        reuseKey: body.reuseKey || '',
        forceNew: Boolean(body.forceNew),
      })
    case 'terminal.pty.list':
      return {
        sessions: hub.listTerminalPtys({
          targetId: body.targetId || '',
          cwd: body.cwd || '',
        }),
      }
    case 'terminal.pty.write':
      return hub.writeTerminalPty({
        ptyId: body.ptyId || '',
        data: body.data ?? '',
      })
    case 'terminal.pty.resize':
      return hub.resizeTerminalPty({
        ptyId: body.ptyId || '',
        cols: body.cols,
        rows: body.rows,
      })
    case 'terminal.pty.close':
      return hub.closeTerminalPty({
        ptyId: body.ptyId || '',
      })
    case 'terminal.pty.snapshot':
      return hub.snapshotTerminalPty({
        ptyId: body.ptyId || '',
        maxLines: body.maxLines,
      })
    case 'targets.list':
      return { targets: await hub.listTargets() }
    case 'targets.sshConfigHosts':
      return { hosts: await hub.listSshConfigHosts() }
    case 'targets.save':
      return { target: await hub.saveTarget(body.target) }
    case 'targets.delete':
      return hub.removeTarget(body.targetId)
    case 'targets.test':
      return hub.testTarget(body.target)
    case 'targets.sync':
      return hub.syncTarget({
        targetId: body.targetId,
        providerId: body.providerId || null,
        force: body.force !== false,
      })
    case 'preferences.update':
      return { preferences: await hub.store.updatePreferences(body.patch || {}) }
    case 'agents.consult':
      return hub.consultAgent(body)
    case 'agents.consultLog':
      return { items: hub.getConsultLog(body.limit) }
    case 'sideQuestion.ask':
      return hub.askSideQuestion(body)
    case 'sideQuestion.cancel':
      return hub.cancelSideQuestion(body.requestId)
    case 'companion.info':
      return hub.getCompanionInfo()
    case 'chatgpt.import':
      return hub.importChatGptConversation(body)
    case 'chatgpt.delete':
      return hub.deleteChatGptConversation(body.sessionKey || body.conversationId || body.id || '')
    case 'diagnostics.get':
      return hub.getDiagnostics()
    case 'remoteRelay.status':
      return hub._remoteRelay ? hub._remoteRelay.getStatus() : { state: 'stopped', running: false }
    case 'remoteRelay.probe':
      if (!hub._remoteRelay) throw new Error('远程中继模块未就绪')
      return hub._remoteRelay.probe()
    case 'remoteRelay.logs':
      if (!hub._remoteRelay) return { lines: [] }
      return { lines: await hub._remoteRelay.readTailLogs(body.limit || 30) }
    case 'remoteRelay.saveConfig':
      if (!hub._remoteRelay) throw new Error('远程中继模块未就绪')
      return hub._remoteRelay.saveConfig(body.config || {}, {
        restartIfRunning: body.restartIfRunning !== false,
      })
    case 'remoteRelay.start':
      if (!hub._remoteRelay) throw new Error('远程中继模块未就绪')
      return hub._remoteRelay.start()
    case 'remoteRelay.stop':
      if (!hub._remoteRelay) throw new Error('远程中继模块未就绪')
      return hub._remoteRelay.stop()
    case 'remoteRelay.restartHost': {
      const args = JSON.parse(process.env.SILING_WORKSPACE_RESTART_ARGS || 'null')
      if (!Array.isArray(args) || args.length === 0 || !process.env.DSH_HOME) {
        throw new Error('当前工作台非由 launch.py 启动，请手动重启 Siling 以生效新的可信主机配置。')
      }
      const logFd = openSync(join(process.env.DSH_HOME, 'remote-relay-restart.log'), 'w', 0o600)
      try {
        const [python, ...launchArgs] = args
        const child = spawn(python, [...launchArgs, '--restart'], {
          detached: true,
          stdio: ['ignore', logFd, logFd],
        })
        child.unref()
      } finally {
        closeSync(logFd)
      }
      return { ok: true, restarting: true }
    }
    default:
      throw new Error(`未知 UAW RPC 操作: ${String(op)}`)
  }
}
