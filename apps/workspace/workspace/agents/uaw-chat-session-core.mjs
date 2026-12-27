/**
 * Pure, framework-free state transitions and payload builders shared across ALL
 * Siling Agent chat surfaces:
 * - Main Agent Base (`workspace/agents/uaw-workspace.jsx`)
 * - Floating / Docked Agent Chat Window (`agent-chat-window/chat-session-view.jsx`)
 * - Standalone Quick Chat (`workspace/shell/quick-chat-view.jsx`)
 *
 * Keeping these reducers and invariants pure allows deterministic Node unit
 * testing (`tests/uaw-chat-session-core.test.mjs`) and prevents subtle drift
 * between main and floating chat experiences.
 */

import { applyLiveEventToSession, mergeSessionSnapshotSafely } from './uaw-api.mjs'
import { DETAIL_MODES } from './uaw-timeline-groups.mjs'

export const MAX_COMPOSER_QUOTES = 12

/**
 * Merge externally supplied pending requests (e.g. from bootstrap cache) with
 * locally observed SSE requests for a single session, deduplicated by requestId.
 */
export function normalizePendingRequestsForSession(sessionKey, externalRequests = [], localRequests = []) {
  if (!sessionKey) return []
  const byId = new Map()
  for (const r of Array.isArray(externalRequests) ? externalRequests : []) {
    if (r?.sessionKey === sessionKey && r.requestId) byId.set(r.requestId, r)
  }
  for (const r of Array.isArray(localRequests) ? localRequests : []) {
    if (r?.sessionKey === sessionKey && r.requestId) byId.set(r.requestId, r)
  }
  return [...byId.values()]
}

/**
 * Canonical running / waiting state derivation shared across every chat surface.
 */
export function computeSessionRunningState(session, sessionPendingRequests = []) {
  const pending = Array.isArray(sessionPendingRequests) ? sessionPendingRequests : []
  const hasOnlyNextTurnInput =
    pending.length > 0 &&
    pending.every((r) => Boolean(r?.nextTurnReply)) &&
    session?.status !== 'running'
  const isRunning =
    session?.status === 'running' ||
    session?.status === 'waiting_approval' ||
    (session?.status === 'waiting_input' && !hasOnlyNextTurnInput) ||
    (pending.length > 0 && !hasOnlyNextTurnInput)
  return { hasOnlyNextTurnInput, isRunning }
}

/**
 * Append a unique selected-text quote chip (preserving order, capped to MAX_COMPOSER_QUOTES).
 */
export function appendUniqueQuote(prevQuotes = [], selection, maxCount = MAX_COMPOSER_QUOTES) {
  const list = Array.isArray(prevQuotes) ? prevQuotes : []
  const text = String(selection?.text || '').trim()
  if (!text) return list
  if (list.some((q) => q?.text === text)) return list
  const nextQuote = {
    id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text,
    ...(selection?.source ? { source: selection.source } : {}),
    ...(selection?.turnId ? { turnId: selection.turnId } : {}),
  }
  const limit = Math.max(1, Number(maxCount) || MAX_COMPOSER_QUOTES)
  return [...list, nextQuote].slice(-limit)
}

/**
 * Remove a quote chip by stable id or fallback array index.
 */
export function removeQuoteByIdOrIndex(prevQuotes = [], idOrIdx, idx) {
  const list = Array.isArray(prevQuotes) ? prevQuotes : []
  return list.filter((q, i) => (q?.id ? q.id !== idOrIdx : i !== idx))
}

/**
 * Optimistically patch a provider/session config snapshot so model/effort/permission
 * controls respond immediately without waiting for the RPC round-trip.
 */
