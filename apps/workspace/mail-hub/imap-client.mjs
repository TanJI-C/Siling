/**
 * Real IMAP / SMTP Transport Client built on Route 1 open-source stack:
 * - `imapflow` (IMAP4rev1/rev2, IDLE, CONDSTORE, XOAUTH2, RFC 2971 IMAP ID for Coremail/163/QQ)
 * - `nodemailer` (SMTP sending with RFC-compliant threading headers & attachments)
 * - `postal-mime` via `parser.mjs`
 *
 * Automated Keep-Alive & Resilience Architecture:
 * - Single persistent managed IMAP session per account (`ManagedImapSession`):
 *   serializes `watchInbox`, `syncAccount`, `setFlags`, `moveMessage`, and Sent-folder `append`
 *   over ONE connection so strict servers (Coremail `edu.icoremail.net`, QQ Mail, 163) never
 *   drop connections due to concurrent-session caps or login-frequency throttling.
 * - Adaptive dual-mode keep-alive:
 *   - `imap-idle`: for IDLE-capable servers (Gmail, Outlook O365, Dovecot) with bounded `maxIdleTime`
 *     renewal, timed `NOOP` verification, hung-IDLE watchdog, and auto-fallback if IDLE misbehaves.
 *   - `noop-heartbeat`: for non-IDLE servers (Coremail, QQ Mail) with active periodic `NOOP` +
 *     `STATUS INBOX` heartbeat keeping server/NAT/VPN sessions alive and detecting new mail quickly.
 * - Error classification (`auth` / `config` / `rate_limit` / `transient`), mid-sync folder
 *   checkpointing, transparent retry with jittered exponential backoff, and proactive OAuth2
 *   token rotation before expiry.
 */

import { normalizeFolderRole } from './presets.mjs'

let _imapFlowMod = null
let _nodemailerMod = null

async function getImapFlow() {
  if (!_imapFlowMod) {
    const mod = await import('imapflow')
    _imapFlowMod = mod.ImapFlow || mod.default?.ImapFlow || mod.default
  }
  return _imapFlowMod
}

async function getNodemailer() {
  if (!_nodemailerMod) {
    const mod = await import('nodemailer')
    _nodemailerMod = mod.default || mod
  }
  return _nodemailerMod
}

const CLIENT_ID = {
  name: 'LibraryMail',
  version: '1.0.0',
  vendor: 'LibraryWorkspace',
}

const DEFAULT_IDLE_MAX_MS = 4 * 60 * 1000 // 4 min — well inside RFC 2177 (29m) & NAT/VPN idle cutoffs
const DEFAULT_HEARTBEAT_MS = 45 * 1000 // 45s NOOP + STATUS keep-alive for Coremail / QQ / non-IDLE servers
const DEFAULT_OP_TIMEOUT_MS = 20 * 1000
const DEFAULT_LOGOUT_TIMEOUT_MS = 2_500
const DEFAULT_YIELD_TIMEOUT_MS = 5_000
const DEFAULT_SYNC_RETRY_ATTEMPTS = 3
const DEFAULT_WRITE_RETRY_ATTEMPTS = 2
const DEFAULT_RECONNECT_BASE_MS = 3_000
const DEFAULT_RECONNECT_MAX_MS = 120_000
const DEFAULT_RATE_LIMIT_BASE_MS = 8_000

const AUTH_ERROR_RE =
  /authenticationfailed|invalidcredentials|invalid credentials|login failed|authenticate failed|application-specific password|app password|authorization code|授权码|密码错误|密码或授权码|oauth 未完成授权|refresh token 缺失|invalid_grant|unauthorized_client|access_denied|unsafe login|user is authenticated but not connected/i

const CONFIG_ERROR_RE =
  /未配置\s*(?:imap|smtp)\s*服务器|invalid port|err_tls_cert|cert_has_expired|self_signed_cert|unable_to_verify_leaf_signature|unsupported protocol/i

const RATE_LIMIT_RE =
  /too many (?:simultaneous )?connections|maximum number of connections|exceeded.*connections|connection limit|rate limit|throttl|over quota|try again later|temporarily unavailable|server busy|system busy|频率|并发|连接数过多|too frequent/i

const TRANSIENT_CODES = new Set([
  'ClosedAfterConnectTLS',
  'ClosedAfterConnectText',
  'NoConnection',
  'ETIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_SOCKET_CLOSED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'CONNECT_TIMEOUT',
  'KEEPALIVE_TIMEOUT',
  'IDLE_WATCHDOG_TIMEOUT',
  'ECONNABORTED',
])

export function isOAuthAccount(account) {
  return account?.authType === 'oauth2-google' || account?.authType === 'oauth2-microsoft'
}

/**
 * Classify IMAP/network errors so keep-alive knows whether to retry transparently,
 * back off gently (rate-limit), or pause for user credential intervention (auth/config).
 */
export function classifyImapError(err) {
  const code = String(err?.code || '')
  const reason = String(err?.reason || err?.responseText || '')
  const message = String(err?.message || err || '')
  const combined = [message, reason, code].filter(Boolean).join(' | ')
  const rawMessage = reason && !message.includes(reason) ? `${message} (${reason})` : message || '未知连接错误'

  if (err?.authenticationFailed === true || code === 'AuthenticationFailure' || AUTH_ERROR_RE.test(combined)) {
    return {
      kind: 'auth',
      retryable: false,
      requiresReauth: true,
      shortMessage: `认证失败，请检查授权码或重新授权 (${rawMessage})`,
      rawMessage,
    }
  }

  if (CONFIG_ERROR_RE.test(combined)) {
    return {
      kind: 'config',
      retryable: false,
      requiresReauth: false,
      shortMessage: `服务器或证书配置异常 (${rawMessage})`,
      rawMessage,
    }
  }

  if (RATE_LIMIT_RE.test(combined)) {
    return {
      kind: 'rate_limit',
      retryable: true,
      requiresReauth: false,
      shortMessage: `服务器连接并发或频次受限，正在自动退避保活 (${rawMessage})`,
      rawMessage,
    }
  }

  if (
    TRANSIENT_CODES.has(code) ||
    /unexpected close|connection not available|socket timeout|server closed connection|premature close|connection closed|econnreset|etimedout|epipe|bye|noop|timed out|network/i.test(
      combined,
    )
  ) {
    return {
      kind: 'transient',
      retryable: true,
      requiresReauth: false,
      shortMessage: `连接中断，正在自动重连保活 (${rawMessage})`,
      rawMessage,
    }
  }

  // Default: treat unexpected server/transport errors as retryable transient faults unless proven auth/config
  return {
    kind: 'transient',
    retryable: true,
    requiresReauth: false,
    shortMessage: rawMessage,
    rawMessage,
  }
}

