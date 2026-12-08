/**
 * AgentDesktopNotifier — Bridges real-time `AgentHub` activity (`running`, `waiting` for
 * approval/input, `review` on completed turn, `failed` on error, `idle`) to the local macOS
 * floating pet companion (`LibraryQuickClip.app`) via its token-authenticated loopback
 * `RecorderBridgeServer` (`POST /agent/status`).
 *
 * Best-effort & non-blocking: silently no-ops when the desktop assistant is offline,
 * running on a non-macOS host, or running an older bridge build without `/agent/status`.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const PROVIDER_DISPLAY_NAMES = Object.freeze({
  dsh: 'DSH',
  codex: 'Codex',
  antigravity: 'Antigravity',
  'chatgpt-web': 'ChatGPT',
})

async function readJsonOrNull(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

function providerShortLabel(providerId = '') {
  const clean = String(providerId || '').trim().toLowerCase()
  return PROVIDER_DISPLAY_NAMES[clean] || (clean ? clean.toUpperCase() : 'Agent')
}

export class AgentDesktopNotifier {
  /**
   * @param {{
   *   libraryRoot: string,
   *   platform?: string,
   *   homeDir?: string,
   *   bridgeFile?: string,
   *   fetchImpl?: typeof fetch,
   *   killImpl?: (pid: number, sig: number) => void,
   *   debounceMs?: number,
   *   requestTimeoutMs?: number,
   *   reviewWindowMs?: number,
   *   failedWindowMs?: number,
   * }} options
   */
  constructor({
    libraryRoot,
    platform = process.platform,
    homeDir = homedir(),
    bridgeFile = '',
    fetchImpl = globalThis.fetch,
    killImpl = (pid, sig) => process.kill(pid, sig),
    debounceMs = 120,
    requestTimeoutMs = 1600,
    reviewWindowMs = 18_000,
    failedWindowMs = 10_000,
  }) {
    this.libraryRoot = resolve(libraryRoot || process.cwd())
    this.platform = platform
    this.homeDir = resolve(homeDir)
    this.bridgeFile = resolve(
      bridgeFile || join(this.libraryRoot, 'data/runtime/meetings/recorder-bridge.json'),
    )
    this.fetchImpl = fetchImpl
    this.killImpl = killImpl
    this.debounceMs = Math.max(0, Number(debounceMs) || 0)
    this.requestTimeoutMs = Math.max(200, Number(requestTimeoutMs) || 1600)
    this.reviewWindowMs = Math.max(1000, Number(reviewWindowMs) || 18_000)
    this.failedWindowMs = Math.max(1000, Number(failedWindowMs) || 10_000)

    this._hub = null
    this._unsubscribe = null
    this._pushTimer = null
    this._inflight = new Set()
    this._recentOutcome = null // { state: 'review' | 'failed', sessionKey, providerId, label, detail, expiresAt, updatedAtMs }
    this._lastPushedKey = ''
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

  getSnapshot(nowMs = Date.now()) {
    const hub = this._hub
    if (!hub || hub.disposed) {
      return {
        state: 'idle',
        runningCount: 0,
        waitingCount: 0,
        sessionKey: '',
        providerId: '',
        label: '',
        detail: '',
        updatedAtMs: nowMs,
      }
    }

    const pendingList = hub.pendingRequests ? [...hub.pendingRequests.values()] : []
    const activeRuns = hub.activeRuns ? [...hub.activeRuns.values()] : []

    const waitingRuns = activeRuns.filter(
      (r) => r.status === 'waiting_approval' || r.status === 'waiting_input',
    )
    const waitingCount = Math.max(pendingList.length, waitingRuns.length)
    const runningRuns = activeRuns.filter((r) => r.status === 'running')
    const runningCount = runningRuns.length

    if (waitingCount > 0) {
      const primary = pendingList[0] || waitingRuns[0]
      const providerId = String(primary?.providerId || '')
      const isInput = primary?.kind === 'user_input' || primary?.status === 'waiting_input'
      const pName = providerShortLabel(providerId)
      const label = waitingCount > 1
        ? `${waitingCount} 项待确认`
        : isInput
          ? `${pName} 等你回复`
          : `${pName} 待审批`
      return {
        state: 'waiting',
        runningCount,
        waitingCount,
        sessionKey: String(primary?.sessionKey || ''),
        providerId,
        label,
        detail: String(primary?.title || primary?.prompt || ''),
        updatedAtMs: nowMs,
      }
    }

    if (runningCount > 0) {
      const primary = runningRuns[runningRuns.length - 1]
      const providerId = String(primary?.providerId || '')
      const pName = providerShortLabel(providerId)
      const label = runningCount > 1 ? `${runningCount} 个 Agent 工作中…` : `${pName} 工作中…`
      return {
        state: 'running',
        runningCount,
        waitingCount: 0,
        sessionKey: String(primary?.sessionKey || ''),
        providerId,
        label,
        detail: '',
        updatedAtMs: nowMs,
      }
    }

    if (this._recentOutcome && nowMs < this._recentOutcome.expiresAt) {
      return {
        state: this._recentOutcome.state,
        runningCount: 0,
        waitingCount: 0,
        sessionKey: this._recentOutcome.sessionKey,
        providerId: this._recentOutcome.providerId,
        label: this._recentOutcome.label,
        detail: this._recentOutcome.detail,
        updatedAtMs: this._recentOutcome.updatedAtMs,
      }
    }

    if (this._recentOutcome && nowMs >= this._recentOutcome.expiresAt) {
      this._recentOutcome = null
    }

    return {
      state: 'idle',
      runningCount: 0,
      waitingCount: 0,
      sessionKey: '',
      providerId: '',
      label: '',
      detail: '',
      updatedAtMs: nowMs,
    }
  }

  async push(snapshot = null) {
    if (this._disposed) return { delivered: false, reason: 'disposed' }
    const info = await this._readBridgeInfo()
    if (!info) return { delivered: false, reason: 'offline' }

    const payload = snapshot || this.getSnapshot()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.requestTimeoutMs)
    timer.unref?.()
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${info.port}/agent/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Recorder-Token': info.token,
        },
        body: JSON.stringify(payload),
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

  _schedulePush(force = false) {
    if (this._disposed || !this._hub) return
    if (this._pushTimer) {
      clearTimeout(this._pushTimer)
      this._pushTimer = null
    }
    const run = () => {
      this._pushTimer = null
      if (this._disposed || !this._hub || this._hub.disposed) return
      const snap = this.getSnapshot()
      const dedupKey = `${snap.state}|${snap.runningCount}|${snap.waitingCount}|${snap.sessionKey}|${snap.label}`
      if (!force && dedupKey === this._lastPushedKey) return
      this._lastPushedKey = dedupKey
      this._track(this.push(snap).catch(() => ({ delivered: false })))
    }
    if (this.debounceMs <= 0) {
      run()
      return
    }
    this._pushTimer = setTimeout(run, this.debounceMs)
    this._pushTimer.unref?.()
  }

  attach(hub) {
    this.detach()
    this._hub = hub
    this._unsubscribe = hub.subscribe((ev) => {
      if (this._disposed || !ev) return
      const type = ev.type
      const payload = ev.payload || {}

      if (type === 'interaction.requested' || type === 'interaction.resolved') {
        this._schedulePush(true)
        return
      }

      if (type === 'session.event') {
        const inner = payload.event || {}
        const innerType = inner.type
        if (innerType === 'turn.started') {
          this._recentOutcome = null
          this._schedulePush(false)
        } else if (innerType === 'turn.completed') {
          const nowMs = Date.now()
          const pName = providerShortLabel(payload.providerId)
          const status = String(inner.status || 'completed')
          if (status === 'failed') {
            this._recentOutcome = {
              state: 'failed',
              sessionKey: String(payload.sessionKey || ''),
              providerId: String(payload.providerId || ''),
              label: `${pName} 任务出错`,
              detail: String(inner.error?.message || inner.error || ''),
              expiresAt: nowMs + this.failedWindowMs,
              updatedAtMs: nowMs,
            }
          } else if (status === 'completed') {
            this._recentOutcome = {
              state: 'review',
              sessionKey: String(payload.sessionKey || ''),
              providerId: String(payload.providerId || ''),
              label: `${pName} 已完成 · 待查看`,
              detail: '',
              expiresAt: nowMs + this.reviewWindowMs,
              updatedAtMs: nowMs,
            }
          }
          this._schedulePush(true)
        } else if (innerType === 'session.status') {
          this._schedulePush(false)
        }
      }
    })
  }

  detach() {
    if (this._pushTimer) {
      clearTimeout(this._pushTimer)
      this._pushTimer = null
    }
    this._unsubscribe?.()
    this._unsubscribe = null
    this._hub = null
  }

  async flush() {
    if (this._pushTimer) {
      clearTimeout(this._pushTimer)
      this._pushTimer = null
      if (!this._disposed && this._hub && !this._hub.disposed) {
        const snap = this.getSnapshot()
        this._lastPushedKey = `${snap.state}|${snap.runningCount}|${snap.waitingCount}|${snap.sessionKey}|${snap.label}`
        await this.push(snap).catch(() => {})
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
