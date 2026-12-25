/**
 * Unified Agent Workspace — Runtime Provider Contract & Normalized Models.
 *
 * Every Agent Runtime plugin registers a provider conforming to this contract
 * via `ctx.agentHub.registerProvider(provider)`. Neither `agent-hub` nor the
 * frontend branches on specific product IDs; capabilities and sync metadata
 * drive all UI affordances dynamically.
 */

export const SESSION_KEY_SEP = ':'

/**
 * Build a globally unique UAW session key: `<providerId>:<targetId>:<nativeSessionId>`.
 * `nativeSessionId` may itself contain colons, so only the first two segments are split.
 */
export function makeSessionKey(providerId, targetId, nativeSessionId) {
  const p = String(providerId || '').trim()
  const t = String(targetId || 'local').trim()
  const n = String(nativeSessionId || '').trim()
  if (!p || !t || !n) throw new Error(`Invalid session key parts: ${providerId}/${targetId}/${nativeSessionId}`)
  return `${p}${SESSION_KEY_SEP}${t}${SESSION_KEY_SEP}${n}`
}

export function parseSessionKey(sessionKey) {
  if (typeof sessionKey !== 'string') throw new Error('Invalid sessionKey')
  const first = sessionKey.indexOf(SESSION_KEY_SEP)
  const second = first >= 0 ? sessionKey.indexOf(SESSION_KEY_SEP, first + 1) : -1
  if (first <= 0 || second <= first + 1 || second >= sessionKey.length - 1) {
    throw new Error(`Malformed sessionKey: ${sessionKey}`)
  }
  return {
    providerId: sessionKey.slice(0, first),
    targetId: sessionKey.slice(first + 1, second),
    nativeSessionId: sessionKey.slice(second + 1),
  }
}

export const DEFAULT_CAPABILITIES = Object.freeze({
  sessionList: false,
  sessionResume: false,
  sessionFork: false,
  sessionForkAtTurn: false,
  turnRevert: false,
  sessionRename: 'overlay', // 'native' | 'overlay'
  sessionArchive: 'overlay', // 'native' | 'overlay'
  sessionCompact: false,
  streaming: true,
  interrupt: false,
  steerWhileRunning: false,
  interactiveApproval: false,
  userInputRequests: false,
  reasoningStream: false,
  toolCallStream: false,
  diffView: false,
  planView: false,
  imageAttachments: false,
  fileReferences: true,
  modelSelection: false,
  reasoningEffortSelection: false,
  executionModeSelection: false,
  sandboxSelection: false,
  quotaTracking: false,
  accountStatus: false,
  slashCommands: false,
  remoteSsh: false,
  remoteWs: false,
})

export function normalizeCapabilities(raw = {}) {
  return {
    ...DEFAULT_CAPABILITIES,
    ...(raw && typeof raw === 'object' ? raw : {}),
  }
}

export function validateProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new Error('Provider must be an object')
  }
  const requiredStrings = ['id', 'name', 'protocol']
  for (const field of requiredStrings) {
    if (typeof provider[field] !== 'string' || !provider[field].trim()) {
      throw new Error(`Provider missing required string field: ${field}`)
    }
  }
  if (!/^[a-z0-9][a-z0-9-_]{0,39}$/.test(provider.id)) {
    throw new Error(`Provider id "${provider.id}" must match /^[a-z0-9][a-z0-9-_]{0,39}$/`)
  }
  const requiredMethods = [
    'getRuntimeStatus',
    'getConfig',
    'listSessions',
    'createSession',
    'loadSession',
    'sendPrompt',
  ]
  for (const method of requiredMethods) {
    if (typeof provider[method] !== 'function') {
      throw new Error(`Provider "${provider.id}" missing required method: ${method}()`)
    }
  }
  return {
    id: provider.id,
    name: provider.name,
    shortName: provider.shortName || provider.name,
    badge: provider.badge || provider.id.toUpperCase().slice(0, 3),
    accent: provider.accent || '#3b82f6',
    description: provider.description || '',
    protocol: provider.protocol,
    capabilities: normalizeCapabilities(provider.capabilities),
    syncContract: Array.isArray(provider.syncContract) ? provider.syncContract : [],
  }
}

