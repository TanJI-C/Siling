/**
 * AgentHub — Core Unified Agent Service (`ctx.agentHub`).
 *
 * Product-agnostic orchestration layer:
 * - Manages registered RuntimeProvider plugins via Cordis lifecycle.
 * - Normalizes and broadcasts real-time events to SSE subscribers with seq replay.
 * - Tracks parallel active runs, pending approvals/user-inputs, and live session deltas.
 * - Merges native runtime sessions with UAW overlay metadata (pins, aliases, archive, lineage).
 * - Implements transparent cross-agent Session Handoff (strictly distinct from switching agent).
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  makeSessionKey,
  normalizeSessionSummary,
  normalizeTurn,
  parseSessionKey,
  validateProvider,
} from './contract.mjs'
import { normalizeWorkspacePath, UawStore } from './store.mjs'
import {
  getGitCommitDetail,
  getGitFileDiff,
  inspectGitWorkspace,
  listWorkspaceDirs,
  probeRemoteTarget,
  readFilePreview,
  saveUploadedAttachment,
  searchWorkspaceFiles,
} from './workspace-fs.mjs'

const MAX_EVENT_HISTORY = 600
const MAX_DIAGNOSTIC_LOG = 200
const DEFAULT_BOOTSTRAP_WAIT_MS = 150
const DEFAULT_CACHE_STALE_MS = 15_000

function isCwdWithinWorkspace(cwd, workspacePath) {
  if (!cwd || !workspacePath) return false
  const normCwd = normalizeWorkspacePath(cwd)
  const normWs = normalizeWorkspacePath(workspacePath)
  if (!normCwd || !normWs) return false
  if (normCwd === normWs) return true
  if (normWs === '/') return normCwd.startsWith('/')
  return normCwd.startsWith(`${normWs}/`)
}

export class AgentHub {
  constructor(options = {}) {
    this.defaultCwd = options.defaultCwd || process.cwd()
    this.dataDir = options.dataDir || join(process.env.DSH_HOME || process.cwd(), 'uaw')
    this.uploadDir = join(this.dataDir, 'uploads')
    this.store = new UawStore(this.dataDir)

    /** @type {Map<string, { meta: object, provider: object }>} */
    this.providers = new Map()
    /** @type {Map<string, object>} Cached live session detail by sessionKey */
    this.liveSessions = new Map()
    /** @type {Map<string, object>} Active run state by sessionKey */
    this.activeRuns = new Map()
    /** @type {Map<string, object>} Pending interactive requests (approvals / user_input) by requestId */
    this.pendingRequests = new Map()
    /** @type {Map<string, object>} Cached runtime status by `${providerId}:${targetId}` */
    this.statusCache = new Map()
    /** @type {Map<string, object>} Cached quota by `${providerId}:${targetId}` */
    this.quotaCache = new Map()
    /** @type {Map<string, { rows: object[], warning: object|null, updatedAt: number }>} Cached normalized native sessions by `${providerId}:${targetId}` */
    this.providerSessionsCache = new Map()
    /** @type {Map<string, { promise: Promise<void>, forced: boolean }>} In-flight background warm tasks by `${providerId}:${targetId}` */
    this._providerWarmPromises = new Map()
    /** @type {Map<string, Promise<void>>} In-flight warmup promise by targetId */
    this._targetWarmPromises = new Map()
    /** @type {Map<string, number>} Last warmup completion timestamp by targetId */
    this._lastWarmAt = new Map()
    /** @type {Set<any>} */
    this._timers = new Set()

    this.bootstrapWaitMs =
      typeof options.bootstrapWaitMs === 'number' ? Math.max(0, options.bootstrapWaitMs) : DEFAULT_BOOTSTRAP_WAIT_MS
    this.cacheStaleMs =
      typeof options.cacheStaleMs === 'number' ? Math.max(0, options.cacheStaleMs) : DEFAULT_CACHE_STALE_MS
    this.autoWarmup = Boolean(options.autoWarmup)
    this._pendingDisposals = new Set()

    this.seq = 0
    this.eventHistory = []
    this.subscribers = new Set()
    this.diagnosticLog = []
    this.disposed = false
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
    if (!this.store.data.preferences.defaultCwd && this.defaultCwd) {
      await this.store.updatePreferences({ defaultCwd: this.defaultCwd })
    }
    if (this.defaultCwd) {
      await this.store.addRecentCwd(this.defaultCwd)
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const timer of this._timers) clearTimeout(timer)
    this._timers.clear()
    this._providerWarmPromises.clear()
    this._targetWarmPromises.clear()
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
      for (const [reqId, req] of this.pendingRequests.entries()) {
        if (req.providerId === meta.id) this.pendingRequests.delete(reqId)
      }
      for (const [key] of this.activeRuns.entries()) {
        if (key.startsWith(`${meta.id}:`)) this.activeRuns.delete(key)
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
      getTarget: (targetId = 'local') => this.store.getTarget(targetId),
      emitSessionEvent: (targetId, nativeSessionId, event) => {
        const sessionKey = makeSessionKey(providerId, targetId || 'local', nativeSessionId)
        this._handleProviderSessionEvent(providerId, targetId || 'local', sessionKey, event)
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
        const run = this.activeRuns.get(sessionKey) || { sessionKey, providerId, targetId: record.targetId }
        this.activeRuns.set(sessionKey, {
          ...run,
          status: record.kind === 'user_input' ? 'waiting_input' : 'waiting_approval',
          updatedAt: record.createdAt,
        })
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
        }
        this.emitEvent('interaction.resolved', {
          requestId,
          sessionKey: existing.sessionKey,
          providerId,
          resolution,
        })
      },
      logDiagnostic: (level, message, details = null) => {
        this.recordDiagnostic(providerId, level, message, details)
      },
    }
  }

  recordDiagnostic(source, level, message, details = null) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      source,
      level,
      message: String(message || ''),
      details,
    }
    this.diagnosticLog.push(entry)
    if (this.diagnosticLog.length > MAX_DIAGNOSTIC_LOG) {
      this.diagnosticLog.shift()
    }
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

  emitEvent(type, payload) {
    const ev = {
      seq: ++this.seq,
      type,
      timestamp: new Date().toISOString(),
      payload,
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
    const live = this.liveSessions.get(sessionKey)
    const now = new Date().toISOString()

    if (event.type === 'turn.started') {
      this.activeRuns.set(sessionKey, {
        sessionKey,
        providerId,
        targetId,
        turnId: event.turnId,
        status: 'running',
        startedAt: now,
        updatedAt: now,
      })
      if (live) {
        live.status = 'running'
        const existingTurn = live.turns.find((t) => t.id === event.turnId)
        if (!existingTurn) {
          live.turns.push(
            normalizeTurn({
              id: event.turnId,
              status: 'running',
              startedAt: now,
              items: event.initialItems || [],
            }),
          )
        }
      }
    } else if (event.type === 'item.upsert') {
      if (live) {
        const turn = this._ensureTurn(live, event.turnId, now)
        const idx = turn.items.findIndex((it) => it.id === event.item.id)
        if (idx >= 0) {
          turn.items[idx] = { ...turn.items[idx], ...event.item }
        } else {
          turn.items.push(event.item)
        }
      }
    } else if (event.type === 'item.delta') {
      if (live) {
        const turn = this._ensureTurn(live, event.turnId, now)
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
      // Clean up any stale pending requests belonging to this session
      for (const [reqId, req] of this.pendingRequests.entries()) {
        if (req.sessionKey === sessionKey) this.pendingRequests.delete(reqId)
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
        for (const it of turn.items) {
          if (it.streaming) it.streaming = false
        }
      }
    } else if (event.type === 'session.usage') {
      if (live) live.usage = { ...(live.usage || {}), ...(event.usage || {}) }
    } else if (event.type === 'session.config') {
      if (live) live.config = event.config
    } else if (event.type === 'session.commands') {
      if (live) live.commands = event.commands
    } else if (event.type === 'session.meta') {
      if (live) {
        if (event.title) live.title = event.title
        if (event.diff !== undefined) live.turnDiff = event.diff
        if (event.plan !== undefined) live.plan = event.plan
      }
    } else if (event.type === 'session.status') {
      if (event.status === 'idle' || event.status === 'error') {
        this.activeRuns.delete(sessionKey)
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

    return {
      ...summary,
      title: meta.alias || summary.title || '新会话',
      nativeTitle: summary.title || '',
      alias: meta.alias || '',
      pinned: Boolean(meta.pinned),
      archived: summary.archivedNative || Boolean(meta.archived),
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      handoffFrom: meta.handoffFrom || null,
      handoffTo: Array.isArray(meta.handoffTo) ? meta.handoffTo : [],
      status,
      pendingCount: pendingForSession.length,
    }
  }

  /**
   * Non-blocking background warmup for a single provider (status, quota, and sessions).
   * Streams `provider.status`, `provider.quota`, and `sessions.synced` SSE events as fresh data arrives.
   */
  _warmProvider(providerId, targetId = 'local', { force = false, emitSessionsSynced = true } = {}) {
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

      // 1. Runtime status
      let status = !force ? this.statusCache.get(cacheKey) : null
      if (!status) {
        try {
          status = await provider.getRuntimeStatus(targetId)
          if (this.disposed || this.providers.get(providerId)?.provider !== provider) return
          const stamped = { ...status, updatedAt: new Date().toISOString() }
          this.statusCache.set(cacheKey, stamped)
          this.emitEvent('provider.status', { providerId, targetId, status: stamped })
        } catch (err) {
          if (this.disposed || this.providers.get(providerId)?.provider !== provider) return
          status = {
            state: 'unavailable',
            available: false,
            authenticated: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString(),
          }
          this.statusCache.set(cacheKey, status)
          this.emitEvent('provider.status', { providerId, targetId, status })
        }
      }

      // 2. Quota + Native Sessions in parallel (never serialize them!)
      const parallelTasks = []

      if (
        (force || !this.quotaCache.has(cacheKey)) &&
        meta.capabilities.quotaTracking &&
        typeof provider.refreshQuota === 'function' &&
        status?.available
      ) {
        parallelTasks.push(
          Promise.resolve()
            .then(() => {
              if (this.disposed || this.providers.get(providerId)?.provider !== provider) return null
              return provider.refreshQuota(targetId)
            })
            .then((quota) => {
              if (!quota || this.disposed || this.providers.get(providerId)?.provider !== provider) return
              const stamped = { ...quota, updatedAt: new Date().toISOString() }
              this.quotaCache.set(cacheKey, stamped)
              this.emitEvent('provider.quota', { providerId, targetId, quota: stamped })
            })
            .catch(() => {}),
        )
      }

      if (force || !this.providerSessionsCache.has(cacheKey)) {
        parallelTasks.push(
          Promise.resolve()
            .then(() => {
              if (this.disposed || this.providers.get(providerId)?.provider !== provider) return null
              return provider.listSessions({ targetId, includeArchived: true })
            })
            .then((rows) => {
              if (rows === null || this.disposed || this.providers.get(providerId)?.provider !== provider) return
              const normalized = (Array.isArray(rows) ? rows : [])
                .map((r) => normalizeSessionSummary(meta.id, r.targetId || targetId, r))
                .filter(Boolean)
              this.providerSessionsCache.set(cacheKey, {
                rows: normalized,
                warning: null,
                updatedAt: Date.now(),
              })
              if (emitSessionsSynced) {
                const merged = this._buildMergedSessions({ targetId, includeArchived: true })
                this.emitEvent('sessions.synced', {
                  targetId,
                  providerId,
                  sessions: merged.sessions,
                  warnings: merged.warnings,
                })
              }
            })
            .catch((err) => {
              if (this.disposed || this.providers.get(providerId)?.provider !== provider) return
              const prev = this.providerSessionsCache.get(cacheKey)
              this.providerSessionsCache.set(cacheKey, {
                rows: prev?.rows || [],
                warning: { providerId: meta.id, targetId, error: err?.message || String(err) },
                updatedAt: Date.now(),
              })
              if (emitSessionsSynced) {
                const merged = this._buildMergedSessions({ targetId, includeArchived: true })
                this.emitEvent('sessions.synced', {
                  targetId,
                  providerId,
                  sessions: merged.sessions,
                  warnings: merged.warnings,
                })
              }
            }),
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
  warmup(targetId = 'local', { force = false } = {}) {
    if (this.disposed) return Promise.resolve()
    const tasks = [...this.providers.keys()].map((providerId) =>
      this._warmProvider(providerId, targetId, { force, emitSessionsSynced: true }),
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

  _mergeAndSortSessions(rawLists, warnings = [], { providerId = null, query = '', includeArchived = false } = {}) {
    const byKey = new Map()
    for (const list of rawLists) {
      for (const item of list) {
        byKey.set(item.sessionKey, this._mergeOverlay(item))
      }
    }

    // Also include active in-memory sessions not yet indexed by native list
    for (const [key, live] of this.liveSessions.entries()) {
      if (providerId && live.providerId !== providerId) continue
      if (!byKey.has(key)) {
        const sum = normalizeSessionSummary(live.providerId, live.targetId, live)
        if (sum) byKey.set(key, this._mergeOverlay(sum))
      }
    }

    let sessions = [...byKey.values()]
    if (!includeArchived) {
      sessions = sessions.filter((s) => !s.archived)
    }
    const q = String(query || '').trim().toLowerCase()
    if (q) {
      sessions = sessions.filter((s) => {
        const hay = [s.title, s.preview, s.cwd, s.providerId, s.gitInfo?.branch, ...(s.tags || [])]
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

  _buildMergedSessions({ providerId = null, targetId = 'local', query = '', includeArchived = false } = {}) {
    const entries = providerId ? [this._getProvider(providerId)] : [...this.providers.values()]
    const rawLists = []
    const warnings = []
    for (const { meta } of entries) {
      const cached = this.providerSessionsCache.get(`${meta.id}:${targetId}`)
      if (cached) {
        if (Array.isArray(cached.rows) && cached.rows.length) rawLists.push(cached.rows)
        if (cached.warning) warnings.push(cached.warning)
      }
    }
    return this._mergeAndSortSessions(rawLists, warnings, { providerId, query, includeArchived })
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
    const isStale = !lastWarm || Date.now() - lastWarm > this.cacheStaleMs

    if (!hasAnyCachedState) {
      const warmPromise = this.warmup(targetId, { force: Boolean(refresh) })
      if (this.bootstrapWaitMs > 0) {
        await Promise.race([warmPromise, this._sleep(this.bootstrapWaitMs)])
      }
    } else if (refresh || isStale) {
      void this.warmup(targetId, { force: Boolean(refresh) })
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

    const sessionsResult = this._buildMergedSessions({ targetId, includeArchived: true })
    const warming =
      this._targetWarmPromises.has(targetId) ||
      providerList.some((meta) => this._providerWarmPromises.has(`${meta.id}:${targetId}`))

    const hiddenWorkspaces = this.store.listHiddenWorkspaces()
    const visibleRecentCwds = this._getVisibleRecentCwds(hiddenWorkspaces)

    return {
      seq: this.seq,
      homeDir: homedir(),
      defaultCwd: this.store.data.preferences.defaultCwd || this.defaultCwd,
      recentCwds: visibleRecentCwds,
      customWorkspaces: this.store.listCustomWorkspaces(),
      hiddenWorkspaces,
      preferences: this.store.data.preferences,
      targets,
      providers: runtimeSnapshots,
      sessions: sessionsResult.sessions,
      sessionWarnings: sessionsResult.warnings,
      activeRuns: [...this.activeRuns.values()],
      pendingRequests: [...this.pendingRequests.values()],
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
    this.emitEvent('provider.status', { providerId, targetId, status })
    return status
  }

  async refreshQuota(providerId, targetId = 'local') {
    const { provider, meta } = this._getProvider(providerId)
    if (!meta.capabilities.quotaTracking || typeof provider.refreshQuota !== 'function') {
      return null
    }
    const quota = await provider.refreshQuota(targetId)
    const cacheKey = `${providerId}:${targetId}`
    if (quota) {
      this.quotaCache.set(cacheKey, { ...quota, updatedAt: new Date().toISOString() })
      this.emitEvent('provider.quota', { providerId, targetId, quota })
    }
    return quota
  }

  async getConfig(providerId, targetId = 'local', sessionKey = null) {
    const { provider } = this._getProvider(providerId)
    const nativeId = sessionKey ? parseSessionKey(sessionKey).nativeSessionId : null
    return provider.getConfig(targetId, nativeId)
  }

  async updateConfig(providerId, patch, targetId = 'local', sessionKey = null) {
    const { provider } = this._getProvider(providerId)
    if (typeof provider.updateConfig !== 'function') {
      throw new Error(`Provider "${providerId}" 不支持修改配置`)
    }
    const nativeId = sessionKey ? parseSessionKey(sessionKey).nativeSessionId : null
    const updated = await provider.updateConfig(patch, targetId, nativeId)
    if (sessionKey && this.liveSessions.has(sessionKey)) {
      this.liveSessions.get(sessionKey).config = updated
    }
    this.emitEvent('provider.config', { providerId, targetId, sessionKey, config: updated })
    return updated
  }

  /**
   * Discover and aggregate sessions from ALL registered providers.
   */
  async listAllSessions({ providerId = null, targetId = 'local', query = '', includeArchived = false } = {}) {
    await this.store.load()
    const entries = providerId
      ? [this._getProvider(providerId)]
      : [...this.providers.values()]

    const warnings = []
    const rawLists = await Promise.all(
      entries.map(async ({ meta, provider }) => {
        try {
          const rows = await provider.listSessions({ targetId, includeArchived })
          const normalized = (Array.isArray(rows) ? rows : [])
            .map((r) => normalizeSessionSummary(meta.id, r.targetId || targetId, r))
            .filter(Boolean)
          if (includeArchived || !this.providerSessionsCache.has(`${meta.id}:${targetId}`)) {
            this.providerSessionsCache.set(`${meta.id}:${targetId}`, {
              rows: normalized,
              warning: null,
              updatedAt: Date.now(),
            })
          }
          return normalized
        } catch (err) {
          warnings.push({ providerId: meta.id, targetId, error: err?.message || String(err) })
          return []
        }
      }),
    )

    return this._mergeAndSortSessions(rawLists, warnings, { providerId, query, includeArchived })
  }

  async createSession({
    providerId,
    targetId = 'local',
    cwd = undefined,
    model = undefined,
    effort = undefined,
    mode = undefined,
    sandbox = undefined,
    title = undefined,
  }) {
    await this.store.load()
    const { provider } = this._getProvider(providerId)
    const target = this.store.getTarget(targetId)
    if (!target) throw new Error(`未找到目标主机: ${targetId}`)
    const explicitWorkspaceLess = cwd === ''
    const effectiveCwd = explicitWorkspaceLess
      ? target.kind === 'local'
        ? homedir()
        : target.remoteCwd || ''
      : cwd || target.remoteCwd || this.store.data.preferences.defaultCwd || this.defaultCwd
    if (effectiveCwd && !explicitWorkspaceLess && target.kind === 'local') {
      await this.store.addRecentCwd(effectiveCwd)
    }

    const detail = await provider.createSession({
      targetId,
      cwd: effectiveCwd,
      model,
      effort,
      mode,
      sandbox,
      title,
    })
    const sessionKey = makeSessionKey(providerId, targetId, detail.nativeSessionId)
    const full = {
      ...detail,
      sessionKey,
      providerId,
      targetId,
      turns: Array.isArray(detail.turns) ? detail.turns.map(normalizeTurn) : [],
    }
    this.liveSessions.set(sessionKey, full)
    if (title) {
      await this.store.patchSessionMeta(sessionKey, { alias: title })
    }
    const merged = this._decorateDetail(full)
    this.emitEvent('session.created', { session: merged })
    return merged
  }

  async loadSession(sessionKey, { cwd = '' } = {}) {
    await this.store.load()
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider } = this._getProvider(providerId)

    // If a turn is actively running in memory, return the live projection so streaming chunks are never lost
    const existingLive = this.liveSessions.get(sessionKey)
    if (existingLive && this.activeRuns.has(sessionKey)) {
      return this._decorateDetail(existingLive)
    }

    const detail = await provider.loadSession(nativeSessionId, { targetId, cwd })
    const full = {
      ...detail,
      sessionKey,
      providerId,
      targetId,
      turns: Array.isArray(detail.turns) ? detail.turns.map(normalizeTurn) : [],
    }
    this.liveSessions.set(sessionKey, full)
    return this._decorateDetail(full)
  }

  _decorateDetail(detail) {
    const overlay = this._mergeOverlay(
      normalizeSessionSummary(detail.providerId, detail.targetId, detail) || {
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
    return {
      ...detail,
      ...overlay,
      pendingRequests,
    }
  }

  async sendPrompt(sessionKey, { text = '', attachments = [], references = [], model, effort, mode, sandbox } = {}) {
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider } = this._getProvider(providerId)
    if (!this.liveSessions.has(sessionKey)) {
      await this.loadSession(sessionKey).catch(() => {})
    }

    const res = await provider.sendPrompt(
      nativeSessionId,
      { text, attachments, references },
      { targetId, model, effort, mode, sandbox },
    )
    return { sessionKey, ...res }
  }

  async interruptSession(sessionKey) {
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider } = this._getProvider(providerId)
    if (typeof provider.interrupt !== 'function') {
      throw new Error(`Provider "${providerId}" 不支持中断任务`)
    }
    await provider.interrupt(nativeSessionId, { targetId })
    return { ok: true, sessionKey }
  }

  async steerSession(sessionKey, { text = '', attachments = [], references = [] } = {}) {
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    if (!meta.capabilities.steerWhileRunning || typeof provider.steer !== 'function') {
      throw new Error(`Provider "${providerId}" 不支持运行中引导 (steer)`)
    }
    await provider.steer(nativeSessionId, { text, attachments, references }, { targetId })
    return { ok: true, sessionKey }
  }

  async forkSession(sessionKey) {
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    if (!meta.capabilities.sessionFork || typeof provider.forkSession !== 'function') {
      throw new Error(`Provider "${providerId}" 不支持原生 Fork`)
    }
    const detail = await provider.forkSession(nativeSessionId, { targetId })
    const newKey = makeSessionKey(providerId, targetId, detail.nativeSessionId)
    const full = {
      ...detail,
      sessionKey: newKey,
      providerId,
      targetId,
      turns: Array.isArray(detail.turns) ? detail.turns.map(normalizeTurn) : [],
    }
    this.liveSessions.set(newKey, full)
    const merged = this._decorateDetail(full)
    this.emitEvent('session.created', { session: merged })
    return merged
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
  async updateSessionMeta({ sessionKey, pinned, title, archived } = {}) {
    if (!sessionKey || typeof sessionKey !== 'string') {
      throw new Error('缺少 sessionKey')
    }
    await this.store.load()
    const patch = {}

    if (typeof pinned === 'boolean') {
      await this.store.patchSessionMeta(sessionKey, { pinned })
      patch.pinned = pinned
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

  async addWorkspace({ path } = {}) {
    await this.store.load()
    const norm = normalizeWorkspacePath(path)
    if (!norm) throw new Error('工作区路径不能为空')
    let info
    try {
      info = await stat(norm)
    } catch {
      throw new Error(`工作区目录不存在或无法访问: ${norm}`)
    }
    if (!info.isDirectory()) {
      throw new Error(`指定路径不是目录: ${norm}`)
    }
    const res = await this.store.addCustomWorkspace(norm)
    const recentCwds = this._getVisibleRecentCwds(res.hiddenWorkspaces)
    this.emitEvent('workspaces.updated', {
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      recentCwds,
    })
    return { ...res, recentCwds }
  }

  async removeWorkspace({ path, archiveSessions = false } = {}) {
    await this.store.load()
    const norm = normalizeWorkspacePath(path)
    if (!norm) throw new Error('工作区路径不能为空')
    const res = await this.store.removeWorkspace(norm)
    let archivedCount = 0

    if (archiveSessions) {
      const listed =
        this.providerSessionsCache.size === 0 && this.providers.size > 0
          ? await this.listAllSessions({ includeArchived: true })
          : this._buildMergedSessions({ includeArchived: true })

      const targetsToArchive = listed.sessions.filter(
        (s) => !s.archived && isCwdWithinWorkspace(s.cwd, norm),
      )
      for (const s of targetsToArchive) {
        try {
          await this.archiveSession(s.sessionKey, true)
          archivedCount += 1
        } catch {
          await this.store.patchSessionMeta(s.sessionKey, { archived: true })
          this.emitEvent('session.updated', {
            sessionKey: s.sessionKey,
            patch: { archived: true, archiveMode: 'overlay' },
          })
          archivedCount += 1
        }
      }
      if (archivedCount > 0) {
        const synced = this._buildMergedSessions({ includeArchived: true })
        this.emitEvent('sessions.synced', {
          targetId: 'local',
          sessions: synced.sessions,
          warnings: synced.warnings,
        })
      }
    }

    const recentCwds = this._getVisibleRecentCwds(res.hiddenWorkspaces)
    this.emitEvent('workspaces.updated', {
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      recentCwds,
    })
    return {
      path: res.path,
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      recentCwds,
      archivedCount,
    }
  }

  async restoreWorkspace({ path, unarchiveSessions = false } = {}) {
    await this.store.load()
    const norm = normalizeWorkspacePath(path)
    if (!norm) throw new Error('工作区路径不能为空')
    const res = await this.store.restoreWorkspace(norm)
    let unarchivedCount = 0

    if (unarchiveSessions) {
      const listed =
        this.providerSessionsCache.size === 0 && this.providers.size > 0
          ? await this.listAllSessions({ includeArchived: true })
          : this._buildMergedSessions({ includeArchived: true })

      const targetsToRestore = listed.sessions.filter(
        (s) => s.archived && isCwdWithinWorkspace(s.cwd, norm),
      )
      for (const s of targetsToRestore) {
        try {
          await this.archiveSession(s.sessionKey, false)
          unarchivedCount += 1
        } catch {
          await this.store.patchSessionMeta(s.sessionKey, { archived: false })
          this.emitEvent('session.updated', {
            sessionKey: s.sessionKey,
            patch: { archived: false, archiveMode: 'overlay' },
          })
          unarchivedCount += 1
        }
      }
      if (unarchivedCount > 0) {
        const synced = this._buildMergedSessions({ includeArchived: true })
        this.emitEvent('sessions.synced', {
          targetId: 'local',
          sessions: synced.sessions,
          warnings: synced.warnings,
        })
      }
    }

    const recentCwds = this._getVisibleRecentCwds(res.hiddenWorkspaces)
    this.emitEvent('workspaces.updated', {
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      recentCwds,
    })
    return {
      path: res.path,
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      recentCwds,
      unarchivedCount,
    }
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
  async migrateSession({
    sourceSessionKey,
    targetProviderId,
    targetTargetId = 'local',
    targetCwd = '',
    mode = 'full_recent', // 'full_recent' | 'summary_brief' | 'custom'
    recentTurns = 6,
    customPrompt = '',
    customNote = '',
    autoSend = false,
  }) {
    const source = await this.loadSession(sourceSessionKey)
    const { meta: srcMeta } = this._getProvider(source.providerId)
    const { meta: dstMeta } = this._getProvider(targetProviderId)

    const cwd = targetCwd || source.cwd || this.defaultCwd
    const git = await inspectGitWorkspace(cwd, this.store.getTarget(targetTargetId)).catch(() => null)
    const handoffPrompt =
      mode === 'custom' && customPrompt.trim()
        ? customPrompt.trim()
        : buildHandoffPrompt({
            source,
            sourceProviderName: srcMeta.name,
            targetProviderName: dstMeta.name,
            git,
            mode,
            recentTurns: Math.max(1, Math.min(20, Number(recentTurns) || 6)),
            customNote,
          })

    const newTitle = `[交接自 ${srcMeta.shortName}] ${source.title}`.slice(0, 120)
    const targetSession = await this.createSession({
      providerId: targetProviderId,
      targetId: targetTargetId,
      cwd,
      title: newTitle,
    })

    await this.store.recordHandoff({
      fromSessionKey: sourceSessionKey,
      fromProviderId: source.providerId,
      fromTitle: source.title,
      toSessionKey: targetSession.sessionKey,
      toProviderId: targetProviderId,
      toTitle: newTitle,
      mode,
    })

    const updatedTarget = this._decorateDetail(this.liveSessions.get(targetSession.sessionKey) || targetSession)
    this.emitEvent('session.handoff', {
      fromSessionKey: sourceSessionKey,
      toSessionKey: updatedTarget.sessionKey,
      targetSession: updatedTarget,
    })

    if (autoSend) {
      await this.sendPrompt(updatedTarget.sessionKey, { text: handoffPrompt })
    }

    return {
      session: updatedTarget,
      handoffPrompt,
      autoSent: Boolean(autoSend),
    }
  }

  async inspectGit(cwd, targetId = 'local', options = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return inspectGitWorkspace(cwd || this.defaultCwd, target, options)
  }

  async getGitFileDiff({ cwd = '', filePath = '', staged = false, targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return getGitFileDiff({
      cwd: cwd || this.defaultCwd,
      filePath,
      staged: Boolean(staged),
      target,
    })
  }

  async getGitCommitDetail({ cwd = '', hash = '', targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return getGitCommitDetail({
      cwd: cwd || this.defaultCwd,
      hash,
      target,
    })
  }

  async listDirs({ path = '' } = {}) {
    return listWorkspaceDirs(path)
  }

  async searchFiles(cwd, query = '', targetId = 'local') {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return searchWorkspaceFiles(cwd || this.defaultCwd, query, { target })
  }

  async previewFile({ filePath, cwd = '', line = null, endLine = null, targetId = 'local' }) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return readFilePreview({ filePath, cwd: cwd || this.defaultCwd, line, endLine, target })
  }

  async saveUpload(payload) {
    return saveUploadedAttachment(this.uploadDir, payload)
  }

  async listTargets() {
    await this.store.load()
    return this.store.listTargets()
  }

  async saveTarget(target) {
    const saved = await this.store.upsertTarget(target)
    this.emitEvent('targets.updated', { targets: this.store.listTargets() })
    return saved
  }

  async removeTarget(targetId) {
    await this.store.deleteTarget(targetId)
    this.emitEvent('targets.updated', { targets: this.store.listTargets() })
    return { ok: true }
  }

  async testTarget(target) {
    return probeRemoteTarget(target)
  }

  getDiagnostics() {
    const providerDiag = {}
    for (const [id, { meta, provider }] of this.providers.entries()) {
      providerDiag[id] = {
        meta,
        runtime: typeof provider.getDiagnostics === 'function' ? provider.getDiagnostics() : null,
      }
    }
    return {
      seq: this.seq,
      subscriberCount: this.subscribers.size,
      activeRunCount: this.activeRuns.size,
      pendingRequestCount: this.pendingRequests.size,
      providers: providerDiag,
      logs: this.diagnosticLog.slice(-100),
    }
  }
}

export function buildHandoffPrompt({
  source,
  sourceProviderName,
  targetProviderName,
  git,
  mode = 'full_recent',
  recentTurns = 6,
  customNote = '',
}) {
  const turns = Array.isArray(source.turns) ? source.turns : []
  const slice = turns.slice(-recentTurns)
  const modifiedFiles = new Set()
  const executedCommands = []

  for (const turn of turns) {
    for (const item of turn.items || []) {
      if (item.type === 'file_change' && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          if (ch.path) modifiedFiles.add(`${ch.kind || 'modify'}: ${ch.path}`)
        }
      } else if (item.type === 'command_execution' && item.command) {
        executedCommands.push(`${item.command} (exit=${item.exitCode ?? '?'})`)
      }
    }
  }

  const lines = [
    `# Cross-Agent Session Handoff (${sourceProviderName} → ${targetProviderName})`,
    '',
    `- **Source Session**: ${source.title || source.nativeSessionId} (\`${source.sessionKey}\`)`,
    `- **Working Directory**: \`${source.cwd || 'unknown'}\``,
  ]
  if (git?.isGitRepo) {
    lines.push(`- **Git Branch**: \`${git.branch || 'detached'}\` (${git.dirtyCount} uncommitted changes)`)
  }
  if (modifiedFiles.size > 0) {
    lines.push('', '## Files Modified in Source Session')
    for (const f of [...modifiedFiles].slice(0, 30)) lines.push(`- \`${f}\``)
  }
  if (mode === 'summary_brief') {
    lines.push('', '## Conversation Summary (Recent Key Points)')
    for (const turn of slice) {
      const userMsg = (turn.items || []).find((i) => i.type === 'user_message')?.text?.trim()
      const assistantMsgs = (turn.items || [])
        .filter((i) => i.type === 'assistant_message' && i.text?.trim())
        .map((i) => i.text.trim())
      if (userMsg) lines.push(`- **User**: ${userMsg.slice(0, 320)}`)
      if (assistantMsgs.length) {
        lines.push(`- **${sourceProviderName}**: ${assistantMsgs.at(-1).slice(0, 500)}`)
      }
    }
  } else {
    lines.push('', `## Recent Conversation Transcript (Last ${slice.length} Turn(s))`)
    for (const [idx, turn] of slice.entries()) {
      lines.push(``, `### Turn ${turns.length - slice.length + idx + 1}`)
      for (const item of turn.items || []) {
        if (item.type === 'user_message' && item.text?.trim()) {
          lines.push(`**User**:\n${item.text.trim().slice(0, 2000)}`)
        } else if (item.type === 'assistant_message' && item.text?.trim()) {
          lines.push(`**${sourceProviderName}**:\n${item.text.trim().slice(0, 3000)}`)
        }
      }
    }
  }

  if (executedCommands.length) {
    lines.push('', '## Notable Commands Run')
    for (const cmd of executedCommands.slice(-8)) lines.push(`- \`${cmd.slice(0, 200)}\``)
  }
  if (customNote?.trim()) {
    lines.push('', '## User Handoff Instruction', customNote.trim())
  } else {
    lines.push('', '## Next Step', '请先确认已理解上述交接上下文与当前工作区状态，然后等待我的下一步指令或按上述未完成目标继续推进。')
  }
  return lines.join('\n')
}