/**
 * Exponential backoff with +/- 20% jitter to avoid thundering-herd reconnects on Coremail/QQ/Gmail.
 */
export function computeBackoffMs(
  attempt,
  { baseMs = DEFAULT_RECONNECT_BASE_MS, maxMs = DEFAULT_RECONNECT_MAX_MS, factor = 1.9, jitterRatio = 0.2 } = {},
) {
  const n = Math.max(0, Number(attempt) || 0)
  const raw = Math.min(maxMs, Math.round(baseMs * Math.pow(factor, n)))
  if (!jitterRatio || jitterRatio <= 0) return raw
  const spread = raw * jitterRatio
  const jittered = raw + (Math.random() * 2 - 1) * spread
  return Math.max(50, Math.min(maxMs, Math.round(jittered)))
}

function withTimeout(promise, ms, code = 'KEEPALIVE_TIMEOUT', message = 'IMAP operation timed out') {
  if (!ms || ms <= 0) return promise
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(message)
      err.code = code
      reject(err)
    }, ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  })
}

async function safeCloseClient(client, timeoutMs = DEFAULT_LOGOUT_TIMEOUT_MS) {
  if (!client) return
  try {
    client.removeAllListeners?.('exists')
    client.removeAllListeners?.('flags')
    client.removeAllListeners?.('close')
    client.removeAllListeners?.('error')
    // Keep a no-op error listener during teardown so late socket errors never crash the process
    client.on?.('error', () => {})
  } catch {
    // ignore listener cleanup errors
  }
  try {
    if (client.usable && typeof client.logout === 'function') {
      await withTimeout(client.logout(), timeoutMs, 'LOGOUT_TIMEOUT', 'IMAP logout timed out')
      return
    }
  } catch {
    // fall through to force close
  }
  try {
    client.close?.()
  } catch {
    // ignore
  }
}

function buildAuth(account, secrets, accessToken = '') {
  const user = account.username || account.email
  if (isOAuthAccount(account)) {
    if (!accessToken) throw new Error('OAuth Access Token 不可用，请重新授权')
    return { user, accessToken }
  }
  const pass = secrets?.password || ''
  if (!pass) throw new Error('缺少邮箱密码或授权码')
  return { user, pass }
}

function isLocalhost(host) {
  const h = String(host || '').trim().toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1'
}

function inboxSnapshotChanged(prev, next) {
  if (!prev || !next) return false
  return (
    (prev.uidValidity != null && next.uidValidity != null && prev.uidValidity !== next.uidValidity) ||
    (prev.uidNext != null && next.uidNext != null && prev.uidNext !== next.uidNext) ||
    (prev.messages != null && next.messages != null && prev.messages !== next.messages) ||
    (prev.unseen != null && next.unseen != null && prev.unseen !== next.unseen)
  )
}

/**
 * Single persistent managed IMAP connection per account.
 *
 * Ensures that at most ONE IMAP connection per account is open at any time, serializing
 * background keep-alive (`IDLE` or `NOOP+STATUS`), incremental sync, flag writeback,
 * folder moves, and Sent-folder appends over the shared session.
 */
class ManagedImapSession {
  constructor(transport, account) {
    this.transport = transport
    this.accountId = account.id
    this.account = account

    this.client = null
    this.mode = 'unknown' // 'imap-idle' | 'noop-heartbeat' | 'unknown'
    this.idleSupported = null
    this.idleDegraded = false

    this.connectedAt = null
    this.lastActivityAt = null
    this.lastHeartbeatAt = null
    this.lastInboxSnapshot = null
    this.latencyMs = null

    this._queue = Promise.resolve()
    this._exclusiveCount = 0
    this._exclusiveIdleWaiters = []

    this._inIdleLock = false
    this._idleDonePromise = null
    this._idleDoneResolve = null

    this._sleepWake = null
    this._watchListeners = new Set() // { onChange, onError, onHealth }
    this._watching = false
    this._watchStopRequested = false
    this._watchTask = null
    this._disposed = false
  }

  updateAccount(account) {
    if (account) this.account = account
  }

  _emitHealth(patch) {
    const payload = {
      accountId: this.accountId,
      mode: this.mode === 'unknown' ? 'noop-heartbeat' : this.mode,
      connectedAt: this.connectedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      latencyMs: this.latencyMs,
      ...patch,
    }
    for (const listener of this._watchListeners) {
      try {
        listener.onHealth?.(payload)
      } catch {
        // ignore listener errors
      }
    }
  }

  _emitChange(kind) {
    for (const listener of this._watchListeners) {
      try {
        listener.onChange?.(kind)
      } catch {
        // ignore
      }
    }
  }

  _emitError(err, classified) {
    for (const listener of this._watchListeners) {
      try {
        listener.onError?.(err, classified)
      } catch {
        // ignore
      }
    }
  }

  _wakeSleep() {
    const fn = this._sleepWake
    this._sleepWake = null
    if (fn) fn()
  }

