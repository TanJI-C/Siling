/**
 * Agent Chat Window Plugin — Declarative Contract & Shared Preference Sync.
 *
 * All extra workspaces (`library`, `personal`, `mail`, and future workspaces)
 * configure the unified floating/docked Agent Chat Window strictly through this
 * contract instead of duplicating window chrome, composer, or session code.
 *
 * Authoritative specification: docs/AGENT_BASE_WORKSPACE_SPEC.md
 */

export const DETAIL_MODE_STORAGE_KEY = 'uaw.timeline.detailMode.v1'
export const DETAIL_MODE_EVENT = 'uaw:detail-mode-changed'
export const ACW_DOCK_WIDTH_KEY = 'acw.dockWidth.v1'
export const ACW_FLOAT_RECT_KEY = 'acw.floatRect.v1'
export const ACW_PREFERRED_RUNTIME_KEY = 'acw.preferredRuntime.v1'
export const ACW_RUNTIME_EVENT = 'acw:runtime-changed'

export const WORKSPACE_BADGE_TONES = Object.freeze({
  library: Object.freeze({ id: 'library', label: 'Library', tone: 'library' }),
  personal: Object.freeze({ id: 'personal', label: '个人管家', tone: 'personal' }),
  mail: Object.freeze({ id: 'mail', label: '邮件', tone: 'mail' }),
  'quick-chat': Object.freeze({ id: 'quick-chat', label: '随心聊', tone: 'quick-chat' }),
})

const VALID_ACTION_MODES = new Set(['send', 'prefill', 'callback'])

export function formatWorkspaceOriginBadge(origin) {
  if (!origin || typeof origin !== 'object') return null
  const workspace = String(origin.workspace || '').trim().toLowerCase()
  if (!workspace) return null
  const meta = WORKSPACE_BADGE_TONES[workspace] || { id: workspace, label: workspace, tone: 'default' }
  return {
    workspace,
    module: origin.module || '',
    label: String(origin.label || meta.label).trim(),
    tone: meta.tone,
    entityId: origin.entityId || '',
    entityTitle: origin.entityTitle || '',
  }
}

export function normalizeQuickAction(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null
  const label = String(raw.label || '').trim()
  if (!label) return null
  const mode = VALID_ACTION_MODES.has(raw.mode)
    ? raw.mode
    : typeof raw.onTrigger === 'function'
      ? 'callback'
      : 'send'
  return {
    id: String(raw.id || `qa-${index}`).trim(),
    label,
    title: String(raw.title || label).trim(),
    mode,
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    onTrigger: typeof raw.onTrigger === 'function' ? raw.onTrigger : null,
    disabled: Boolean(raw.disabled),
    active: Boolean(raw.active),
    tone: String(raw.tone || 'default'),
  }
}

export function normalizeModeTab(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || `tab-${index}`).trim()
  const label = String(raw.label || id).trim()
  if (!id || !label) return null
  return {
    id,
    label,
    title: String(raw.title || label).trim(),
    workspaceOrigin: raw.workspaceOrigin || null,
    nativeSessionId: typeof raw.nativeSessionId === 'string' ? raw.nativeSessionId : '',
    sessionKey: typeof raw.sessionKey === 'string' ? raw.sessionKey : '',
    defaultProviderId: typeof raw.defaultProviderId === 'string' ? raw.defaultProviderId : '',
    allowRuntimeSwitch: raw.allowRuntimeSwitch !== false,
    quickActions: Array.isArray(raw.quickActions)
      ? raw.quickActions.map(normalizeQuickAction).filter(Boolean)
      : null,
    contextStrip: raw.contextStrip ?? null,
    excerpts: Array.isArray(raw.excerpts) ? raw.excerpts : null,
    disabled: Boolean(raw.disabled),
    placeholder: typeof raw.placeholder === 'string' ? raw.placeholder : '',
  }
}