/**
 * Standard normalized timeline item types:
 * - user_message:      { id, type, text, attachments?, createdAt }
 * - assistant_message: { id, type, text, phase?, streaming?, createdAt, completedAt? }
 * - reasoning:         { id, type, summary, text, streaming?, durationMs? }
 * - command_execution: { id, type, command, cwd?, status, exitCode?, output, durationMs? }
 * - file_change:       { id, type, status, changes: [{ path, kind, diff, additions?, deletions? }] }
 * - tool_call:         { id, type, name, server?, title?, kind?, status, arguments?, output?, error?, locations?, durationMs? }
 * - web_search:        { id, type, query, action?, status, results? }
 * - plan:              { id, type, text?, entries?: [{ content, status, priority? }] }
 * - image_output:      { id, type, path?, dataUrl?, prompt?, caption? }
 * - system_notice:     { id, type, level: 'info'|'warning'|'error', title?, text, meta? }
 */
const ACTIVE_ITEM_STATUSES = new Set(['running', 'in_progress', 'pending'])

export function isActiveItemStatus(status) {
  if (typeof status !== 'string') return false
  return ACTIVE_ITEM_STATUSES.has(status.trim().toLowerCase())
}

/**
 * Settle any still-streaming or running items once their enclosing turn is no
 * longer running (completed / interrupted / failed). Preserves explicit failure
 * states and returns the original array/item references when nothing changed.
 */
export function settleTurnItems(items = [], turnStatus = 'completed') {
  const list = Array.isArray(items) ? items : []
  if (turnStatus === 'running' || list.length === 0) return list
  const settledStatus = turnStatus === 'interrupted' ? 'interrupted' : 'completed'
  let changed = false
  const next = list.map((it) => {
    if (!it || typeof it !== 'object') return it
    const hasStreaming = Boolean(it.streaming)
    const hasActiveStatus = isActiveItemStatus(it.status)
    const hasOpt = Boolean(it.__optimisticItem)
    if (!hasStreaming && !hasActiveStatus && !hasOpt) return it
    changed = true
    const copy = { ...it }
    if (hasOpt) delete copy.__optimisticItem
    if (hasStreaming) copy.streaming = false
    if (hasActiveStatus) copy.status = settledStatus
    return copy
  })
  return changed ? next : list
}

export function normalizeTurn(turn = {}) {
  const status = turn.status || 'completed' // 'running' | 'completed' | 'interrupted' | 'failed'
  const rawItems = Array.isArray(turn.items) ? turn.items : []
  return {
    id: String(turn.id || `turn-${Date.now()}`),
    status,
    startedAt: turn.startedAt || null,
    completedAt: turn.completedAt || null,
    durationMs: typeof turn.durationMs === 'number' ? turn.durationMs : null,
    usage: turn.usage || null,
    error: turn.error || null,
    items: status === 'running' ? rawItems : settleTurnItems(rawItems, status),
  }
}

export const WORKSPACE_ORIGIN_SPECS = Object.freeze({
  library: Object.freeze({ id: 'library', label: 'Library', tone: 'library' }),
  personal: Object.freeze({ id: 'personal', label: '个人管家', tone: 'personal' }),
  mail: Object.freeze({ id: 'mail', label: '邮件', tone: 'mail' }),
  'quick-chat': Object.freeze({ id: 'quick-chat', label: '随心聊', tone: 'quick-chat' }),
})

const LIBRARY_MODULE_LABELS = Object.freeze({
  paper: 'Library · 论文',
  catalog: 'Library · 论文库',
  journal: 'Library · 日志',
  notes: 'Library · 笔记',
  news: 'Library · 资讯',
  clip: 'Library · 剪藏',
  meeting: 'Library · 会议',
  survey: 'Library · 调研',
  search: 'Library · 检索',
  add: 'Library · 待读',
  organize: 'Library · 整理',
  general: 'Library',
})

const PERSONAL_MODULE_LABELS = Object.freeze({
  personal: '个人管家',
  'personal-general': '个人管家 · 自由',
})

const MAIL_MODULE_LABELS = Object.freeze({
  'mail-thread': '邮件 · 线程',
  'mail-global': '邮件',
})

export function defaultWorkspaceOriginLabel(workspace, module = '') {
  const ws = String(workspace || '').trim()
  const mod = String(module || '').trim()
  if (ws === 'library') return LIBRARY_MODULE_LABELS[mod] || 'Library'
  if (ws === 'personal') return PERSONAL_MODULE_LABELS[mod] || '个人管家'
  if (ws === 'mail') return MAIL_MODULE_LABELS[mod] || '邮件'
  if (ws === 'quick-chat') return '随心聊'
  return WORKSPACE_ORIGIN_SPECS[ws]?.label || ws
}