export function applyConfigPatchOptimistically(config, patch = {}) {
  const p = patch && typeof patch === 'object' ? patch : {}
  const nextCurrent = {
    ...(config?.current || {}),
    ...(p.model !== undefined ? { model: p.model } : {}),
    ...(p.effort !== undefined ? { effort: p.effort } : {}),
    ...(p.mode !== undefined ? { mode: p.mode } : {}),
    ...(p.sandbox !== undefined ? { sandbox: p.sandbox } : {}),
  }
  if (p.permissionProfile !== undefined && p.mode === undefined) {
    nextCurrent.mode = p.permissionProfile
  }
  const nextConfig = config ? { ...config, current: nextCurrent } : null
  return {
    config: nextConfig,
    model: p.model !== undefined ? p.model : undefined,
    effort: p.effort !== undefined ? p.effort : undefined,
    mode:
      p.mode !== undefined
        ? p.mode
        : p.permissionProfile !== undefined
          ? p.permissionProfile
          : undefined,
    sandbox: p.sandbox !== undefined ? p.sandbox : undefined,
  }
}

/**
 * Build a normalized RPC payload for `turns.send`, `turns.enqueue`, `turns.preempt`,
 * and `turns.steer` so quotes, attachments, references, and workspaceContext are
 * never silently dropped by any surface or send mode.
 */
export function buildTurnRpcPayload({
  sessionKey,
  text = '',
  attachments = [],
  references = [],
  quotes = [],
  model = '',
  effort = '',
  mode = '',
  sandbox = '',
  workspaceOrigin = null,
  workspaceContext = null,
  excerpts = [],
  includeRuntimeConfig = true,
  includeWorkspaceMeta = true,
} = {}) {
  const cleanText = String(text || '').trim()
  const cleanAttachments = Array.isArray(attachments) ? attachments : []
  const cleanReferences = Array.isArray(references) ? references : []
  const cleanQuotes = Array.isArray(quotes) ? quotes : []
  const cleanExcerpts = Array.isArray(excerpts) ? excerpts : []

  const payload = {
    sessionKey,
    text: cleanText,
    attachments: cleanAttachments,
    references: cleanReferences,
  }
  if (cleanQuotes.length > 0) {
    payload.quotes = cleanQuotes
  }
  if (includeRuntimeConfig) {
    if (model) payload.model = model
    if (effort) payload.effort = effort
    if (mode) payload.mode = mode
    if (sandbox) payload.sandbox = sandbox
  }
  if (includeWorkspaceMeta) {
    if (workspaceOrigin) payload.workspaceOrigin = workspaceOrigin
    const mergedContext =
      workspaceContext ||
      (cleanExcerpts.length > 0
        ? { workspace: workspaceOrigin?.workspace || 'library', excerpts: cleanExcerpts }
        : null)
    if (mergedContext) {
      payload.workspaceContext = {
        ...mergedContext,
        ...(cleanExcerpts.length > 0 ? { excerpts: cleanExcerpts } : {}),
      }
    }
  }
  return payload
}

/**
 * Pure single-session SSE event reducer shared across floating & standalone chat views.
 *
 * Returns a descriptor of updated state + explicit side-effect flags so the React
 * hook can stay thin, predictable, and 100% covered by unit tests.
 */
