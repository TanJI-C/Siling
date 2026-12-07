/**
 * MailDesktopNotifier — Bridges real-time `MailHub` events (`mail.new`, `messages.changed`,
 * `sync.completed`, etc.) to the local macOS floating dock (`LibraryQuickClip.app`) via its
 * token-authenticated loopback `RecorderBridgeServer` (`POST /mail/notify`).
 *
 * Best-effort & non-blocking: silently no-ops when the desktop assistant is not running,
 * disabled via `mailNotificationsEnabled: false`, or running an older bridge build.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

async function readJsonOrNull(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

export class MailDesktopNotifier {
  /**
   * @param {{
   *   libraryRoot: string,
   *   platform?: string,
   *   homeDir?: string,
   *   configFile?: string,
   *   bridgeFile?: string,
   *   fetchImpl?: typeof fetch,
   *   killImpl?: (pid: number, sig: number) => void,
   *   badgeDebounceMs?: number,
   *   requestTimeoutMs?: number,
   * }} options
   */
  constructor({
    libraryRoot,
    platform = process.platform,
    homeDir = homedir(),
    configFile = '',
    bridgeFile = '',
    fetchImpl = globalThis.fetch,
    killImpl = (pid, sig) => process.kill(pid, sig),
    badgeDebounceMs = 150,
    requestTimeoutMs = 1800,
  }) {
    this.libraryRoot = resolve(libraryRoot || process.cwd())
    this.platform = platform
    this.homeDir = resolve(homeDir)
    this.configFile = resolve(configFile || join(this.homeDir, '.library-quick-clip.json'))
    this.bridgeFile = resolve(
      bridgeFile || join(this.libraryRoot, 'data/runtime/meetings/recorder-bridge.json'),
    )
    this.fetchImpl = fetchImpl
    this.killImpl = killImpl
    this.badgeDebounceMs = Math.max(0, Number(badgeDebounceMs) || 0)
    this.requestTimeoutMs = Math.max(200, Number(requestTimeoutMs) || 1800)

    this._unsubscribe = null
    this._hub = null
    this._badgeTimer = null
    this._inflight = new Set()
    this._disposed = false
  }

  _isPidAlive(pid) {
    if (!pid || !Number.isFinite(Number(pid))) return false
    try {
      this.killImpl(Number(pid), 0)
      return true
    } catch (err) {
      return err?.code === 'EPERM'
    }
  }

  async _readBridgeInfo() {
    if (this.platform !== 'darwin') return null
    const info = await readJsonOrNull(this.bridgeFile)
    if (!info || !info.port || !info.token) return null
    if (info.pid && !this._isPidAlive(info.pid)) return null
    return info
  }

  async _isNotificationsEnabled() {
    const cfg = await readJsonOrNull(this.configFile)
    if (!cfg || typeof cfg !== 'object') return true
    if (typeof cfg.mailNotificationsEnabled === 'boolean') {
      return cfg.mailNotificationsEnabled
    }
    return true
  }

  async push(payload) {
    if (this._disposed) return { delivered: false, reason: 'disposed' }
    const info = await this._readBridgeInfo()
    if (!info) return { delivered: false, reason: 'offline' }

    const effectivePayload = { ...payload }
    if (effectivePayload.kind === 'new_mail') {
      const enabled = await this._isNotificationsEnabled()
      if (!enabled) {
        effectivePayload.kind = 'badge'
      }
    }

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.requestTimeoutMs)
    timer.unref?.()
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${info.port}/mail/notify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Recorder-Token': info.token,
        },
        body: JSON.stringify(effectivePayload),
        signal: ctrl.signal,
      })
      return { delivered: res.ok, status: res.status }
    } catch {
      return { delivered: false, reason: 'unreachable' }
    } finally {
      clearTimeout(timer)
    }
  }

  _track(promise) {
    this._inflight.add(promise)
    promise.finally(() => this._inflight.delete(promise))
    return promise
  }

  _scheduleBadgeSync() {
    if (this._disposed || !this._hub) return
    if (this._badgeTimer) {
      clearTimeout(this._badgeTimer)
      this._badgeTimer = null
    }
    const run = () => {
      this._badgeTimer = null
      if (this._disposed || !this._hub || this._hub.disposed || !this._hub.store?.db) return
      let summary
      try {
        summary = this._hub.getBadgeSummary()
      } catch {
        return
      }
      this._track(
        this.push({
          kind: 'badge',
          unreadCount: summary.inboxUnread,
          unreadTotal: summary.unreadTotal,
          latest: summary.latestUnread || null,
        }).catch(() => ({ delivered: false })),
      )
    }
    if (this.badgeDebounceMs <= 0) {
      run()
      return
    }
    this._badgeTimer = setTimeout(run, this.badgeDebounceMs)
    this._badgeTimer.unref?.()
  }

  attach(hub) {
    this.detach()
    this._hub = hub
    this._unsubscribe = hub.subscribe((ev) => {
      if (this._disposed || !ev) return
      if (ev.type === 'mail.new') {
        if (this._badgeTimer) {
          clearTimeout(this._badgeTimer)
          this._badgeTimer = null
        }
        const counts = ev.counts || hub.store.getUnifiedCounts()
        this._track(
          this.push({
            kind: 'new_mail',
            unreadCount: Number(counts?.inboxUnread || 0),
            unreadTotal: Number(counts?.unreadTotal || 0),
            newCount: Number(ev.newCount || 1),
            accountId: ev.accountId || '',
            accountName: ev.accountName || '',
            accountEmail: ev.accountEmail || '',
            accountColor: ev.accountColor || '#2563eb',
            latest: ev.latest || null,
          }).catch(() => ({ delivered: false })),
        )
      } else if (
        ev.type === 'messages.changed' ||
        ev.type === 'sync.completed' ||
        ev.type === 'account.deleted' ||
        ev.type === 'triage.resolved'
      ) {
        this._scheduleBadgeSync()
      }
    })
    // Push initial unread badge snapshot right after attaching so an already-running dock syncs immediately
    this._scheduleBadgeSync()
  }

  detach() {
    if (this._badgeTimer) {
      clearTimeout(this._badgeTimer)
      this._badgeTimer = null
    }
    this._unsubscribe?.()
    this._unsubscribe = null
    this._hub = null
  }

  async flush() {
    if (this._badgeTimer) {
      clearTimeout(this._badgeTimer)
      this._badgeTimer = null
      if (!this._disposed && this._hub && !this._hub.disposed && this._hub.store?.db) {
        let summary = null
        try {
          summary = this._hub.getBadgeSummary()
        } catch {
          summary = null
        }
        if (summary) {
          await this.push({
            kind: 'badge',
            unreadCount: summary.inboxUnread,
            unreadTotal: summary.unreadTotal,
            latest: summary.latestUnread || null,
          }).catch(() => {})
        }
      }
    }
    if (this._inflight.size > 0) {
      await Promise.all([...this._inflight])
    }
  }

  dispose() {
    this._disposed = true
    this.detach()
  }
}
