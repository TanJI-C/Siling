/**
 * AgentHub Per-Session FIFO Message Queue, Preemption & Auto-Drain Engine.
 */

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { parseSessionKey } from './contract.mjs'
import { normalizeQuoteList } from './quotes.mjs'

const MAX_QUEUED_MESSAGES_PER_SESSION = 50
export const QUEUE_DRAIN_DELAY_MS = 40

class _hubQueueMethods {
  _serializeQueuedMessage(item) {
    if (!item || typeof item !== 'object') return null
    const quotes = normalizeQuoteList(item.quotes)
    return {
      id: item.id,
      text: String(item.text || ''),
      displayText: typeof item.displayText === 'string' ? item.displayText : String(item.text || ''),
      attachments: (Array.isArray(item.attachments) ? item.attachments : [])
        .map((att) => this._enrichAttachment(att))
        .filter(Boolean),
      references: Array.isArray(item.references) ? item.references : [],
      ...(quotes.length > 0 ? { quotes } : {}),
      createdAt: item.createdAt || new Date().toISOString(),
    }
  }

  getQueuedMessages(sessionKey) {
    if (!sessionKey) return []
    const list = this.messageQueues.get(sessionKey)
    if (!Array.isArray(list) || list.length === 0) return []
    return list.map((it) => this._serializeQueuedMessage(it)).filter(Boolean)
  }

  _hasBlockingPendingRequest(sessionKey) {
    for (const req of this.pendingRequests.values()) {
      if (req.sessionKey === sessionKey && !req.nextTurnReply) return true
    }
    return false
  }

  _hasAnyPendingRequest(sessionKey) {
    for (const req of this.pendingRequests.values()) {
      if (req.sessionKey === sessionKey) return true
    }
    return false
  }

  isSessionBusy(sessionKey) {
    if (!sessionKey) return false
    if (
      this.activeRuns.has(sessionKey) ||
      this._drainingQueues.has(sessionKey) ||
      this._preemptingSessions.has(sessionKey) ||
      this._sendingSessions.has(sessionKey) ||
      this._hasBlockingPendingRequest(sessionKey)
    ) {
      return true
    }
    const live = this.liveSessions.get(sessionKey)
    return live?.status === 'running' || live?.status === 'waiting_approval'
  }

  _hasActiveProviderRun(sessionKey) {
    if (!sessionKey) return false
    if (this.activeRuns.has(sessionKey) || this._hasBlockingPendingRequest(sessionKey)) {
      return true
    }
    const live = this.liveSessions.get(sessionKey)
    return live?.status === 'running' || live?.status === 'waiting_approval'
  }

  _resolvePreemptWaiter(sessionKey, reason = 'completed') {
    const waiter = this._preemptingSessions.get(sessionKey)
    if (!waiter || waiter.settled) return
    waiter.settled = true
    if (waiter.timer) {
      clearTimeout(waiter.timer)
      waiter.timer = null
    }
    waiter.resolve(reason)
  }

  async _interruptAndWaitForIdle(sessionKey, { timeoutMs } = {}) {
    if (!sessionKey) throw new Error('缺少 sessionKey')
    if (this._preemptingSessions.has(sessionKey)) {
      throw new Error('正在插队切换任务，请稍候…')
    }
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    if (!meta.capabilities.interrupt || typeof provider.interrupt !== 'function') {
      throw new Error(`Provider "${providerId}" 不支持打断当前任务进行插队`)
    }
    this._cancelQueueDrain(sessionKey)
    if (!this._hasActiveProviderRun(sessionKey)) {
      return { interrupted: false }
    }

    const effectiveTimeout =
      typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : this.preemptTimeoutMs
    let resolveWaiter
    let rejectWaiter
    const settledPromise = new Promise((resolve, reject) => {
      resolveWaiter = resolve
      rejectWaiter = reject
    })
    const waiter = {
      resolve: resolveWaiter,
      reject: rejectWaiter,
      settled: false,
      timer: null,
    }
    waiter.timer = setTimeout(() => {
      if (waiter.settled) return
      waiter.settled = true
      waiter.timer = null
      waiter.reject(new Error('等待当前任务停止超时，请手动停止后再发送'))
    }, effectiveTimeout)
    waiter.timer.unref?.()
    this._preemptingSessions.set(sessionKey, waiter)

    try {
      await provider.interrupt(nativeSessionId, { targetId })
      if (!waiter.settled && !this._hasActiveProviderRun(sessionKey)) {
        this._resolvePreemptWaiter(sessionKey, 'interrupted')
      }
      await settledPromise
      return { interrupted: true }
    } finally {
      if (waiter.timer) {
        clearTimeout(waiter.timer)
        waiter.timer = null
      }
      if (this._preemptingSessions.get(sessionKey) === waiter) {
        this._preemptingSessions.delete(sessionKey)
      }
    }
  }