export function normalizeWorkspaceOrigin(raw) {
  if (!raw || typeof raw !== 'object') return null
  const workspace = String(raw.workspace || '').trim().toLowerCase()
  if (!workspace || !/^[a-z0-9][a-z0-9-_]{0,31}$/.test(workspace)) return null
  const module = String(raw.module || '').trim()
  const label = String(raw.label || defaultWorkspaceOriginLabel(workspace, module)).trim().slice(0, 64)
  const out = { workspace, label }
  if (module) out.module = module.slice(0, 48)
  if (raw.entityId != null && String(raw.entityId).trim()) {
    out.entityId = String(raw.entityId).trim().slice(0, 128)
  }
  if (raw.entityTitle != null && String(raw.entityTitle).trim()) {
    out.entityTitle = String(raw.entityTitle).trim().slice(0, 160)
  }
  return out
}

/**
 * Deterministically infer `workspaceOrigin` from legacy/domain DSH session IDs
 * so pre-refactor sessions immediately carry accurate badges in Agent Base.
 */
export function inferWorkspaceOrigin(nativeSessionId = '') {
  const id = String(nativeSessionId || '').trim()
  if (!id) return null
  if (/^siling-personal-general-[a-f0-9-]+$/i.test(id)) {
    return normalizeWorkspaceOrigin({ workspace: 'personal', module: 'personal-general' })
  }
  if (/^siling-personal-[a-f0-9-]+$/i.test(id)) {
    return normalizeWorkspaceOrigin({ workspace: 'personal', module: 'personal' })
  }
  const mailThread = id.match(/^siling-mail-thread-([a-z0-9_-]+)/i)
  if (mailThread) {
    return normalizeWorkspaceOrigin({ workspace: 'mail', module: 'mail-thread', entityId: mailThread[1] })
  }
  if (/^siling-mail-/i.test(id)) {
    return normalizeWorkspaceOrigin({ workspace: 'mail', module: 'mail-global' })
  }
  const paper = id.match(/^siling-paper-([a-z0-9._-]+?)(?:-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/i)
  if (paper) {
    return normalizeWorkspaceOrigin({ workspace: 'library', module: 'paper', entityId: paper[1] })
  }
  const survey = id.match(/^siling-survey-([a-z0-9._-]+)/i)
  if (survey) {
    return normalizeWorkspaceOrigin({ workspace: 'library', module: 'survey', entityId: survey[1] })
  }
  if (/^siling-quick-chat-/i.test(id)) {
    return normalizeWorkspaceOrigin({ workspace: 'quick-chat', module: 'quick-chat', label: '随心聊' })
  }
  const generic = id.match(/^siling-(catalog|journal|notes|news|clip|meeting|search|add|organize|general)-/i)
  if (generic) {
    return normalizeWorkspaceOrigin({ workspace: 'library', module: generic[1].toLowerCase() })
  }
  return null
}

export const BRANCH_CONTEXT_START = '<!-- uaw-branch-context:start -->'
export const BRANCH_CONTEXT_END = '<!-- uaw-branch-context:end -->'
export const BOT_CONTEXT_START = '<!-- uaw-bot-context:start -->'
export const BOT_CONTEXT_END = '<!-- uaw-bot-context:end -->'

const BRANCH_CONTEXT_RE = /^\s*<!-- uaw-branch-context:start -->[\s\S]*?<!-- uaw-branch-context:end -->\s*(?:---\s*)?/
const BOT_CONTEXT_RE = /^\s*<!-- uaw-bot-context:start -->[\s\S]*?<!-- uaw-bot-context:end -->\s*(?:---\s*)?/
const LEGACY_BOT_CONTEXT_RE = /^\s*\[UAW Persistent Bot Context\][\s\S]*?\n---\n+/
const WORKSPACE_CONTEXT_RE = /^\s*<workspace_context\b[^>]*>[\s\S]*?<\/workspace_context>\s*/i
const TRUNCATED_ENVELOPE_PREFIX_RE =
  /^\s*(?:<workspace_context\b|<!-- uaw-(?:branch|bot)-context:start -->|\[UAW Persistent Bot Context\])/i

export function stripBranchContextEnvelope(text = '') {
  const s = String(text ?? '')
  if (!s.includes(BRANCH_CONTEXT_START)) return s
  return s.replace(BRANCH_CONTEXT_RE, '')
}

export function stripWorkspaceContextEnvelope(text = '') {
  let s = String(text ?? '')
  while (WORKSPACE_CONTEXT_RE.test(s)) {
    const next = s.replace(WORKSPACE_CONTEXT_RE, '')
    if (next === s) break
    s = next
  }
  return s
}

export function stripBotContextEnvelope(text = '') {
  let s = String(text ?? '')
  if (s.includes(BOT_CONTEXT_START)) {
    s = s.replace(BOT_CONTEXT_RE, '')
  } else if (/^\s*\[UAW Persistent Bot Context\]/.test(s)) {
    s = s.replace(LEGACY_BOT_CONTEXT_RE, '')
  }
  return s
}

/**
 * Strip leading UAW-injected prompt envelopes (`<workspace_context>`,
 * `<!-- uaw-bot-context -->`, `<!-- uaw-branch-context -->`, or legacy bot preamble)
 * in arbitrary nesting order so chat bubbles, edit boxes, session titles/previews,
 * and exports only surface the user's real message.
 */
export function stripInjectedPromptEnvelopes(text = '') {
  let s = String(text ?? '')
  for (let i = 0; i < 6; i++) {
    const before = s
    s = stripWorkspaceContextEnvelope(s)
    s = stripBotContextEnvelope(s)
    s = stripBranchContextEnvelope(s)
    if (s === before) break
  }
  return s
}

/**
 * Clean a session title or preview that may have been derived from an injected prompt
 * envelope (including SQLite/RPC previews truncated mid-envelope).
 */
export function cleanSessionSnippet(text = '', maxLen = 240) {
  const cleaned = stripInjectedPromptEnvelopes(String(text ?? '')).trim()
  if (!cleaned || TRUNCATED_ENVELOPE_PREFIX_RE.test(cleaned)) return ''
  return cleaned.slice(0, maxLen)
}

export function normalizeSessionSummary(providerId, targetId, raw = {}) {
  const nativeSessionId = String(raw.nativeSessionId || raw.id || '')
  if (!nativeSessionId) return null
  const workspaceOrigin =
    normalizeWorkspaceOrigin(raw.workspaceOrigin) || inferWorkspaceOrigin(nativeSessionId)
  const cleanPreview = cleanSessionSnippet(raw.preview || '', 240)
  const cleanTitle =
    cleanSessionSnippet(raw.title || raw.name || '', 160) ||
    (cleanPreview ? cleanPreview.split(/\r?\n/)[0].slice(0, 90) : '') ||
    '新会话'
  return {
    sessionKey: makeSessionKey(providerId, targetId, nativeSessionId),
    providerId,
    targetId,
    nativeSessionId,
    title: cleanTitle,
    preview: cleanPreview,
    cwd: raw.cwd || '',
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || raw.createdAt || null,
    status: raw.status || 'idle', // 'idle' | 'running' | 'waiting_approval' | 'waiting_input' | 'error'
    model: raw.model || null,
    effort: raw.effort || null,
    mode: raw.mode || null,
    source: raw.source || null,
    archivedNative: Boolean(raw.archivedNative),
    blank: Boolean(raw.blank),
    gitInfo: raw.gitInfo || null,
    ephemeral: Boolean(raw.ephemeral),
    workspaceOrigin,
  }
}

export function normalizeQuotaBucket(bucket = {}) {
  const remainingPercent =
    typeof bucket.remainingPercent === 'number'
      ? Math.max(0, Math.min(100, Math.round(bucket.remainingPercent * 10) / 10))
      : typeof bucket.usedPercent === 'number'
        ? Math.max(0, Math.min(100, Math.round((100 - bucket.usedPercent) * 10) / 10))
        : null
  const usedPercent =
    typeof bucket.usedPercent === 'number'
      ? Math.max(0, Math.min(100, Math.round(bucket.usedPercent * 10) / 10))
      : remainingPercent !== null
        ? Math.max(0, Math.min(100, Math.round((100 - remainingPercent) * 10) / 10))
        : null
  return {
    id: String(bucket.id || 'default'),
    group: bucket.group || '',
    name: String(bucket.name || 'Quota'),
    window: bucket.window || '',
    usedPercent,
    remainingPercent,
    resetsAt: bucket.resetsAt || null,
    description: bucket.description || '',
  }
}
