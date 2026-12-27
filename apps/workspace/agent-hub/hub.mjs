/**
 * AgentHub — Core Unified Agent Service (`ctx.agentHub`).
 *
 * Product-agnostic orchestration layer decomposed into cohesive domain modules:
 * - Core (`hub.mjs`): lifecycle, provider registry, SSE event bus, session sync/bootstrap/config/create/load/send
 * - `hub-workspace-bridge.mjs`: workspace adapters & external runtime context envelopes
 * - `hub-assets.mjs`: local/inline image assets, uploads, attachments & quote hydration
 * - `hub-queue.mjs`: per-session FIFO message queue, preemption & auto-drain
 * - `hub-history.mjs`: branching/forking, edit-and-resend, migration & handoff prompts
 * - `hub-bots-automations.mjs`: Persistent Bots studio, subtopics, items & automations scheduler
 * - `hub-workspaces-tools.mjs`: workspaces, Git/worktree auto-bind & lifecycle, files, PTY & remote targets
 * - `hub-companion-consult.mjs`: Companion bridge, ChatGPT Web, cross-agent consult, side-questions & diagnostics
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BOT_CONTEXT_END,
  BOT_CONTEXT_START,
  BRANCH_CONTEXT_END,
  BRANCH_CONTEXT_START,
  cleanSessionSnippet,
  inferWorkspaceOrigin,
  makeSessionKey,
  normalizeSessionSummary,
  normalizeTurn,
  normalizeWorkspaceOrigin,
  parseSessionKey,
  settleTurnItems,
  stripBotContextEnvelope,
  stripBranchContextEnvelope,
  stripInjectedPromptEnvelopes,
  stripWorkspaceContextEnvelope,
  validateProvider,
} from './contract.mjs'
import {
  applyUnifiedPermissionToConfig,
  inferUnifiedPermissionProfile,
  isUnifiedPermissionProvider,
  normalizeUnifiedPermissionProfile,
  resolveUnifiedPermissionPatch,
  toNativePermission,
} from './permissions.mjs'
import { formatPromptWithQuotes, normalizeQuoteList } from './quotes.mjs'
import { normalizeRemoteWorkspacePath, normalizeWorkspacePath, UawStore } from './store.mjs'
import { appendDiagnosticRecord, redactSecrets, safeFormatError } from './diagnostics-log.mjs'
import {
  _bots,
  _botTpl,
  appendBotJournalEntry,
  buildBotPreamble,
  extractWorktreeSignalsFromItem,
  normalizeProviderSession,
  readBotHomeBundle,
} from './hub-shared.mjs'
import { hubWorkspaceBridgeMethods } from './hub-workspace-bridge.mjs'
import { hubAssetMethods } from './hub-assets.mjs'
import { hubQueueMethods, QUEUE_DRAIN_DELAY_MS } from './hub-queue.mjs'
import {
  buildBranchContextPrompt,
  buildHandoffPrompt,
  hubHistoryMethods,
  sanitizeTurnsForOverlay,
} from './hub-history.mjs'
import { hubBotsAutomationsMethods } from './hub-bots-automations.mjs'
import { hubWorkspacesToolsMethods } from './hub-workspaces-tools.mjs'
import {
  buildSideQuestionPrompt,
  hubCompanionConsultMethods,
  parseConsultResponse,
} from './hub-companion-consult.mjs'

const MAX_SESSION_DISK_CACHE_FILES = 80
const MAX_DISK_CACHE_PER_PROJECT = 10
const SESSION_DISK_CACHE_VERSION = 3
const MAX_SESSION_DISK_CACHE_BYTES = 12 * 1024 * 1024

const HUB_DIR = dirname(fileURLToPath(import.meta.url))
const UAW_CLI_PATH = join(HUB_DIR, 'uaw-cli.mjs')

const MAX_EVENT_HISTORY = 500
const MAX_SNAPSHOT_EVENTS_IN_HISTORY = 2
const MAX_DIAGNOSTIC_LOG = 100
// Keep RAM tiny (3 idle sessions + any active runs); all Top-10-per-project sessions
// are served in ~3-5ms from local SSD `session-cache/` at 0 bytes of Node heap.
const MAX_LIVE_SESSIONS = 3
const DEFAULT_PREEMPT_TIMEOUT_MS = 10_000
const DEFAULT_BOOTSTRAP_WAIT_MS = 150
const DEFAULT_CACHE_STALE_MS = 15_000
const RUNTIME_CACHE_FILENAME = 'runtime-cache.json'

export class AgentHub {
  constructor(options = {}) {
    this.defaultCwd = options.defaultCwd || process.cwd()
    this.dataDir = options.dataDir || join(process.env.DSH_HOME || process.cwd(), 'uaw')
    this.botsRoot = options.botsRoot || join(this.dataDir, 'bots')
    this.uploadDir = join(this.dataDir, 'uploads')
    this.store = new UawStore(this.dataDir)
    this.enableScheduler = options.enableScheduler !== false
    this._scheduleTimer = null

    /** @type {Map<string, { meta: object, provider: object }>} */
    this.providers = new Map()
    /** @type {Map<string, { id: string, getContext?: Function, executeAction?: Function, actions?: string[] }>} */
    this.workspaceAdapters = new Map()
    this.bridgeToken = randomBytes(24).toString('hex')
    this.bridgeFile = join(this.dataDir, 'bridge.json')
    this.bridgeBaseUrl = ''
    this._bridgeServer = null
    this.enableBridgeServer = options.enableBridgeServer !== false
    /** @type {Map<string, object>} Cached live session detail by sessionKey */
    this.liveSessions = new Map()
    /** @type {Map<string, object>} Active run state by sessionKey */
    this.activeRuns = new Map()
    /** @type {Map<string, object[]>} Per-session FIFO message queue waiting for current turn completion */
    this.messageQueues = new Map()
    /** @type {Map<string, any>} Scheduled queue drain timers by sessionKey */
    this._queueDrainTimers = new Map()
    /** @type {Set<string>} Sessions currently dispatching a popped queued message */
    this._drainingQueues = new Set()
    /** @type {Map<string, { resolve: Function, reject: Function, settled: boolean, timer: any }>} Active interrupt-and-send preemptions by sessionKey */
    this._preemptingSessions = new Map()
    this.preemptTimeoutMs =
      typeof options.preemptTimeoutMs === 'number' && options.preemptTimeoutMs > 0
        ? options.preemptTimeoutMs
        : DEFAULT_PREEMPT_TIMEOUT_MS
    /** @type {Set<string>} Sessions with an in-flight sendPrompt RPC */
    this._sendingSessions = new Set()
    /** @type {Map<string, object>} Pending interactive requests (approvals / user_input) by requestId */
    this.pendingRequests = new Map()
    /** @type {Map<string, object>} Cached runtime status by `${providerId}:${targetId}` */
    this.statusCache = new Map()
    /** @type {Map<string, object>} Cached quota by `${providerId}:${targetId}` */
    this.quotaCache = new Map()
    /** @type {Map<string, { rows: object[], warning: object|null, updatedAt: number, fingerprint?: string }>} Cached normalized native sessions by `${providerId}:${targetId}` */
    this.providerSessionsCache = new Map()
    /** @type {Map<string, { promise: Promise<void>, forced: boolean }>} In-flight background warm tasks by `${providerId}:${targetId}` */
    this._providerWarmPromises = new Map()
    /** @type {Map<string, { promise: Promise<object[]>, forced: boolean }>} In-flight fast session sync tasks by `${providerId}:${targetId}` */
    this._sessionSyncPromises = new Map()
    /** @type {Map<string, Function>} Live local session watchers keyed by providerId */
    this._providerWatchers = new Map()
    /** @type {Map<string, Promise<void>>} In-flight warmup promise by targetId */
    this._targetWarmPromises = new Map()
    /** @type {Map<string, number>} Last warmup completion timestamp by targetId */
    this._lastWarmAt = new Map()
    /** @type {Set<any>} */
    this._timers = new Set()
    /** @type {Map<string, { result: object|null, updatedAt: number }>} Short TTL cache of git worktrees per repo path */
    this._repoWorktreesCache = new Map()
    /** @type {Map<string, { result: object|null, updatedAt: number }>} Lightweight worktree list cache for fast session loads */
    this._repoWorktreesLightCache = new Map()
    /** @type {Map<string, Promise<object>>} In-flight deduplication for concurrent loadSession calls */
    this._loadSessionInFlight = new Map()
    /** @type {Map<string, Promise<void>>} In-flight deduplication for best-effort runtime pre-warming */
    this._prewarmPromises = new Map()
    /** @type {Map<string, Promise<void>>} Serialized per-session worktree auto-binding queue */
    this._sessionWorktreeDetectQueue = new Map()

    this.bootstrapWaitMs =
      typeof options.bootstrapWaitMs === 'number' ? Math.max(0, options.bootstrapWaitMs) : DEFAULT_BOOTSTRAP_WAIT_MS
    this.cacheStaleMs =
      typeof options.cacheStaleMs === 'number' ? Math.max(0, options.cacheStaleMs) : DEFAULT_CACHE_STALE_MS
    this.statusCacheTtlMs =
      typeof options.statusCacheTtlMs === 'number' ? Math.max(0, options.statusCacheTtlMs) : 5 * 60_000
    this.enableSessionWatchers = options.enableSessionWatchers !== false
    this.autoWarmup = Boolean(options.autoWarmup)
    this._pendingDisposals = new Set()
    this._activeConsultSessionKeys = new Set()
    this._consultListeners = new Map()
    /** @type {Map<string, { path: string, mimeType: string }>} Server-minted scoped tokens for provider localImage paths */
    this._localImageAssets = new Map()
    /** @type {Map<string, string>} Reverse lookup from resolved local image path -> token */
    this._localImageTokenByPath = new Map()
    /** @type {Map<string, { path: string, name: string, mimeType: string, size: number, target: object|null }>} Server-minted scoped tokens for workspace file previews */
    this._workspaceFileAssets = new Map()
    /** @type {Map<string, string>} Reverse lookup from targetId:path -> workspace file asset token */
    this._workspaceFileTokenByKey = new Map()
    /** @type {Map<string, { buffer: Buffer, mimeType: string }>} Short-lived memory cache for offloaded inline base64 images */
    this._inlineAssetsMem = new Map()
    this._inlineAssetsWritten = new Set()
    this._inlineAssetDir = join(this.dataDir, 'inline-assets')
    this._sessionCacheDir = join(this.dataDir, 'session-cache')
    this._sessionCacheWriteCount = 0
    /** @type {Map<string, object[]>} In-flight sent attachment records awaiting provider send confirmation */
    this._pendingSentAttachments = new Map()
    /** @type {Map<string, object[]>} In-flight sent quote records awaiting provider send confirmation */
    this._pendingSentQuotes = new Map()
    /** @type {Map<string, { cancel: Function }>} In-flight side-question runs keyed by requestId */
    this._activeSideQuestions = new Map()
    this.companionServer = null
    this._bridgeStateUnsub = null

    this.seq = 0
    this.eventHistory = []
    this.subscribers = new Set()
    this.diagnosticLog = []
    this.disposed = false
    this._runtimeCachePath = join(this.dataDir, RUNTIME_CACHE_FILENAME)
    this._runtimeCacheSaveTimer = null
  }

  _setLiveSession(sessionKey, full) {
    // Refresh insertion order for LRU eviction
    if (this.liveSessions.has(sessionKey)) {
      this.liveSessions.delete(sessionKey)
    }
    this.liveSessions.set(sessionKey, full)
    if (this.liveSessions.size <= MAX_LIVE_SESSIONS) return
    for (const key of this.liveSessions.keys()) {
      if (this.liveSessions.size <= MAX_LIVE_SESSIONS) break
      if (key === sessionKey) continue
      if (this.activeRuns.has(key) || this._activeConsultSessionKeys.has(key)) continue
      if ((this.messageQueues.get(key)?.length || 0) > 0) continue
      let hasPending = false
      for (const req of this.pendingRequests.values()) {
        if (req.sessionKey === key) {
          hasPending = true
          break
        }
      }
      if (!hasPending) {
        this.liveSessions.delete(key)
      }
    }
  }

  async _loadRuntimeCache() {
    try {
      const raw = await readFile(this._runtimeCachePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return
      if (parsed.status && typeof parsed.status === 'object') {
        for (const [k, v] of Object.entries(parsed.status)) {
          if (v && typeof v === 'object' && !this.statusCache.has(k)) {
            this.statusCache.set(k, v)
          }
        }
      }
      if (parsed.quota && typeof parsed.quota === 'object') {
        for (const [k, v] of Object.entries(parsed.quota)) {
          if (v && typeof v === 'object' && !this.quotaCache.has(k)) {
            this.quotaCache.set(k, v)
          }
        }
      }
      if (parsed.sessions && typeof parsed.sessions === 'object') {
        for (const [k, v] of Object.entries(parsed.sessions)) {
          if (v && Array.isArray(v.rows) && !this.providerSessionsCache.has(k)) {
            this.providerSessionsCache.set(k, {
              rows: v.rows,
              warning: v.warning || null,
              updatedAt: Number(v.updatedAt) || 0,
              fingerprint: this._sessionListFingerprint(v.rows),
            })
          }
        }
      }
    } catch {
      // Cache file missing or unreadable on first start — ignore
    }
  }

  _scheduleRuntimeCacheSave() {
    if (this.disposed || this._runtimeCacheSaveTimer) return
    this._runtimeCacheSaveTimer = setTimeout(() => {
      this._runtimeCacheSaveTimer = null
      void this._flushRuntimeCache()
    }, 800)
    this._runtimeCacheSaveTimer.unref?.()
  }

  async _flushRuntimeCache() {
    if (this.disposed) return
    try {
      await mkdir(this.dataDir, { recursive: true })
      const payload = {
        version: 1,
        savedAt: new Date().toISOString(),
        status: Object.fromEntries(this.statusCache.entries()),
        quota: Object.fromEntries(this.quotaCache.entries()),
        sessions: Object.fromEntries(
          [...this.providerSessionsCache.entries()].map(([k, v]) => [
            k,
            {
              rows: Array.isArray(v?.rows) ? v.rows.slice(0, 300) : [],
              warning: v?.warning || null,
              updatedAt: v?.updatedAt || Date.now(),
            },
          ]),
        ),
      }
      const tmp = `${this._runtimeCachePath}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, JSON.stringify(payload), 'utf8')
      await rename(tmp, this._runtimeCachePath)
    } catch {
      // Non-fatal cache persistence failure
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._timers.delete(timer)
        resolve()
      }, ms)
      timer.unref?.()
      this._timers.add(timer)
    })
  }

  async init() {
    await this.store.load()
    await this._loadRuntimeCache()
    if (!this.store.data.preferences.defaultCwd && this.defaultCwd) {
      await this.store.updatePreferences({ defaultCwd: this.defaultCwd })
    }
    if (this.defaultCwd) {
      await this.store.addRecentCwd(this.defaultCwd)
    }
    if (this.enableScheduler && !this._scheduleTimer) {
      this._scheduleTimer = setInterval(() => {
        if (!this.disposed) void this._tickBotSchedules().catch(() => {})
      }, 45_000)
      this._scheduleTimer.unref?.()
    }
    if (this.enableBridgeServer) {
      await this._startBridgeServer().catch(() => {})
    }
  }

  async _startBridgeServer() {
    if (this._bridgeServer || this.disposed) return
    const server = createHttpServer((req, res) => {
      const sendJson = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(payload))
      }
      if (req.method !== 'POST' || req.url !== '/api/uaw.workspace-bridge') {
        sendJson(404, { error: 'Not found' })
        return
      }
      const auth = String(req.headers.authorization || '')
      if (auth !== `Bearer ${this.bridgeToken}`) {
        sendJson(403, { error: 'Invalid bridge token' })
        return
      }
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size <= 4 * 1024 * 1024) chunks.push(chunk)
      })
      req.on('end', () => {
        void (async () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            if (body?.op === 'list') {
              sendJson(200, { workspaces: this.listWorkspaceAdapters() })
              return
            }
            if (body?.op === 'context') {
              const context = await this.resolveWorkspaceContext(body)
              sendJson(200, { context })
              return
            }
            const result = await this.executeWorkspaceAction({
              workspace: body?.workspace,
              action: body?.action,
              args: body?.args || {},
              sessionId: body?.sessionId || '',
            })
            sendJson(200, { ok: true, result })
          } catch (err) {
            sendJson(400, { error: err?.message || String(err) })
          }
        })()
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    server.unref?.()
    this._bridgeServer = server
    const addr = server.address()
    if (addr && typeof addr === 'object' && addr.port) {
      this.bridgeBaseUrl = `http://127.0.0.1:${addr.port}`
      await mkdir(dirname(this.bridgeFile), { recursive: true })
      await writeFile(
        this.bridgeFile,
        JSON.stringify(
          { baseUrl: this.bridgeBaseUrl, token: this.bridgeToken, pid: process.pid, updatedAt: new Date().toISOString() },
          null,
          2,
        ),
        { encoding: 'utf8', mode: 0o600 },
      )
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this._scheduleTimer) {
      clearInterval(this._scheduleTimer)
      this._scheduleTimer = null
    }
    if (this._bridgeServer) {
      const srv = this._bridgeServer
      this._bridgeServer = null
      try {
        await new Promise((resolve) => srv.close(() => resolve()))
      } catch {}
    }
    if (this._runtimeCacheSaveTimer) {
      clearTimeout(this._runtimeCacheSaveTimer)
      this._runtimeCacheSaveTimer = null
    }
    for (const timer of this._timers) clearTimeout(timer)
    this._timers.clear()
    for (const timer of this._queueDrainTimers.values()) clearTimeout(timer)
    this._queueDrainTimers.clear()
    for (const [key, waiter] of [...this._preemptingSessions.entries()]) {
      if (waiter.timer) clearTimeout(waiter.timer)
      if (!waiter.settled) {
        waiter.settled = true
        waiter.reject(new Error('AgentHub 已关闭，插队已取消'))
      }
      this._preemptingSessions.delete(key)
    }
    this.messageQueues.clear()
    this._drainingQueues.clear()
    this._sendingSessions.clear()
    this._providerWarmPromises.clear()
    this._sessionSyncPromises.clear()
    this._targetWarmPromises.clear()
    this._prewarmPromises.clear()
    for (const stop of this._providerWatchers.values()) {
      try { stop() } catch {}
    }
    this._providerWatchers.clear()
    if (this._bridgeStateUnsub) {
      try { this._bridgeStateUnsub() } catch {}
      this._bridgeStateUnsub = null
    }
    if (this._terminalPtyManager) {
      try { this._terminalPtyManager.dispose() } catch {}
      this._terminalPtyManager = null
    }
    const disposals = [...this._pendingDisposals]
    for (const { provider } of this.providers.values()) {
      if (typeof provider.dispose === 'function') {
        disposals.push(Promise.resolve().then(() => provider.dispose()).catch(() => {}))
      }
    }
    this.providers.clear()
    this.subscribers.clear()
    await Promise.all(disposals)
  }

  /**
   * Register a RuntimeProvider plugin. Returns a disposer function suitable for `ctx.effect()`.
   */
  registerProvider(provider) {
    const meta = validateProvider(provider)
    if (this.providers.has(meta.id)) {
      throw new Error(`Provider "${meta.id}" is already registered`)
    }

    const hostApi = this._createProviderHostApi(meta.id)
    const initPromise =
      typeof provider.init === 'function'
        ? Promise.resolve()
            .then(() => provider.init(hostApi))
            .catch((err) => {
              this.recordDiagnostic(meta.id, 'error', `init failed: ${err?.message || err}`)
            })
        : Promise.resolve()

    this.providers.set(meta.id, { meta, provider, initPromise })
    this.emitEvent('provider.registered', { provider: meta })

    if (this.enableSessionWatchers && !this.disposed && typeof provider.watchSessions === 'function') {
      try {
        const stopWatcher = provider.watchSessions(({ targetId = 'local' } = {}) => {
          if (this.disposed || this.subscribers.size === 0) return
          void this.syncProviderSessions(meta.id, targetId, {
            force: true,
            emitSessionsSynced: true,
            onlyIfChanged: true,
          }).catch(() => {})
        })
        if (typeof stopWatcher === 'function') {
          this._providerWatchers.set(meta.id, stopWatcher)
        }
      } catch {
        // Non-fatal if filesystem watcher cannot attach
      }
    }

    if (this.autoWarmup && !this.disposed) {
      void initPromise.then(() => {
        if (!this.disposed && this.providers.has(meta.id)) {
          void this._warmProvider(meta.id, 'local', { force: false, emitSessionsSynced: true })
        }
      })
    }

    return () => {
      const entry = this.providers.get(meta.id)
      if (!entry || entry.provider !== provider) return
      this.providers.delete(meta.id)
      const stopWatcher = this._providerWatchers.get(meta.id)
      if (stopWatcher) {
        this._providerWatchers.delete(meta.id)
        try { stopWatcher() } catch {}
      }
      const prefix = `${meta.id}:`
      for (const k of this.statusCache.keys()) {
        if (k.startsWith(prefix)) this.statusCache.delete(k)
      }
      for (const k of this.quotaCache.keys()) {
        if (k.startsWith(prefix)) this.quotaCache.delete(k)
      }
      for (const k of this.providerSessionsCache.keys()) {
        if (k.startsWith(prefix)) this.providerSessionsCache.delete(k)
      }
      for (const k of this._providerWarmPromises.keys()) {
        if (k.startsWith(prefix)) this._providerWarmPromises.delete(k)
      }
      for (const k of this._sessionSyncPromises.keys()) {
        if (k.startsWith(prefix)) this._sessionSyncPromises.delete(k)
      }
      const removedProviderReqs = []
      for (const [reqId, req] of [...this.pendingRequests.entries()]) {
        if (req.providerId === meta.id) {
          this.pendingRequests.delete(reqId)
          removedProviderReqs.push({ reqId, sessionKey: req.sessionKey, providerId: req.providerId })
        }
      }
      for (const item of removedProviderReqs) {
        this.emitEvent('interaction.resolved', {
          requestId: item.reqId,
          sessionKey: item.sessionKey,
          providerId: item.providerId,
          resolution: { reason: 'provider_unregistered' },
        })
      }
      for (const [key] of this.activeRuns.entries()) {
        if (key.startsWith(`${meta.id}:`)) this.activeRuns.delete(key)
      }
      for (const [key, timer] of this._queueDrainTimers.entries()) {
        if (key.startsWith(`${meta.id}:`)) {
          clearTimeout(timer)
          this._queueDrainTimers.delete(key)
        }
      }
      for (const [key, waiter] of [...this._preemptingSessions.entries()]) {
        if (key.startsWith(`${meta.id}:`)) {
          if (waiter.timer) clearTimeout(waiter.timer)
          if (!waiter.settled) {
            waiter.settled = true
            waiter.reject(new Error('Provider 已注销，插队已取消'))
          }
          this._preemptingSessions.delete(key)
        }
      }
      for (const key of [...this.messageQueues.keys()]) {
        if (key.startsWith(`${meta.id}:`)) this.messageQueues.delete(key)
      }
      if (typeof provider.dispose === 'function') {
        const p = Promise.resolve()
          .then(() => provider.dispose())
          .catch(() => {})
          .finally(() => this._pendingDisposals.delete(p))
        this._pendingDisposals.add(p)
      }
      this.emitEvent('provider.unregistered', { providerId: meta.id })
    }
  }

  _createProviderHostApi(providerId) {
    return {
      getDataDir: () => this.dataDir,
      getTarget: (targetId = 'local') => this.store.getTarget(targetId),
      getCompanionBridgeState: () => this.getCompanionBridgeState(),
      getMcpBridgeSpec: () => this.getMcpBridgeSpec(providerId),
      enqueueChatGptCommand: (cmd) => this.enqueueChatGptCommand(cmd),
      subscribeChatGptEvents: (handler) => this.subscribeChatGptEvents(handler),
      emitSessionEvent: (targetId, nativeSessionId, event) => {
        const sessionKey = makeSessionKey(providerId, targetId || 'local', nativeSessionId)
        this._handleProviderSessionEvent(providerId, targetId || 'local', sessionKey, event)
      },
      sendSessionPrompt: (targetId, nativeSessionId, input = {}) => {
        const sessionKey = makeSessionKey(providerId, targetId || 'local', nativeSessionId)
        return this.sendPrompt(sessionKey, input)
      },
      emitRuntimeStatus: (targetId, status) => {
        const cacheKey = `${providerId}:${targetId || 'local'}`
        this.statusCache.set(cacheKey, { ...status, updatedAt: new Date().toISOString() })
        this.emitEvent('provider.status', { providerId, targetId: targetId || 'local', status })
      },
      emitQuota: (targetId, quota) => {
        const cacheKey = `${providerId}:${targetId || 'local'}`
        this.quotaCache.set(cacheKey, { ...quota, updatedAt: new Date().toISOString() })
        this.emitEvent('provider.quota', { providerId, targetId: targetId || 'local', quota })
      },
      registerPendingRequest: (request) => {
        const sessionKey = makeSessionKey(providerId, request.targetId || 'local', request.nativeSessionId)
        const record = {
          ...request,
          providerId,
          targetId: request.targetId || 'local',
          sessionKey,
          createdAt: new Date().toISOString(),
        }
        this.pendingRequests.set(record.requestId, record)
        const nextStatus = record.kind === 'user_input' ? 'waiting_input' : 'waiting_approval'
        if (!record.nextTurnReply) {
          const run = this.activeRuns.get(sessionKey) || { sessionKey, providerId, targetId: record.targetId }
          this.activeRuns.set(sessionKey, {
            ...run,
            status: nextStatus,
            updatedAt: record.createdAt,
          })
        }
        const live = this.liveSessions.get(sessionKey)
        if (live) {
          live.status = nextStatus
        }
        this.emitEvent('interaction.requested', { request: record })
      },
      resolvePendingRequest: (requestId, resolution = {}) => {
        const existing = this.pendingRequests.get(requestId)
        if (!existing) return
        this.pendingRequests.delete(requestId)
        const stillWaiting = [...this.pendingRequests.values()].some(
          (r) => r.sessionKey === existing.sessionKey,
        )
        const run = this.activeRuns.get(existing.sessionKey)
        if (run && !stillWaiting && (run.status === 'waiting_approval' || run.status === 'waiting_input')) {
          this.activeRuns.set(existing.sessionKey, {
            ...run,
            status: 'running',
            updatedAt: new Date().toISOString(),
          })
        } else if (!run && !stillWaiting) {
          const live = this.liveSessions.get(existing.sessionKey)
          if (live && (live.status === 'waiting_approval' || live.status === 'waiting_input')) {
            live.status = 'idle'
          }
        }
        this.emitEvent('interaction.resolved', {
          requestId,
          sessionKey: existing.sessionKey,
          providerId,
          resolution,
          nextStatus: stillWaiting ? undefined : run ? 'running' : 'idle',
        })
      },
      logDiagnostic: (level, message, details = null) => {
        this.recordDiagnostic(providerId, level, message, details)
      },
    }
  }

  recordDiagnostic(source, level, message, details = null) {
    const safeMsg = typeof message === 'string' ? redactSecrets(message) : safeFormatError(message, 2048)
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      source,
      level,
      message: safeMsg,
      details,
    }
    this.diagnosticLog.push(entry)
    if (this.diagnosticLog.length > MAX_DIAGNOSTIC_LOG) {
      this.diagnosticLog.shift()
    }
    appendDiagnosticRecord(this.dataDir, {
      ts: entry.timestamp,
      source,
      level,
      message: safeMsg,
      details,
    })
    this.emitEvent('diagnostic.entry', { entry })
  }

  subscribe(listener) {
    this.subscribers.add(listener)
    return () => this.subscribers.delete(listener)
  }

  replaySince(sinceSeq = 0) {
    const min = Number(sinceSeq) || 0
    return this.eventHistory.filter((ev) => ev.seq > min)
  }

  hasReplayGap(sinceSeq = 0) {
    const min = Number(sinceSeq) || 0
    if (min <= 0) return false
    // Server restarted (monotonic seq reset below client's lastSeq)
    if (min > this.seq) return true
    if (this.seq === min) return false
    const oldest = this.eventHistory[0]?.seq
    return typeof oldest === 'number' && min < oldest - 1
  }

  emitEvent(type, payload) {
    const ev = {
      seq: ++this.seq,
      type,
      timestamp: new Date().toISOString(),
      payload,
    }
    // Keep ring-buffer memory tight: heavy snapshot events (full session turns / full session list)
    // should not accumulate hundreds of multi-MB copies in V8 old space.
    if (type === 'sessions.synced') {
      for (let i = this.eventHistory.length - 1; i >= 0; i--) {
        if (this.eventHistory[i]?.type === 'sessions.synced') {
          this.eventHistory.splice(i, 1)
        }
      }
    } else if (type === 'session.reloaded' || type === 'session.replaced') {
      const targetKey = payload?.sessionKey || ''
      let retainedSnapshots = 0
      for (let i = this.eventHistory.length - 1; i >= 0; i--) {
        const prev = this.eventHistory[i]
        if (prev?.type === 'session.reloaded' || prev?.type === 'session.replaced') {
          if (targetKey && prev.payload?.sessionKey === targetKey) {
            this.eventHistory.splice(i, 1)
          } else {
            retainedSnapshots += 1
            if (retainedSnapshots >= MAX_SNAPSHOT_EVENTS_IN_HISTORY) {
              this.eventHistory.splice(i, 1)
            }
          }
        }
      }
    }
    this.eventHistory.push(ev)
    if (this.eventHistory.length > MAX_EVENT_HISTORY) {
      this.eventHistory.shift()
    }
    for (const listener of this.subscribers) {
      try {
        listener(ev)
      } catch {
        // Isolate subscriber errors
      }
    }
    return ev
  }

  _handleProviderSessionEvent(providerId, targetId, sessionKey, event) {
    if (this._activeConsultSessionKeys.has(sessionKey)) {
      const listener = this._consultListeners.get(sessionKey)
      if (listener) {
        try {
          listener(event)
        } catch {
          // Isolate consultation listener errors
        }
      }
      return
    }

    let live = this.liveSessions.get(sessionKey)
    const now = new Date().toISOString()

    if (event.type === 'turn.started') {
      this._cancelQueueDrain(sessionKey)
      const cleanInitial = Array.isArray(event.initialItems)
        ? event.initialItems.map((it) =>
            it?.type === 'user_message' ? this._decorateUserMessageItem(sessionKey, it) : it,
          )
        : []
      if (Array.isArray(event.initialItems)) {
        event = { ...event, initialItems: cleanInitial }
      }
      this.activeRuns.set(sessionKey, {
        sessionKey,
        providerId,
        targetId,
        turnId: event.turnId,
        status: 'running',
        startedAt: now,
        updatedAt: now,
      })
      if (!live) {
        const parsedKey = parseSessionKey(sessionKey)
        const summary = this._findCachedSessionSummary(sessionKey)
        const meta = this.store.getSessionMeta(sessionKey) || {}
        live = {
          sessionKey,
          providerId,
          targetId,
          nativeSessionId: parsedKey.nativeSessionId,
          title: meta.alias || summary?.title || '新会话',
          cwd: summary?.cwd || meta.cwd || '',
          workspaceOrigin: meta.workspaceOrigin || summary?.workspaceOrigin || inferWorkspaceOrigin(parsedKey.nativeSessionId),
          status: 'running',
          turns: [],
          _loadedAt: Date.now(),
          _loadedSummaryUpdatedAt: summary?.updatedAt || now,
        }
        this._setLiveSession(sessionKey, live)
      }
      live.status = 'running'
      for (const prevTurn of live.turns) {
        if (prevTurn && prevTurn.id !== event.turnId && prevTurn.status === 'running') {
          prevTurn.status = 'completed'
          prevTurn.completedAt = prevTurn.completedAt || now
          prevTurn.items = settleTurnItems(prevTurn.items, prevTurn.status)
        }
      }
      const existingTurn = live.turns.find((t) => t.id === event.turnId)
      if (!existingTurn) {
        live.turns.push(
          normalizeTurn({
            id: event.turnId,
            status: 'running',
            startedAt: now,
            items: cleanInitial,
          }),
        )
      }
    } else if (event.type === 'item.upsert') {
      if (event.item?.type === 'user_message') {
        event = {
          ...event,
          item: this._decorateUserMessageItem(sessionKey, event.item),
        }
      }
      if (live) {
        const turn = this._ensureTurn(live, event.turnId, now)
        const idx = turn.items.findIndex((it) => it.id === event.item.id)
        if (event.item?.type !== 'plan' && event.item?.type !== 'system_notice') {
          for (const prev of turn.items) {
            if (
              prev &&
              prev.id !== event.item.id &&
              prev.streaming &&
              (prev.type === 'reasoning' || prev.type === 'assistant_message')
            ) {
              prev.streaming = false
            }
          }
        }
        if (idx >= 0) {
          const prevItem = turn.items[idx]
          const merged = { ...prevItem, ...event.item }
          if (typeof prevItem?.text === 'string' && prevItem.text && !event.item.text) merged.text = prevItem.text
          if (typeof prevItem?.output === 'string' && prevItem.output && !event.item.output) {
            merged.output = prevItem.output
          }
          if (typeof prevItem?.summary === 'string' && prevItem.summary && !event.item.summary) {
            merged.summary = prevItem.summary
          }
          turn.items[idx] = merged
        } else {
          turn.items.push(event.item)
        }
      }
    } else if (event.type === 'item.delta') {
      if (live) {
        const turn = this._ensureTurn(live, event.turnId, now)
        for (const prev of turn.items) {
          if (
            prev &&
            prev.id !== event.itemId &&
            prev.streaming &&
            (prev.type === 'reasoning' || prev.type === 'assistant_message')
          ) {
            prev.streaming = false
          }
        }
        let item = turn.items.find((it) => it.id === event.itemId)
        if (!item) {
          item = {
            id: event.itemId,
            type: event.itemType || 'assistant_message',
            text: '',
            output: '',
            summary: '',
            streaming: true,
            createdAt: now,
          }
          turn.items.push(item)
        }
        const field = event.field || 'text'
        item[field] = (item[field] || '') + String(event.delta || '')
        item.streaming = true
      }
    } else if (event.type === 'turn.completed') {
      this.activeRuns.delete(sessionKey)
      // Clean up any stale pending requests belonging to this session and notify clients
      const staleReqs = []
      for (const [reqId, req] of [...this.pendingRequests.entries()]) {
        if (req.sessionKey === sessionKey) {
          this.pendingRequests.delete(reqId)
          staleReqs.push({ reqId, providerId: req.providerId || providerId })
        }
      }
      for (const item of staleReqs) {
        this.emitEvent('interaction.resolved', {
          requestId: item.reqId,
          sessionKey,
          providerId: item.providerId,
          resolution: { reason: 'turn_completed' },
        })
      }
      if (live) {
        live.status = event.status === 'failed' ? 'error' : 'idle'
        live.updatedAt = now
        const turn = this._ensureTurn(live, event.turnId, now)
        turn.status = event.status || 'completed'
        turn.completedAt = now
        if (event.usage) turn.usage = event.usage
        if (event.error) turn.error = event.error
        if (typeof event.durationMs === 'number') turn.durationMs = event.durationMs
        turn.items = settleTurnItems(turn.items, turn.status)
        for (const other of live.turns) {
          if (other && other !== turn && other.status === 'running') {
            other.status = 'completed'
            other.completedAt = other.completedAt || now
            other.items = settleTurnItems(other.items, other.status)
          }
        }
        live._loadedAt = Date.now()
        live._loadedSummaryUpdatedAt = now
        this._writeSessionDiskCache(sessionKey, live)
      }
    } else if (event.type === 'session.usage') {
      if (live) live.usage = { ...(live.usage || {}), ...(event.usage || {}) }
    } else if (event.type === 'session.config') {
      const normalizedCfg = isUnifiedPermissionProvider(providerId)
        ? applyUnifiedPermissionToConfig(providerId, event.config, {
            profileOverride: this.store.getSessionMeta(sessionKey)?.permissionProfile || '',
            defaultProfile: this.store.data?.preferences?.defaultPermissionProfile || 'default',
          })
        : event.config
      event = { ...event, config: normalizedCfg }
      if (live) {
        live.config = normalizedCfg
        if (normalizedCfg?.current?.mode) live.mode = normalizedCfg.current.mode
        if (normalizedCfg?.current?.sandbox !== undefined) live.sandbox = normalizedCfg.current.sandbox
      }
    } else if (event.type === 'session.commands') {
      if (live) live.commands = event.commands
    } else if (event.type === 'session.meta') {
      if (live) {
        if (event.title) live.title = event.title
        if (event.externalUrl !== undefined) live.externalUrl = event.externalUrl
        if (event.model !== undefined) live.model = event.model
        if (event.diff !== undefined) live.turnDiff = event.diff
        if (event.plan !== undefined) live.plan = event.plan
      }
      if (event.title || event.externalUrl !== undefined || event.model !== undefined) {
        this._patchCachedSession(sessionKey, (row) => ({
          ...row,
          ...(event.title ? { title: event.title } : {}),
          ...(event.externalUrl !== undefined ? { externalUrl: event.externalUrl } : {}),
          ...(event.model !== undefined ? { model: event.model } : {}),
        }))
      }
    } else if (event.type === 'session.status') {
      if (event.status === 'idle' || event.status === 'error') {
        this.activeRuns.delete(sessionKey)
        this._resolvePreemptWaiter(sessionKey, event.status)
      } else if (event.status === 'running') {
        const prev = this.activeRuns.get(sessionKey) || { sessionKey, providerId, targetId, startedAt: now }
        this.activeRuns.set(sessionKey, { ...prev, status: 'running', updatedAt: now })
      }
      if (live) live.status = event.status
    }

    this.emitEvent('session.event', {
      sessionKey,
      providerId,
      targetId,
      event,
    })

    if (event.type === 'turn.completed') {
      if (this._preemptingSessions.has(sessionKey)) {
        this._cancelQueueDrain(sessionKey)
        this._resolvePreemptWaiter(sessionKey, event.status || 'completed')
      } else if (event.status === 'completed' && (this.messageQueues.get(sessionKey)?.length || 0) > 0) {
        this._scheduleQueueDrain(sessionKey, QUEUE_DRAIN_DELAY_MS)
      } else if (event.status && event.status !== 'completed') {
        this._cancelQueueDrain(sessionKey)
      }
    }

    // Real-time dynamic Worktree detection (Option A: auto-bind + undoable):
    // Inspect newly upserted command/file-edit items for local sessions with zero overhead on non-matching events.
    if (targetId === 'local' && !this.disposed && event.type === 'item.upsert' && event.item) {
      const baseCwd = live?.cwd || this._findCachedSessionCwd(sessionKey)
      if (baseCwd) {
        const signals = extractWorktreeSignalsFromItem(event.item, baseCwd)
        if (signals.createdPaths.length > 0 || signals.editedPaths.length > 0) {
          this._scheduleAutoBindWorktree(sessionKey, baseCwd, signals)
        }
      }
    }
  }

  _findCachedSessionSummary(sessionKey) {
    for (const entry of this.providerSessionsCache.values()) {
      const hit = entry?.rows?.find((r) => r.sessionKey === sessionKey)
      if (hit) return hit
    }
    return null
  }

  _findCachedSessionCwd(sessionKey) {
    return this._findCachedSessionSummary(sessionKey)?.cwd || ''
  }

  _ensureTurn(live, turnId, now) {
    const id = turnId || `turn-${live.turns.length + 1}`
    let turn = live.turns.find((t) => t.id === id)
    if (!turn) {
      turn = normalizeTurn({ id, status: 'running', startedAt: now, items: [] })
      live.turns.push(turn)
    }
    return turn
  }

  _getProvider(providerId) {
    const entry = this.providers.get(providerId)
    if (!entry) throw new Error(`未找到已注册的 Agent 插件: ${providerId}`)
    return entry
  }

  _mergeOverlay(summary) {
    const meta = this.store.getSessionMeta(summary.sessionKey) || {}
    const run = this.activeRuns.get(summary.sessionKey)
    const pendingForSession = [...this.pendingRequests.values()].filter(
      (r) => r.sessionKey === summary.sessionKey,
    )
    let status = run?.status || summary.status || 'idle'
    if (pendingForSession.some((r) => r.kind === 'approval')) status = 'waiting_approval'
    else if (pendingForSession.some((r) => r.kind === 'user_input')) status = 'waiting_input'

    const workspaceOrigin =
      normalizeWorkspaceOrigin(meta.workspaceOrigin) ||
      normalizeWorkspaceOrigin(summary.workspaceOrigin) ||
      inferWorkspaceOrigin(summary.nativeSessionId)

    const cleanNativeTitle = cleanSessionSnippet(summary.title || '', 160)
    const cleanPreview = cleanSessionSnippet(summary.preview || '', 240)
    const fallbackTitle = cleanNativeTitle || (cleanPreview ? cleanPreview.split(/\r?\n/)[0].slice(0, 90) : '') || '新会话'
    return {
      ...summary,
      ...(summary.providerId !== 'chatgpt-web' && meta.model ? { model: meta.model } : {}),
      ...(summary.providerId !== 'chatgpt-web' && meta.effort ? { effort: meta.effort } : {}),
      title: meta.alias || fallbackTitle,
      nativeTitle: cleanNativeTitle,
      preview: cleanPreview,
      alias: meta.alias || '',
      pinned: Boolean(meta.pinned),
      archived: summary.archivedNative || Boolean(meta.archived),
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      workspaceOrigin,
      handoffFrom: meta.handoffFrom || null,
      handoffTo: Array.isArray(meta.handoffTo) ? meta.handoffTo : [],
      branchedFrom: meta.branchedFrom || null,
      parentSessionKey: meta.parentSessionKey || null,
      topicKind: meta.topicKind || 'normal',
      supersededBy: meta.supersededBy || null,
      inheritedTurnsKind: meta.inheritedTurnsKind || (meta.branchedFrom ? 'branch' : null),
      botId: meta.botId || null,
      worktreePath: meta.worktreePath || null,
      worktreeBindSource: meta.worktreeBindSource || '',
      worktreeBindReason: meta.worktreeBindReason || '',
      worktreeBranch: meta.worktreeBranch || '',
      worktreeDismissedPaths: Array.isArray(meta.worktreeDismissedPaths) ? meta.worktreeDismissedPaths : [],
      statusSummary: meta.statusSummary || '',
      status,
      pendingCount: pendingForSession.length,
      queuedCount: this.messageQueues.get(summary.sessionKey)?.length || 0,
    }
  }

  getActiveLocalWorkspacePaths() {
    const home = normalizeWorkspacePath(homedir())
    const hidden = new Set(
      this.store
        .listHiddenWorkspaces()
        .map((p) => normalizeWorkspacePath(p))
        .filter(Boolean),
    )
    const seen = new Set()
    const out = []
    const add = (raw) => {
      const norm = normalizeWorkspacePath(raw)
      if (!norm || (home && norm === home) || hidden.has(norm) || seen.has(norm)) return
      seen.add(norm)
      out.push(norm)
    }
    for (const p of this.store.listCustomWorkspaces()) add(p)
    const defCwd = this.store.data?.preferences?.defaultCwd || this.defaultCwd
    if (defCwd) add(defCwd)
    return out
  }

  _sessionListFingerprint(rows = []) {
    if (!Array.isArray(rows) || rows.length === 0) return '0'
    return `${rows.length}:${rows
      .map(
        (r) =>
          `${r.sessionKey}|${r.updatedAt || ''}|${r.title || ''}|${r.cwd || ''}|${r.archivedNative ? 1 : 0}|${r.status || ''}`,
      )
      .join('\n')}`
  }

  _providerSupportsTarget(meta, target = null) {
    if (!meta) return false
    if (!target || target.kind === 'local' || target.id === 'local') return true
    if (target.kind === 'ssh') return Boolean(meta.capabilities?.remoteSsh)
    if (target.kind === 'ws') return Boolean(meta.capabilities?.remoteWs)
    return false
  }

  _buildTargetRuntimes(targets = this.store.listTargets()) {
    const out = {}
    const providerList = [...this.providers.values()].map(({ meta }) => meta)
    for (const target of targets || []) {
      if (!target || target.id === 'local' || target.kind === 'local') continue
      const map = {}
      for (const meta of providerList) {
        if (!this._providerSupportsTarget(meta, target)) continue
        const cacheKey = `${meta.id}:${target.id}`
        const status = this.statusCache.get(cacheKey) || null
        const quota = this.quotaCache.get(cacheKey) || null
        if (status || quota) {
          map[meta.id] = { status, quota }
        }
      }
      out[target.id] = map
    }
    return out
  }

  /**
   * Fast, independent session-list synchronization for a single provider.
   * Never blocked by slow runtime status checks or CLI quota calls (e.g. `agy usage --json`).
   */
  syncProviderSessions(
    providerId,
    targetId = 'local',
    { force = false, emitSessionsSynced = true, onlyIfChanged = false } = {},
  ) {
    if (this.disposed) return Promise.resolve([])
    const cacheKey = `${providerId}:${targetId}`
    const prev = this.providerSessionsCache.get(cacheKey)
    const isStale = !prev || !prev.updatedAt || Date.now() - prev.updatedAt >= this.cacheStaleMs
    if (!force && !isStale) {
      return Promise.resolve(prev.rows || [])
    }

    const existing = this._sessionSyncPromises.get(cacheKey)
    if (existing && (!force || existing.forced)) {
      return existing.promise
    }

    const task = (async () => {
      const entry = this.providers.get(providerId)
      if (!entry || this.disposed) return []
      const { meta, provider, initPromise } = entry
      if (initPromise) {
        await initPromise.catch(() => {})
      }
      if (this.disposed || this.providers.get(providerId)?.provider !== provider) return []
      const target = this.store.getTarget(targetId)
      if (!target || !this._providerSupportsTarget(meta, target)) {
        return []
      }

      const workspacePaths = targetId === 'local' ? this.getActiveLocalWorkspacePaths() : null
      try {
        const rows = await provider.listSessions({ targetId, includeArchived: true, workspacePaths, force })
        if (rows === null || this.disposed || this.providers.get(providerId)?.provider !== provider) {
          return this.providerSessionsCache.get(cacheKey)?.rows || []
        }
        const normalized = (Array.isArray(rows) ? rows : [])
          .map((r) => normalizeProviderSession(meta.id, r.targetId || targetId, r))
          .filter(Boolean)
        const fingerprint = this._sessionListFingerprint(normalized)
        const latestPrev = this.providerSessionsCache.get(cacheKey)
        const changed = !latestPrev || latestPrev.fingerprint !== fingerprint || Boolean(latestPrev.warning)
        this.providerSessionsCache.set(cacheKey, {
          rows: normalized,
          warning: null,
          updatedAt: Date.now(),
          fingerprint,
        })
        if (changed) {
          this._scheduleRuntimeCacheSave()
        }
        if (emitSessionsSynced && (!onlyIfChanged || changed)) {
          const merged = this._buildMergedSessions({ targetId: 'all', includeArchived: true })
          this.emitEvent('sessions.synced', {
            targetId,
            providerId,
            sessions: merged.sessions,
            warnings: merged.warnings,
          })
        }
        return normalized
      } catch (err) {
        if (this.disposed || this.providers.get(providerId)?.provider !== provider) return []
        const latestPrev = this.providerSessionsCache.get(cacheKey)
        this.providerSessionsCache.set(cacheKey, {
          rows: latestPrev?.rows || [],
          warning: { providerId: meta.id, targetId, error: err?.message || String(err) },
          updatedAt: Date.now(),
          fingerprint: latestPrev?.fingerprint || '',
        })
        if (emitSessionsSynced) {
          const merged = this._buildMergedSessions({ targetId: 'all', includeArchived: true })
          this.emitEvent('sessions.synced', {
            targetId,
            providerId,
            sessions: merged.sessions,
            warnings: merged.warnings,
          })
        }
        return latestPrev?.rows || []
      }
    })()

    const record = { promise: task, forced: Boolean(force) }
    this._sessionSyncPromises.set(cacheKey, record)
    task.finally(() => {
      if (this._sessionSyncPromises.get(cacheKey) === record) {
        this._sessionSyncPromises.delete(cacheKey)
      }
    })
    return task
  }

  /**
   * Fast parallel session synchronization across all (or one) provider(s) and target(s).
   */
  async syncSessions({
    targetId = 'local',
    providerId = null,
    force = true,
    onlyIfChanged = false,
    includeRemoteTargets = false,
  } = {}) {
    await this.store.load()
    const ids = providerId ? [providerId] : [...this.providers.keys()]
    const targetIds =
      targetId === 'all' || includeRemoteTargets
        ? this.store.listTargets().map((t) => t.id)
        : [targetId || 'local']

    const jobs = []
    for (const tid of targetIds) {
      const target = this.store.getTarget(tid)
      if (!target) continue
      for (const pid of ids) {
        const entry = this.providers.get(pid)
        if (!entry || !this._providerSupportsTarget(entry.meta, target)) continue
        jobs.push(
          this.syncProviderSessions(pid, tid, {
            force,
            emitSessionsSynced: true,
            onlyIfChanged,
          }),
        )
      }
    }
    await Promise.allSettled(jobs)
    return this._buildMergedSessions({ targetId: 'all', providerId, includeArchived: true })
  }

  /**
   * Explicitly connect to a remote target (SSH / WS), refresh status + quota + sessions
   * for all providers that support it (e.g. Codex CLI and Antigravity CLI), and stream updates.
   */
  async syncTarget({ targetId, providerId = null, force = true } = {}) {
    await this.store.load()
    const cleanTargetId = String(targetId || '').trim()
    if (!cleanTargetId) throw new Error('缺少目标主机 ID')
    const target = this.store.getTarget(cleanTargetId)
    if (!target) throw new Error(`未找到目标主机: ${cleanTargetId}`)

    const candidateEntries = providerId
      ? [this._getProvider(providerId)]
      : [...this.providers.values()]
    const supported = candidateEntries.filter(({ meta }) => this._providerSupportsTarget(meta, target))

    await Promise.allSettled(
      supported.map(async ({ meta }) => {
        const pid = meta.id
        const tasks = [
          this.syncProviderSessions(pid, cleanTargetId, {
            force,
            emitSessionsSynced: true,
            onlyIfChanged: false,
          }),
          this.getProviderStatus(pid, cleanTargetId).catch((err) => {
            const stamped = {
              state: 'unavailable',
              available: false,
              authenticated: false,
              error: err?.message || String(err),
              updatedAt: new Date().toISOString(),
            }
            this.statusCache.set(`${pid}:${cleanTargetId}`, stamped)
            this.emitEvent('provider.status', { providerId: pid, targetId: cleanTargetId, status: stamped })
            return stamped
          }),
        ]
        if (meta.capabilities.quotaTracking) {
          tasks.push(this.refreshQuota(pid, cleanTargetId).catch(() => null))
        }
        await Promise.allSettled(tasks)
      }),
    )

    const mergedAll = this._buildMergedSessions({ targetId: 'all', providerId, includeArchived: true })
    const targetOnly = this._buildMergedSessions({ targetId: cleanTargetId, providerId, includeArchived: true })
    return {
      targetId: cleanTargetId,
      runtimes: this._buildTargetRuntimes([target])[cleanTargetId] || {},
      sessions: mergedAll.sessions,
      targetSessions: targetOnly.sessions,
      warnings: targetOnly.warnings,
    }
  }

  /**
   * Non-blocking background warmup for a single provider (sessions, status, and quota in parallel).
   * Streams `sessions.synced`, `provider.status`, and `provider.quota` SSE events as fresh data arrives.
   */
  _warmProvider(
    providerId,
    targetId = 'local',
    { force = false, emitSessionsSynced = true, skipSessions = false } = {},
  ) {
    if (this.disposed) return Promise.resolve()
    const cacheKey = `${providerId}:${targetId}`
    const existing = this._providerWarmPromises.get(cacheKey)
    if (existing && (!force || existing.forced)) {
      return existing.promise
    }

    const task = (async () => {
      const entry = this.providers.get(providerId)
      if (!entry || this.disposed) return
      const { meta, provider, initPromise } = entry
      if (initPromise) {
        await initPromise.catch(() => {})
      }
      if (this.disposed || this.providers.get(providerId)?.provider !== provider) return
      const target = this.store.getTarget(targetId)
      if (!target || !this._providerSupportsTarget(meta, target)) return

      const parallelTasks = []

      // 1. Native Sessions (runs immediately — NEVER blocked behind status or slow quota RPCs!)
      if (!skipSessions) {
        parallelTasks.push(
          this.syncProviderSessions(providerId, targetId, {
            force,
            emitSessionsSynced,
            onlyIfChanged: !force && this.providerSessionsCache.has(cacheKey),
          }),
        )
      }

      // 2. Runtime status (respects statusCacheTtlMs so quick restarts don't trigger redundant probes)
      const cachedStatus = this.statusCache.get(cacheKey) || null
      const statusAge = cachedStatus?.updatedAt ? Date.now() - Date.parse(cachedStatus.updatedAt) : Infinity
      const statusStale = !cachedStatus || !Number.isFinite(statusAge) || statusAge >= this.statusCacheTtlMs
      if (force || statusStale) {
        parallelTasks.push(
          Promise.resolve()
            .then(() => {
              if (this.disposed || this.providers.get(providerId)?.provider !== provider) return null
              return provider.getRuntimeStatus(targetId)
            })
            .then((status) => {
              if (!status || this.disposed || this.providers.get(providerId)?.provider !== provider) return
              const stamped = { ...status, updatedAt: new Date().toISOString() }
              this.statusCache.set(cacheKey, stamped)
              this._scheduleRuntimeCacheSave()
              this.emitEvent('provider.status', { providerId, targetId, status: stamped })
            })
            .catch((err) => {
              if (this.disposed || this.providers.get(providerId)?.provider !== provider) return
              const stamped = {
                state: 'unavailable',
                available: false,
                authenticated: false,
                error: err?.message || String(err),
                updatedAt: new Date().toISOString(),
              }
              this.statusCache.set(cacheKey, stamped)
              this.emitEvent('provider.status', { providerId, targetId, status: stamped })
            }),
        )
      }

      // 3. Quota (independent async task; passive during non-forced warmup)
      const cachedQuota = this.quotaCache.get(cacheKey) || null
      const quotaAge = cachedQuota?.updatedAt ? Date.now() - Date.parse(cachedQuota.updatedAt) : Infinity
      const quotaStale = !cachedQuota || !Number.isFinite(quotaAge) || quotaAge >= this.statusCacheTtlMs
      if (
        (force || quotaStale) &&
        meta.capabilities.quotaTracking &&
        typeof provider.refreshQuota === 'function' &&
        cachedStatus?.available !== false
      ) {
        parallelTasks.push(
          Promise.resolve()
            .then(() => {
              if (this.disposed || this.providers.get(providerId)?.provider !== provider) return null
              return provider.refreshQuota(targetId, { passive: !force })
            })
            .then((quota) => {
              if (!quota || this.disposed || this.providers.get(providerId)?.provider !== provider) return
              const stamped = { ...quota, updatedAt: new Date().toISOString() }
              this.quotaCache.set(cacheKey, stamped)
              this._scheduleRuntimeCacheSave()
              this.emitEvent('provider.quota', { providerId, targetId, quota: stamped })
            })
            .catch(() => {}),
        )
      }

      await Promise.allSettled(parallelTasks)
    })()

    const record = { promise: task, forced: Boolean(force) }
    this._providerWarmPromises.set(cacheKey, record)
    task.finally(() => {
      if (this._providerWarmPromises.get(cacheKey) === record) {
        this._providerWarmPromises.delete(cacheKey)
      }
    })
    return task
  }

  /**
   * Non-blocking background warmup across all registered providers for `targetId`.
   */
  warmup(targetId = 'local', { force = false, skipSessions = false } = {}) {
    if (this.disposed) return Promise.resolve()
    const tasks = [...this.providers.keys()].map((providerId) =>
      this._warmProvider(providerId, targetId, { force, emitSessionsSynced: true, skipSessions }),
    )
    const combined = Promise.allSettled(tasks).then(() => {
      if (!this.disposed) this._lastWarmAt.set(targetId, Date.now())
    })
    this._targetWarmPromises.set(targetId, combined)
    combined.finally(() => {
      if (this._targetWarmPromises.get(targetId) === combined) {
        this._targetWarmPromises.delete(targetId)
      }
    })
    return combined
  }

  _patchCachedSession(sessionKey, updater) {
    const { providerId, targetId } = parseSessionKey(sessionKey)
    const cacheKey = `${providerId}:${targetId}`
    const cached = this.providerSessionsCache.get(cacheKey)
    if (cached && Array.isArray(cached.rows)) {
      for (let i = 0; i < cached.rows.length; i++) {
        if (cached.rows[i].sessionKey === sessionKey) {
          cached.rows[i] = updater(cached.rows[i])
          break
        }
      }
    }
  }

  _mergeAndSortSessions(
    rawLists,
    warnings = [],
    { providerId = null, targetId = 'all', workspace = '', query = '', includeArchived = false } = {},
  ) {
    const byKey = new Map()
    for (const list of rawLists) {
      for (const item of list) {
        byKey.set(item.sessionKey, this._mergeOverlay(item))
      }
    }

    // Also include active in-memory sessions not yet indexed by native list
    for (const [key, live] of this.liveSessions.entries()) {
      if (this._activeConsultSessionKeys.has(key)) continue
      if (providerId && live.providerId !== providerId) continue
      if (targetId && targetId !== 'all' && (live.targetId || 'local') !== targetId) continue
      if (!byKey.has(key)) {
        const sum = normalizeProviderSession(live.providerId, live.targetId, live)
        if (sum) byKey.set(key, this._mergeOverlay(sum))
      }
    }

    let sessions = [...byKey.values()].filter((s) => !s.supersededBy)
    if (!includeArchived) {
      sessions = sessions.filter((s) => !s.archived)
    }
    const wsFilter = String(workspace || '').trim().toLowerCase()
    if (wsFilter) {
      sessions = sessions.filter((s) => s.workspaceOrigin?.workspace === wsFilter)
    }
    const q = String(query || '').trim().toLowerCase()
    if (q) {
      sessions = sessions.filter((s) => {
        const hay = [
          s.title,
          s.preview,
          s.cwd,
          s.providerId,
          s.gitInfo?.branch,
          s.workspaceOrigin?.workspace,
          s.workspaceOrigin?.module,
          s.workspaceOrigin?.label,
          s.workspaceOrigin?.entityTitle,
          ...(s.tags || []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
    }

    sessions.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      const aActive = a.status === 'running' || a.status === 'waiting_approval' || a.status === 'waiting_input'
      const bActive = b.status === 'running' || b.status === 'waiting_approval' || b.status === 'waiting_input'
      if (aActive !== bActive) return aActive ? -1 : 1
      const ta = Date.parse(a.updatedAt || a.createdAt || 0) || 0
      const tb = Date.parse(b.updatedAt || b.createdAt || 0) || 0
      return tb - ta
    })

    return { sessions, warnings }
  }

  _buildMergedSessions({ providerId = null, targetId = 'all', query = '', includeArchived = false } = {}) {
    const entries = providerId ? [this._getProvider(providerId)] : [...this.providers.values()]
    const targetIds =
      targetId === 'all'
        ? this.store.listTargets().map((t) => t.id)
        : [targetId || 'local']
    const rawLists = []
    const warnings = []
    for (const tid of targetIds) {
      for (const { meta } of entries) {
        const cached = this.providerSessionsCache.get(`${meta.id}:${tid}`)
        if (cached) {
          if (Array.isArray(cached.rows) && cached.rows.length) rawLists.push(cached.rows)
          if (cached.warning) warnings.push(cached.warning)
        }
      }
    }
    return this._mergeAndSortSessions(rawLists, warnings, { providerId, targetId, query, includeArchived })
  }

  /**
   * Bootstrap payload for the frontend on initial load or reconnect.
   *
   * Uses stale-while-revalidate:
   * - If completely cold, kicks off background warmup and waits at most ~150ms.
   * - If cache is warm or warming, returns cached snapshot immediately (<20ms)
   *   while background refresh streams `provider.status`, `provider.quota`, and
   *   `sessions.synced` over SSE.
   */
  async getBootstrap({ targetId = 'local', refresh = false } = {}) {
    await this.store.load()
    const targets = this.store.listTargets()
    const providerList = [...this.providers.values()].map(({ meta }) => meta)

    const hasAnyCachedState =
      providerList.length === 0 ||
      providerList.some(
        (meta) =>
          this.statusCache.has(`${meta.id}:${targetId}`) ||
          this.providerSessionsCache.has(`${meta.id}:${targetId}`),
      )

    const lastWarm = this._lastWarmAt.get(targetId) || 0
    const anySessionsStale = providerList.some((meta) => {
      const cached = this.providerSessionsCache.get(`${meta.id}:${targetId}`)
      return !cached || !cached.updatedAt || Date.now() - cached.updatedAt >= this.cacheStaleMs
    })
    const isStale = !lastWarm || Date.now() - lastWarm > this.cacheStaleMs || anySessionsStale

    if (refresh) {
      // Stale-while-revalidate: return cached snapshot immediately (<20ms) while
      // fast session sync (~15ms) and slower status/quota probes run independently in parallel.
      void this.syncSessions({ targetId, force: true })
      void this.warmup(targetId, { force: true, skipSessions: true })
    } else if (!hasAnyCachedState) {
      const warmPromise = this.warmup(targetId, { force: false })
      if (this.bootstrapWaitMs > 0) {
        await Promise.race([warmPromise, this._sleep(this.bootstrapWaitMs)])
      }
    } else {
      if (anySessionsStale) {
        void this.syncSessions({ targetId, force: false, onlyIfChanged: true })
      }
      if (isStale) {
        void this.warmup(targetId, { force: false, skipSessions: true })
      }
    }

    const runtimeSnapshots = providerList.map((meta) => {
      const cacheKey = `${meta.id}:${targetId}`
      const status =
        this.statusCache.get(cacheKey) || {
          state: 'connecting',
          available: true,
          authenticated: false,
          warming: true,
        }
      const quota = this.quotaCache.get(cacheKey) || null
      return {
        ...meta,
        status,
        quota,
      }
    })

    const sessionsResult = this._buildMergedSessions({ targetId: 'all', includeArchived: true })
    const warming =
      this._targetWarmPromises.has(targetId) ||
      providerList.some((meta) => this._providerWarmPromises.has(`${meta.id}:${targetId}`))

    const hiddenWorkspaces = this.store.listHiddenWorkspaces()
    const visibleRecentCwds = this._getVisibleRecentCwds(hiddenWorkspaces)
    const bots = await this.listBots()
    const automations = this._listEnrichedAutomations()
    const items = this.store.listItems({ includeClosed: true })
    const compInfo = this.companionServer?.getInfo?.() || null
    const chatgptSyncedCount = await this.getChatGptSyncedCount()

    return {
      seq: this.seq,
      homeDir: homedir(),
      defaultCwd: this.store.data.preferences.defaultCwd || this.defaultCwd,
      recentCwds: visibleRecentCwds,
      customWorkspaces: this.store.listCustomWorkspaces(),
      hiddenWorkspaces,
      customRemoteWorkspaces: this.store.listCustomRemoteWorkspaces(),
      hiddenRemoteWorkspaces: this.store.listHiddenRemoteWorkspaces(),
      worktreeMeta: this.store.getWorktreeMetaMap(),
      bots,
      automations,
      botTemplates: _botTpl().BOT_TEMPLATES,
      botAccents: _bots().BOT_ACCENTS,
      items,
      preferences: this.store.data.preferences,
      targets,
      targetRuntimes: this._buildTargetRuntimes(targets),
      providers: runtimeSnapshots,
      sessions: sessionsResult.sessions,
      sessionWarnings: sessionsResult.warnings,
      activeRuns: [...this.activeRuns.values()],
      pendingRequests: [...this.pendingRequests.values()],
      companion: {
        running: Boolean(compInfo?.running),
        url: compInfo?.url || '',
        port: compInfo?.port || null,
        bridgeConnected: Boolean(compInfo?.bridgeConnected),
        openTabCount: Number(compInfo?.openTabCount) || 0,
        openTabs: Array.isArray(compInfo?.openTabs) ? compInfo.openTabs : [],
        lastPollAt: compInfo?.lastPollAt || null,
        extensionVersion: compInfo?.extensionVersion || '',
        chatgptSyncedCount,
      },
      consultLog: this.getConsultLog(20),
      warming,
      cachedAt: this._lastWarmAt.get(targetId) || null,
    }
  }

  _getVisibleRecentCwds(hiddenList = this.store.listHiddenWorkspaces()) {
    const hidden = Array.isArray(hiddenList) ? hiddenList : []
    return (this.store.data.recentCwds || []).filter((c) => {
      const normC = normalizeWorkspacePath(c)
      if (!normC) return false
      return !hidden.some((h) => normC === h || (h !== '/' && normC.startsWith(`${h}/`)))
    })
  }

  async getProviderStatus(providerId, targetId = 'local') {
    const { provider } = this._getProvider(providerId)
    const status = await provider.getRuntimeStatus(targetId)
    const cacheKey = `${providerId}:${targetId}`
    this.statusCache.set(cacheKey, { ...status, updatedAt: new Date().toISOString() })
    this._scheduleRuntimeCacheSave()
    this.emitEvent('provider.status', { providerId, targetId, status })
    return status
  }

  async refreshQuota(providerId, targetId = 'local') {
    const { provider, meta } = this._getProvider(providerId)
    if (!meta.capabilities.quotaTracking || typeof provider.refreshQuota !== 'function') {
      return null
    }
    const quota = await provider.refreshQuota(targetId, { force: true })
    const cacheKey = `${providerId}:${targetId}`
    if (quota) {
      this.quotaCache.set(cacheKey, { ...quota, updatedAt: new Date().toISOString() })
      this._scheduleRuntimeCacheSave()
      this.emitEvent('provider.quota', { providerId, targetId, quota })
    }
    return quota
  }

  _applyModelConfigOverride(config, saved = null) {
    if (!config || typeof config !== 'object' || !saved || typeof saved !== 'object') return config
    const savedModel = typeof saved.model === 'string' ? saved.model.trim() : ''
    const savedEffort = typeof saved.effort === 'string' ? saved.effort.trim() : ''
    const savedModelEfforts =
      saved.modelEfforts && typeof saved.modelEfforts === 'object' && !Array.isArray(saved.modelEfforts)
        ? saved.modelEfforts
        : {}
    if (!savedModel && !savedEffort) return config

    const models = Array.isArray(config.models) ? config.models : []
    const curModel = String(config.current?.model || config.model || '').trim()
    let effectiveModel = curModel
    if (savedModel) {
      const exactInCatalog = models.some((m) => m?.id === savedModel)
      const isIncompleteStubCatalog =
        models.length === 0 ||
        (models.length === 1 && !Array.isArray(config.rawConfigOptions) && config.source === 'antigravity:acp/configOptions')
      if (exactInCatalog || isIncompleteStubCatalog) {
        effectiveModel = savedModel
      }
    }

    const matchedModel = models.find((m) => m?.id === effectiveModel) || null
    const effectiveEfforts =
      Array.isArray(matchedModel?.supportedEfforts) && matchedModel.supportedEfforts.length > 0
        ? matchedModel.supportedEfforts
        : Array.isArray(config.efforts)
          ? config.efforts
          : []

    const isEffortValid = (val) => {
      const clean = String(val || '').trim()
      if (!clean) return false
      if (!effectiveEfforts.length) return true
      return effectiveEfforts.some((e) => String(e?.id ?? e?.value ?? e?.reasoningEffort ?? '').trim() === clean)
    }

    const rememberedForModel =
      effectiveModel && typeof savedModelEfforts[effectiveModel] === 'string'
        ? savedModelEfforts[effectiveModel].trim()
        : ''
    const curEffort = String(config.current?.effort || config.effort || '').trim()
    let effectiveEffort = ''
    if (isEffortValid(savedEffort) && (!savedModel || effectiveModel === savedModel)) {
      effectiveEffort = savedEffort
    } else if (isEffortValid(rememberedForModel)) {
      effectiveEffort = rememberedForModel
    } else if (isEffortValid(savedEffort)) {
      effectiveEffort = savedEffort
    } else if (isEffortValid(curEffort)) {
      effectiveEffort = curEffort
    } else if (isEffortValid(matchedModel?.defaultEffort)) {
      effectiveEffort = String(matchedModel.defaultEffort).trim()
    } else if (effectiveEfforts.length > 0) {
      effectiveEffort = String(effectiveEfforts[0]?.id ?? effectiveEfforts[0]?.value ?? '').trim()
    }

    return {
      ...config,
      current: {
        ...(config.current || {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      },
      ...(config.model !== undefined && effectiveModel ? { model: effectiveModel } : {}),
      ...(config.effort !== undefined && effectiveEffort ? { effort: effectiveEffort } : {}),
      ...(effectiveEfforts.length > 0 ? { efforts: effectiveEfforts } : {}),
    }
  }

  async getConfig(providerId, targetId = 'local', sessionKey = null) {
    await this.store.load()
    const { provider } = this._getProvider(providerId)
    const nativeId = sessionKey ? parseSessionKey(sessionKey).nativeSessionId : null
    const raw = await provider.getConfig(targetId, nativeId)
    const sessionMeta = sessionKey ? this.store.getSessionMeta(sessionKey) : null
    let resolved = raw
    if (isUnifiedPermissionProvider(providerId)) {
      const defaultProfile = normalizeUnifiedPermissionProfile(
        this.store.data?.preferences?.defaultPermissionProfile || 'default',
        'default',
      )
      const profileOverride = sessionKey
        ? sessionMeta?.permissionProfile || ''
        : defaultProfile
      resolved = applyUnifiedPermissionToConfig(providerId, raw, {
        profileOverride,
        defaultProfile,
      })
    }
    if (providerId !== 'chatgpt-web') {
      const savedModelCfg = sessionKey
        ? sessionMeta
        : this.store.getInitialModelConfig(providerId, targetId)
      if (savedModelCfg?.model || savedModelCfg?.effort) {
        resolved = this._applyModelConfigOverride(resolved, savedModelCfg)
      }
    }
    return resolved
  }

  async updateConfig(providerId, patch, targetId = 'local', sessionKey = null) {
    await this.store.load()
    const { provider } = this._getProvider(providerId)
    if (typeof provider.updateConfig !== 'function') {
      throw new Error(`Provider "${providerId}" 不支持修改配置`)
    }
    const nativeId = sessionKey ? parseSessionKey(sessionKey).nativeSessionId : null
    let effectivePatch = patch && typeof patch === 'object' ? { ...patch } : {}
    let resolvedProfile = ''
    const hasModelPatch = effectivePatch.model !== undefined && String(effectivePatch.model || '').trim() !== ''
    const hasEffortPatch = effectivePatch.effort !== undefined && String(effectivePatch.effort || '').trim() !== ''
    const hasModelOrEffortPatch = hasModelPatch || hasEffortPatch
    const prevSavedModelCfg =
      providerId !== 'chatgpt-web'
        ? sessionKey
          ? this.store.getSessionMeta(sessionKey) || {}
          : this.store.getInitialModelConfig(providerId, targetId) || {}
        : {}

    if (providerId !== 'chatgpt-web' && hasModelOrEffortPatch) {
      if (hasModelPatch) effectivePatch.model = String(effectivePatch.model).trim()
      if (hasEffortPatch) effectivePatch.effort = String(effectivePatch.effort).trim()
      if (hasModelPatch && !hasEffortPatch) {
        const rememberedForModel =
          prevSavedModelCfg.modelEfforts && typeof prevSavedModelCfg.modelEfforts === 'object'
            ? String(prevSavedModelCfg.modelEfforts[effectivePatch.model] || '').trim()
            : ''
        if (rememberedForModel) {
          effectivePatch.effort = rememberedForModel
        }
      } else if (hasEffortPatch && !hasModelPatch && prevSavedModelCfg.model) {
        effectivePatch.model = String(prevSavedModelCfg.model).trim()
      }
    }

    if (isUnifiedPermissionProvider(providerId)) {
      const defaultProfile = normalizeUnifiedPermissionProfile(
        this.store.data?.preferences?.defaultPermissionProfile || 'default',
        'default',
      )
      const sessionMeta = sessionKey ? this.store.getSessionMeta(sessionKey) : null
      const curProfile = sessionKey
        ? sessionMeta?.permissionProfile || defaultProfile
        : defaultProfile
      const { changed, profile } = resolveUnifiedPermissionPatch(effectivePatch, curProfile)
      if (changed) {
        resolvedProfile = profile
        const native = toNativePermission(providerId, profile)
        effectivePatch = {
          ...effectivePatch,
          permissionProfile: profile,
          mode: native.mode,
          ...(native.sandbox !== undefined ? { sandbox: native.sandbox } : {}),
        }
        if (effectivePatch.syncGlobal !== false) {
          this.store.data.preferences.defaultPermissionProfile = profile
          await this.store.save()
        }
        if (sessionKey) {
          await this.store.patchSessionMeta(sessionKey, { permissionProfile: profile })
        }
      }
    }

    const rawUpdated = await provider.updateConfig(effectivePatch, targetId, nativeId)
    let updated = isUnifiedPermissionProvider(providerId)
      ? applyUnifiedPermissionToConfig(providerId, rawUpdated, {
          profileOverride:
            resolvedProfile ||
            (sessionKey ? this.store.getSessionMeta(sessionKey)?.permissionProfile || '' : this.store.data?.preferences?.defaultPermissionProfile || 'default'),
          defaultProfile: this.store.data?.preferences?.defaultPermissionProfile || 'default',
        })
      : rawUpdated

    let savedInitialModel = false
    if (providerId !== 'chatgpt-web' && hasModelOrEffortPatch) {
      const finalModel = String(
        updated?.current?.model || effectivePatch.model || prevSavedModelCfg.model || '',
      ).trim()
      const finalEffort = String(
        updated?.current?.effort || effectivePatch.effort || prevSavedModelCfg.effort || '',
      ).trim()
      const nextModelEfforts = {
        ...(prevSavedModelCfg.modelEfforts && typeof prevSavedModelCfg.modelEfforts === 'object'
          ? prevSavedModelCfg.modelEfforts
          : {}),
      }
      if (finalModel && finalEffort) {
        nextModelEfforts[finalModel] = finalEffort
      }
      const modelPatch = {
        ...(finalModel ? { model: finalModel } : {}),
        ...(finalEffort ? { effort: finalEffort } : {}),
        ...(Object.keys(nextModelEfforts).length > 0 ? { modelEfforts: nextModelEfforts } : {}),
      }
      if (Object.keys(modelPatch).length > 0) {
        if (sessionKey) {
          await this.store.patchSessionMeta(sessionKey, modelPatch)
        } else {
          await this.store.setInitialModelConfig(providerId, targetId, modelPatch)
          savedInitialModel = true
        }
        updated = this._applyModelConfigOverride(updated, modelPatch)
      }
    }

    if (sessionKey && this.liveSessions.has(sessionKey)) {
      const live = this.liveSessions.get(sessionKey)
      live.config = updated
      if (updated?.current?.model) live.model = updated.current.model
      if (updated?.current?.effort) live.effort = updated.current.effort
      if (updated?.current?.mode) live.mode = updated.current.mode
      if (updated?.current?.sandbox !== undefined) live.sandbox = updated.current.sandbox
      if ((Array.isArray(live.turns) && live.turns.length > 0) || targetId !== 'local') {
        this._writeSessionDiskCache(sessionKey, live)
      }
    }
    if (sessionKey && (updated?.current?.model || updated?.current?.effort)) {
      this._patchCachedSession(sessionKey, (row) => ({
        ...row,
        ...(updated?.current?.model ? { model: updated.current.model } : {}),
        ...(updated?.current?.effort ? { effort: updated.current.effort } : {}),
      }))
    }
    this.emitEvent('provider.config', { providerId, targetId, sessionKey, config: updated })
    if ((resolvedProfile && effectivePatch.syncGlobal !== false) || savedInitialModel) {
      this.emitEvent('preferences.updated', { preferences: { ...this.store.data.preferences } })
    }
    return updated
  }

  /**
   * Discover and aggregate sessions from ALL registered providers.
   */
  async listAllSessions({
    providerId = null,
    targetId = 'local',
    workspace = '',
    query = '',
    includeArchived = false,
  } = {}) {
    await this.store.load()
    const entries = providerId
      ? [this._getProvider(providerId)]
      : [...this.providers.values()]

    const warnings = []
    const target = this.store.getTarget(targetId)
    const workspacePaths = targetId === 'local' ? this.getActiveLocalWorkspacePaths() : null
    const rawLists = await Promise.all(
      entries.map(async ({ meta, provider }) => {
        if (targetId !== 'local' && (!target || !this._providerSupportsTarget(meta, target))) {
          return []
        }
        try {
          const rows = await provider.listSessions({ targetId, includeArchived, workspacePaths })
          const normalized = (Array.isArray(rows) ? rows : [])
            .map((r) => normalizeProviderSession(meta.id, r.targetId || targetId, r))
            .filter(Boolean)
          if (includeArchived || !this.providerSessionsCache.has(`${meta.id}:${targetId}`)) {
            this.providerSessionsCache.set(`${meta.id}:${targetId}`, {
              rows: normalized,
              warning: null,
              updatedAt: Date.now(),
              fingerprint: this._sessionListFingerprint(normalized),
            })
            this._scheduleRuntimeCacheSave()
          }
          return normalized
        } catch (err) {
          warnings.push({ providerId: meta.id, targetId, error: err?.message || String(err) })
          return []
        }
      }),
    )

    return this._mergeAndSortSessions(rawLists, warnings, { providerId, targetId, workspace, query, includeArchived })
  }

  /**
   * Register a domain workspace adapter (e.g. `library`, `personal`, `mail`)
   * so external runtimes (`codex`, `antigravity`) receive live workspace context
   * and can execute native read/propose/create actions via MCP or loopback bridge.
   */
  async createSession({
    providerId,
    targetId = 'local',
    sessionId = undefined,
    cwd = undefined,
    model = undefined,
    effort = undefined,
    mode = undefined,
    sandbox = undefined,
    title = undefined,
    workspaceOrigin = undefined,
    tags = undefined,
    rememberAsInitial = false,
  }) {
    await this.store.load()
    const { provider, meta } = this._getProvider(providerId)
    const target = this.store.getTarget(targetId)
    if (!target) throw new Error(`未找到目标主机: ${targetId}`)
    const isWebCompanion = Boolean(meta.capabilities.webCompanion)
    const explicitWorkspaceLess = cwd === '' || (isWebCompanion && !cwd)
    const effectiveCwd = isWebCompanion
      ? String(cwd || '').trim()
      : explicitWorkspaceLess
        ? target.kind === 'local'
          ? homedir()
          : target.remoteCwd || ''
        : cwd || target.remoteCwd || this.store.data.preferences.defaultCwd || this.defaultCwd
    if (effectiveCwd && !explicitWorkspaceLess && !isWebCompanion && target.kind === 'local') {
      await this.store.addRecentCwd(effectiveCwd)
    }

    const savedInitial =
      providerId !== 'chatgpt-web' ? this.store.getInitialModelConfig(providerId, targetId) : null
    const requestedModel = typeof model === 'string' && model.trim() ? model.trim() : undefined
    const requestedEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : undefined
    const effectiveModel = requestedModel || savedInitial?.model || undefined
    const effectiveEffort =
      requestedEffort ||
      (effectiveModel && savedInitial?.modelEfforts?.[effectiveModel]) ||
      (!requestedModel ? savedInitial?.effort : undefined) ||
      undefined

    let createMode = mode
    let createSandbox = sandbox
    let createPermissionProfile = undefined
    if (isUnifiedPermissionProvider(providerId)) {
      const defaultProfile = normalizeUnifiedPermissionProfile(
        this.store.data?.preferences?.defaultPermissionProfile || 'default',
        'default',
      )
      const { changed, profile } = resolveUnifiedPermissionPatch({ mode, sandbox }, defaultProfile)
      const effectiveProfile = changed ? profile : defaultProfile
      const native = toNativePermission(providerId, effectiveProfile)
      createPermissionProfile = effectiveProfile
      createMode = native.mode
      createSandbox = native.sandbox ?? sandbox
    }

    const detail = await provider.createSession({
      targetId,
      sessionId,
      cwd: effectiveCwd,
      model: effectiveModel,
      effort: effectiveEffort,
      mode: createMode,
      sandbox: createSandbox,
      permissionProfile: createPermissionProfile,
      title,
    })
    const sessionKey = makeSessionKey(providerId, targetId, detail.nativeSessionId)
    const normOrigin =
      normalizeWorkspaceOrigin(workspaceOrigin) ||
      normalizeWorkspaceOrigin(detail.workspaceOrigin) ||
      inferWorkspaceOrigin(detail.nativeSessionId)
    const full = {
      ...detail,
      sessionKey,
      providerId,
      targetId,
      cwd: detail.cwd || effectiveCwd,
      workspaceOrigin: normOrigin,
      turns: Array.isArray(detail.turns) ? detail.turns.map(normalizeTurn) : [],
      _loadedAt: Date.now(),
      _loadedSummaryUpdatedAt: detail.updatedAt || '',
    }
    this._setLiveSession(sessionKey, full)
    const metaPatch = {}
    if (title) metaPatch.alias = title
    if (normOrigin) metaPatch.workspaceOrigin = normOrigin
    if (createPermissionProfile) metaPatch.permissionProfile = createPermissionProfile
    const resolvedCreatedModel =
      providerId !== 'chatgpt-web'
        ? String(detail.config?.current?.model || detail.model || effectiveModel || '').trim()
        : ''
    const resolvedCreatedEffort =
      providerId !== 'chatgpt-web'
        ? String(detail.config?.current?.effort || detail.effort || effectiveEffort || '').trim()
        : ''
    if (resolvedCreatedModel) metaPatch.model = resolvedCreatedModel
    if (resolvedCreatedEffort) metaPatch.effort = resolvedCreatedEffort
    if (resolvedCreatedModel && resolvedCreatedEffort) {
      metaPatch.modelEfforts = { [resolvedCreatedModel]: resolvedCreatedEffort }
    }
    if (Array.isArray(tags) && tags.length > 0) metaPatch.tags = tags.map((t) => String(t).trim()).filter(Boolean)
    if (Object.keys(metaPatch).length > 0) {
      await this.store.patchSessionMeta(sessionKey, metaPatch)
    }
    if (rememberAsInitial && providerId !== 'chatgpt-web' && (resolvedCreatedModel || resolvedCreatedEffort)) {
      await this.store.setInitialModelConfig(providerId, targetId, {
        ...(resolvedCreatedModel ? { model: resolvedCreatedModel } : {}),
        ...(resolvedCreatedEffort ? { effort: resolvedCreatedEffort } : {}),
        ...(resolvedCreatedModel && resolvedCreatedEffort
          ? { modelEfforts: { [resolvedCreatedModel]: resolvedCreatedEffort } }
          : {}),
      })
      this.emitEvent('preferences.updated', { preferences: { ...this.store.data.preferences } })
    }
    const merged = this._decorateDetail(full)
    // Upsert into providerSessionsCache so subsequent bootstraps & workspace drawers see it immediately
    const cacheKey = `${providerId}:${targetId}`
    const cached = this.providerSessionsCache.get(cacheKey)
    const summary = normalizeSessionSummary(providerId, targetId, merged)
    if (cached && summary) {
      const idx = cached.rows.findIndex((r) => r.sessionKey === sessionKey)
      if (idx >= 0) cached.rows[idx] = summary
      else cached.rows.unshift(summary)
    }
    this.emitEvent('session.created', { session: merged })
    return merged
  }

  _sessionDiskCachePath(sessionKey) {
    const hash = createHash('sha1').update(String(sessionKey || '')).digest('hex')
    return join(this._sessionCacheDir, `${hash}.json`)
  }

  async _readSessionDiskCache(sessionKey) {
    try {
      const fp = this._sessionDiskCachePath(sessionKey)
      const raw = await readFile(fp, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || parsed.version !== SESSION_DISK_CACHE_VERSION || parsed.sessionKey !== sessionKey || !parsed.detail) return null
      if (!Array.isArray(parsed.detail.turns)) return null
      const isLiveActive = this.activeRuns.has(sessionKey)
      const isIdleDetail = !isLiveActive && parsed.detail.status !== 'running'
      parsed.detail = {
        ...parsed.detail,
        turns: parsed.detail.turns.map((t) =>
          normalizeTurn(isIdleDetail && t?.status === 'running' ? { ...t, status: 'completed' } : t),
        ),
      }
      return parsed
    } catch {
      return null
    }
  }

  _sessionProjectKey(targetId = 'local', cwd = '') {
    const cleanCwd = targetId === 'local' ? normalizeWorkspacePath(cwd) : normalizeRemoteWorkspacePath(cwd)
    return `${targetId || 'local'}:${cleanCwd || '__none__'}`
  }

  _isWithinProjectTopN(sessionKey, targetId = 'local', cwd = '', limit = MAX_DISK_CACHE_PER_PROJECT) {
    const meta = this.store.getSessionMeta(sessionKey)
    if (meta?.pinned) return true
    const targetProjectKey = this._sessionProjectKey(targetId, cwd)
    const peers = []
    for (const entry of this.providerSessionsCache.values()) {
      for (const row of entry?.rows || []) {
        if (!row?.sessionKey || row.archived) continue
        if (this._sessionProjectKey(row.targetId || 'local', row.cwd || '') !== targetProjectKey) continue
        peers.push(row)
      }
    }
    if (peers.length <= limit) return true
    peers.sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || 0) || 0) - (Date.parse(a.updatedAt || a.createdAt || 0) || 0))
    return peers.slice(0, limit).some((r) => r.sessionKey === sessionKey)
  }

  _writeSessionDiskCache(sessionKey, full, preDecorated = null) {
    if (this.disposed || !sessionKey || !full || !Array.isArray(full.turns)) return
    const targetId = full.targetId || 'local'
    const cwd = full.cwd || ''
    if (!this._isWithinProjectTopN(sessionKey, targetId, cwd, MAX_DISK_CACHE_PER_PROJECT)) {
      return
    }
    const decorated = preDecorated || this._decorateDetail(full)
    // Skip caching excessively huge snapshots (> 12MB) to disk
    const payload = {
      version: SESSION_DISK_CACHE_VERSION,
      sessionKey,
      projectKey: this._sessionProjectKey(targetId, cwd),
      savedAt: Date.now(),
      summaryUpdatedAt: full._loadedSummaryUpdatedAt || full.updatedAt || '',
      detail: decorated,
    }
    let json = ''
    try {
      json = JSON.stringify(payload)
    } catch {
      return
    }
    if (!json || json.length > MAX_SESSION_DISK_CACHE_BYTES) return
    const fp = this._sessionDiskCachePath(sessionKey)
    const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`
    void (async () => {
      try {
        await mkdir(this._sessionCacheDir, { recursive: true })
        await writeFile(tmp, json, 'utf8')
        await rename(tmp, fp)
        this._sessionCacheWriteCount++
        if (this._sessionCacheWriteCount % 15 === 0) {
          await this._pruneSessionDiskCache().catch(() => {})
        }
      } catch {
        try { await unlink(tmp) } catch {}
      }
    })()
  }

  async _readFileHead(filePath, maxBytes = 512) {
    let fh = null
    try {
      fh = await open(filePath, 'r')
      const buf = Buffer.allocUnsafe(maxBytes)
      const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
      return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf8') : ''
    } finally {
      if (fh) await fh.close().catch(() => {})
    }
  }

  async _pruneSessionDiskCache() {
    const entries = await readdir(this._sessionCacheDir).catch(() => [])
    const jsonFiles = entries.filter((f) => f.endsWith('.json'))
    if (jsonFiles.length <= MAX_DISK_CACHE_PER_PROJECT) return
    // Read only the first 512 bytes of each cache file sequentially so pruning never spikes V8 heap
    const valid = []
    for (const name of jsonFiles) {
      const full = join(this._sessionCacheDir, name)
      const st = await stat(full).catch(() => null)
      if (!st) continue
      let projectKey = '__unknown__'
      try {
        const head = await this._readFileHead(full, 512)
        const m = head.match(/"projectKey"\s*:\s*"([^"]+)"/)
        if (m) projectKey = m[1]
      } catch {}
      valid.push({ full, mtimeMs: st.mtimeMs, projectKey })
    }
    valid.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const perProject = new Map()
    const keep = []
    const drop = []
    for (const rec of valid) {
      const count = perProject.get(rec.projectKey) || 0
      if (count >= MAX_DISK_CACHE_PER_PROJECT || keep.length >= MAX_SESSION_DISK_CACHE_FILES) {
        drop.push(rec)
      } else {
        perProject.set(rec.projectKey, count + 1)
        keep.push(rec)
      }
    }
    for (const old of drop) {
      await unlink(old.full).catch(() => {})
    }
  }

  _sessionDetailSignature(detail) {
    if (!detail) return ''
    const turns = Array.isArray(detail.turns) ? detail.turns : []
    const lastTurn = turns[turns.length - 1]
    const lastItem = lastTurn?.items?.[lastTurn.items.length - 1]
    return [
      detail.title || '',
      detail.status || '',
      detail.model || '',
      detail.effort || '',
      detail.updatedAt || '',
      turns.length,
      lastTurn?.id || '',
      lastTurn?.items?.length || 0,
      lastItem?.id || '',
      typeof lastItem?.text === 'string' ? lastItem.text.length : 0,
      typeof lastItem?.output === 'string' ? lastItem.output.length : 0,
    ].join('|')
  }

  _revalidateLiveSessionInBackground(sessionKey, { cwd = '' } = {}) {
    if (
      this.disposed ||
      this.activeRuns.has(sessionKey) ||
      this._sendingSessions.has(sessionKey) ||
      this._loadSessionInFlight.has(sessionKey)
    ) {
      return
    }
    const prevLive = this.liveSessions.get(sessionKey)
    const prevSig = this._sessionDetailSignature(prevLive)
    void this.loadSession(sessionKey, { cwd, fast: false })
      .then((fresh) => {
        if (this.disposed || !fresh || this.activeRuns.has(sessionKey) || this._sendingSessions.has(sessionKey)) return
        const nextSig = this._sessionDetailSignature(fresh)
        if (nextSig !== prevSig) {
          this.emitEvent('session.reloaded', { sessionKey, session: fresh })
        }
      })
      .catch(() => {})
  }

  async loadSession(sessionKey, { cwd = '', optional = false, fast = false } = {}) {
    await this.store.load()
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider } = this._getProvider(providerId)

    // If a turn is actively running or currently being dispatched in memory, return the live
    // projection immediately so newly emitted user_message / streaming chunks are never clobbered.
    const existingLive = this.liveSessions.get(sessionKey)
    if (existingLive && (this.activeRuns.has(sessionKey) || this._sendingSessions.has(sessionKey))) {
      return this._decorateDetail(existingLive)
    }

    const summary = this._findCachedSessionSummary(sessionKey)
    const effectiveCwd = cwd || summary?.cwd || existingLive?.cwd || ''
    const summaryUpdatedAt = summary?.updatedAt || ''

    // Fast path 1 (RAM): if already cached in liveSessions, return immediately (<1ms)
    // and silently revalidate in background if summary updatedAt advanced or > 8s stale.
    if (fast && existingLive && Array.isArray(existingLive.turns) && existingLive._loadedAt) {
      const unchanged =
        summaryUpdatedAt && existingLive._loadedSummaryUpdatedAt
          ? summaryUpdatedAt === existingLive._loadedSummaryUpdatedAt
          : Date.now() - existingLive._loadedAt < 15_000
      this._setLiveSession(sessionKey, existingLive)
      if (!unchanged || Date.now() - existingLive._loadedAt > 8_000) {
        this._revalidateLiveSessionInBackground(sessionKey, { cwd: effectiveCwd })
      }
      return this._decorateDetail(existingLive)
    }

    // Fast path 2 (Persistent Disk Cache): instant stale-while-revalidate (~3-8ms)
    // across restarts and beyond the 12-session RAM LRU cap — especially huge for remote SSH sessions.
    if (fast && !optional) {
      const diskEntry = await this._readSessionDiskCache(sessionKey)
      if (diskEntry?.detail) {
        const hydrated = {
          ...diskEntry.detail,
          sessionKey,
          providerId,
          targetId,
          _loadedAt: diskEntry.savedAt || Date.now(),
          _loadedSummaryUpdatedAt: diskEntry.summaryUpdatedAt || diskEntry.detail.updatedAt || '',
        }
        this._setLiveSession(sessionKey, hydrated)
        const unchanged = Boolean(
          summaryUpdatedAt &&
            hydrated._loadedSummaryUpdatedAt &&
            summaryUpdatedAt === hydrated._loadedSummaryUpdatedAt,
        )
        if (!unchanged) {
          this._revalidateLiveSessionInBackground(sessionKey, { cwd: effectiveCwd })
        }
        return this._decorateDetail(hydrated)
      }
    }

    // Deduplicate concurrent loads for the same sessionKey
    const inFlight = this._loadSessionInFlight.get(sessionKey)
    if (inFlight && !optional) {
      return inFlight
    }

    const task = (async () => {
      let detail
      try {
        detail = await provider.loadSession(nativeSessionId, {
          targetId,
          cwd: effectiveCwd,
          preferCache: Boolean(fast),
        })
      } catch (err) {
        if (optional) {
          return { exists: false, session: null, sessionKey }
        }
        throw err
      }
      const full = {
        ...detail,
        sessionKey,
        providerId,
        targetId,
        turns: Array.isArray(detail.turns) ? detail.turns.map(normalizeTurn) : [],
        _loadedAt: Date.now(),
        _loadedSummaryUpdatedAt: summaryUpdatedAt || detail?.updatedAt || '',
      }
      // Re-check after awaiting provider.loadSession: if a turn started or began sending while
      // the load was in flight, never overwrite the live session projection with a stale snapshot.
      const liveNow = this.liveSessions.get(sessionKey)
      if (liveNow && (this.activeRuns.has(sessionKey) || this._sendingSessions.has(sessionKey))) {
        return this._decorateDetail(liveNow)
      }
      await this._reconcileSessionWorktreeOnLoad(sessionKey, full).catch(() => {})
      const liveAfterReconcile = this.liveSessions.get(sessionKey)
      if (liveAfterReconcile && (this.activeRuns.has(sessionKey) || this._sendingSessions.has(sessionKey))) {
        return this._decorateDetail(liveAfterReconcile)
      }
      const decorated = this._decorateDetail(full)
      // Store the decorated turns (inline base64 images offloaded to immutable assets)
      // in RAM `liveSessions` so raw image payloads are released for immediate GC without truncating text/outputs.
      const compactLive = {
        ...full,
        turns: decorated.turns,
      }
      this._setLiveSession(sessionKey, compactLive)
      if (compactLive.turns.length > 0 || targetId !== 'local') {
        this._writeSessionDiskCache(sessionKey, compactLive, decorated)
      }
      return decorated
    })()

    if (!optional) {
      this._loadSessionInFlight.set(sessionKey, task)
    }
    try {
      return await task
    } finally {
      if (this._loadSessionInFlight.get(sessionKey) === task) {
        this._loadSessionInFlight.delete(sessionKey)
      }
    }
  }

  _decorateDetail(detail) {
    const meta = this.store.getSessionMeta(detail.sessionKey) || {}
    const overlay = this._mergeOverlay(
      normalizeProviderSession(detail.providerId, detail.targetId, detail) || {
        sessionKey: detail.sessionKey,
        providerId: detail.providerId,
        targetId: detail.targetId,
        nativeSessionId: detail.nativeSessionId,
        title: detail.title || '新会话',
      },
    )
    const pendingRequests = [...this.pendingRequests.values()].filter(
      (r) => r.sessionKey === detail.sessionKey,
    )
    const rawCleanTurns = Array.isArray(detail.turns)
      ? detail.turns.map((turn) => ({
          ...turn,
          items: Array.isArray(turn.items)
            ? turn.items.map((it) => {
                if (it?.type === 'user_message') {
                  return {
                    ...it,
                    ...(typeof it.text === 'string' ? { text: stripInjectedPromptEnvelopes(it.text) } : {}),
                  }
                }
                return it
              })
            : [],
        }))
      : []
    const cleanTurns = this._hydrateTurnQuotes(
      detail.sessionKey,
      this._hydrateTurnAttachments(detail.sessionKey, rawCleanTurns, { includePending: true }),
      { includePending: true },
    )
    const storedInherited = this.store.getInheritedTurnsSync(detail.sessionKey)
    const inheritedTurns = Array.isArray(storedInherited)
      ? storedInherited.map((turn) => ({
          ...turn,
          items: Array.isArray(turn?.items)
            ? turn.items.map((it) => {
                if (it?.type !== 'user_message') return it
                return {
                  ...it,
                  ...(typeof it.text === 'string' ? { text: stripInjectedPromptEnvelopes(it.text) } : {}),
                  ...(Array.isArray(it.attachments) && it.attachments.length > 0
                    ? { attachments: it.attachments.map((att) => this._enrichAttachment(att)).filter(Boolean) }
                    : {}),
                }
              })
            : [],
        }))
      : []
    const defaultProfile = normalizeUnifiedPermissionProfile(
      this.store.data?.preferences?.defaultPermissionProfile || 'default',
      'default',
    )
    const unifiedConfig =
      detail.config && isUnifiedPermissionProvider(detail.providerId)
        ? applyUnifiedPermissionToConfig(detail.providerId, detail.config, {
            profileOverride: meta.permissionProfile || '',
            defaultProfile,
          })
        : detail.config
    const finalConfig =
      unifiedConfig && detail.providerId !== 'chatgpt-web' && (meta.model || meta.effort)
        ? this._applyModelConfigOverride(unifiedConfig, meta)
        : unifiedConfig
    const effectiveModel = finalConfig?.current?.model || (detail.providerId !== 'chatgpt-web' ? meta.model : '') || detail.model || overlay.model || null
    const effectiveEffort = finalConfig?.current?.effort || (detail.providerId !== 'chatgpt-web' ? meta.effort : '') || detail.effort || overlay.effort || null
    const effectiveMode = finalConfig?.current?.mode ?? detail.mode ?? overlay.mode ?? null
    const effectiveSandbox =
      finalConfig?.current?.sandbox !== undefined
        ? finalConfig.current.sandbox
        : detail.sandbox ?? null

    const { _loadedAt, _loadedSummaryUpdatedAt, ...publicDetail } = detail
    return {
      ...publicDetail,
      ...overlay,
      ...(finalConfig ? { config: finalConfig } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      mode: effectiveMode,
      sandbox: effectiveSandbox,
      permissionProfile: finalConfig?.permissionProfile || meta.permissionProfile || undefined,
      turns: cleanTurns,
      inheritedTurns,
      pendingBranchContext: Boolean(meta.pendingBranchContext && !meta.branchContextInjected),
      pendingRequests,
      queuedMessages: this.getQueuedMessages(detail.sessionKey),
    }
  }

  prewarmSession({ providerId = '', targetId = 'local', sessionKey = '', cwd = '' } = {}) {
    if (this.disposed) return { ok: true, skipped: true }
    let pid = String(providerId || '').trim()
    let tid = String(targetId || 'local').trim() || 'local'
    let nativeSessionId = ''
    if (sessionKey && typeof sessionKey === 'string') {
      try {
        const parsed = parseSessionKey(sessionKey)
        pid = parsed.providerId || pid
        tid = parsed.targetId || tid
        nativeSessionId = parsed.nativeSessionId || ''
      } catch {
        return { ok: true, skipped: true }
      }
    }
    if (!pid || !this.providers.has(pid)) return { ok: true, skipped: true }
    const cachedStatus = this.statusCache.get(`${pid}:${tid}`)
    if (cachedStatus?.state === 'unavailable' || cachedStatus?.state === 'auth_required') {
      return { ok: true, skipped: true }
    }
    const { provider } = this._getProvider(pid)
    if (typeof provider.prewarm !== 'function') return { ok: true, skipped: true }

    const dedupeKey = `${pid}:${tid}:${nativeSessionId}`
    if (this._prewarmPromises.has(dedupeKey)) {
      return { ok: true, started: false, warming: true }
    }
    const effectiveCwd = cwd || (sessionKey ? this._findCachedSessionCwd(sessionKey) : '') || ''
    const task = (async () => {
      try {
        // Hydrate liveSessions from fast SSD cache in background if evicted from RAM
        if (sessionKey && !this.liveSessions.has(sessionKey)) {
          const diskEntry = await this._readSessionDiskCache(sessionKey)
          if (diskEntry?.detail && !this.liveSessions.has(sessionKey) && !this.disposed) {
            this._setLiveSession(sessionKey, {
              ...diskEntry.detail,
              sessionKey,
              providerId: pid,
              targetId: tid,
              _loadedAt: diskEntry.savedAt || Date.now(),
              _loadedSummaryUpdatedAt: diskEntry.summaryUpdatedAt || diskEntry.detail.updatedAt || '',
            })
          }
        }
        await provider.prewarm({ targetId: tid, nativeSessionId, cwd: effectiveCwd })
      } catch {
        // Pre-warm is strictly best-effort and must never surface errors or leak rejections
      } finally {
        if (this._prewarmPromises.get(dedupeKey) === task) {
          this._prewarmPromises.delete(dedupeKey)
        }
      }
    })()
    this._prewarmPromises.set(dedupeKey, task)
    return { ok: true, started: true, warming: true }
  }

  async sendPrompt(
    sessionKey,
    {
      text = '',
      displayText = undefined,
      attachments = [],
      references = [],
      quotes = [],
      model,
      effort,
      mode,
      sandbox,
      workspaceOrigin = null,
      workspaceContext = null,
    } = {},
  ) {
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider } = this._getProvider(providerId)

    this._sendingSessions.add(sessionKey)
    let pendingAttRecord = null
    let pendingQuoteRecord = null
    let res
    try {
      await this.store.load()
      if (!this.liveSessions.has(sessionKey)) {
        await this.loadSession(sessionKey, { fast: true }).catch(() => {})
      }

      const cleanQuotes = normalizeQuoteList(quotes)
      const cleanRefs = Array.isArray(references) ? references : []
      const refPrefix = cleanRefs
        .map((r) => `@${typeof r === 'string' ? r : r?.path || r?.name || ''}`)
        .filter((s) => s.length > 1)
        .join(' ')
      // Preserve clean user-visible text when preambles, quotes, references, or context envelopes are injected
      const strippedVisible = stripInjectedPromptEnvelopes(text)
      const visibleText =
        typeof displayText === 'string'
          ? displayText
          : refPrefix
            ? strippedVisible
              ? `${refPrefix}\n\n${strippedVisible}`
              : refPrefix
            : strippedVisible
      const formattedWithQuotes = cleanQuotes.length > 0 ? formatPromptWithQuotes(text, cleanQuotes) : text
      let effectiveText = formattedWithQuotes
      const meta = this.store.getSessionMeta(sessionKey) || {}

      // If this session was branched via context-prefix fallback and hasn't sent its first turn yet,
      // transparently prepend the inherited conversation prefix so the composer stays clean.
      if (meta.pendingBranchContext && !meta.branchContextInjected && String(effectiveText || '').trim()) {
        effectiveText = `${meta.pendingBranchContext}\n\n${effectiveText}`
        await this.store.patchSessionMeta(sessionKey, {
          branchContextInjected: true,
          pendingBranchContext: '',
        })
      }

      // If this session belongs to a Persistent Bot and has not received its first-turn
      // SOUL.md + fenced MEMORY.md preamble yet, prepend it transparently.
      if (meta.botId && !meta.preambleInjected && String(effectiveText || '').trim()) {
        const bot = this.store.getBot(meta.botId)
        if (bot) {
          try {
            const bundle = await readBotHomeBundle(this.botsRoot, bot)
            const openItems = this.store.listItems({ ownerBotId: bot.id, includeClosed: false })
            const preamble = buildBotPreamble({
              bot: { ...bot, homeDir: bundle.homeDir },
              soul: bundle.soul,
              memory: bundle.memory,
              openItems,
              cliPath: UAW_CLI_PATH,
            })
            effectiveText = `${BOT_CONTEXT_START}\n${preamble}\n${BOT_CONTEXT_END}\n\n${effectiveText}`
            await this.store.patchSessionMeta(sessionKey, { preambleInjected: true })
          } catch {
            // Non-fatal: still send user's prompt directly
          }
        }
      }

      const normOrigin = normalizeWorkspaceOrigin(workspaceOrigin)
      if (normOrigin) {
        const existingMeta = this.store.getSessionMeta(sessionKey)
        if (!existingMeta?.workspaceOrigin || normOrigin.entityId !== existingMeta.workspaceOrigin.entityId) {
          await this.store.patchSessionMeta(sessionKey, { workspaceOrigin: normOrigin })
          const live = this.liveSessions.get(sessionKey)
          if (live) live.workspaceOrigin = normOrigin
          this._patchCachedSession(sessionKey, (row) => ({ ...row, workspaceOrigin: normOrigin }))
          this.emitEvent('session.updated', { sessionKey, patch: { workspaceOrigin: normOrigin } })
        }
      }

      if (providerId !== 'dsh' && (workspaceContext || normOrigin)) {
        const providerMeta = this.providers.get(providerId)?.meta
        const liveSession = this.liveSessions.get(sessionKey)
        effectiveText = await this._buildExternalWorkspacePrompt({
          sessionKey,
          nativeSessionId,
          text: effectiveText,
          workspaceOrigin: normOrigin || this.store.getSessionMeta(sessionKey)?.workspaceOrigin || null,
          workspaceContext,
          providerId,
          targetId,
          sessionCwd: liveSession?.cwd || this.store.getSessionMeta(sessionKey)?.cwd || '',
          noLocalFiles: Boolean(providerMeta?.capabilities?.webCompanion || providerId === 'chatgpt-web'),
        })
      }
      let sendModel = typeof model === 'string' && model.trim() ? model.trim() : undefined
      let sendEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : undefined
      if (providerId !== 'chatgpt-web') {
        const explicitModel = Boolean(sendModel)
        const explicitEffort = Boolean(sendEffort)
        if (!sendModel && meta.model) sendModel = String(meta.model).trim() || undefined
        if (!sendEffort) {
          const rememberedForModel =
            sendModel && meta.modelEfforts && typeof meta.modelEfforts === 'object'
              ? String(meta.modelEfforts[sendModel] || '').trim()
              : ''
          if (rememberedForModel) sendEffort = rememberedForModel
          else if (!explicitModel && meta.effort) sendEffort = String(meta.effort).trim() || undefined
        }
        if (explicitModel || explicitEffort) {
          const nextModel = sendModel || String(meta.model || '').trim()
          const nextEffort = sendEffort || String(meta.effort || '').trim()
          const nextModelEfforts = {
            ...(meta.modelEfforts && typeof meta.modelEfforts === 'object' ? meta.modelEfforts : {}),
          }
          if (nextModel && nextEffort) nextModelEfforts[nextModel] = nextEffort
          if (nextModel !== (meta.model || '') || nextEffort !== (meta.effort || '')) {
            await this.store.patchSessionMeta(sessionKey, {
              ...(nextModel ? { model: nextModel } : {}),
              ...(nextEffort ? { effort: nextEffort } : {}),
              ...(Object.keys(nextModelEfforts).length > 0 ? { modelEfforts: nextModelEfforts } : {}),
            })
          }
        }
      }
      let sendMode = mode
      let sendSandbox = sandbox
      let sendPermissionProfile = undefined
      if (isUnifiedPermissionProvider(providerId)) {
        const defaultProfile = normalizeUnifiedPermissionProfile(
          this.store.data?.preferences?.defaultPermissionProfile || 'default',
          'default',
        )
        const sessionProfile = meta.permissionProfile || defaultProfile
        const { changed, profile } = resolveUnifiedPermissionPatch({ mode, sandbox }, sessionProfile)
        const effectiveProfile = changed ? profile : sessionProfile
        const native = toNativePermission(providerId, effectiveProfile)
        sendPermissionProfile = effectiveProfile
        sendMode = native.mode
        sendSandbox = native.sandbox ?? sandbox
      }
      const liveBeforeSend = this.liveSessions.get(sessionKey)
      const expectedTurnIndex = Array.isArray(liveBeforeSend?.turns) ? liveBeforeSend.turns.length : 0
      const expectedUserMsgIndex = this._countUserMessages(liveBeforeSend?.turns)
      const persistedAtts = this._normalizeAttachmentsForStore(attachments)
      pendingAttRecord =
        persistedAtts.length > 0
          ? {
              id: randomUUID(),
              turnId: null,
              turnIndex: expectedTurnIndex,
              userMsgIndex: expectedUserMsgIndex,
              text: String(visibleText || '').trim(),
              attachments: persistedAtts,
              createdAt: new Date().toISOString(),
            }
          : null
      if (pendingAttRecord) {
        const list = this._pendingSentAttachments.get(sessionKey) || []
        list.push(pendingAttRecord)
        this._pendingSentAttachments.set(sessionKey, list)
      }

      pendingQuoteRecord =
        cleanQuotes.length > 0
          ? {
              id: randomUUID(),
              turnId: null,
              turnIndex: expectedTurnIndex,
              userMsgIndex: expectedUserMsgIndex,
              text: String(visibleText || '').trim(),
              formattedText: stripInjectedPromptEnvelopes(formattedWithQuotes || '').trim(),
              quotes: cleanQuotes,
              createdAt: new Date().toISOString(),
            }
          : null
      if (pendingQuoteRecord) {
        const list = this._pendingSentQuotes.get(sessionKey) || []
        list.push(pendingQuoteRecord)
        this._pendingSentQuotes.set(sessionKey, list)
      }

      res = await provider.sendPrompt(
        nativeSessionId,
        { text: effectiveText, displayText: visibleText, attachments, references, quotes: cleanQuotes },
        { targetId, model: sendModel, effort: sendEffort, mode: sendMode, sandbox: sendSandbox, permissionProfile: sendPermissionProfile },
      )
      if (pendingAttRecord) {
        if (res?.turnId) pendingAttRecord.turnId = String(res.turnId)
        await this._recordTurnAttachments(sessionKey, pendingAttRecord).catch(() => {})
      }
      if (pendingQuoteRecord) {
        if (res?.turnId) pendingQuoteRecord.turnId = String(res.turnId)
        await this._recordTurnQuotes(sessionKey, pendingQuoteRecord).catch(() => {})
      }
    } finally {
      this._sendingSessions.delete(sessionKey)
      if (pendingAttRecord) {
        const list = this._pendingSentAttachments.get(sessionKey)
        if (Array.isArray(list)) {
          const filtered = list.filter((x) => x.id !== pendingAttRecord.id)
          if (filtered.length > 0) this._pendingSentAttachments.set(sessionKey, filtered)
          else this._pendingSentAttachments.delete(sessionKey)
        }
      }
      if (pendingQuoteRecord) {
        const list = this._pendingSentQuotes.get(sessionKey)
        if (Array.isArray(list)) {
          const filtered = list.filter((x) => x.id !== pendingQuoteRecord.id)
          if (filtered.length > 0) this._pendingSentQuotes.set(sessionKey, filtered)
          else this._pendingSentQuotes.delete(sessionKey)
        }
      }
    }
    return { sessionKey, ...res }
  }

  async interruptSession(sessionKey) {
    this._cancelQueueDrain(sessionKey)
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider } = this._getProvider(providerId)
    if (typeof provider.interrupt !== 'function') {
      throw new Error(`Provider "${providerId}" 不支持中断任务`)
    }
    await provider.interrupt(nativeSessionId, { targetId })
    return { ok: true, sessionKey }
  }

  async steerSession(sessionKey, { text = '', attachments = [], references = [], quotes = [] } = {}) {
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    if (!meta.capabilities.steerWhileRunning || typeof provider.steer !== 'function') {
      throw new Error(`Provider "${providerId}" 不支持运行中引导 (steer)`)
    }
    const cleanQuotes = normalizeQuoteList(quotes)
    const effectiveText = cleanQuotes.length > 0 ? formatPromptWithQuotes(text, cleanQuotes) : text
    const liveBeforeSteer = this.liveSessions.get(sessionKey)
    const expectedTurnIndex = Math.max(
      0,
      Array.isArray(liveBeforeSteer?.turns) && liveBeforeSteer.turns.length > 0 ? liveBeforeSteer.turns.length - 1 : 0,
    )
    const expectedUserMsgIndex = this._countUserMessages(liveBeforeSteer?.turns)
    const persistedAtts = this._normalizeAttachmentsForStore(attachments)
    const pendingAttRecord =
      persistedAtts.length > 0
        ? {
            id: randomUUID(),
            turnId: null,
            turnIndex: expectedTurnIndex,
            userMsgIndex: expectedUserMsgIndex,
            text: stripInjectedPromptEnvelopes(String(text || '')).trim(),
            attachments: persistedAtts,
            createdAt: new Date().toISOString(),
          }
        : null
    if (pendingAttRecord) {
      const list = this._pendingSentAttachments.get(sessionKey) || []
      list.push(pendingAttRecord)
      this._pendingSentAttachments.set(sessionKey, list)
    }
    const pendingQuoteRecord =
      cleanQuotes.length > 0
        ? {
            id: randomUUID(),
            turnId: null,
            turnIndex: expectedTurnIndex,
            userMsgIndex: expectedUserMsgIndex,
            text: stripInjectedPromptEnvelopes(String(text || '')).trim(),
            formattedText: stripInjectedPromptEnvelopes(String(effectiveText || '')).trim(),
            quotes: cleanQuotes,
            createdAt: new Date().toISOString(),
          }
        : null
    if (pendingQuoteRecord) {
      const list = this._pendingSentQuotes.get(sessionKey) || []
      list.push(pendingQuoteRecord)
      this._pendingSentQuotes.set(sessionKey, list)
    }
    try {
      await provider.steer(nativeSessionId, { text: effectiveText, attachments, references, quotes: cleanQuotes }, { targetId })
      if (pendingAttRecord) {
        await this._recordTurnAttachments(sessionKey, pendingAttRecord).catch(() => {})
      }
      if (pendingQuoteRecord) {
        await this._recordTurnQuotes(sessionKey, pendingQuoteRecord).catch(() => {})
      }
    } finally {
      if (pendingAttRecord) {
        const list = this._pendingSentAttachments.get(sessionKey)
        if (Array.isArray(list)) {
          const filtered = list.filter((x) => x.id !== pendingAttRecord.id)
          if (filtered.length > 0) this._pendingSentAttachments.set(sessionKey, filtered)
          else this._pendingSentAttachments.delete(sessionKey)
        }
      }
      if (pendingQuoteRecord) {
        const list = this._pendingSentQuotes.get(sessionKey)
        if (Array.isArray(list)) {
          const filtered = list.filter((x) => x.id !== pendingQuoteRecord.id)
          if (filtered.length > 0) this._pendingSentQuotes.set(sessionKey, filtered)
          else this._pendingSentQuotes.delete(sessionKey)
        }
      }
    }
    return { ok: true, sessionKey }
  }

  async renameSession(sessionKey, title) {
    const clean = String(title || '').trim()
    if (!clean) throw new Error('会话名称不能为空')
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    let mode = 'overlay'
    if (meta.capabilities.sessionRename === 'native' && typeof provider.renameSession === 'function') {
      await provider.renameSession(nativeSessionId, clean, { targetId })
      mode = 'native'
      await this.store.patchSessionMeta(sessionKey, { alias: '' })
    } else {
      await this.store.patchSessionMeta(sessionKey, { alias: clean })
    }
    const live = this.liveSessions.get(sessionKey)
    if (live) live.title = clean
    this._patchCachedSession(sessionKey, (row) => ({ ...row, title: clean }))
    this.emitEvent('session.updated', { sessionKey, patch: { title: clean, renameMode: mode } })
    return { sessionKey, title: clean, mode }
  }

  async archiveSession(sessionKey, archived = true) {
    const flag = Boolean(archived)
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    let mode = 'overlay'
    if (meta.capabilities.sessionArchive === 'native' && typeof provider.archiveSession === 'function') {
      await provider.archiveSession(nativeSessionId, flag, { targetId })
      mode = 'native'
      await this.store.patchSessionMeta(sessionKey, { archived: false })
    } else {
      await this.store.patchSessionMeta(sessionKey, { archived: flag })
    }
    const live = this.liveSessions.get(sessionKey)
    if (live && mode === 'native') live.archivedNative = flag
    if (mode === 'native') {
      this._patchCachedSession(sessionKey, (row) => ({ ...row, archivedNative: flag }))
    }
    this.emitEvent('session.updated', { sessionKey, patch: { archived: flag, archiveMode: mode } })
    return { sessionKey, archived: flag, mode }
  }

  async pinSession(sessionKey, pinned = true) {
    const flag = Boolean(pinned)
    await this.store.patchSessionMeta(sessionKey, { pinned: flag })
    this.emitEvent('session.updated', { sessionKey, patch: { pinned: flag } })
    return { sessionKey, pinned: flag }
  }

  /**
   * Unified session metadata update (`pinned`, `title`, `archived`).
   * Persists changes to the overlay store (and native runtime when supported)
   * and broadcasts a single `session.updated` SSE event with `{ sessionKey, patch }`.
   */
  async updateSessionMeta({ sessionKey, pinned, title, archived, workspaceOrigin, tags } = {}) {
    if (!sessionKey || typeof sessionKey !== 'string') {
      throw new Error('缺少 sessionKey')
    }
    await this.store.load()
    const patch = {}

    if (typeof pinned === 'boolean') {
      await this.store.patchSessionMeta(sessionKey, { pinned })
      patch.pinned = pinned
    }

    if (workspaceOrigin !== undefined) {
      const normOrigin = normalizeWorkspaceOrigin(workspaceOrigin)
      await this.store.patchSessionMeta(sessionKey, { workspaceOrigin: normOrigin })
      const live = this.liveSessions.get(sessionKey)
      if (live) live.workspaceOrigin = normOrigin
      this._patchCachedSession(sessionKey, (row) => ({ ...row, workspaceOrigin: normOrigin }))
      patch.workspaceOrigin = normOrigin
    }

    if (Array.isArray(tags)) {
      const cleanTags = tags.map((t) => String(t).trim()).filter(Boolean)
      await this.store.patchSessionMeta(sessionKey, { tags: cleanTags })
      const live = this.liveSessions.get(sessionKey)
      if (live) live.tags = cleanTags
      this._patchCachedSession(sessionKey, (row) => ({ ...row, tags: cleanTags }))
      patch.tags = cleanTags
    }

    if (typeof title === 'string' && title.trim()) {
      const clean = title.trim()
      const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
      const entry = this.providers.get(providerId)
      let mode = 'overlay'
      if (
        entry &&
        entry.meta.capabilities.sessionRename === 'native' &&
        typeof entry.provider.renameSession === 'function'
      ) {
        await entry.provider.renameSession(nativeSessionId, clean, { targetId })
        mode = 'native'
        await this.store.patchSessionMeta(sessionKey, { alias: '' })
      } else {
        await this.store.patchSessionMeta(sessionKey, { alias: clean })
      }
      const live = this.liveSessions.get(sessionKey)
      if (live) live.title = clean
      this._patchCachedSession(sessionKey, (row) => ({ ...row, title: clean }))
      patch.title = clean
      patch.renameMode = mode
    }

    if (typeof archived === 'boolean') {
      const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
      const entry = this.providers.get(providerId)
      let mode = 'overlay'
      if (
        entry &&
        entry.meta.capabilities.sessionArchive === 'native' &&
        typeof entry.provider.archiveSession === 'function'
      ) {
        await entry.provider.archiveSession(nativeSessionId, archived, { targetId })
        mode = 'native'
        await this.store.patchSessionMeta(sessionKey, { archived: false })
      } else {
        await this.store.patchSessionMeta(sessionKey, { archived })
      }
      const live = this.liveSessions.get(sessionKey)
      if (live && mode === 'native') live.archivedNative = archived
      if (mode === 'native') {
        this._patchCachedSession(sessionKey, (row) => ({ ...row, archivedNative: archived }))
      }
      patch.archived = archived
      patch.archiveMode = mode
    }

    if (Object.keys(patch).length > 0) {
      this.emitEvent('session.updated', { sessionKey, patch })
    }
    return { sessionKey, ...patch }
  }

  async respondApproval(requestId, decision) {
    const req = this.pendingRequests.get(requestId)
    if (!req) throw new Error(`审批请求已失效或已处理: ${requestId}`)
    const { provider } = this._getProvider(req.providerId)
    if (typeof provider.respondApproval !== 'function') {
      throw new Error(`Provider "${req.providerId}" 不支持审批响应`)
    }
    await provider.respondApproval(requestId, decision)
    return { ok: true, requestId }
  }

  async respondUserInput(requestId, answers) {
    const req = this.pendingRequests.get(requestId)
    if (!req) throw new Error(`交互问答请求已失效或已处理: ${requestId}`)
    const { provider } = this._getProvider(req.providerId)
    if (typeof provider.respondUserInput !== 'function') {
      throw new Error(`Provider "${req.providerId}" 不支持问答响应`)
    }
    await provider.respondUserInput(requestId, answers)
    return { ok: true, requestId }
  }

  /**
   * Cross-Agent Session Handoff / Migration.
   *
   * Strictly distinct from switching active agent:
   * - Never mutates or deletes the source session in its native runtime.
   * - Extracts structured context from source turns + modified files + workspace git state.
   * - Creates a brand-new session on the target runtime & records bidirectional lineage.
   */
}

Object.assign(
  AgentHub.prototype,
  hubWorkspaceBridgeMethods,
  hubAssetMethods,
  hubQueueMethods,
  hubHistoryMethods,
  hubBotsAutomationsMethods,
  hubWorkspacesToolsMethods,
  hubCompanionConsultMethods,
)

export {
  BOT_CONTEXT_END,
  BOT_CONTEXT_START,
  BRANCH_CONTEXT_END,
  BRANCH_CONTEXT_START,
  buildBranchContextPrompt,
  buildHandoffPrompt,
  buildSideQuestionPrompt,
  parseConsultResponse,
  sanitizeTurnsForOverlay,
  stripBotContextEnvelope,
  stripBranchContextEnvelope,
  stripInjectedPromptEnvelopes,
  stripWorkspaceContextEnvelope,
}
