/**
 * Loopback-Only Companion & Cross-Agent MCP Bridge HTTP Server.
 *
 * Security boundaries:
 * - Strictly binds to `127.0.0.1` ONLY (never 0.0.0.0).
 * - Requires timing-safe `Authorization: Bearer <token>` on every non-OPTIONS request.
 * - CORS strictly permits `chrome-extension://*` and loopback origins (`127.0.0.1` / `localhost`).
 * - Runtime discovery file (`companion-runtime.json`) is written with mode `0o600`.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveBrowserExtDir, resolveCodeRoot } from '../siling-paths.mjs'

const DEFAULT_COMPANION_PORT = 3084
const MAX_BODY_BYTES = 16 * 1024 * 1024
const DEFAULT_BRIDGE_TTL_MS = 40_000
const MAX_COMMAND_QUEUE = 50
const VALID_CHATGPT_EVENTS = new Set(['control_result', 'started', 'delta', 'completed', 'failed', 'aborted', 'human_required'])

function sanitizeOpenTabs(rawTabs) {
  if (!Array.isArray(rawTabs)) return []
  const out = []
  for (const t of rawTabs.slice(0, 50)) {
    if (!t || typeof t !== 'object') continue
    out.push({
      tabId: t.tabId ?? null,
      url: String(t.url || ''),
      conversationId: String(t.conversationId || ''),
      title: String(t.title || ''),
      hasComposer: Boolean(t.hasComposer),
      busy: Boolean(t.busy),
    })
  }
  return out
}

const DEFAULT_MCP_SCRIPT_PATH = fileURLToPath(new URL('./cross-agent-mcp.mjs', import.meta.url))
const DEFAULT_EXTENSION_DIR_PATH = resolveBrowserExtDir(resolveCodeRoot(import.meta.url))

function isAllowedOrigin(origin = '') {
  if (!origin || typeof origin !== 'string') return false
  return (
    origin.startsWith('chrome-extension://') ||
    /^https?:\/\/127\.0\.0\.1(?::\d+)?$/i.test(origin) ||
    /^https?:\/\/localhost(?::\d+)?$/i.test(origin)
  )
}

function safeTokenEquals(provided = '', expected = '') {
  if (!provided || !expected) return false
  const a = Buffer.from(String(provided), 'utf8')
  const b = Buffer.from(String(expected), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false

    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        done = true
        const err = new Error('请求体过大')
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        const err = new Error('请求体不是合法 JSON')
        err.statusCode = 400
        reject(err)
      }
    })

    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export class CompanionServer {
  constructor(options = {}) {
    if (!options.hub) throw new Error('CompanionServer requires { hub }')
    this.hub = options.hub
    this.host = '127.0.0.1'
    if (options.port !== undefined && options.port !== null) {
      this.requestedPort = Number(options.port)
    } else if (process.env.SILING_UAW_COMPANION_PORT !== undefined && process.env.SILING_UAW_COMPANION_PORT !== '') {
      this.requestedPort = Number(process.env.SILING_UAW_COMPANION_PORT)
    } else {
      this.requestedPort = DEFAULT_COMPANION_PORT
    }
    if (!Number.isInteger(this.requestedPort) || this.requestedPort < 0 || this.requestedPort > 65535) {
      this.requestedPort = DEFAULT_COMPANION_PORT
    }

    this.runtimeFile = options.runtimeFile || join(this.hub.dataDir, 'companion-runtime.json')
    this.mcpScriptPath = options.mcpScriptPath || DEFAULT_MCP_SCRIPT_PATH
    this.extensionDirPath = options.extensionDirPath || DEFAULT_EXTENSION_DIR_PATH
    this.bridgeConnectedTtlMs =
      typeof options.bridgeConnectedTtlMs === 'number' && options.bridgeConnectedTtlMs > 0
        ? options.bridgeConnectedTtlMs
        : DEFAULT_BRIDGE_TTL_MS
    this.onBridgeStateChange = typeof options.onBridgeStateChange === 'function' ? options.onBridgeStateChange : null
    this.onChatGptEvent = typeof options.onChatGptEvent === 'function' ? options.onChatGptEvent : null

    this.server = null
    this.port = null
    this.url = ''
    this.token = ''
    this.running = false

    // Bidirectional Chrome extension presence + command queue + event bus
    this.lastPollAt = 0
    this.openTabs = []
    this.extensionVersion = ''
    this._commandQueue = []
    this._activeWaiter = null
    this._chatGptEventListeners = new Set()
    this._bridgeStateListeners = new Set()
    this._bridgeExpiryTimer = null
    this._lastNotifiedBridge = { bridgeConnected: false, openTabCount: 0, extensionVersion: '' }
  }

  getBridgeState() {
    const connected = Boolean(this.lastPollAt && Date.now() - this.lastPollAt < this.bridgeConnectedTtlMs)
    const tabs = connected ? this.openTabs : []
    return {
      bridgeConnected: connected,
      openTabs: tabs.map((t) => ({ ...t })),
      openTabCount: tabs.length,
      lastPollAt: this.lastPollAt ? new Date(this.lastPollAt).toISOString() : null,
      extensionVersion: connected ? this.extensionVersion : '',
    }
  }

  subscribeBridgeState(listener) {
    if (typeof listener !== 'function') return () => {}
    this._bridgeStateListeners.add(listener)
    return () => this._bridgeStateListeners.delete(listener)
  }

  subscribeChatGptEvents(handler) {
    if (typeof handler !== 'function') return () => {}
    this._chatGptEventListeners.add(handler)
    return () => this._chatGptEventListeners.delete(handler)
  }

  _scheduleBridgeExpiryCheck() {
    if (this._bridgeExpiryTimer) {
      clearTimeout(this._bridgeExpiryTimer)
      this._bridgeExpiryTimer = null
    }
    this._bridgeExpiryTimer = setTimeout(() => {
      this._bridgeExpiryTimer = null
      this._maybeNotifyBridgeStateChange()
    }, this.bridgeConnectedTtlMs + 50)
    this._bridgeExpiryTimer.unref?.()
  }

  _maybeNotifyBridgeStateChange() {
    const state = this.getBridgeState()
    const prev = this._lastNotifiedBridge
    if (
      state.bridgeConnected === prev.bridgeConnected &&
      state.openTabCount === prev.openTabCount &&
      state.extensionVersion === prev.extensionVersion
    ) {
      return
    }
    this._lastNotifiedBridge = {
      bridgeConnected: state.bridgeConnected,
      openTabCount: state.openTabCount,
      extensionVersion: state.extensionVersion,
    }
    try {
      this.onBridgeStateChange?.(state)
    } catch {
      // Isolate callback errors
    }
    for (const listener of this._bridgeStateListeners) {
      try {
        listener(state)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  _updateBridgePresence({ tabs, extensionVersion } = {}) {
    this.lastPollAt = Date.now()
    if (Array.isArray(tabs)) {
      this.openTabs = sanitizeOpenTabs(tabs)
    }
    if (typeof extensionVersion === 'string' && extensionVersion.trim()) {
      this.extensionVersion = extensionVersion.trim()
    }
    this._scheduleBridgeExpiryCheck()
    this._maybeNotifyBridgeStateChange()
  }

  enqueueChatGptCommand(cmd = {}) {
    const commandId = String(cmd.commandId || `cmd-${randomUUID()}`)
    const command = {
      ...cmd,
      commandId,
      createdAt: new Date().toISOString(),
    }
    if (this._activeWaiter) {
      const waiter = this._activeWaiter
      this._activeWaiter = null
      waiter.finish(command)
      return commandId
    }
    this._commandQueue.push(command)
    if (this._commandQueue.length > MAX_COMMAND_QUEUE) {
      this._commandQueue.shift()
    }
    return commandId
  }

  _dispatchChatGptEvent(eventPayload) {
    try {
      this.onChatGptEvent?.(eventPayload)
    } catch {
      // Isolate callback errors
    }
    for (const handler of this._chatGptEventListeners) {
      try {
        handler(eventPayload)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  _listenOn(port) {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void this._handleRequest(req, res)
      })
      const onError = (err) => {
        server.removeListener('listening', onListening)
        try { server.close() } catch {}
        reject(err)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve(server)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, this.host)
    })
  }

  async start() {
    if (this.running) return this.getInfo()
    this.token = await this.hub.store.ensureCompanionToken()

    let server
    try {
      server = await this._listenOn(this.requestedPort)
    } catch (err) {
      if (err?.code === 'EADDRINUSE' && this.requestedPort !== 0) {
        server = await this._listenOn(0)
      } else {
        throw err
      }
    }

    const addr = server.address()
    this.server = server
    this.port = typeof addr === 'object' && addr ? addr.port : this.requestedPort
    this.url = `http://${this.host}:${this.port}`
    this.running = true

    await this._writeRuntimeFile()
    this.hub.recordDiagnostic?.('companion', 'info', `CompanionServer listening at ${this.url}`)
    return this.getInfo()
  }

  async _writeRuntimeFile() {
    const payload = {
      port: this.port,
      url: this.url,
      token: this.token,
      pid: process.pid,
      mcpScriptPath: this.mcpScriptPath,
      extensionDirPath: this.extensionDirPath,
      updatedAt: new Date().toISOString(),
    }
    await mkdir(dirname(this.runtimeFile), { recursive: true })
    const tmp = `${this.runtimeFile}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, this.runtimeFile)
  }

  async stop() {
    if (this._bridgeExpiryTimer) {
      clearTimeout(this._bridgeExpiryTimer)
      this._bridgeExpiryTimer = null
    }
    if (this._activeWaiter) {
      const waiter = this._activeWaiter
      this._activeWaiter = null
      waiter.finish(null)
    }
    this._commandQueue = []

    if (!this.running && !this.server) return
    this.running = false
    const srv = this.server
    this.server = null

    if (srv) {
      await new Promise((resolve) => {
        try {
          srv.close(() => resolve())
          srv.closeAllConnections?.()
        } catch {
          resolve()
        }
      })
    }

    // Remove runtime file only if it still points to this PID
    try {
      const raw = await readFile(this.runtimeFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && parsed.pid === process.pid) {
        await unlink(this.runtimeFile)
      }
    } catch {
      // Ignore if already removed or replaced
    }
  }

  getInfo() {
    const bridge = this.getBridgeState()
    return {
      running: this.running,
      host: this.host,
      port: this.port,
      url: this.url,
      token: this.token,
      runtimeFile: this.runtimeFile,
      mcpScriptPath: this.mcpScriptPath,
      extensionDirPath: this.extensionDirPath,
      ...bridge,
    }
  }

  _applyCors(req, res) {
    const origin = req.headers.origin
    if (isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    res.setHeader('Access-Control-Max-Age', '600')
    res.setHeader('Cache-Control', 'no-store')
  }

  _sendJson(res, status, data) {
    const body = JSON.stringify(data)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
    })
    res.end(body)
  }

  _verifyBearer(req) {
    const header = String(req.headers.authorization || '').trim()
    const match = /^Bearer\s+(.+)$/i.exec(header)
    if (!match) return false
    return safeTokenEquals(match[1].trim(), this.token)
  }

  async _handleRequest(req, res) {
    this._applyCors(req, res)

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (!this._verifyBearer(req)) {
      this._sendJson(res, 401, { error: 'Unauthorized: invalid or missing Bearer token' })
      return
    }

    try {
      const url = new URL(req.url || '/', this.url || 'http://127.0.0.1')
      const pathname = url.pathname

      if (req.method === 'GET' && pathname === '/companion/health') {
        const providers = await this.hub.listCompanionAgents({ includeModels: false })
        const chatgptSyncedCount = await this.hub.getChatGptSyncedCount()
        const bridge = this.getBridgeState()
        this._sendJson(res, 200, {
          ok: true,
          providers,
          chatgptSyncedCount,
          pid: process.pid,
          port: this.port,
          url: this.url,
          bridgeConnected: bridge.bridgeConnected,
          openTabCount: bridge.openTabCount,
          openTabs: bridge.openTabs,
          lastPollAt: bridge.lastPollAt,
          extensionVersion: bridge.extensionVersion,
        })
        return
      }

      if (req.method === 'POST' && pathname === '/companion/chatgpt/poll') {
        const body = await readJsonBody(req)
        const rawWait = body.waitMs === undefined || body.waitMs === null ? 15_000 : Number(body.waitMs)
        const waitMs = Math.max(0, Math.min(25_000, Number.isFinite(rawWait) ? rawWait : 15_000))

        this._updateBridgePresence({
          tabs: Array.isArray(body.tabs) ? body.tabs : [],
          extensionVersion: typeof body.extensionVersion === 'string' ? body.extensionVersion : '',
        })

        if (this._commandQueue.length > 0) {
          const command = this._commandQueue.shift()
          this._sendJson(res, 200, { ok: true, command })
          return
        }

        if (waitMs <= 0) {
          this._sendJson(res, 200, { ok: true, command: null })
          return
        }

        // Resolve any stale waiter cleanly so Chrome retries never leak connections
        if (this._activeWaiter) {
          const stale = this._activeWaiter
          this._activeWaiter = null
          stale.finish(null)
        }

        const command = await new Promise((resolve) => {
          let settled = false
          const onClose = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (this._activeWaiter === waiter) this._activeWaiter = null
            resolve(null)
          }
          const finish = (cmd) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            req.removeListener('close', onClose)
            res.removeListener('close', onClose)
            if (this._activeWaiter === waiter) this._activeWaiter = null
            resolve(cmd)
          }
          const timer = setTimeout(() => finish(null), waitMs)
          timer.unref?.()
          const waiter = { finish }
          this._activeWaiter = waiter
          req.once('close', onClose)
          res.once('close', onClose)
        })

        if (!res.writableEnded && !res.destroyed) {
          this._sendJson(res, 200, { ok: true, command: command || null })
        }
        return
      }

      if (req.method === 'POST' && pathname === '/companion/chatgpt/event') {
        const body = await readJsonBody(req)
        const evName = String(body.event || '').trim()
        if (!VALID_CHATGPT_EVENTS.has(evName)) {
          this._sendJson(res, 400, { error: `Invalid ChatGPT bridge event type: ${evName || '(empty)'}` })
          return
        }
        // Keep bridge presence alive while long streaming turns are actively emitting events
        this._updateBridgePresence({})
        this._dispatchChatGptEvent({
          commandId: String(body.commandId || ''),
          sessionId: String(body.sessionId || ''),
          event: evName,
          config: evName === 'control_result' ? body.config : undefined,
          text: typeof body.text === 'string' ? body.text : undefined,
          delta: typeof body.delta === 'string' ? body.delta : undefined,
          conversationId: typeof body.conversationId === 'string' ? body.conversationId : '',
          url: typeof body.url === 'string' ? body.url : '',
          title: typeof body.title === 'string' ? body.title : '',
          model: typeof body.model === 'string' ? body.model : '',
          messages: Array.isArray(body.messages) ? body.messages : null,
          error: typeof body.error === 'string' ? body.error : '',
          code: typeof body.code === 'string' ? body.code : '',
        })
        this._sendJson(res, 200, { ok: true })
        return
      }

      if (req.method === 'GET' && pathname === '/companion/agents') {
        const providers = await this.hub.listCompanionAgents({ includeModels: true })
        this._sendJson(res, 200, { providers })
        return
      }

      if (req.method === 'GET' && pathname === '/companion/chatgpt/list') {
        const sessions = await this.hub.listChatGptSessions()
        this._sendJson(res, 200, { sessions })
        return
      }

      if (req.method === 'GET' && pathname === '/companion/chatgpt/search') {
        const q = url.searchParams.get('q') || ''
        const limit = Number(url.searchParams.get('limit')) || 20
        const sessions = await this.hub.searchChatGptSessions(q, limit)
        this._sendJson(res, 200, { sessions })
        return
      }

      if (req.method === 'GET' && pathname === '/companion/chatgpt/session') {
        const id = url.searchParams.get('id') || ''
        if (!id) {
          this._sendJson(res, 400, { error: 'Missing required query parameter: id' })
          return
        }
        const maxChars = Number(url.searchParams.get('maxChars')) || 40_000
        const session = await this.hub.readChatGptSession(id, maxChars)
        if (!session) {
          this._sendJson(res, 404, { error: `ChatGPT session not found: ${id}` })
          return
        }
        this._sendJson(res, 200, { session })
        return
      }

      if (req.method === 'POST' && pathname === '/companion/chatgpt/sync') {
        const body = await readJsonBody(req)
        const result = await this.hub.syncChatGptConversations(body)
        this._sendJson(res, 200, {
          ok: true,
          count: result.count,
          synced: result.synced,
        })
        return
      }

      if (req.method === 'POST' && pathname === '/companion/consult') {
        const body = await readJsonBody(req)
        const result = await this.hub.consultAgent(body)
        this._sendJson(res, 200, {
          ok: true,
          record: result.record,
        })
        return
      }

      if (req.method === 'GET' && pathname === '/companion/workspaces') {
        const workspaces = this.hub.listWorkspaceAdapters()
        this._sendJson(res, 200, { ok: true, workspaces })
        return
      }

      if (req.method === 'POST' && pathname === '/companion/workspaces/context') {
        const body = await readJsonBody(req)
        const rawContext = await this.hub.resolveWorkspaceContext(body || {})
        const context = this.hub.formatExternalWorkspaceContext
          ? this.hub.formatExternalWorkspaceContext(rawContext)
          : rawContext
        this._sendJson(res, 200, { ok: true, context })
        return
      }

      if (req.method === 'POST' && pathname === '/companion/workspaces/action') {
        const body = await readJsonBody(req)
        const result = await this.hub.executeWorkspaceAction({
          workspace: body?.workspace,
          action: body?.action,
          args: body?.args || {},
          sessionId: body?.sessionId || '',
        })
        this._sendJson(res, 200, { ok: true, result })
        return
      }

      // Full-Web Upstream Companion routes (lookup / clip / quick-chat / ingest-paper / open)
      if (req.method === 'POST' && pathname.startsWith('/companion/web/')) {
        const webHandler = this.hub.getWebUpstreamHandler?.()
        if (!webHandler) {
          this._sendJson(res, 503, { error: 'Web Upstream Companion 服务尚未就绪' })
          return
        }
        const body = await readJsonBody(req)
        if (pathname === '/companion/web/lookup') {
          const result = await webHandler.lookup(body || {})
          this._sendJson(res, 200, result)
          return
        }
        if (pathname === '/companion/web/clip') {
          const result = await webHandler.clip(body || {})
          this._sendJson(res, 200, result)
          return
        }
        if (pathname === '/companion/web/quick-chat') {
          const result = await webHandler.quickChat(body || {})
          this._sendJson(res, 200, result)
          return
        }
        if (pathname === '/companion/web/ingest-paper') {
          const result = await webHandler.ingestPaper(body || {})
          this._sendJson(res, 200, result)
          return
        }
        if (pathname === '/companion/web/open') {
          const result = await webHandler.openWorkspace(body || {})
          this._sendJson(res, 200, result)
          return
        }
      }

      this._sendJson(res, 404, { error: `Unknown companion route: ${req.method} ${pathname}` })
    } catch (err) {
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 400
      this._sendJson(res, status, { error: err?.message || String(err) })
    }
  }
}