  _interruptibleSleep(ms) {
    if (ms <= 0 || this._watchStopRequested || this._disposed) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      let timer = null
      const finish = () => {
        if (done) return
        done = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (this._sleepWake === finish) this._sleepWake = null
        resolve()
      }
      this._sleepWake = finish
      timer = setTimeout(finish, ms)
      timer.unref?.()
    })
  }

  _waitForExclusiveIdle() {
    if (this._exclusiveCount <= 0 || this._watchStopRequested || this._disposed) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this._exclusiveIdleWaiters.push(resolve)
    })
  }

  _notifyExclusiveIdle() {
    if (this._exclusiveCount > 0) return
    const waiters = this._exclusiveIdleWaiters.splice(0)
    for (const fn of waiters) fn()
  }

  _breakActiveIdle() {
    const c = this.client
    if (!c || !c.usable) return
    try {
      if (typeof c.preCheck === 'function') {
        void Promise.resolve(c.preCheck()).catch(() => {})
      } else if (c.idling && typeof c.noop === 'function') {
        void Promise.resolve(c.noop()).catch(() => {})
      }
    } catch {
      // ignore
    }
  }

  /**
   * Run an IMAP task with exclusive access to this account's single connection.
   * Automatically yields any active IDLE session cleanly before running.
   */
  async runExclusive(fn) {
    this._exclusiveCount += 1
    this._wakeSleep()

    const exec = async () => {
      try {
        if (this._inIdleLock && this._idleDonePromise) {
          this._breakActiveIdle()
          // Re-nudge once after 60ms in case client.idle() was entering preCheck on the exact same tick
          const nudgeTimer = setTimeout(() => {
            if (this._inIdleLock) this._breakActiveIdle()
          }, 60)
          nudgeTimer.unref?.()
          try {
            await withTimeout(
              this._idleDonePromise,
              this.transport.yieldTimeoutMs,
              'IDLE_YIELD_TIMEOUT',
              'Timed out waiting for IMAP IDLE to yield',
            )
          } catch {
            // Half-open/hung socket during IDLE yield: tear down so the caller gets a fresh connection
            await this.disconnect({ silent: true })
          } finally {
            clearTimeout(nudgeTimer)
          }
        }
        return await fn()
      } finally {
        this._exclusiveCount = Math.max(0, this._exclusiveCount - 1)
        this._notifyExclusiveIdle()
      }
    }

    const runPromise = this._queue.then(exec, exec)
    this._queue = runPromise.catch(() => {})
    return await runPromise
  }

  async _needsOAuthRotation() {
    if (!isOAuthAccount(this.account)) return false
    if (!this.client || !this.client.usable) return false
    if (typeof this.transport.oauth?.getTokenStatus !== 'function') return false
    try {
      const status = await this.transport.oauth.getTokenStatus(this.account.id)
      return Boolean(status?.expiringSoon)
    } catch {
      return false
    }
  }

  async ensureConnected({ forceReconnect = false, forceRefreshOAuth = false } = {}) {
    if (!forceReconnect && !forceRefreshOAuth && this.client?.usable) {
      if (await this._needsOAuthRotation()) {
        forceReconnect = true
        forceRefreshOAuth = true
      } else {
        return this.client
      }
    }

    if (this.client) {
      await this.disconnect({ silent: true })
    }

    const started = Date.now()
    const client = await this.transport._createImapClient(this.account, {
      persistent: true,
      forceRefreshOAuth,
    })

    // Attach lifecycle listeners bound specifically to this client instance
    client.on('exists', () => {
      if (this.client !== client) return
      this.lastActivityAt = Date.now()
      this._emitChange('exists')
    })
    client.on('flags', () => {
      if (this.client !== client) return
      this.lastActivityAt = Date.now()
      this._emitChange('flags')
    })
    client.on('close', () => {
      if (this.client !== client) return
      this.client = null
      this.connectedAt = null
      this._wakeSleep()
      if (!this._disposed && this._watching && !this._watchStopRequested) {
        this._emitHealth({
          state: 'reconnecting',
          lastError: client.byeReason ? `服务器断开连接 (${client.byeReason})` : '连接已断开，准备自动重连保活',
          lastErrorKind: 'transient',
        })
      }
    })
    client.on('error', (err) => {
      if (this.client !== client) return
      const classified = classifyImapError(err)
      this._wakeSleep()
      if (!this._disposed && this._watching && !this._watchStopRequested) {
        this._emitError(err, classified)
      }
    })

    try {
      await client.connect()
    } catch (err) {
      await safeCloseClient(client, this.transport.logoutTimeoutMs)
      throw err
    }

    this.client = client
    this.connectedAt = Date.now()
    this.lastActivityAt = this.connectedAt
    this.lastHeartbeatAt = this.connectedAt
    this.latencyMs = this.connectedAt - started
    this.idleDegraded = false
    const hasIdle = Boolean(client.capabilities?.has?.('IDLE'))
    this.idleSupported = hasIdle
    this.mode = hasIdle ? 'imap-idle' : 'noop-heartbeat'

    this._emitHealth({
      state: 'connected',
      mode: this.mode,
      connectedAt: this.connectedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      latencyMs: this.latencyMs,
      lastError: '',
      lastErrorKind: '',
    })

    return client
  }

  async disconnect({ silent = false } = {}) {
    const old = this.client
    this.client = null
    this.connectedAt = null
    this._wakeSleep()
    if (old) {
      await safeCloseClient(old, this.transport.logoutTimeoutMs)
    }
    if (!silent && !this._disposed) {
      this._emitHealth({ state: 'idle' })
    }
  }

  /**
   * Execute an IMAP operation on this account's single connection with automatic
   * OAuth token force-refresh (once) and transparent transient-error retry.
   */
  async runWithRetry(opName, fn, { maxAttempts = DEFAULT_SYNC_RETRY_ATTEMPTS, forceReconnectFirst = false } = {}) {
    let oauthRetried = false
    let lastErr = null

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await this.runExclusive(async () => {
          let activeClient = null
          try {
            activeClient = await this.ensureConnected({
              forceReconnect: attempt > 0 || forceReconnectFirst,
              forceRefreshOAuth: oauthRetried,
            })
            const result = await fn(activeClient, attempt)
            this.lastActivityAt = Date.now()
            this.lastHeartbeatAt = this.lastActivityAt
            return result
          } catch (innerErr) {
            const innerClass = classifyImapError(innerErr)
            if (!this.client?.usable || innerClass.kind !== 'config') {
              if (!activeClient || this.client === activeClient) {
                await this.disconnect({ silent: true })
              }
            }
            throw innerErr
          }
        })
      } catch (err) {
        lastErr = err
        const classified = classifyImapError(err)

        // For OAuth2 accounts, try ONE forced access-token refresh before treating an auth error as fatal
        if (classified.kind === 'auth' && isOAuthAccount(this.account) && !oauthRetried) {
          oauthRetried = true
          continue
        }

        err.mailErrorKind = classified.kind
        err.mailErrorSummary = classified.shortMessage
        err.mailErrorRetryable = classified.retryable

        if (!classified.retryable || attempt >= maxAttempts - 1 || this._disposed) {
          throw err
        }

        const baseMs =
          classified.kind === 'rate_limit'
            ? this.transport.retryRateLimitBaseMs
            : this.transport.retryTransientBaseMs
        const delayMs = computeBackoffMs(attempt, {
          baseMs,
          maxMs: Math.max(baseMs * 4, this.transport.retryMaxMs),
          factor: 2,
          jitterRatio: 0.2,
        })

        this._emitHealth({
          state: 'reconnecting',
          lastError: classified.shortMessage,
          lastErrorKind: classified.kind,
          nextRetryAt: Date.now() + delayMs,
        })

        await this._interruptibleSleep(delayMs)
      }
    }

    throw lastErr
  }

  /**
   * Perform an active round-trip NOOP (+ optional INBOX STATUS) liveness probe.
   */
  async probe({ forceReconnect = false, checkInbox = true } = {}) {
    return await this.runWithRetry(
      'probe',
      async (client) => {
        const started = Date.now()
        await withTimeout(client.noop(), this.transport.opTimeoutMs, 'KEEPALIVE_TIMEOUT', 'IMAP NOOP keep-alive timed out')
        const latencyMs = Date.now() - started
        this.latencyMs = latencyMs
        this.lastHeartbeatAt = Date.now()
        this.lastActivityAt = this.lastHeartbeatAt

        let inboxChanged = false
        if (checkInbox && typeof client.status === 'function') {
          try {
            const st = await withTimeout(
              client.status('INBOX', {
                messages: true,
                uidNext: true,
                unseen: true,
                uidValidity: true,
              }),
              this.transport.opTimeoutMs,
              'KEEPALIVE_TIMEOUT',
              'IMAP STATUS INBOX timed out',
            )
            if (st) {
              const snap = {
                uidValidity: st.uidValidity != null ? Number(st.uidValidity) : null,
                uidNext: st.uidNext != null ? Number(st.uidNext) : null,
                messages: st.messages != null ? Number(st.messages) : null,
                unseen: st.unseen != null ? Number(st.unseen) : null,
              }
              if (inboxSnapshotChanged(this.lastInboxSnapshot, snap)) {
                inboxChanged = true
              }
              this.lastInboxSnapshot = snap
            }
          } catch (statusErr) {
            // If connection died during STATUS, rethrow so retry/reconnect handles it;
            // otherwise (server doesn't support STATUS options) ignore gracefully.
            if (!client.usable || classifyImapError(statusErr).kind !== 'config') {
              const info = classifyImapError(statusErr)
              if (info.retryable && !statusErr?.responseStatus) throw statusErr
            }
          }
        }

        this._emitHealth({
          state: 'connected',
          mode: this.mode === 'unknown' ? 'noop-heartbeat' : this.mode,
          lastHeartbeatAt: this.lastHeartbeatAt,
          latencyMs,
          lastError: '',
          lastErrorKind: '',
        })

        return {
          ok: true,
          mode: this.mode === 'unknown' ? 'noop-heartbeat' : this.mode,
          latencyMs,
          inboxChanged,
        }
      },
      { maxAttempts: forceReconnect ? 2 : 1, forceReconnectFirst: forceReconnect },
    )
  }

  /**
   * Start (or attach to) the background keep-alive loop for this account.
   * Returns an async stop function.
   */
  startWatch({ onChange = () => {}, onError = () => {}, onHealth = () => {} } = {}) {
    const listener = { onChange, onError, onHealth }
    this._watchListeners.add(listener)

    if (!this._watching) {
      this._watching = true
      this._watchStopRequested = false
      this._watchTask = this._runWatchLoop().finally(() => {
        this._watching = false
        this._watchTask = null
      })
    }

    return async () => {
      this._watchListeners.delete(listener)
      if (this._watchListeners.size === 0) {
        this._watchStopRequested = true
        this._breakActiveIdle()
        this._wakeSleep()
        if (this._watchTask) {
          await this._watchTask.catch(() => {})
        }
        await this.disconnect({ silent: true })
      }
    }
  }

  /**
   * Interrupt any current reconnect backoff sleep so a wake-up/manual reconnect happens immediately.
   */
  nudgeWatch() {
    this._wakeSleep()
  }

  async _runWatchLoop() {
    let consecutiveFailures = 0
    let shortIdleCount = 0

    while (!this._watchStopRequested && !this._disposed) {
      // If an exclusive operation (sync / flags / move) is running, wait for it before idling
      if (this._exclusiveCount > 0) {
        await this._waitForExclusiveIdle()
        continue
      }

      try {
        // Ensure connected inside exclusive lock so we never race with syncAccount()
        const client = await this.runExclusive(async () => {
          return await this.ensureConnected()
        })

        if (this._watchStopRequested || this._disposed) break
        consecutiveFailures = 0

        const useIdle = Boolean(this.idleSupported) && !this.idleDegraded && typeof client.idle === 'function'

        if (useIdle) {
          this.mode = 'imap-idle'
          if (this._exclusiveCount > 0) continue

          let lock = null
          let idleWatchdog = null
          const idleStartedAt = Date.now()
          this._inIdleLock = true
          this._idleDonePromise = new Promise((resolve) => {
            this._idleDoneResolve = resolve
          })

          try {
            lock = await withTimeout(
              client.getMailboxLock('INBOX'),
              this.transport.opTimeoutMs,
              'KEEPALIVE_TIMEOUT',
              'Selecting INBOX for IDLE timed out',
            )
            if (client.mailbox) {
              this.lastInboxSnapshot = {
                uidValidity: client.mailbox.uidValidity != null ? Number(client.mailbox.uidValidity) : null,
                uidNext: client.mailbox.uidNext != null ? Number(client.mailbox.uidNext) : null,
                messages: client.mailbox.exists != null ? Number(client.mailbox.exists) : null,
                unseen: this.lastInboxSnapshot?.unseen ?? null,
              }
            }

            if (!this._watchStopRequested && !this._disposed && this._exclusiveCount === 0 && client.usable) {
              // Watchdog guards against silently dead half-open TCP sockets during IDLE
              const watchdogMs = this.transport.maxIdleTimeMs + 30_000
              idleWatchdog = setTimeout(() => {
                if (this.client === client && !this._watchStopRequested) {
                  void safeCloseClient(client, this.transport.logoutTimeoutMs)
                }
              }, watchdogMs)
              idleWatchdog.unref?.()

              const idleResult = await client.idle()
              const elapsed = Date.now() - idleStartedAt

              if (idleResult === false || (elapsed < 1000 && this._exclusiveCount === 0 && !this._watchStopRequested && client.usable)) {
                shortIdleCount += 1
                if (shortIdleCount >= 2) {
                  // Server advertises IDLE but rejects or immediately breaks it -> degrade cleanly to NOOP heartbeat
                  this.idleDegraded = true
                  this.mode = 'noop-heartbeat'
                }
              } else {
                shortIdleCount = 0
              }
            }
          } finally {
            if (idleWatchdog) {
              clearTimeout(idleWatchdog)
              idleWatchdog = null
            }
            if (lock) {
              try {
                lock.release()
              } catch {
                // ignore release errors on closed connection
              }
            }
            this._inIdleLock = false
            const doneResolve = this._idleDoneResolve
            this._idleDoneResolve = null
            this._idleDonePromise = null
            doneResolve?.()
          }

          if (this._watchStopRequested || this._disposed) break

          // After an IDLE cycle (when not yielding for an exclusive op), verify round-trip liveness with NOOP
          if (this._exclusiveCount === 0 && this.client === client && client.usable) {
            const res = await this.probe({ checkInbox: false })
            if (res.inboxChanged) this._emitChange('status-change')
            // Brief yield pause to avoid tight loops if IDLE broke unexpectedly
            if (shortIdleCount > 0) {
              await this._interruptibleSleep(1_000)
            }
          }
        } else {
          // Mode B: NOOP + STATUS INBOX active keep-alive heartbeat (Coremail, QQ Mail, etc.)
          this.mode = 'noop-heartbeat'
          await this._interruptibleSleep(this.transport.heartbeatIntervalMs)
          if (this._watchStopRequested || this._disposed) break
          if (this._exclusiveCount > 0) continue

          // If another operation (like syncAccount) just used this connection recently, skip redundant probe
          const sinceActivity = Date.now() - (this.lastActivityAt || 0)
          if (this.client?.usable && sinceActivity < Math.floor(this.transport.heartbeatIntervalMs * 0.6)) {
            this.lastHeartbeatAt = Date.now()
            this._emitHealth({
              state: 'connected',
              mode: 'noop-heartbeat',
              lastHeartbeatAt: this.lastHeartbeatAt,
            })
            continue
          }

          const res = await this.probe({ checkInbox: true })
          if (res.inboxChanged) {
            this._emitChange('status-change')
          }
        }
      } catch (err) {
        if (this._watchStopRequested || this._disposed) break

        const classified = classifyImapError(err)

        // If OAuth2 access token expired, try a forced refresh before counting as auth failure
        if (classified.kind === 'auth' && isOAuthAccount(this.account) && consecutiveFailures === 0) {
          consecutiveFailures += 1
          await this.disconnect({ silent: true })
          try {
            await this.runExclusive(() => this.ensureConnected({ forceReconnect: true, forceRefreshOAuth: true }))
            consecutiveFailures = 0
            continue
          } catch (refreshErr) {
            const refreshClass = classifyImapError(refreshErr)
            this._emitError(refreshErr, refreshClass)
            this._emitHealth({
              state: refreshClass.requiresReauth ? 'auth_error' : 'reconnecting',
              lastError: refreshClass.shortMessage,
              lastErrorKind: refreshClass.kind,
              consecutiveFailures,
            })
            if (!refreshClass.retryable) {
              // Pause watcher cleanly until credentials/settings are updated or user nudges reconnect
              await this._interruptibleSleep(30 * 60 * 1000)
              continue
            }
          }
        }

        consecutiveFailures += 1
        await this.disconnect({ silent: true })
        this._emitError(err, classified)

        if (!classified.retryable) {
          this._emitHealth({
            state: classified.requiresReauth ? 'auth_error' : 'degraded',
            lastError: classified.shortMessage,
            lastErrorKind: classified.kind,
            consecutiveFailures,
            nextRetryAt: null,
          })
          // Sleep until nudged (e.g. account.save / account.reconnect) rather than hammering auth failures
          await this._interruptibleSleep(30 * 60 * 1000)
          continue
        }

        const baseMs =
          classified.kind === 'rate_limit'
            ? this.transport.rateLimitReconnectBaseMs
            : this.transport.reconnectBaseMs
        const delayMs = computeBackoffMs(consecutiveFailures - 1, {
          baseMs,
          maxMs: this.transport.reconnectMaxMs,
          factor: 1.9,
          jitterRatio: 0.2,
        })

        this._emitHealth({
          state: 'reconnecting',
          lastError: classified.shortMessage,
          lastErrorKind: classified.kind,
          consecutiveFailures,
          nextRetryAt: Date.now() + delayMs,
        })

        await this._interruptibleSleep(delayMs)
      }
    }
  }

  async dispose() {
    this._disposed = true
    this._watchStopRequested = true
    this._watchListeners.clear()
    this._breakActiveIdle()
    this._wakeSleep()
    this._notifyExclusiveIdle()
    if (this._watchTask) {
      await this._watchTask.catch(() => {})
    }
    await this.disconnect({ silent: true })
  }
}