export function normalizeWorkspaceChatConfig(raw = {}) {
  const workspaceId = String(raw.workspaceId || 'library').trim().toLowerCase()
  const titleLabel = String(raw.titleLabel || WORKSPACE_BADGE_TONES[workspaceId]?.label || 'Agent 助手').trim()
  const tabs = Array.isArray(raw.tabs) ? raw.tabs.map(normalizeModeTab).filter(Boolean) : []
  const quickActions = Array.isArray(raw.quickActions)
    ? raw.quickActions.map(normalizeQuickAction).filter(Boolean)
    : []
  return {
    workspaceId,
    titleLabel,
    cwd: String(raw.cwd || '').trim(),
    defaultProviderId: String(raw.defaultProviderId || 'dsh').trim(),
    tabs,
    activeTabId: String(raw.activeTabId || tabs[0]?.id || 'main'),
    quickActions,
    excerpts: Array.isArray(raw.excerpts) ? raw.excerpts : [],
    contextStrip: raw.contextStrip ?? null,
    placeholder: typeof raw.placeholder === 'string' ? raw.placeholder : '',
  }
}

export function readSharedDetailMode() {
  try {
    const v = localStorage.getItem(DETAIL_MODE_STORAGE_KEY)
    if (v === 'compact' || v === 'standard' || v === 'detailed' || v === 'verbose') return v
  } catch {}
  return 'standard'
}

export function writeSharedDetailMode(mode) {
  const clean =
    mode === 'compact' || mode === 'standard' || mode === 'detailed' || mode === 'verbose'
      ? mode
      : 'standard'
  try {
    localStorage.setItem(DETAIL_MODE_STORAGE_KEY, clean)
  } catch {}
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(DETAIL_MODE_EVENT, { detail: { mode: clean } }))
    } catch {}
  }
  return clean
}

export function subscribeSharedDetailMode(listener) {
  if (typeof window === 'undefined' || typeof listener !== 'function') return () => {}
  const onCustom = (e) => {
    const next = e?.detail?.mode || readSharedDetailMode()
    listener(next)
  }
  const onStorage = (e) => {
    if (e.key === DETAIL_MODE_STORAGE_KEY) listener(readSharedDetailMode())
  }
  window.addEventListener(DETAIL_MODE_EVENT, onCustom)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(DETAIL_MODE_EVENT, onCustom)
    window.removeEventListener('storage', onStorage)
  }
}

let _sharedRuntime = null

export function readSharedRuntime(fallback = 'dsh') {
  if (_sharedRuntime) return _sharedRuntime
  try {
    const v = localStorage.getItem(ACW_PREFERRED_RUNTIME_KEY)
    if (v && /^[a-z0-9][a-z0-9-_]{0,39}$/.test(v)) {
      _sharedRuntime = v
      return v
    }
  } catch {}
  return fallback
}

export function writeSharedRuntime(providerId) {
  const clean = String(providerId || '').trim()
  if (!clean || !/^[a-z0-9][a-z0-9-_]{0,39}$/.test(clean)) return readSharedRuntime()
  _sharedRuntime = clean
  try {
    localStorage.setItem(ACW_PREFERRED_RUNTIME_KEY, clean)
  } catch {}
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(ACW_RUNTIME_EVENT, { detail: { providerId: clean } }))
    } catch {}
  }
  return clean
}

export function subscribeSharedRuntime(listener) {
  if (typeof window === 'undefined' || typeof listener !== 'function') return () => {}
  const onCustom = (e) => {
    const next = e?.detail?.providerId || readSharedRuntime()
    listener(next)
  }
  const onStorage = (e) => {
    if (e.key === ACW_PREFERRED_RUNTIME_KEY) {
      _sharedRuntime = null
      listener(readSharedRuntime())
    }
  }
  window.addEventListener(ACW_RUNTIME_EVENT, onCustom)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(ACW_RUNTIME_EVENT, onCustom)
    window.removeEventListener('storage', onStorage)
  }
}
