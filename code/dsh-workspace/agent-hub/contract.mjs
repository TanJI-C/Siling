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
export function normalizeTurn(turn = {}) {
  return {
    id: String(turn.id || `turn-${Date.now()}`),
    status: turn.status || 'completed', // 'running' | 'completed' | 'interrupted' | 'failed'
    startedAt: turn.startedAt || null,
    completedAt: turn.completedAt || null,
    durationMs: typeof turn.durationMs === 'number' ? turn.durationMs : null,
    usage: turn.usage || null,
    error: turn.error || null,
    items: Array.isArray(turn.items) ? turn.items : [],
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
  if (/^library-personal-general-[a-f0-9-]+$/i.test(id)) {
    return normalizeWorkspaceOrigin({ workspace: 'personal', module: 'personal-general' })
  }
  if (/^library-personal-[a-f0-9-]+$/i.test(id)) {
    return normalizeWorkspaceOrigin({ workspace: 'personal', module: 'personal' })
  }
  const mailThread = id.match(/^library-mail-thread-([a-z0-9_-]+)/i)
  if (mailThread) {
    return normalizeWorkspaceOrigin({ workspace: 'mail', module: 'mail-thread', entityId: mailThread[1] })
  }
  if (/^library-mail-/i.test(id)) {
    return normalizeWorkspaceOrigin({ workspace: 'mail', module: 'mail-global' })
  }
  const paper = id.match(/^library-paper-([a-z0-9._-]+?)(?:-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/i)
  if (paper) {
    return normalizeWorkspaceOrigin({ workspace: 'library', module: 'paper', entityId: paper[1] })
  }
  const survey = id.match(/^library-survey-([a-z0-9._-]+)/i)
  if (survey) {
    return normalizeWorkspaceOrigin({ workspace: 'library', module: 'survey', entityId: survey[1] })
  }
  if (/^library-quick-chat-/i.test(id)) {
    return normalizeWorkspaceOrigin({ workspace: 'quick-chat', module: 'quick-chat', label: '随心聊' })
  }
  const generic = id.match(/^library-(catalog|journal|notes|news|clip|meeting|search|add|organize|general)-/i)
  if (generic) {
    return normalizeWorkspaceOrigin({ workspace: 'library', module: generic[1].toLowerCase() })
  }
  return null
}

export function normalizeSessionSummary(providerId, targetId, raw = {}) {
  const nativeSessionId = String(raw.nativeSessionId || raw.id || '')
  if (!nativeSessionId) return null
  const workspaceOrigin =
    normalizeWorkspaceOrigin(raw.workspaceOrigin) || inferWorkspaceOrigin(nativeSessionId)
  return {
    sessionKey: makeSessionKey(providerId, targetId, nativeSessionId),
    providerId,
    targetId,
    nativeSessionId,
    title: String(raw.title || raw.name || raw.preview || '新会话').trim().slice(0, 160),
    preview: String(raw.preview || '').trim().slice(0, 240),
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
