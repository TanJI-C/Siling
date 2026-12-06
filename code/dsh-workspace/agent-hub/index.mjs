/**
 * Cordis Plugin: `unified-agent-hub`
 *
 * Provides `ctx.agentHub` for all Agent Runtime plugins (`codex`, `antigravity`,
 * and any future plugins) and mounts owner-authenticated HTTP + SSE endpoints
 * on DeepSeek Harness's native connection layer.
 */

import { join } from 'node:path'
import { AgentHub } from './hub.mjs'
import { readUploadedAsset } from './workspace-fs.mjs'

export const name = 'unified-agent-hub'
export const inject = ['connection']

export async function apply(ctx, config = {}) {
  const defaultCwd = config.defaultCwd || config.root || process.cwd()
  const dataDir =
    config.dataDir ||
    join(process.env.DSH_HOME || join(defaultCwd, 'data/runtime/uaw'), 'uaw')

  const hub = new AgentHub({ defaultCwd, dataDir, autoWarmup: true })
  await hub.init()
  ctx.provide('agentHub', hub)

  // Non-blocking background warmup on plugin startup so the first Agent Workspace
  // bootstrap returns warm providers, quotas, and native sessions instantly.
  const warmupTimer = setTimeout(() => {
    if (!hub.disposed) void hub.warmup('local')
  }, 60)
  warmupTimer.unref?.()

  ctx.effect(() => () => {
    clearTimeout(warmupTimer)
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
      try {
        const body = await request.json()
        const op = body?.op
        const result = await dispatchRpc(hub, op, body)
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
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
      try {
        const body = await request.json()
        const uploaded = await hub.saveUpload(body || {})
        return Response.json(uploaded, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        return Response.json(
          { error: err?.message || String(err) },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    },
  })

  // 4. Scoped Asset Reader (`/api/uaw.asset`)
  ctx.connection.fetch.register({
    path: '/api/uaw.asset',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const url = new URL(request.url)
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
}

async function dispatchRpc(hub, op, body = {}) {
  switch (op) {
    case 'bootstrap':
      return hub.getBootstrap({ targetId: body.targetId || 'local', refresh: Boolean(body.refresh) })
    case 'providers.status':
      return hub.getProviderStatus(body.providerId, body.targetId || 'local')
    case 'providers.quota':
      return hub.refreshQuota(body.providerId, body.targetId || 'local')
    case 'config.get':
      return hub.getConfig(body.providerId, body.targetId || 'local', body.sessionKey || null)
    case 'config.update':
      return hub.updateConfig(body.providerId, body.patch || {}, body.targetId || 'local', body.sessionKey || null)
    case 'sessions.list':
      return hub.listAllSessions({
        providerId: body.providerId || null,
        targetId: body.targetId || 'local',
        query: body.query || '',
        includeArchived: Boolean(body.includeArchived),
      })
    case 'sessions.create':
      return hub.createSession(body)
    case 'sessions.load':
      return hub.loadSession(body.sessionKey, { cwd: body.cwd || '' })
    case 'sessions.fork':
      return hub.forkSession(body.sessionKey)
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
      })
    case 'workspaces.add':
      return hub.addWorkspace({ path: body.path })
    case 'workspaces.remove':
      return hub.removeWorkspace({
        path: body.path,
        archiveSessions: Boolean(body.archiveSessions),
      })
    case 'workspaces.restore':
      return hub.restoreWorkspace({
        path: body.path,
        unarchiveSessions: Boolean(body.unarchiveSessions),
      })
    case 'turns.send':
      return hub.sendPrompt(body.sessionKey, body)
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
    case 'files.search':
      return { items: await hub.searchFiles(body.cwd, body.query || '', body.targetId || 'local') }
    case 'files.listDirs':
      return hub.listDirs({ path: body.path || '' })
    case 'files.preview':
      return hub.previewFile(body)
    case 'targets.list':
      return { targets: await hub.listTargets() }
    case 'targets.save':
      return { target: await hub.saveTarget(body.target) }
    case 'targets.delete':
      return hub.removeTarget(body.targetId)
    case 'targets.test':
      return hub.testTarget(body.target)
    case 'preferences.update':
      return { preferences: await hub.store.updatePreferences(body.patch || {}) }
    case 'diagnostics.get':
      return hub.getDiagnostics()
    default:
      throw new Error(`未知 UAW RPC 操作: ${String(op)}`)
  }
}