  _emitQueueUpdated(sessionKey, extra = {}) {
    const queue = this.getQueuedMessages(sessionKey)
    const live = this.liveSessions.get(sessionKey)
    if (live) {
      live.queuedMessages = queue
      live.queuedCount = queue.length
    }
    this.emitEvent('session.queue', {
      sessionKey,
      queue,
      ...extra,
    })
    return queue
  }

  _cancelQueueDrain(sessionKey) {
    const timer = this._queueDrainTimers.get(sessionKey)
    if (timer) {
      clearTimeout(timer)
      this._queueDrainTimers.delete(sessionKey)
    }
  }

  _scheduleQueueDrain(sessionKey, delayMs = QUEUE_DRAIN_DELAY_MS) {
    if (this.disposed || !sessionKey) return
    this._cancelQueueDrain(sessionKey)
    const timer = setTimeout(() => {
      this._queueDrainTimers.delete(sessionKey)
      void this._drainNextQueuedMessage(sessionKey)
    }, Math.max(0, delayMs))
    timer.unref?.()
    this._queueDrainTimers.set(sessionKey, timer)
  }

  async _drainNextQueuedMessage(sessionKey) {
    if (this.disposed || !sessionKey) return
    if (
      this._drainingQueues.has(sessionKey) ||
      this._preemptingSessions.has(sessionKey) ||
      this.activeRuns.has(sessionKey) ||
      this._sendingSessions.has(sessionKey) ||
      this._hasAnyPendingRequest(sessionKey)
    ) {
      return
    }
    const list = this.messageQueues.get(sessionKey)
    if (!Array.isArray(list) || list.length === 0) return

    const next = list.shift()
    if (list.length === 0) this.messageQueues.delete(sessionKey)
    this._emitQueueUpdated(sessionKey)

    this._drainingQueues.add(sessionKey)
    let res = null
    try {
      res = await this.sendPrompt(sessionKey, next)
    } catch (err) {
      const current = this.messageQueues.get(sessionKey) || []
      current.unshift(next)
      this.messageQueues.set(sessionKey, current)
      const msg = err?.message || String(err)
      this.recordDiagnostic('queue', 'error', `Queued message dispatch failed for ${sessionKey}: ${msg}`)
      this._emitQueueUpdated(sessionKey, { error: msg })
    } finally {
      this._drainingQueues.delete(sessionKey)
    }

    if (
      res?.command &&
      !this.disposed &&
      !this.activeRuns.has(sessionKey) &&
      !this._hasAnyPendingRequest(sessionKey) &&
      !this._queueDrainTimers.has(sessionKey) &&
      (this.messageQueues.get(sessionKey)?.length || 0) > 0
    ) {
      this._scheduleQueueDrain(sessionKey, QUEUE_DRAIN_DELAY_MS)
    }
  }