export class ImapSmtpTransport {
  /**
   * @param {{
   *   oauth: import('./oauth.mjs').OAuthManager,
   *   credentials: import('./credentials.mjs').CredentialStore,
   *   clientFactory?: (config: object, account: object) => object,
   *   heartbeatIntervalMs?: number,
   *   maxIdleTimeMs?: number,
   *   opTimeoutMs?: number,
   *   logoutTimeoutMs?: number,
   *   yieldTimeoutMs?: number,
   *   syncRetryAttempts?: number,
   *   writeRetryAttempts?: number,
   *   reconnectBaseMs?: number,
   *   reconnectMaxMs?: number,
   *   rateLimitReconnectBaseMs?: number,
   *   retryTransientBaseMs?: number,
   *   retryRateLimitBaseMs?: number,
   *   retryMaxMs?: number,
   * }} deps
   */
  constructor({
    oauth,
    credentials,
    clientFactory = null,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS,
    maxIdleTimeMs = DEFAULT_IDLE_MAX_MS,
    opTimeoutMs = DEFAULT_OP_TIMEOUT_MS,
    logoutTimeoutMs = DEFAULT_LOGOUT_TIMEOUT_MS,
    yieldTimeoutMs = DEFAULT_YIELD_TIMEOUT_MS,
    syncRetryAttempts = DEFAULT_SYNC_RETRY_ATTEMPTS,
    writeRetryAttempts = DEFAULT_WRITE_RETRY_ATTEMPTS,
    reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
    reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
    rateLimitReconnectBaseMs = DEFAULT_RATE_LIMIT_BASE_MS,
    retryTransientBaseMs = 1_200,
    retryRateLimitBaseMs = 3_500,
    retryMaxMs = 15_000,
  }) {
    this.oauth = oauth
    this.credentials = credentials
    this.clientFactory = clientFactory
    this.heartbeatIntervalMs = Math.max(50, Number(heartbeatIntervalMs) || DEFAULT_HEARTBEAT_MS)
    this.maxIdleTimeMs = Math.max(200, Number(maxIdleTimeMs) || DEFAULT_IDLE_MAX_MS)
    this.opTimeoutMs = Math.max(200, Number(opTimeoutMs) || DEFAULT_OP_TIMEOUT_MS)
    this.logoutTimeoutMs = Math.max(100, Number(logoutTimeoutMs) || DEFAULT_LOGOUT_TIMEOUT_MS)
    this.yieldTimeoutMs = Math.max(100, Number(yieldTimeoutMs) || DEFAULT_YIELD_TIMEOUT_MS)
    this.syncRetryAttempts = Math.max(1, Number(syncRetryAttempts) || DEFAULT_SYNC_RETRY_ATTEMPTS)
    this.writeRetryAttempts = Math.max(1, Number(writeRetryAttempts) || DEFAULT_WRITE_RETRY_ATTEMPTS)
    this.reconnectBaseMs = Math.max(50, Number(reconnectBaseMs) || DEFAULT_RECONNECT_BASE_MS)
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, Number(reconnectMaxMs) || DEFAULT_RECONNECT_MAX_MS)
    this.rateLimitReconnectBaseMs = Math.max(50, Number(rateLimitReconnectBaseMs) || DEFAULT_RATE_LIMIT_BASE_MS)
    this.retryTransientBaseMs = Math.max(20, Number(retryTransientBaseMs) || 1_200)
    this.retryRateLimitBaseMs = Math.max(20, Number(retryRateLimitBaseMs) || 3_500)
    this.retryMaxMs = Math.max(50, Number(retryMaxMs) || 15_000)