export function applyChatSessionSseEvent(state, ev, ctx = {}) {
  const result = {
    session: state.session,
    localPendingRequests: state.localPendingRequests,
    error: state.error,
    changed: false,
    configSnapshot: null,
    replacedSession: null,
    needsReload: false,
    needsConfigRefresh: false,
  }
  if (!ev || typeof ev !== 'object') return result
  const { type, payload } = ev
  const curKey = ctx.activeKey || state.session?.sessionKey || ''
  const curProviderId = ctx.providerId || state.session?.providerId || ''
  const curTargetId = ctx.targetId || state.session?.targetId || 'local'
  const configPendingCount = Number(ctx.configPendingCount || 0)

  if (type === 'session.event' && payload?.sessionKey && payload.sessionKey === curKey) {
    const base = state.session || {
      sessionKey: payload.sessionKey,
      providerId: curProviderId,
      targetId: curTargetId,
      cwd: ctx.cwd || '',
      status: 'running',
      turns: [],
      workspaceOrigin: ctx.workspaceOrigin || null,
    }
    result.session = applyLiveEventToSession(base, payload.event)
    result.changed = true
    if (payload.event?.type === 'session.config' && payload.event.config && configPendingCount === 0) {
      result.configSnapshot = payload.event.config
    }
    return result
  }

  if (type === 'provider.config' && payload?.config) {
    const matchesSession = Boolean(curKey && payload.sessionKey === curKey)
    const matchesProvider =
      !payload.sessionKey &&
      payload.providerId === curProviderId &&
      (payload.targetId || 'local') === curTargetId
    if ((matchesSession || matchesProvider) && configPendingCount === 0) {
      result.configSnapshot = payload.config
      if (matchesSession && state.session) {
        const cur = payload.config.current || payload.config
        result.session = {
          ...state.session,
          config: payload.config,
          model: cur?.model ?? state.session.model,
          effort: cur?.effort ?? state.session.effort,
          mode: cur?.mode ?? state.session.mode,
          sandbox: cur?.sandbox ?? state.session.sandbox,
        }
        result.changed = true
      }
    }
    return result
  }

  if (type === 'interaction.requested' && payload?.request?.sessionKey === curKey) {
    const req = payload.request
    const nextStatus = req.kind === 'user_input' ? 'waiting_input' : 'waiting_approval'
    result.localPendingRequests = [
      ...(state.localPendingRequests || []).filter((r) => r.requestId !== req.requestId),
      req,
    ]
    if (state.session) {
      result.session = { ...state.session, status: nextStatus }
    }
    result.changed = true
    return result
  }

  if (type === 'interaction.resolved' && payload?.requestId) {
    const prevList = state.localPendingRequests || []
    const nextList = prevList.filter((r) => r.requestId !== payload.requestId)
    if (nextList.length !== prevList.length) {
      result.localPendingRequests = nextList
      result.changed = true
    }
    if (payload.sessionKey === curKey && payload.nextStatus && state.session) {
      result.session = { ...state.session, status: payload.nextStatus }
      result.changed = true
    }
    return result
  }

  if (type === 'session.replaced' && payload?.session?.sessionKey && payload.previousSessionKey === curKey) {
    const nextSession = payload.session
    result.session = nextSession
    result.localPendingRequests = Array.isArray(nextSession.pendingRequests)
      ? nextSession.pendingRequests
      : []
    result.replacedSession = nextSession
    result.changed = true
    return result
  }

  if (type === 'session.reloaded' && payload?.sessionKey === curKey && payload.session) {
    result.session = mergeSessionSnapshotSafely(state.session, payload.session, { allowCompletion: true })
    if (Array.isArray(payload.session?.pendingRequests)) {
      result.localPendingRequests = payload.session.pendingRequests
    }
    result.changed = true
    return result
  }

  if (type === 'stream.gap' && curKey) {
    result.needsReload = true
    return result
  }

  if (type === 'session.updated' && payload?.sessionKey === curKey && payload.patch) {
    if (state.session) {
      result.session = { ...state.session, ...payload.patch }
      result.changed = true
    }
    return result
  }

  if (type === 'session.queue' && payload?.sessionKey === curKey && Array.isArray(payload?.queue)) {
    if (state.session) {
      result.session = {
        ...state.session,
        queuedMessages: payload.queue,
        queuedCount: payload.queue.length,
      }
      result.changed = true
    }
    if (payload.error) {
      result.error = `待发队列消息发送失败：${payload.error}`
      result.changed = true
    }
    return result
  }

  if (
    type === 'preferences.updated' &&
    payload?.preferences?.defaultPermissionProfile &&
    !state.session?.sessionKey
  ) {
    result.needsConfigRefresh = true
    return result
  }

  return result
}

/**
 * Cycle through the shared timeline detail modes (`compact -> standard -> detailed -> verbose`).
 */
export function cycleDetailMode(current = 'standard') {
  const ids = DETAIL_MODES.map((m) => m.id)
  const idx = ids.indexOf(current)
  return ids[(idx + 1) % ids.length] || 'standard'
}

export function getDetailModeMeta(mode = 'standard') {
  return DETAIL_MODES.find((m) => m.id === mode) || DETAIL_MODES[1] || { id: 'standard', label: '标准', sub: '' }
}