  async enqueuePrompt(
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
      forceQueue = false,
      position = 'back',
    } = {},
  ) {
    const { providerId } = parseSessionKey(sessionKey)
    this._getProvider(providerId)

    const cleanText = String(text || '').trim()
    const cleanAtts = Array.isArray(attachments) ? attachments : []
    const cleanRefs = Array.isArray(references) ? references : []
    const cleanQuotes = normalizeQuoteList(quotes)
    if (!cleanText && cleanAtts.length === 0 && cleanRefs.length === 0 && cleanQuotes.length === 0) {
      throw new Error('消息内容不能为空')
    }

    const existing = this.messageQueues.get(sessionKey) || []
    if (!forceQueue && existing.length === 0 && !this.isSessionBusy(sessionKey) && !this._hasAnyPendingRequest(sessionKey)) {
      const res = await this.sendPrompt(sessionKey, {
        text: cleanText,
        displayText,
        attachments: cleanAtts,
        references: cleanRefs,
        quotes: cleanQuotes,
        model,
        effort,
        mode,
        sandbox,
        workspaceOrigin,
        workspaceContext,
      })
      return {
        sessionKey,
        queued: false,
        dispatched: true,
        queue: this.getQueuedMessages(sessionKey),
        ...res,
      }
    }

    if (existing.length >= MAX_QUEUED_MESSAGES_PER_SESSION) {
      throw new Error(`当前会话待发队列已满（最多 ${MAX_QUEUED_MESSAGES_PER_SESSION} 条）`)
    }

    const item = {
      id: randomUUID(),
      sessionKey,
      text: cleanText,
      displayText: typeof displayText === 'string' ? displayText : undefined,
      attachments: cleanAtts,
      references: cleanRefs,
      quotes: cleanQuotes,
      model,
      effort,
      mode,
      sandbox,
      workspaceOrigin,
      workspaceContext,
      createdAt: new Date().toISOString(),
    }
    if (position === 'front') {
      existing.unshift(item)
    } else {
      existing.push(item)
    }
    this.messageQueues.set(sessionKey, existing)
    const queue = this._emitQueueUpdated(sessionKey)
    return {
      sessionKey,
      queued: true,
      item: this._serializeQueuedMessage(item),
      queue,
    }
  }

  removeQueuedPrompt(sessionKey, itemId) {
    if (!sessionKey) throw new Error('缺少 sessionKey')
    const list = this.messageQueues.get(sessionKey)
    if (!Array.isArray(list) || list.length === 0) {
      return { ok: true, sessionKey, removed: null, queue: [] }
    }
    const idx = list.findIndex((it) => it.id === itemId)
    if (idx < 0) {
      return { ok: true, sessionKey, removed: null, queue: this.getQueuedMessages(sessionKey) }
    }
    const [removed] = list.splice(idx, 1)
    if (list.length === 0) {
      this.messageQueues.delete(sessionKey)
      this._cancelQueueDrain(sessionKey)
    }
    const queue = this._emitQueueUpdated(sessionKey)
    return {
      ok: true,
      sessionKey,
      removed: this._serializeQueuedMessage(removed),
      queue,
    }
  }

  updateQueuedPrompt(sessionKey, itemId, { text, attachments, references, quotes } = {}) {
    if (!sessionKey) throw new Error('缺少 sessionKey')
    const list = this.messageQueues.get(sessionKey)
    const item = Array.isArray(list) ? list.find((it) => it.id === itemId) : null
    if (!item) throw new Error('未找到对应的排队消息')

    const nextText = text !== undefined ? String(text || '').trim() : item.text
    const nextAtts = Array.isArray(attachments) ? attachments : item.attachments
    const nextRefs = Array.isArray(references) ? references : item.references
    const nextQuotes = Array.isArray(quotes) ? normalizeQuoteList(quotes) : normalizeQuoteList(item.quotes)
    if (
      !nextText &&
      (!nextAtts || nextAtts.length === 0) &&
      (!nextRefs || nextRefs.length === 0) &&
      nextQuotes.length === 0
    ) {
      throw new Error('消息内容不能为空')
    }
    item.text = nextText
    if (text !== undefined) item.displayText = nextText
    if (Array.isArray(attachments)) item.attachments = nextAtts
    if (Array.isArray(references)) item.references = nextRefs
    if (Array.isArray(quotes)) item.quotes = nextQuotes
    const queue = this._emitQueueUpdated(sessionKey)
    return {
      ok: true,
      sessionKey,
      item: this._serializeQueuedMessage(item),
      queue,
    }
  }

  reorderQueuedPrompt(sessionKey, itemId, toIndex = 0) {
    if (!sessionKey) throw new Error('缺少 sessionKey')
    const list = this.messageQueues.get(sessionKey)
    if (!Array.isArray(list) || list.length <= 1) {
      return { ok: true, sessionKey, queue: this.getQueuedMessages(sessionKey) }
    }
    const fromIdx = list.findIndex((it) => it.id === itemId)
    if (fromIdx < 0) {
      return { ok: true, sessionKey, queue: this.getQueuedMessages(sessionKey) }
    }
    const clamped = Math.max(0, Math.min(list.length - 1, Number(toIndex) || 0))
    if (clamped !== fromIdx) {
      const [moved] = list.splice(fromIdx, 1)
      list.splice(clamped, 0, moved)
    }
    const queue = this._emitQueueUpdated(sessionKey)
    return { ok: true, sessionKey, queue }
  }

  clearQueuedPrompts(sessionKey) {
    if (!sessionKey) throw new Error('缺少 sessionKey')
    this._cancelQueueDrain(sessionKey)
    this.messageQueues.delete(sessionKey)
    const queue = this._emitQueueUpdated(sessionKey)
    return { ok: true, sessionKey, queue }
  }

  async preemptPrompt(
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
    if (!sessionKey) throw new Error('缺少 sessionKey')
    const { providerId } = parseSessionKey(sessionKey)
    this._getProvider(providerId)

    const cleanText = String(text || '').trim()
    const cleanAtts = Array.isArray(attachments) ? attachments : []
    const cleanRefs = Array.isArray(references) ? references : []
    const cleanQuotes = normalizeQuoteList(quotes)
    if (!cleanText && cleanAtts.length === 0 && cleanRefs.length === 0 && cleanQuotes.length === 0) {
      throw new Error('消息内容不能为空')
    }
    if (this._preemptingSessions.has(sessionKey)) {
      throw new Error('正在插队切换任务，请稍候…')
    }

    const payload = {
      text: cleanText,
      displayText,
      attachments: cleanAtts,
      references: cleanRefs,
      quotes: cleanQuotes,
      model,
      effort,
      mode,
      sandbox,
      workspaceOrigin,
      workspaceContext,
    }

    this._cancelQueueDrain(sessionKey)
    const wasBusy = this._hasActiveProviderRun(sessionKey)
    this._drainingQueues.add(sessionKey)
    let res = null
    try {
      if (wasBusy) {
        await this._interruptAndWaitForIdle(sessionKey)
      }
      res = await this.sendPrompt(sessionKey, payload)
    } finally {
      this._drainingQueues.delete(sessionKey)
    }

    if (
      res?.command &&
      !this.disposed &&
      !this.activeRuns.has(sessionKey) &&
      !this._hasAnyPendingRequest(sessionKey) &&
      !this._queueDrainTimers.has(sessionKey) &&
      (this.messageQueues.get(sessionKey)?.length || 0) > 0
    ) {
      this._scheduleQueueDrain(sessionKey, QUEUE_DRAIN_DELAY_MS)
    }

    return {
      ok: true,
      sessionKey,
      preempted: wasBusy,
      dispatched: true,
      queue: this.getQueuedMessages(sessionKey),
      ...res,
    }
  }

  async sendQueuedPromptNow(sessionKey, itemId = '', { mode = 'auto' } = {}) {
    if (!sessionKey) throw new Error('缺少 sessionKey')
    const list = this.messageQueues.get(sessionKey)
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error('队列中没有可发送的消息')
    }
    const idx = itemId ? list.findIndex((it) => it.id === itemId) : 0
    if (idx < 0) throw new Error('未找到对应的排队消息')

    const { providerId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    const busy = this.isSessionBusy(sessionKey)

    if (busy) {
      const supportsSteer = Boolean(meta.capabilities.steerWhileRunning) && typeof provider.steer === 'function'
      const supportsInterrupt = Boolean(meta.capabilities.interrupt) && typeof provider.interrupt === 'function'
      const wantSteer = mode === 'steer' || (mode === 'auto' && supportsSteer)
      const wantPreempt =
        mode === 'preempt' || mode === 'interrupt' || (mode === 'auto' && !supportsSteer && supportsInterrupt)

      if (wantSteer) {
        const [item] = list.splice(idx, 1)
        if (list.length === 0) this.messageQueues.delete(sessionKey)
        this._emitQueueUpdated(sessionKey)
        try {
          await this.steerSession(sessionKey, item)
        } catch (err) {
          const cur = this.messageQueues.get(sessionKey) || []
          cur.splice(Math.min(idx, cur.length), 0, item)
          this.messageQueues.set(sessionKey, cur)
          this._emitQueueUpdated(sessionKey)
          throw err
        }
        return { ok: true, sessionKey, steered: true, queue: this.getQueuedMessages(sessionKey) }
      }

      if (wantPreempt) {
        if (!supportsInterrupt) {
          throw new Error(`Provider "${providerId}" 不支持打断当前任务进行插队`)
        }
        if (this._preemptingSessions.has(sessionKey)) {
          throw new Error('正在插队切换任务，请稍候…')
        }
        this._cancelQueueDrain(sessionKey)
        const [item] = list.splice(idx, 1)
        if (list.length === 0) this.messageQueues.delete(sessionKey)
        this._emitQueueUpdated(sessionKey)

        this._drainingQueues.add(sessionKey)
        let res = null
        try {
          await this._interruptAndWaitForIdle(sessionKey)
          res = await this.sendPrompt(sessionKey, item)
        } catch (err) {
          const cur = this.messageQueues.get(sessionKey) || []
          cur.splice(Math.min(idx, cur.length), 0, item)
          this.messageQueues.set(sessionKey, cur)
          this._emitQueueUpdated(sessionKey)
          throw err
        } finally {
          this._drainingQueues.delete(sessionKey)
        }

        if (
          res?.command &&
          !this.disposed &&
          !this.activeRuns.has(sessionKey) &&
          !this._hasAnyPendingRequest(sessionKey) &&
          !this._queueDrainTimers.has(sessionKey) &&
          (this.messageQueues.get(sessionKey)?.length || 0) > 0
        ) {
          this._scheduleQueueDrain(sessionKey, QUEUE_DRAIN_DELAY_MS)
        }
        return {
          ok: true,
          sessionKey,
          preempted: true,
          dispatched: true,
          queue: this.getQueuedMessages(sessionKey),
          ...res,
        }
      }

      throw new Error('当前会话仍在运行中，完成后将自动发送，或先停止当前任务')
    }

    this._cancelQueueDrain(sessionKey)
    const [item] = list.splice(idx, 1)
    if (list.length === 0) this.messageQueues.delete(sessionKey)
    this._emitQueueUpdated(sessionKey)

    this._drainingQueues.add(sessionKey)
    try {
      const res = await this.sendPrompt(sessionKey, item)
      return { ok: true, sessionKey, dispatched: true, queue: this.getQueuedMessages(sessionKey), ...res }
    } catch (err) {
      const cur = this.messageQueues.get(sessionKey) || []
      cur.splice(Math.min(idx, cur.length), 0, item)
      this.messageQueues.set(sessionKey, cur)
      this._emitQueueUpdated(sessionKey)
      throw err
    } finally {
      this._drainingQueues.delete(sessionKey)
    }
  }

}

export const hubQueueMethods = Object.fromEntries(
  Object.getOwnPropertyNames(_hubQueueMethods.prototype)
    .filter((k) => k !== 'constructor')
    .map((k) => [k, _hubQueueMethods.prototype[k]]),
)