    this.sessions = new Map() // accountId -> ManagedImapSession
  }

  _getSession(account) {
    const id = account?.id
    if (!id) throw new Error('缺少邮箱账号 ID')
    let session = this.sessions.get(id)
    if (!session || session._disposed) {
      session = new ManagedImapSession(this, account)
      this.sessions.set(id, session)
    } else {
      session.updateAccount(account)
    }
    return session
  }

  async invalidateSession(accountId) {
    const session = this.sessions.get(accountId)
    if (!session) return
    this.sessions.delete(accountId)
    await session.dispose()
  }

  async dispose() {
    const list = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.all(list.map((s) => s.dispose().catch(() => {})))
  }

  async _resolveAuth(account, { forceRefreshOAuth = false } = {}) {
    const secrets = await this.credentials.get(account.id, { bypassCache: forceRefreshOAuth })
    let accessToken = ''
    if (isOAuthAccount(account)) {
      accessToken = await this.oauth.ensureAccessToken(account, { forceRefresh: forceRefreshOAuth })
    }
    return buildAuth(account, secrets, accessToken)
  }

  async _createImapClient(account, { persistent = false, forceRefreshOAuth = false } = {}) {
    if (!account.imap?.host) throw new Error('未配置 IMAP 服务器地址')
    const auth = await this._resolveAuth(account, { forceRefreshOAuth })
    // Keep socketTimeout comfortably larger than our NOOP heartbeat so imapflow's socket watchdog
    // never collides with our managed keep-alive loop.
    const socketTimeout = persistent ? Math.max(120_000, this.heartbeatIntervalMs * 2 + 30_000) : 60_000
    const config = {
      host: account.imap.host,
      port: Number(account.imap.port) || 993,
      secure: Boolean(account.imap.secure),
      auth,
      clientInfo: CLIENT_ID,
      logger: false,
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout,
      maxIdleTime: this.maxIdleTimeMs,
      disableAutoIdle: persistent,
      missingIdleCommand: 'NOOP',
      ...(isLocalhost(account.imap.host) && !account.imap.secure
        ? { tls: { rejectUnauthorized: false } }
        : {}),
    }
    const client = this.clientFactory ? this.clientFactory(config, account) : new (await getImapFlow())(config)
    // Prevent unhandled 'error' event crashes on abrupt remote disconnects
    client.on?.('error', () => {})
    return client
  }

  async _createSmtpTransporter(account, { forceRefreshOAuth = false } = {}) {
    if (!account.smtp?.host) throw new Error('未配置 SMTP 服务器地址')
    const auth = await this._resolveAuth(account, { forceRefreshOAuth })
    const smtpAuth = auth.accessToken
      ? { type: 'OAuth2', user: auth.user, accessToken: auth.accessToken }
      : { user: auth.user, pass: auth.pass }
    const nodemailer = await getNodemailer()
    return nodemailer.createTransport({
      host: account.smtp.host,
      port: Number(account.smtp.port) || 465,
      secure: Boolean(account.smtp.secure),
      auth: smtpAuth,
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      ...(isLocalhost(account.smtp.host) && !account.smtp.secure
        ? { ignoreTLS: true, tls: { rejectUnauthorized: false } }
        : {}),
    })
  }

  async testConnection(account) {
    const started = Date.now()
    const imap = await this._createImapClient(account, { persistent: false })
    let folderCount = 0
    let supportsIdle = false
    try {
      await imap.connect()
      supportsIdle = Boolean(imap.capabilities?.has?.('IDLE'))
      const list = await imap.list()
      folderCount = list.length
    } finally {
      await safeCloseClient(imap, this.logoutTimeoutMs)
    }

    let smtpOk = false
    let smtpWarning = ''
    if (account.smtp?.host) {
      const transporter = await this._createSmtpTransporter(account)
      try {
        await transporter.verify()
        smtpOk = true
      } catch (err) {
        smtpWarning = err?.message || String(err)
      } finally {
        transporter.close()
      }
    }

    return {
      ok: true,
      imapOk: true,
      smtpOk,
      smtpWarning,
      folderCount,
      supportsIdle,
      keepAliveMode: supportsIdle ? 'imap-idle' : 'noop-heartbeat',
      latencyMs: Date.now() - started,
    }
  }

  /**
   * Actively probe (or force-reconnect) an account's persistent IMAP session.
   */
  async probeAccount(account, { forceReconnect = false, checkInbox = true } = {}) {
    const session = this._getSession(account)
    session.nudgeWatch()
    return await session.probe({ forceReconnect, checkInbox })
  }

  /**
   * List folders and incrementally fetch recent/new messages + flag updates over the
   * account's single managed persistent session, with mid-sync folder checkpointing
   * and automatic retry on transient disconnects (`Unexpected close`, `ECONNRESET`, etc.).
   */
  async syncAccount(account, hooks) {
    const session = this._getSession(account)
    const stats = { foldersSynced: 0, messagesFetched: 0, flagsUpdated: 0 }
    const limitPerFolder = Math.max(10, Number(hooks.limitPerFolder || account.initialSyncLimit || 100))
    const completedFolderPaths = new Set()

    await session.runWithRetry(
      'syncAccount',
      async (client) => {
        const mailboxes = await client.list()
        const syncable = mailboxes.filter((mb) => {
          const flags = mb.flags instanceof Set ? [...mb.flags] : Array.isArray(mb.flags) ? mb.flags : []
          const lower = flags.map((f) => String(f).toLowerCase())
          return !lower.includes('\\noselect') && !lower.includes('\\nonexistent')
        })

        // Prioritize INBOX, Sent, Archive, Drafts, Trash, Junk, then custom folders
        const priority = (role) => {
          const order = { inbox: 1, sent: 2, archive: 3, drafts: 4, starred: 5, trash: 6, junk: 7, custom: 10, all: 15 }
          return order[role] ?? 12
        }
        const mapped = syncable
          .map((mb) => {
            const flags = mb.flags instanceof Set ? [...mb.flags] : Array.isArray(mb.flags) ? mb.flags : []
            const role = normalizeFolderRole(mb.path, mb.specialUse || '', flags)
            return { mb, role, flags }
          })
          // Skip Gmail's redundant All Mail / Important pseudo-folders by default when standard folders exist
          .filter((item) => item.role !== 'all')
          .sort((a, b) => priority(a.role) - priority(b.role))

        for (const { mb, role } of mapped) {
          if (completedFolderPaths.has(mb.path)) continue

          const folderRecord = await hooks.onFolder({
            path: mb.path,
            name: mb.name || mb.path,
            role,
            delimiter: mb.delimiter || '/',
          })

          // Skip syncing very noisy Spam/Trash deep histories on initial run; keep bounded
          const folderLimit = role === 'inbox' ? limitPerFolder : Math.min(limitPerFolder, 40)

          let lock
          try {
            lock = await client.getMailboxLock(mb.path)
          } catch (lockErr) {
            // Only skip folder-level server refusals (NO/BAD); rethrow connection drops so retry reconnects!
            if (!client.usable || (lockErr?.responseStatus !== 'NO' && lockErr?.responseStatus !== 'BAD')) {
              throw lockErr
            }
            continue
          }

          try {
            const box = client.mailbox
            const uidValidity = Number(box?.uidValidity || 0) || null
            const uidNext = Number(box?.uidNext || 0) || null
            const totalRemote = Number(box?.exists || 0)
            const highestModseq = box?.highestModseq ? String(box.highestModseq) : null

            if (folderRecord.uidValidity && uidValidity && Number(folderRecord.uidValidity) !== uidValidity) {
              hooks.onFolderReset(folderRecord.id)
            }

            if (totalRemote > 0) {
              const startSeq = Math.max(1, totalRemote - folderLimit + 1)
              const seqRange = `${startSeq}:${totalRemote}`
              const existingUids = hooks.getExistingUids(folderRecord.id)

              // Phase 1: Lightweight UID + flags scan over the recent window
              const toDownloadUids = []
              for await (const meta of client.fetch(seqRange, { uid: true, flags: true })) {
                const uid = Number(meta.uid)
                if (!uid) continue
                const flagArr = meta.flags instanceof Set ? [...meta.flags] : Array.isArray(meta.flags) ? meta.flags : []
                const isRead = flagArr.includes('\\Seen')
                const isStarred = flagArr.includes('\\Flagged')
                const prev = existingUids.get(uid)
                if (!prev) {
                  toDownloadUids.push(uid)
                } else if (prev.isRead !== isRead || prev.isStarred !== isStarred) {
                  hooks.onFlagUpdate(folderRecord, uid, { isRead, isStarred })
                  stats.flagsUpdated += 1
                }
              }

              // Phase 2: Fetch full RFC822 source only for newly discovered UIDs (in small batches)
              if (toDownloadUids.length > 0) {
                const batchSize = 15
                for (let i = 0; i < toDownloadUids.length; i += batchSize) {
                  const slice = toDownloadUids.slice(i, i + batchSize)
                  for await (const msg of client.fetch(slice, { uid: true, flags: true, internalDate: true, source: true }, { uid: true })) {
                    const flagArr = msg.flags instanceof Set ? [...msg.flags] : Array.isArray(msg.flags) ? msg.flags : []
                    const internalTs = msg.internalDate ? new Date(msg.internalDate).getTime() : Date.now()
                    await hooks.onMessage(folderRecord, {
                      uid: Number(msg.uid),
                      flags: flagArr,
                      internalDate: Number.isFinite(internalTs) ? internalTs : Date.now(),
                      source: Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source || ''),
                    })
                    stats.messagesFetched += 1
                  }
                }
              }
            }

            if (role === 'inbox') {
              session.lastInboxSnapshot = {
                uidValidity,
                uidNext,
                messages: totalRemote,
                unseen: session.lastInboxSnapshot?.unseen ?? null,
              }
            }

            await hooks.onFolderState(folderRecord.id, {
              uidValidity,
              uidNext,
              highestModseq,
              totalRemote,
            })
            completedFolderPaths.add(mb.path)
            stats.foldersSynced += 1
          } finally {
            try {
              lock.release()
            } catch {
              // ignore release errors after disconnect
            }
          }
        }
      },
      { maxAttempts: this.syncRetryAttempts },
    )

    return stats
  }

  async setFlags(account, folderPath, uidOrUids, { isRead, isStarred }) {
    const uidList = (Array.isArray(uidOrUids) ? uidOrUids : [uidOrUids])
      .map((u) => Number(u))
      .filter((u) => Number.isFinite(u) && u > 0)
    if (!uidList.length) return
    const uidRange = uidList.join(',')
    const session = this._getSession(account)

    await session.runWithRetry(
      'setFlags',
      async (client) => {
        const lock = await withTimeout(
          client.getMailboxLock(folderPath),
          this.opTimeoutMs,
          'KEEPALIVE_TIMEOUT',
          `Selecting ${folderPath} for setFlags timed out`,
        )
        try {
          if (isRead === true) {
            await withTimeout(
              client.messageFlagsAdd(uidRange, ['\\Seen'], { uid: true }),
              this.opTimeoutMs,
              'KEEPALIVE_TIMEOUT',
              'IMAP messageFlagsAdd(\\Seen) timed out',
            )
          } else if (isRead === false) {
            await withTimeout(
              client.messageFlagsRemove(uidRange, ['\\Seen'], { uid: true }),
              this.opTimeoutMs,
              'KEEPALIVE_TIMEOUT',
              'IMAP messageFlagsRemove(\\Seen) timed out',
            )
          }
          if (isStarred === true) {
            await withTimeout(
              client.messageFlagsAdd(uidRange, ['\\Flagged'], { uid: true }),
              this.opTimeoutMs,
              'KEEPALIVE_TIMEOUT',
              'IMAP messageFlagsAdd(\\Flagged) timed out',
            )
          } else if (isStarred === false) {
            await withTimeout(
              client.messageFlagsRemove(uidRange, ['\\Flagged'], { uid: true }),
              this.opTimeoutMs,
              'KEEPALIVE_TIMEOUT',
              'IMAP messageFlagsRemove(\\Flagged) timed out',
            )
          }
        } finally {
          try {
            lock.release()
          } catch {}
        }
      },
      { maxAttempts: this.writeRetryAttempts },
    )
  }

  async setFlagsBatch(account, folderPath, uids, flags) {
    return await this.setFlags(account, folderPath, uids, flags)
  }

  async moveMessage(account, sourceFolderPath, uid, targetFolderPath) {
    if (!uid || !targetFolderPath || sourceFolderPath === targetFolderPath) return { moved: false }
    const session = this._getSession(account)

    return await session.runWithRetry(
      'moveMessage',
      async (client) => {
        const lock = await withTimeout(
          client.getMailboxLock(sourceFolderPath),
          this.opTimeoutMs,
          'KEEPALIVE_TIMEOUT',
          `Selecting ${sourceFolderPath} for moveMessage timed out`,
        )
        try {
          const res = await withTimeout(
            client.messageMove(String(uid), targetFolderPath, { uid: true }),
            this.opTimeoutMs,
            'KEEPALIVE_TIMEOUT',
            'IMAP messageMove timed out',
          )
          const newUid = res?.uidMap ? [...res.uidMap.values()][0] ?? null : null
          return { moved: true, newUid }
        } finally {
          try {
            lock.release()
          } catch {}
        }
      },
      { maxAttempts: this.writeRetryAttempts },
    )
  }

  async sendMessage(account, { to, cc, bcc, subject, text, html, inReplyTo, references, attachments = [] }, sentFolderPath = '') {
    const from = account.name ? `"${account.name.replace(/"/g, '')}" <${account.email}>` : account.email
    const mailOptions = {
      from,
      to: (to || []).map((a) => (a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address)),
      ...(cc?.length ? { cc: cc.map((a) => (a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address)) } : {}),
      ...(bcc?.length ? { bcc: bcc.map((a) => (a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address)) } : {}),
      subject: subject || '(无主题)',
      text: text || '',
      html: html || undefined,
      ...(inReplyTo ? { inReplyTo: inReplyTo.startsWith('<') ? inReplyTo : `<${inReplyTo}>` } : {}),
      ...(references?.length
        ? { references: references.map((r) => (r.startsWith('<') ? r : `<${r}>`)).join(' ') }
        : {}),
      attachments: attachments.map((att) => ({
        filename: att.filename,
        content: att.content,
        contentType: att.mimeType,
      })),
    }

    let info
    let retriedOAuth = false
    for (;;) {
      const transporter = await this._createSmtpTransporter(account, { forceRefreshOAuth: retriedOAuth })
      try {
        info = await transporter.sendMail(mailOptions)
        break
      } catch (err) {
        if (!retriedOAuth && isOAuthAccount(account) && classifyImapError(err).kind === 'auth') {
          retriedOAuth = true
          continue
        }
        throw err
      } finally {
        transporter.close()
      }
    }

    // Best-effort IMAP APPEND into Sent folder over the account's existing persistent session
    // (skip for Gmail which auto-copies SMTP sends into Sent Mail)
    const isGmail = /gmail\.com$/i.test(account.smtp?.host || '')
    if (sentFolderPath && !isGmail && account.imap?.host) {
      try {
        const MailComposer = (await import('nodemailer/lib/mail-composer/index.js')).default
        const raw = await new MailComposer({ ...mailOptions, messageId: info.messageId }).compile().build()
        const session = this._getSession(account)
        await session.runWithRetry(
          'appendSent',
          async (client) => {
            await withTimeout(
              client.append(sentFolderPath, raw, ['\\Seen']),
              this.opTimeoutMs,
              'KEEPALIVE_TIMEOUT',
              'IMAP append to Sent folder timed out',
            )
          },
          { maxAttempts: 2 },
        )
      } catch {
        // Non-fatal: SMTP already succeeded
      }
    }

    return {
      messageId: info.messageId || '',
      accepted: info.accepted || [],
      rejected: info.rejected || [],
      response: info.response || '',
    }
  }

  /**
   * Open the managed single-connection keep-alive watcher on INBOX.
   * Automatically picks RFC 2177 IDLE (with maxIdleTime + NOOP probe + watchdog)
   * or active NOOP + STATUS heartbeat (for Coremail, QQ Mail, etc.).
   * Returns an async stop function.
   */
  watchInbox(account, onChange, onError = () => {}, onHealth = () => {}) {
    const session = this._getSession(account)
    return session.startWatch({ onChange, onError, onHealth })
  }
}
